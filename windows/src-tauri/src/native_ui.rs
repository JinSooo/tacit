//! One embedded NSH engine per native window. The owning thread creates the
//! child and keeps its Rc until Win32 tears the window down.
use nsh_engine::{FileStorage, StorageBackend};
use nsh_platform_windows::{
    set_ui_sets, windows::Win32::Foundation::HWND, AppOptions, AppView, Appearance, Bundle, Limits,
};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    path::Path,
    rc::Rc,
    sync::{Arc, Once},
};
use tauri::{Listener, Manager, Window, WindowEvent};
use windows_sys::Win32::{
    Foundation::{HWND as RawWindow, LPARAM, LRESULT, RECT, WPARAM},
    UI::{
        Input::KeyboardAndMouse::{
            GetKeyState, SetFocus, VK_CONTROL, VK_LWIN, VK_MENU, VK_Q, VK_RWIN, VK_SHIFT,
        },
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetClientRect, GetWindowLongW, IsChild, MoveWindow, PostMessageW, SetWindowLongW,
            GWL_STYLE, STYLESTRUCT, WM_CLOSE, WM_KEYDOWN, WM_NCDESTROY, WM_SETFOCUS, WM_SIZE,
            WM_STYLECHANGING, WS_CLIPCHILDREN,
        },
    },
};

pub(crate) mod output;
#[cfg(test)]
mod smoke;

thread_local! {
    static VIEWS: RefCell<HashMap<usize, Rc<AppView>>> = RefCell::new(HashMap::new());
}

pub(crate) fn attach(window: &Window) -> bool {
    if let Err(error) = create(window) {
        eprintln!("Could not create the Tacit native view: {error}");
        let _ = window.destroy();
        return false;
    }
    true
}

// The native child paints before the JS preference and status requests
// finish. Keep its first background and the caption on the same theme.
pub(super) fn themes(choice: Option<&str>) -> (Appearance, Option<tauri::Theme>) {
    match choice {
        Some("light") => (Appearance::Light, Some(tauri::Theme::Light)),
        Some("dark") => (Appearance::Dark, Some(tauri::Theme::Dark)),
        _ => (Appearance::System, None),
    }
}

fn initial_themes(
    storage: &dyn StorageBackend,
    installation: Option<&Path>,
) -> (Appearance, Option<tauri::Theme>) {
    let saved = match storage.load() {
        Ok(mut settings) => settings.remove("tacit.appearance"),
        Err(_) => {
            eprintln!("Could not read the native UI preferences");
            None
        }
    };
    if saved.is_none() && installation.is_some_and(crate::config::uses_new_appearance) {
        return themes(Some("light"));
    }
    themes(saved.as_deref())
}

fn create(window: &Window) -> Result<(), String> {
    static INIT: Once = Once::new();
    INIT.call_once(|| set_ui_sets(vec![nsh_base::registry()]));
    // The Tauri event loop initializes OLE on this thread for drag-and-drop.
    let parent = window.hwnd().map_err(|e| e.to_string())?.0;
    let panel = window.label() == crate::panel::LABEL;
    let state = window.try_state::<Arc<crate::AppState>>();
    let installation = state.as_ref().map(|s| s.paths.data_dir.as_path());
    let data_dir = installation.map(|root| root.join("ui"));
    #[cfg(test)]
    let data_dir =
        data_dir.or_else(|| window.try_state::<smoke::Fixture>().map(|s| s.root.clone()));
    // Share NSH's own backend, including any pending writes from the other
    // window. The engine reuses its loaded entries without a second file read.
    let storage = data_dir.as_ref().map(FileStorage::open);
    let (appearance, theme) = storage
        .as_deref()
        .map(|backend| initial_themes(backend, installation))
        .unwrap_or_default();
    if theme.is_some() {
        let _ = window.set_theme(theme);
    }
    let view = AppView::new(
        Some(HWND(parent)),
        AppOptions {
            app_id: window.config().identifier.clone(),
            data_dir,
            storage: storage.map(|s| s as Arc<dyn StorageBackend>),
            appearance,
            title: "Tacit".into(),
            limits: Limits::standalone(),
            ..Default::default()
        },
    )
    .map_err(|error| error.to_string())?;
    let child = view.hwnd().0;
    // SAFETY: parent and child live on this UI thread. The subclass removes
    // itself on WM_NCDESTROY and never dereferences the opaque HWND.
    unsafe {
        if SetWindowSubclass(parent, Some(events), 2, child as usize) == 0 {
            return Err("Could not attach the window event handler".into());
        }
        // Without clipping, a parent WM_PAINT can validate the child's pending
        // region. NSH then waits for a paint that never arrives and coalesces
        // further updates into it, leaving the reader or tray on an old frame.
        let style = GetWindowLongW(parent, GWL_STYLE);
        SetWindowLongW(parent, GWL_STYLE, style | WS_CLIPCHILDREN as i32);
        if GetWindowLongW(parent, GWL_STYLE) as u32 & WS_CLIPCHILDREN == 0 {
            return Err("Could not isolate the native view's paint region".into());
        }
        fit(parent, child);
    }
    if !panel {
        // Ctrl+Q is reserved by NSH. In Tacit it closes only the reader,
        // preserving the collector and tray, even from an editing control.
        // SAFETY: both HWNDs were created on this UI thread.
        if unsafe { SetWindowSubclass(child, Some(reader_keys), 1, parent as usize) } == 0 {
            return Err("Could not attach the reader keyboard handler".into());
        }
        crate::window::caption::extend(parent, child);
    }
    let host = view.host();
    host.set_params(serde_json::Map::from_iter([("panel".into(), json!(panel))]));
    let caller = window.clone();
    let output = output::Output::default();
    let commands = output.clone();
    host.handle("invoke", move |mut call| {
        let mut payload = call.take_data();
        let Some(name) = payload["command"].as_str().map(str::to_owned) else {
            return call.reject("invalid_command");
        };
        let args = payload
            .get_mut("args")
            .map(Value::take)
            .unwrap_or(Value::Null);
        let window = caller.clone();
        let player = commands.clone();
        let playback = match name.as_str() {
            "conversation_audio_range"
            | "passage_audio_play"
            | "archive_audio_play"
            | "audio_recovery_play"
            | "voice_sample_play"
            | "voice_example_play"
            | "control_playback" => {
                let Some(id) = args["playback"].as_u64().filter(|_| !panel) else {
                    return call.reject("invalid_playback");
                };
                if name == "control_playback" {
                    return call.reply(
                        player
                            .control(id, args["action"].as_str().unwrap_or_default())
                            .map(|_| Value::Null),
                    );
                }
                Some(player.begin(id))
            }
            _ => None,
        };
        tauri::async_runtime::spawn(async move {
            #[cfg(test)]
            if let Some(result) = smoke::reply(&window, &name, &args) {
                return call.reply(result);
            }
            if name == "withdrawn" {
                player.quiet().await;
            }
            call.reply(crate::ui_commands::dispatch(window, &name, args, playback).await);
        });
    });

    // Register before loading so an initial tray target or withdrawal isn't
    // lost. Unregister when the window dies, not when the collector exits.
    let events: &[&str] = if panel {
        &["status-changed", "panel-cache-invalidated"]
    } else {
        &[
            "status-changed",
            "window-target",
            "reader-visibility",
            "playback-progress",
            "segment-cut-withdraw",
            "wechat-import-ready",
            "ask-registered",
        ]
    };
    let listeners: Vec<_> = events
        .iter()
        .map(|&event| {
            let channel = host.clone();
            let audio = output.clone();
            window.listen(event, move |message| {
                if let Ok(value) = serde_json::from_str::<Value>(message.payload()) {
                    if event == "reader-visibility" && value["visible"] == false {
                        audio.stop();
                    }
                    let _ = channel.send(event, value);
                }
            })
        })
        .collect();
    let app = window.app_handle().clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            output.stop();
            for &id in &listeners {
                app.unlisten(id);
            }
        }
    });
    // Only bundled code can invoke the native API. No remote resources,
    // interpreter input from disk, or localhost server.
    let manifest: Value =
        serde_json::from_str(include_str!("../../nsh.json")).map_err(|e| e.to_string())?;
    // SAFETY: scripts/nsh.ts generates this executable's own bytecode with
    // the same pinned NSH release as the engine. Never load external bytes.
    let bundle = unsafe { Bundle::bytecode(include_bytes!("../../dist/bundle.nshc").to_vec()) }
        .with_capabilities_json(Some(&manifest["capabilities"].to_string()))?;
    view.load(bundle.into());
    VIEWS.with(|views| views.borrow_mut().insert(parent as usize, view));
    Ok(())
}

unsafe extern "system" fn reader_keys(
    hwnd: RawWindow,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    parent: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(reader_keys), id);
    } else if message == WM_KEYDOWN
        && wparam == VK_Q as usize
        && GetKeyState(VK_CONTROL as i32) < 0
        && [VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN]
            .into_iter()
            .all(|vk| GetKeyState(vk as i32) >= 0)
    {
        if lparam & (1 << 30) == 0 {
            PostMessageW(parent as RawWindow, WM_CLOSE, 0, 0);
        }
        return 0;
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

unsafe fn fit(parent: RawWindow, child: RawWindow) {
    let mut rect: RECT = std::mem::zeroed();
    if GetClientRect(parent, &mut rect) != 0 && rect.right > 0 && rect.bottom > 0 {
        MoveWindow(child, 0, 0, rect.right, rect.bottom, 1);
    }
}

unsafe extern "system" fn events(
    hwnd: RawWindow,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let child = data as RawWindow;
    match message {
        // Tao rebuilds the host styles when showing or changing the window.
        // WM_STYLECHANGING supplies a writable STYLESTRUCT for this call.
        WM_STYLECHANGING if wparam as i32 == GWL_STYLE && lparam != 0 => {
            (*(lparam as *mut STYLESTRUCT)).styleNew |= WS_CLIPCHILDREN;
        }
        WM_SIZE if IsChild(hwnd, child) != 0 => fit(hwnd, child),
        WM_SETFOCUS if IsChild(hwnd, child) != 0 => {
            SetFocus(child);
        }
        WM_NCDESTROY => {
            RemoveWindowSubclass(hwnd, Some(events), id);
            let old = VIEWS.with(|views| views.borrow_mut().remove(&(hwnd as usize)));
            if let Some(view) = old {
                view.stop();
            }
        }
        _ => {}
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_engine::StorageChange;

    #[test]
    fn first_paint_matches_the_shared_appearance_cases_and_pending_changes() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../schema/fixtures/initial-appearance.json"
        ))
        .unwrap();
        for case in cases {
            let root = tempfile::tempdir().unwrap();
            if case["existing"] == false {
                assert!(crate::config::claim_first_start(root.path()));
            }
            let dir = root.path().join("ui");
            let writer = FileStorage::open(&dir);
            let set = |value: &str| {
                writer
                    .write(StorageChange::Set("tacit.appearance".into(), value.into()))
                    .unwrap();
            };
            if let Some(value) = case["saved"].as_str() {
                set(value);
            }
            let reader = FileStorage::open(&dir);
            let first = || initial_themes(&*reader, Some(root.path()));
            let expected = match case["expected"].as_str().unwrap() {
                "light" => (Appearance::Light, Some(tauri::Theme::Light)),
                "dark" => (Appearance::Dark, Some(tauri::Theme::Dark)),
                "system" => (Appearance::System, None),
                _ => panic!("unrecognized fixture"),
            };
            assert_eq!(first(), expected, "{case}");
            for value in ["system", "unrecognized"] {
                set(value);
                assert_eq!(first(), (Appearance::System, None));
            }
        }
    }
}
