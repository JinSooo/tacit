#[tauri::command]
pub(crate) fn panel_audio_level(window: tauri::WebviewWindow, state: tauri::State<'_, std::sync::Arc<crate::AppState>>) -> f64 {
    if window.label() == LABEL && window.is_visible().unwrap_or(false) {
        return state.audio.shared.live_level();
    }
    0.0
}

pub(crate) const LABEL: &str = "tray-panel";
#[cfg(any(windows, test))]
const WIDTH: f64 = 360.0;

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy)]
struct Anchor {
    icon: Rect,
    monitor: Rect,
    work: Rect,
    scale: f64,
}

#[cfg(any(windows, test))]
impl Anchor {
    fn place(self, height: f64, frame: (i32, i32)) -> Rect {
        let Self {
            icon,
            monitor,
            work,
            scale,
        } = self;
        let gap = (6.0 * scale).round() as i32;
        // WebView2 reports CSS pixels. The native frame is already in physical pixels.
        let width = ((WIDTH * scale).round() as i32 + frame.0).clamp(1, work.right - work.left);
        let height = ((height * scale).ceil() as i32).saturating_add(frame.1).clamp(1, work.bottom - work.top);
        let x = (icon.left + icon.right) / 2;
        let y = (icon.top + icon.bottom) / 2;
        // An overflow icon can be inside the work area. The inset still identifies its taskbar edge.
        let edges = [
            (
                work.left - monitor.left,
                x - monitor.left,
                (icon.right + gap, icon.bottom - height),
            ),
            (
                work.top - monitor.top,
                y - monitor.top,
                (icon.right - width, icon.bottom + gap),
            ),
            (
                monitor.right - work.right,
                monitor.right - x,
                (icon.left - gap - width, icon.bottom - height),
            ),
            (
                monitor.bottom - work.bottom,
                monitor.bottom - y,
                (icon.right - width, icon.top - gap - height),
            ),
        ];
        let (_, _, (left, top)) = edges
            .into_iter()
            .min_by_key(|(inset, distance, _)| (*inset == 0, *distance))
            .unwrap();
        let left = left.clamp(work.left, work.right - width);
        let top = top.clamp(work.top, work.bottom - height);
        Rect {
            left,
            top,
            right: left + width,
            bottom: top + height,
        }
    }
}

#[cfg(any(windows, test))]
#[derive(Default, Debug, PartialEq, Eq)]
enum Phase {
    #[default]
    Closed,
    Creating,
    Cancelled,
    WaitingForPage,
    Showing,
    Destroying,
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq, Eq)]
enum Action {
    None,
    Create,
    Destroy,
}

#[cfg(any(windows, test))]
impl Phase {
    fn click(&mut self) -> Action {
        if *self == Self::Closed {
            *self = Self::Creating;
            Action::Create
        } else {
            self.dismiss()
        }
    }

    fn dismiss(&mut self) -> Action {
        match self {
            Self::Creating => {
                *self = Self::Cancelled;
                Action::None
            }
            Self::WaitingForPage | Self::Showing => {
                *self = Self::Destroying;
                Action::Destroy
            }
            _ => Action::None,
        }
    }

    fn built(&mut self) -> Action {
        if *self == Self::Cancelled {
            *self = Self::Destroying;
            Action::Destroy
        } else {
            *self = Self::WaitingForPage;
            Action::None
        }
    }

    fn fit(&mut self) -> Option<bool> {
        match self {
            Self::WaitingForPage => {
                *self = Self::Showing;
                Some(true)
            }
            Self::Showing => Some(false),
            _ => None,
        }
    }
}

use crate::window::{open_window_target, WindowTarget};
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[derive(Default)]
struct ReadCache {
    route: Option<String>,
    epoch: u64,
    data: Option<Value>,
}

impl ReadCache {
    fn clear(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.data = None;
    }

    fn align(&mut self, route: String) {
        if self.route.as_ref() != Some(&route) {
            self.clear();
            self.route = Some(route);
        }
    }

    fn store(&mut self, route: &str, epoch: u64, data: Value) -> bool {
        if self.route.as_deref() != Some(route) || self.epoch != epoch {
            return false;
        }
        self.data = Some(data);
        true
    }
}

static READS: std::sync::LazyLock<Mutex<ReadCache>> = std::sync::LazyLock::new(|| Mutex::new(ReadCache::default()));

fn route_key(remote: &crate::device::switch::RemoteBackendSnapshot) -> String {
    let direct_admin = remote.role.as_deref() == Some("admin")
        && matches!(remote.channel, Some(crate::device::session::SessionChannel::Direct { .. }));
    format!("{}:{}:{}:{direct_admin}", remote.generation, remote.projection_generation, remote.mode)
}

pub(crate) fn align_cache(snapshot: &crate::StatusSnapshot) {
    let mut cache = READS.lock().unwrap();
    cache.align(route_key(&snapshot.remote));
    if !matches!(snapshot.hub, crate::hub_supervisor::HubState::Running) || snapshot.remote.switching || snapshot.remote.frozen || snapshot.remote.binding_error.is_some() {
        cache.clear();
    }
}

pub(crate) fn clear_cached_reads() {
    READS.lock().unwrap().clear();
}

pub(crate) fn invalidate(app: &AppHandle) {
    clear_cached_reads();
    if let Some(panel) = app.get_webview_window(LABEL) {
        let _ = panel.emit("panel-cache-invalidated", ());
    }
}

fn session_inactive(state: &crate::AppState) -> bool {
    #[cfg(windows)]
    if crate::window::SESSION_LOCKED.load(Ordering::SeqCst) {
        return true;
    }
    state.capture_shared.session_inactive.load(Ordering::SeqCst)
}

#[tauri::command]
pub(crate) async fn panel_cached_reads(window: WebviewWindow, state: tauri::State<'_, Arc<crate::AppState>>, route: String) -> Result<Value, String> {
    let remote = state.remote.snapshot().await;
    let mut cache = READS.lock().unwrap();
    if window.label() != LABEL || session_inactive(&state)
        || remote.switching || remote.frozen || remote.binding_error.is_some() || route_key(&remote) != route
    {
        return Ok(Value::Null);
    }
    cache.align(route);
    Ok(json!({ "epoch": cache.epoch, "data": cache.data }))
}

#[tauri::command]
pub(crate) fn panel_store_reads(window: WebviewWindow, state: tauri::State<'_, Arc<crate::AppState>>, route: String, epoch: u64, data: Value) -> bool {
    window.label() == LABEL && !session_inactive(&state)
        && READS.lock().unwrap().store(&route, epoch, data)
}

#[tauri::command]
pub(crate) fn panel_invalidate_reads(app: AppHandle, window: WebviewWindow) {
    if window.label() == crate::window::WINDOW_LABEL {
        invalidate(&app);
    }
}

/// Both windows are built anew each time they open, so what they showed last is kept here.
#[tauri::command]
pub(crate) fn reads_shown(window: WebviewWindow, day: String, scope: String, count: u32) -> Option<u32> {
    static SHOWN: std::sync::Mutex<std::collections::BTreeMap<String, ((String, String), u32)>> =
        std::sync::Mutex::new(std::collections::BTreeMap::new());
    let key = (day, scope);
    let last = SHOWN.lock().unwrap().insert(window.label().into(), (key.clone(), count));
    last.filter(|(previous, _)| *previous == key).map(|(_, count)| count)
}

#[tauri::command]
pub(crate) fn panel_fit(window: WebviewWindow, height: f64) -> Result<(), String> {
    if window.label() != LABEL || !height.is_finite() || height <= 0.0 {
        return Err("Invalid panel size".into());
    }
    #[cfg(windows)]
    platform::resize(window, height)?;
    Ok(())
}

#[tauri::command]
pub(crate) fn panel_dismiss(window: WebviewWindow) {
    #[cfg(windows)]
    if window.label() == LABEL {
        platform::close_from_keyboard(&window);
    }
    let _ = window;
}

#[tauri::command]
pub(crate) fn panel_open_target(app: AppHandle, window: WebviewWindow, target: WindowTarget) {
    if window.label() == LABEL {
        #[cfg(windows)]
        platform::dismiss(&app);
        open_window_target(&app, Some(target));
    }
}

#[cfg(windows)]
pub(crate) use platform::{dismiss, register, toggle};

#[cfg(windows)]
mod platform {
    use super::{Action, Anchor, Phase, Rect, LABEL};
    use std::{mem::size_of, sync::Mutex, time::Duration};
    use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND},
            Gdi::{GetMonitorInfoW, MonitorFromRect, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        },
        System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD},
        UI::{
            HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI},
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RETURN, VK_SPACE},
            Shell::{
                DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass, Shell_NotifyIconW,
                NIM_SETFOCUS, NOTIFYICONDATAW,
            },
            WindowsAndMessaging::{
                GetClientRect, GetCursorPos, GetForegroundWindow, GetWindowLongPtrW, GetWindowRect, PostMessageW,
                SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SPI_SETWORKAREA,
                SWP_NOACTIVATE, SWP_NOZORDER, WM_CONTEXTMENU, WM_DISPLAYCHANGE, WM_LBUTTONUP,
                WM_NCDESTROY, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SETTINGCHANGE, WM_WTSSESSION_CHANGE,
                WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
            },
        },
    };

    #[derive(Default)]
    struct Panel {
        phase: Phase,
        generation: u64,
        anchor: Option<Anchor>,
        foreground: usize,
        icon_window: usize,
        icon_id: Option<u32>,
        keyboard_gesture: bool,
        early_height: Option<f64>,
    }

    // Tray and Tauri events arrive on the UI thread. Building a WebView runs separately.
    static PANEL: Mutex<Panel> = Mutex::new(Panel {
        phase: Phase::Closed,
        generation: 0,
        anchor: None,
        foreground: 0,
        icon_window: 0,
        icon_id: None,
        keyboard_gesture: false,
        early_height: None,
    });

    fn anchor(rect: tauri::Rect) -> Option<Anchor> {
        let position = rect.position.to_physical::<i32>(1.0);
        let size = rect.size.to_physical::<i32>(1.0);
        let (left, top) = (position.x, position.y);
        let (right, bottom) = (left + size.width, top + size.height);
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..unsafe { std::mem::zeroed() }
        };
        let (mut dpi_x, mut dpi_y) = (96, 96);
        unsafe {
            let monitor = MonitorFromRect(
                &RECT {
                    left,
                    top,
                    right,
                    bottom,
                },
                MONITOR_DEFAULTTONEAREST,
            );
            if GetMonitorInfoW(monitor, &mut info) == 0 {
                return None;
            }
            let _ = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y);
        }
        let convert = |r: RECT| Rect {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        };
        Some(Anchor {
            icon: Rect {
                left,
                top,
                right,
                bottom,
            },
            monitor: convert(info.rcMonitor),
            work: convert(info.rcWork),
            scale: (dpi_x.max(1) as f64 / 96.0),
        })
    }

    fn transparency_enabled() -> bool {
        let wide = |name: &str| name.encode_utf16().chain([0]).collect::<Vec<_>>();
        let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
        let value = wide("EnableTransparency");
        let mut enabled: u32 = 1;
        let mut length = size_of::<u32>() as u32;
        unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                (&mut enabled as *mut u32).cast(),
                &mut length,
            );
        }
        enabled != 0
    }

    pub(crate) fn toggle(app: &AppHandle, rect: tauri::Rect) {
        let action = PANEL.lock().unwrap().phase.click();
        match action {
            Action::None => {}
            Action::Destroy => destroy(app),
            Action::Create => {
                let Some(anchor) = anchor(rect) else {
                    PANEL.lock().unwrap().phase = Phase::Closed;
                    return;
                };
                {
                    let mut state = PANEL.lock().unwrap();
                    state.generation += 1;
                    state.anchor = Some(anchor);
                    state.early_height = None;
                    state.foreground = unsafe { GetForegroundWindow() } as usize;
                }
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let builder = WebviewWindowBuilder::new(
                        &app,
                        LABEL,
                        WebviewUrl::App("index.html?panel".into()),
                    )
                    .title("Tacit")
                    .decorations(false)
                    .skip_taskbar(true)
                    .resizable(false)
                    .always_on_top(true)
                    .visible(false)
                    .focused(false)
                    .transparent(true);
                    let builder = if transparency_enabled() {
                        builder.initialization_script("document.addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.panelBackdrop = 'mica'; });")
                        .effects(tauri::window::EffectsBuilder::new().effect(tauri::window::Effect::Mica).build())
                    } else {
                        builder
                    };
                    match builder.build() {
                        Ok(window) => {
                            let h = app.clone();
                            window.on_window_event(move |event| match event {
                                WindowEvent::Destroyed => {
                                    let mut state = PANEL.lock().unwrap();
                                    state.phase = Phase::Closed;
                                    state.anchor = None;
                                }
                                WindowEvent::Focused(false) => lost_focus(&h),
                                _ => {}
                            });
                            let h = app.clone();
                            let _ = app.run_on_main_thread(move || {
                                let (next, early_height) = {
                                    let mut state = PANEL.lock().unwrap();
                                    (state.phase.built(), state.early_height.take())
                                };
                                if next == Action::Destroy {
                                    destroy(&h);
                                    return;
                                }
                                if let Ok(hwnd) = window.hwnd() {
                                    let preference = DWMWCP_ROUND;
                                    unsafe {
                                        let hwnd = hwnd.0.cast();
                                        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                                        SetWindowLongPtrW(
                                            hwnd,
                                            GWL_EXSTYLE,
                                            (style & !(WS_EX_APPWINDOW as isize))
                                                | WS_EX_TOOLWINDOW as isize,
                                        );
                                        DwmSetWindowAttribute(
                                            hwnd,
                                            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                                            (&preference as *const i32).cast(),
                                            size_of::<i32>() as u32,
                                        );
                                    }
                                }
                                if let Some(height) = early_height {
                                    fit(&window, height);
                                } else {
                                    let _ = place(&window, anchor, 146.0);
                                }
                            });
                        }
                        Err(error) => {
                            PANEL.lock().unwrap().phase = Phase::Closed;
                            eprintln!("Could not open the Tacit tray panel: {error}");
                        }
                    }
                });
            }
        }
    }

    // Even without decorations Windows can reserve a border. Its size changes with DPI.
    fn frame_size(hwnd: HWND) -> Result<(i32, i32), String> {
        let mut outer: RECT = unsafe { std::mem::zeroed() };
        let mut client: RECT = unsafe { std::mem::zeroed() };
        if unsafe { GetWindowRect(hwnd, &mut outer) == 0 || GetClientRect(hwnd, &mut client) == 0 } {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok((
            (outer.right - outer.left - (client.right - client.left)).max(0),
            (outer.bottom - outer.top - (client.bottom - client.top)).max(0),
        ))
    }

    fn place(window: &WebviewWindow, anchor: Anchor, height: f64) -> Result<(), String> {
        let hwnd = window.hwnd().map_err(|err| err.to_string())?.0.cast();
        let frame = frame_size(hwnd)?;
        position(hwnd, anchor.place(height, frame))?;
        // Moving the newly created window to the taskbar monitor can change its frame.
        let moved = frame_size(hwnd)?;
        if moved != frame {
            position(hwnd, anchor.place(height, moved))?;
        }
        Ok(())
    }

    fn position(hwnd: HWND, rect: Rect) -> Result<(), String> {
        let sized = unsafe {
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                rect.left,
                rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
                SWP_NOACTIVATE | SWP_NOZORDER,
            )
        };
        if sized == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }

    pub(super) fn resize(window: WebviewWindow, height: f64) -> Result<(), String> {
        let app = window.app_handle().clone();
        app.run_on_main_thread(move || fit(&window, height))
            .map_err(|err| err.to_string())
    }

    fn fit(window: &WebviewWindow, height: f64) {
        let (anchor, show) = {
            let mut state = PANEL.lock().unwrap();
            if state.phase == Phase::Creating {
                state.early_height = Some(height);
            }
            (state.anchor, state.phase.fit())
        };
        if let (Some(anchor), Some(show)) = (anchor, show) {
            if place(window, anchor, height).is_err() {
                dismiss(window.app_handle());
            } else if show {
                let _ = window.show();
                let _ = window.set_focus();
                let _ = window
                    .eval("document.querySelector('.tray-panel')?.focus({preventScroll:true})");
            }
        }
    }

    fn lost_focus(app: &AppHandle) {
        let (anchor, generation) = {
            let state = PANEL.lock().unwrap();
            if state.phase != Phase::Showing {
                return;
            }
            (state.anchor, state.generation)
        };
        let mut cursor = POINT { x: 0, y: 0 };
        let at_icon = unsafe { GetCursorPos(&mut cursor) != 0 }
            && anchor.is_some_and(|Anchor { icon, .. }| {
                (icon.left..icon.right).contains(&cursor.x)
                    && (icon.top..icon.bottom).contains(&cursor.y)
            });
        if !at_icon {
            dismiss(app);
            return;
        }
        // The shell can take focus before delivering the mouse-up that toggles the panel.
        // Give that notification priority, including after a long press or a drag off the icon.
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let still_open = move || {
                let state = PANEL.lock().unwrap();
                state.generation == generation && state.phase == Phase::Showing
            };
            while unsafe { GetAsyncKeyState(VK_LBUTTON as i32) } < 0 {
                if !still_open() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            tokio::time::sleep(Duration::from_millis(90)).await;
            let _ = app.clone().run_on_main_thread(move || {
                if still_open()
                    && app
                        .get_webview_window(LABEL)
                        .is_some_and(|window| !window.is_focused().unwrap_or(false))
                {
                    dismiss(&app);
                }
            });
        });
    }

    fn destroy(app: &AppHandle) {
        if let Some(window) = app.get_webview_window(LABEL) {
            if let Err(error) = window.destroy() {
                PANEL.lock().unwrap().phase = Phase::Showing;
                eprintln!("Could not destroy the Tacit tray panel: {error}");
            }
        }
    }

    pub(crate) fn dismiss(app: &AppHandle) {
        let action = PANEL.lock().unwrap().phase.dismiss();
        if action == Action::Destroy {
            destroy(app);
        }
    }

    pub(super) fn close_from_keyboard(window: &WebviewWindow) {
        let (foreground, hwnd, id) = {
            let state = PANEL.lock().unwrap();
            (state.foreground, state.icon_window as HWND, state.icon_id)
        };
        dismiss(window.app_handle());
        unsafe {
            if let Some(id) = id {
                let mut icon = NOTIFYICONDATAW {
                    cbSize: size_of::<NOTIFYICONDATAW>() as u32,
                    hWnd: hwnd,
                    uID: id,
                    ..std::mem::zeroed()
                };
                if Shell_NotifyIconW(NIM_SETFOCUS, &mut icon) != 0 {
                    return;
                }
            }
            if foreground != 0 {
                SetForegroundWindow(foreground as HWND);
            }
        }
    }

    const TRAY_CALLBACK: u32 = 6002; // tray-icon's Win32 Shell_NotifyIcon callback.
    const WTS_SESSION_LOCK: usize = 7;
    const WTS_SESSION_UNLOCK: usize = 8;
    const NIN_SELECT: u32 = 0x400;
    const NIN_KEYSELECT: u32 = 0x401;

    pub(crate) fn register(app: &AppHandle, tray: &tauri::tray::TrayIcon) -> tauri::Result<()> {
        let app = app.clone();
        tray.with_inner_tray_icon(move |inner| unsafe {
            use windows::Win32::{
                Foundation::HWND as WtsHwnd,
                System::RemoteDesktop::{WTSRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION},
            };
            let hwnd = inner.window_handle().cast();
            let app = Box::into_raw(Box::new(app));
            if SetWindowSubclass(hwnd, Some(notification), 1, app as usize) == 0 {
                drop(Box::from_raw(app));
                eprintln!("Could not observe Tacit tray notifications");
                return;
            }
            PANEL.lock().unwrap().icon_window = hwnd as usize;
            if WTSRegisterSessionNotification(WtsHwnd(hwnd.cast()), NOTIFY_FOR_THIS_SESSION)
                .is_err()
            {
                eprintln!("Could not observe Windows session locking");
            }
        })
    }

    unsafe extern "system" fn notification(
        hwnd: HWND,
        msg: u32,
        w: WPARAM,
        l: LPARAM,
        subclass: usize,
        data: usize,
    ) -> LRESULT {
        let app = &*(data as *const AppHandle);
        if msg == WM_WTSSESSION_CHANGE && matches!(w, WTS_SESSION_LOCK | WTS_SESSION_UNLOCK) {
            crate::window::reader_session_locked(app, w == WTS_SESSION_LOCK);
        }
        if msg == WM_WTSSESSION_CHANGE && w == WTS_SESSION_LOCK {
            super::invalidate(app);
            if let Some(state) = app.try_state::<std::sync::Arc<crate::AppState>>() {
                let state = state.inner().clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(cache) = state.remote.projection().await {
                        cache.clear_memory().await;
                    }
                });
            }
        }
        if msg == WM_DISPLAYCHANGE
            || (msg == WM_SETTINGCHANGE && w == SPI_SETWORKAREA as usize)
            || (msg == WM_WTSSESSION_CHANGE && w == WTS_SESSION_LOCK)
        {
            dismiss(app);
        } else if msg == TRAY_CALLBACK {
            let kind = l as u32;
            // Legacy Shell_NotifyIcon sends a right down/up pair for keyboard activation.
            // Remember the key on down, since it may already be released by the up callback.
            let key_activation = {
                let mut state = PANEL.lock().unwrap();
                state.icon_id = Some(w as u32);
                if kind == WM_RBUTTONDOWN {
                    state.keyboard_gesture = GetAsyncKeyState(VK_RETURN as i32) < 0
                        || GetAsyncKeyState(VK_SPACE as i32) < 0;
                }
                kind == WM_RBUTTONUP && std::mem::take(&mut state.keyboard_gesture)
            };
            if key_activation || kind == NIN_SELECT || kind == NIN_KEYSELECT {
                PostMessageW(hwnd, TRAY_CALLBACK, w, WM_LBUTTONUP as LPARAM);
                return 0;
            }
            if kind == WM_CONTEXTMENU {
                PostMessageW(hwnd, TRAY_CALLBACK, w, WM_RBUTTONUP as LPARAM);
                return 0;
            }
        } else if msg == WM_NCDESTROY {
            use windows::Win32::{
                Foundation::HWND as WtsHwnd,
                System::RemoteDesktop::WTSUnRegisterSessionNotification,
            };
            let _ = WTSUnRegisterSessionNotification(WtsHwnd(hwnd.cast()));
            RemoveWindowSubclass(hwnd, Some(notification), subclass);
            drop(Box::from_raw(data as *mut AppHandle));
        }
        DefSubclassProc(hwnd, msg, w, l)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closed_panel_reuses_reads_only_until_the_route_or_epoch_changes() {
        let mut cache = ReadCache::default();
        cache.align("1:0:local".into());
        let epoch = cache.epoch;
        let content = json!({ "recent": ["Drawing a map"] });
        assert!(cache.store("1:0:local", epoch, content.clone()));
        cache.align("1:0:local".into());
        assert_eq!(cache.data, Some(content.clone()));
        cache.clear();
        assert!(!cache.store("1:0:local", epoch, content.clone()));
        assert!(cache.data.is_none());
        assert!(cache.store("1:0:local", cache.epoch, content.clone()));
        cache.align("2:0:remote".into());
        assert!(cache.data.is_none());
        assert!(!cache.store("1:0:local", cache.epoch, content));
    }

    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> Rect {
        Rect {
            left,
            top,
            right,
            bottom,
        }
    }

    #[test]
    fn panel_stays_inside_the_tray_monitors_work_area_at_each_edge_and_scale() {
        for scale in [1.0, 1.5] {
            let gap = (6.0_f64 * scale).round() as i32;
            for (work, icon, expected) in [
                (
                    rect(0, 0, 1200, 760),
                    rect(1120, 770, 1140, 790),
                    (
                        1140 - (360.0 * scale) as i32,
                        760.min(770 - gap) - (240.0 * scale) as i32,
                    ),
                ),
                (
                    rect(0, 40, 1200, 800),
                    rect(1120, 10, 1140, 30),
                    (1140 - (360.0 * scale) as i32, 40.max(30 + gap)),
                ),
                (
                    rect(40, 0, 1200, 800),
                    rect(10, 610, 30, 630),
                    (40.max(30 + gap), 630 - (240.0 * scale) as i32),
                ),
                (
                    rect(0, 0, 1160, 800),
                    rect(1170, 610, 1190, 630),
                    (
                        1160.min(1170 - gap) - (360.0 * scale) as i32,
                        630 - (240.0 * scale) as i32,
                    ),
                ),
            ] {
                let panel = Anchor {
                    icon,
                    work,
                    scale,
                    monitor: rect(0, 0, 1200, 800),
                }
                .place(240.0, (0, 0));
                assert_eq!((panel.left, panel.top), expected);
                assert_eq!(panel.right - panel.left, (360.0 * scale) as i32);
                assert_eq!(panel.bottom - panel.top, (240.0 * scale) as i32);
            }
        }
    }

    #[test]
    fn overflow_on_a_mixed_dpi_monitor_and_oversize_content() {
        let anchor = Anchor {
            icon: rect(-300, 480, -280, 500),
            monitor: rect(-1600, -300, 0, 600),
            work: rect(-1600, -300, 0, 550),
            scale: 1.5,
        };
        assert_eq!(anchor.place(220.0, (0, 0)), rect(-820, 141, -280, 471));
        assert_eq!(anchor.place(1200.0, (0, 0)), rect(-820, -300, -280, 550));
    }

    #[test]
    fn tray_panel_leaves_room_for_the_webview_when_the_overview_appears() {
        let anchor = Anchor {
            icon: rect(4141, 2510, 4221, 2590),
            monitor: rect(0, 0, 5120, 2880),
            work: rect(0, 0, 5120, 2784),
            scale: 2.0,
        };
        // On Windows 11 at 200%, a 720 x 842 native window had only 694 x 827 client pixels.
        for height in [378.0, 421.0] {
            let outer = anchor.place(height, (26, 15));
            assert_eq!(outer.bottom - outer.top - 15, (height * 2.0) as i32);
            assert_eq!(outer.right - outer.left - 26, 720);
            assert_eq!((outer.right, outer.bottom), (4221, 2498));
        }
        let small = Anchor { work: rect(0, 0, 730, 850), ..anchor };
        assert_eq!(small.place(421.0, (26, 15)), small.work);
    }

    #[test]
    fn a_second_click_dismisses_and_creation_waits_for_destruction() {
        let mut phase = Phase::default();
        assert_eq!(phase.click(), Action::Create);
        assert_eq!(phase.built(), Action::None);
        assert_eq!(phase.fit(), Some(true));
        assert_eq!(phase.fit(), Some(false));
        assert_eq!(phase.click(), Action::Destroy);
        assert_eq!(phase.fit(), None);
        assert_eq!(phase.click(), Action::None);
    }

    #[test]
    fn a_second_click_during_creation_cancels_the_hidden_webview() {
        let mut phase = Phase::default();
        assert_eq!(phase.click(), Action::Create);
        assert_eq!(phase.click(), Action::None);
        assert_eq!(phase.built(), Action::Destroy);
        assert_eq!(phase.fit(), None);
    }
}
