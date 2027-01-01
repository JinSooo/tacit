//! Exercised only by the explicit interactive Windows test. Use the actual
//! bundled UI, window builders and event channel without constructing AppState.
use crate::{
    panel,
    window::{self, WindowTarget},
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, Window};
use windows_sys::Win32::{
    Foundation::{POINT, RECT},
    Graphics::Gdi::{ClientToScreen, CreateRectRgn, DeleteObject, GetWindowRgn, PtInRegion},
    UI::{
        HiDpi::GetDpiForWindow,
        WindowsAndMessaging::{
            GetClientRect, GetWindow, IsChild, IsWindowVisible, SendMessageW, GW_CHILD, HTCLOSE,
            HTMAXBUTTON, HTMINBUTTON, WM_NCHITTEST,
        },
    },
};

pub(super) struct Fixture {
    pub(super) root: PathBuf,
    data: Value,
    sizes: AtomicUsize,
}

pub(super) fn reply(window: &Window, name: &str, args: &Value) -> Option<Result<Value, String>> {
    let state = window.try_state::<Fixture>()?;
    let result = match name {
        // These invoke real window operations. No service or collector exists in this app.
        "set_reader_title"
        | "take_window_target"
        | "set_theme"
        | "close_reader_window"
        | "drag_reader"
        | "maximize_reader"
        | "panel_dismiss"
        | "withdrawn" => return None,
        "panel_fit" => {
            state.sizes.fetch_add(1, Ordering::Relaxed);
            return None;
        }
        "hub_request" => state
            .data
            .get(args["path"].as_str().unwrap_or_default())
            .cloned()
            .unwrap_or_else(|| json!({"status":404,"body":{}})),
        _ => state.data[name].clone(),
    };
    Some(Ok(result))
}

fn until(what: &str, mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(
            start.elapsed() < Duration::from_secs(12),
            "timed out: {what}"
        );
        thread::sleep(Duration::from_millis(40));
    }
    eprintln!("verified {what}");
}

fn mounted(window: &Window) -> bool {
    let Ok(handle) = window.hwnd() else {
        return false;
    };
    // SAFETY: read the live client rectangles only. Invalid windows return false.
    unsafe {
        let parent = handle.0;
        let child = GetWindow(parent, GW_CHILD);
        let mut outer: RECT = std::mem::zeroed();
        let mut inner: RECT = std::mem::zeroed();
        !child.is_null()
            && IsWindowVisible(child) != 0
            && GetClientRect(parent, &mut outer) != 0
            && GetClientRect(child, &mut inner) != 0
            && inner.right > 0
            && inner.bottom > 0
            && outer.right == inner.right
            && outer.bottom == inner.bottom
    }
}

// A full-size child HWND must leave the native caption reachable. Hit-test
// our own window without moving the pointer or actually pressing any button.
fn caption_reachable(window: &Window) -> bool {
    let Ok(handle) = window.hwnd() else {
        return false;
    };
    // SAFETY: query only the fixture HWND and its child. The temporary region
    // belongs to this function. WM_NCHITTEST takes packed screen coordinates.
    unsafe {
        let parent = handle.0;
        let child = GetWindow(parent, GW_CHILD);
        let mut rect: RECT = std::mem::zeroed();
        if child.is_null() || GetClientRect(parent, &mut rect) == 0 {
            return false;
        }
        let rgn = CreateRectRgn(0, 0, 0, 0);
        if rgn.is_null() {
            return false;
        }
        let dpi = GetDpiForWindow(parent).max(96) as i32;
        let dip = |v: i32| (v * dpi + 48) / 96;
        let reachable = GetWindowRgn(child, rgn) != 0
            && PtInRegion(rgn, rect.right / 2, dip(22)) != 0
            && [HTCLOSE, HTMAXBUTTON, HTMINBUTTON]
                .iter()
                .enumerate()
                .all(|(i, button)| {
                    let mut pt = POINT {
                        x: rect.right - dip(23 + i as i32 * 46),
                        y: dip(22),
                    };
                    if PtInRegion(rgn, pt.x, pt.y) != 0 || ClientToScreen(parent, &mut pt) == 0 {
                        return false;
                    }
                    let coord = ((pt.y as u16 as u32) << 16) | pt.x as u16 as u32;
                    SendMessageW(parent, WM_NCHITTEST, 0, coord as isize) == *button as isize
                });
        DeleteObject(rgn);
        reachable
    }
}

// A native navigation event can update the title while the child is still
// displaying the first frame. Check the rendered brand and active sidebar
// glyph, using logical coordinates and a color range for both themes.
// PrintWindow reads only this fixture's own child. No desktop capture or files.
enum Scene {
    Timeline,
    General,
    LightGeneral,
    Tray,
}

fn painted(window: &Window, target: Scene) -> bool {
    let Ok(parent) = window.hwnd() else {
        return false;
    };
    // SAFETY: the driver owns the test window through this step. Only query
    // the child of its live handle and use its DPI to scale the sample.
    let (child, dpi) = unsafe {
        let child = GetWindow(parent.0, GW_CHILD);
        if child.is_null() || IsChild(parent.0, child) == 0 {
            return false;
        }
        (child, GetDpiForWindow(child))
    };
    // Only the stroke check needs native pixels. Keep other samples small.
    let max_side = if matches!(target, Scene::LightGeneral) {
        0
    } else {
        1600
    };
    let Some(frame) = crate::screen_text::ocr::capture_window(child as isize, max_side) else {
        return false;
    };
    let scale = dpi as f64 / 96.0 * frame.width as f64 / frame.src_width as f64;
    let px = |dip: f64| (dip * scale).round() as usize;
    let accented = |top: f64, bottom: f64| {
        frame
            .bgra
            .chunks_exact(frame.width as usize * 4)
            .take(px(bottom))
            .skip(px(top))
            .flat_map(|row| row.chunks_exact(4).take(px(50.0)))
            .filter(|p| p[2].saturating_sub(p[1].max(p[0])) > 40)
            .take(6)
            .count()
            == 6
    };
    // Hit testing alone passes even if the host draws nothing. Look for
    // contrasting ink near the center of each button, relative to its own
    // background (the pointer may be over one). Require at least a short
    // horizontal stroke at the monitor's scale, without matching exact pixels.
    let caption_visible = || {
        let width = frame.width as usize;
        let pixel = |x: usize, y: usize| frame.bgra[(y * width + x) * 4 + 1];
        if width < px(320.) || (frame.height as usize) < px(44.) {
            return false;
        }
        // Read inwards from the right edge: two diagonals, a box, a line.
        [14., 22., 8.].into_iter().enumerate().all(|(i, length)| {
            let center = width - px(23. + 46. * i as f64);
            let bg = pixel(center, px(5.));
            let ink = (px(13.)..px(31.))
                .flat_map(|y| (center - px(9.)..center + px(9.)).map(move |x| pixel(x, y)))
                .filter(|g| g.abs_diff(bg) > 90)
                .count();
            ink >= px(length) * px(1.)
        })
    };
    // The tray's recording wave and reader's brand share the top-left
    // corner. The timeline is the first nav item, General follows Back.
    accented(0., 44.)
        && match target {
            Scene::Timeline => accented(55., 91.),
            Scene::General => accented(102., 138.),
            Scene::LightGeneral => {
                // The body of the toolbar must have switched, including when
                // the OS is dark and the app overrides it.
                accented(102., 138.)
                    && caption_visible()
                    && frame.bgra[(px(4.) * frame.width as usize + px(300.)) * 4 + 1] > 200
            }
            Scene::Tray => true,
        }
}

fn exercise(app: &AppHandle) {
    let reader = || app.get_window(window::WINDOW_LABEL);
    window::open_or_focus_window(app);
    until("reader mounted and JS title reached Win32", || {
        reader().is_some_and(|w| mounted(&w) && w.title().is_ok_and(|name| name.contains("时间线")))
    });
    assert!(app.webviews().is_empty());
    assert!(crate::segment_cut::viewer_visible(app));
    let w = reader().unwrap();
    until("reader exposed all three Windows caption buttons", || {
        caption_reachable(&w)
    });
    let old = w.inner_size().unwrap();
    let next = if old.width == 1150 { 1170 } else { 1150 };
    w.set_size(tauri::LogicalSize::new(next as f64, 716.))
        .unwrap();
    until("native view followed a resize", || {
        w.inner_size().unwrap() != old && mounted(&w)
    });
    until(
        "caption hit targets followed the resized native view",
        || caption_reachable(&w),
    );
    until("timeline icon and brand painted after resize", || {
        painted(&w, Scene::Timeline)
    });
    window::open_window_target(app, Some(WindowTarget::Settings));
    until("tray event navigated to settings", || {
        w.title().is_ok_and(|name| name.contains("通用"))
    });
    until("selected sidebar icon changed to settings", || {
        painted(&w, Scene::General)
    });
    let mut light = app.state::<Fixture>().data["get_status"].clone();
    light["newAppearanceDefault"] = json!(true);
    w.emit("status-changed", light).unwrap();
    until(
        "light reader painted all three Windows caption glyphs",
        || painted(&w, Scene::LightGeneral),
    );
    window::open_window_target(app, Some(WindowTarget::Timeline));
    until("tray event returned to timeline", || {
        w.title().is_ok_and(|name| name.contains("时间线"))
    });

    until("selected sidebar icon returned to timeline", || {
        painted(&w, Scene::Timeline)
    });

    for round in 0..2 {
        let count = app.state::<Fixture>().sizes.load(Ordering::Relaxed);
        panel::toggle(
            app,
            tauri::Rect {
                position: tauri::PhysicalPosition::new(400, 480).into(),
                size: tauri::PhysicalSize::new(24, 24).into(),
            },
        );
        until("tray NSH reported its size and appeared", || {
            app.state::<Fixture>().sizes.load(Ordering::Relaxed) > count
                && app.get_window(panel::LABEL).is_some_and(|p| mounted(&p))
        });
        until("tray painted the recording indicator", || {
            app.get_window(panel::LABEL)
                .is_some_and(|p| painted(&p, Scene::Tray))
        });
        // No clicks. Check for a spurious dismissal on transfer of focus to the child.
        thread::sleep(Duration::from_millis(600));
        assert!(
            app.get_window(panel::LABEL).is_some_and(|p| mounted(&p)),
            "panel lost focus in round {round}"
        );
        assert!(app.webview_windows().is_empty());
        if round == 0 {
            assert!(tauri::async_runtime::block_on(
                crate::segment_cut::withdraw_viewer_windows(app)
            ));
            assert!(
                reader().is_some_and(|r| mounted(&r))
                    && app.get_window(panel::LABEL).is_some_and(|p| mounted(&p))
            );
            eprintln!("verified both live native views confirmed withdrawal of synthetic records");
        }
        panel::dismiss(app);
        until("tray panel destroyed", || {
            app.get_window(panel::LABEL).is_none()
        });
    }
    w.close().unwrap();
    until("reader closed", || reader().is_none());
    window::open_window_target(app, Some(WindowTarget::Settings));
    until("reopened reader took queued target", || {
        reader().is_some_and(|r| mounted(&r) && r.title().is_ok_and(|s| s.contains("通用")))
    });
    until("reopened reader painted settings", || {
        reader().is_some_and(|w| painted(&w, Scene::General))
    });
    reader().unwrap().close().unwrap();
    until("all windows released", || app.windows().is_empty());
    assert!(!crate::segment_cut::viewer_visible(app));
    assert!(app.webviews().is_empty());
}

#[test]
#[ignore = "requires an interactive Windows desktop and a built NSH bundle"]
fn native_windows_with_synthetic_data() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = Command::new(std::env::var_os("TACIT_TEST_BUN").unwrap_or_else(|| "bun".into()))
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .arg("tests/native-fixture.ts")
        .output()
        .unwrap();
    assert!(
        fixture.status.success(),
        "failed to build the synthetic fixture"
    );
    let sample = Fixture {
        root: temp.path().to_owned(),
        data: serde_json::from_slice(&fixture.stdout).unwrap(),
        sizes: AtomicUsize::new(0),
    };
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "top.jinso.tacit.test.nsh".to_owned();
    let app = tauri::Builder::default()
        .any_thread()
        .manage(sample)
        .build(context)
        .unwrap();
    let handle = app.handle().clone();
    let driver = thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| exercise(&handle)));
        if result.is_err() {
            // Let WM_NCDESTROY release each engine while the UI loop can
            // still dispatch its shutdown messages, even on a failed check.
            for window in handle.windows().into_values() {
                let _ = window.destroy();
            }
            let start = Instant::now();
            while !handle.windows().is_empty() && start.elapsed() < Duration::from_secs(3) {
                thread::sleep(Duration::from_millis(20));
            }
        }
        handle.exit(if result.is_ok() { 0 } else { 1 });
        result
    });
    let code = app.run_return(|_, event| {
        if let tauri::RunEvent::ExitRequested {
            api, code: None, ..
        } = event
        {
            api.prevent_exit();
        }
    });
    driver.join().unwrap().unwrap();
    assert_eq!(code, 0);
}
