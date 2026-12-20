use crate::config::WindowFrame;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

pub(crate) const WINDOW_LABEL: &str = "main";
#[cfg(windows)]
pub(crate) static SESSION_LOCKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ReaderVisibility {
    visible: bool,
    session_locked: bool,
}

impl ReaderVisibility {
    fn new(session_locked: bool, window_visible: bool, minimized: bool) -> Self {
        Self { visible: !session_locked && window_visible && !minimized, session_locked }
    }
}

fn emit_visibility(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    let locked = SESSION_LOCKED.load(std::sync::atomic::Ordering::SeqCst);
    #[cfg(not(windows))]
    let locked = false;
    let visibility = ReaderVisibility::new(locked, window.is_visible().unwrap_or(false), window.is_minimized().unwrap_or(true));
    let _ = window.emit("reader-visibility", visibility);
}

#[cfg(test)]
mod visibility_tests {
    use super::ReaderVisibility;

    #[test]
    fn lock_is_distinct_from_minimizing_the_reader() {
        let minimized = ReaderVisibility::new(false, true, true);
        let locked = ReaderVisibility::new(true, true, false);
        let restored = ReaderVisibility::new(false, true, false);
        assert_eq!(serde_json::to_value(minimized).unwrap(), serde_json::json!({ "visible": false, "sessionLocked": false }));
        assert_eq!(serde_json::to_value(locked).unwrap(), serde_json::json!({ "visible": false, "sessionLocked": true }));
        assert!(restored.visible);
    }
}

#[cfg(windows)]
pub(crate) fn reader_session_locked(app: &AppHandle, locked: bool) {
    SESSION_LOCKED.store(locked, std::sync::atomic::Ordering::SeqCst);
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        emit_visibility(&window);
    }
}

const DEFAULT_WIDTH: f64 = 1360.0;
const DEFAULT_HEIGHT: f64 = 880.0;
const MIN_WIDTH: f64 = 1080.0;
const MIN_HEIGHT: f64 = 640.0;

#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(tag = "page", rename_all = "camelCase")]
pub(crate) enum WindowTarget {
    Timeline,
    Pending,
    Settings,
    Backend,
    AgentReads,
    RecentDeletion { generation: u64 },
    Update,
    Record { id: String, date: String },
    Source { id: String },
}

// The first target can arrive before React subscribes. A live event tells an existing reader to take it.
static TARGET: std::sync::Mutex<Option<WindowTarget>> = std::sync::Mutex::new(None);

#[tauri::command]
pub(crate) fn take_window_target(window: tauri::WebviewWindow) -> Option<WindowTarget> {
    if window.label() == WINDOW_LABEL {
        TARGET.lock().unwrap().take()
    } else {
        None
    }
}

#[tauri::command]
pub(crate) fn close_reader_window(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == WINDOW_LABEL {
        window.close().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn set_reader_title(window: tauri::WebviewWindow, title: String) -> Result<(), String> {
    if window.label() == WINDOW_LABEL {
        window.set_title(&title).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn normal_frame(window: &tauri::WebviewWindow) -> Option<WindowFrame> {
    if window.is_maximized().ok()? || window.is_minimized().ok()? || window.is_fullscreen().ok()? {
        return None;
    }
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some(WindowFrame { x: position.x, y: position.y, width: size.width, height: size.height })
}

fn place_frame(window: &tauri::WebviewWindow, saved: Option<WindowFrame>) -> Option<()> {
    let monitor = saved.and_then(|frame| window.monitor_from_point(
        f64::from(frame.x) + f64::from(frame.width) / 2.0,
        f64::from(frame.y) + f64::from(frame.height) / 2.0,
    ).ok().flatten()).or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten())?;
    let area = monitor.work_area();
    let work_area = WindowFrame { x: area.position.x, y: area.position.y, width: area.size.width, height: area.size.height };
    let outer = window.outer_size().ok()?;
    let inner = window.inner_size().ok()?;
    // set_size takes the client rectangle, while monitor work areas include the window frame.
    let scale = monitor.scale_factor() / window.scale_factor().ok()?;
    let border_width = (f64::from(outer.width.saturating_sub(inner.width)) * scale).round() as u32;
    let border_height = (f64::from(outer.height.saturating_sub(inner.height)) * scale).round() as u32;
    let saved = saved.unwrap_or_else(|| default_frame(work_area, monitor.scale_factor(), border_width, border_height));
    let minimum = tauri::PhysicalSize::new(
        ((MIN_WIDTH * monitor.scale_factor()).round() as u32).min(area.size.width.saturating_sub(border_width)),
        ((MIN_HEIGHT * monitor.scale_factor()).round() as u32).min(area.size.height.saturating_sub(border_height)),
    );
    // If DPI changed since saving, the old rectangle may be smaller than today's minimum.
    let frame = WindowFrame {
        width: saved.width.max(minimum.width + border_width),
        height: saved.height.max(minimum.height + border_height),
        ..saved
    }.fit(work_area);
    window.set_position(tauri::PhysicalPosition::new(frame.x, frame.y)).ok()?;
    window.set_min_size(Some(minimum.to_logical::<f64>(monitor.scale_factor()))).ok()?;
    window.set_size(tauri::PhysicalSize::new(
        frame.width.saturating_sub(border_width), frame.height.saturating_sub(border_height),
    )).ok()
}

fn default_frame(area: WindowFrame, scale: f64, border_width: u32, border_height: u32) -> WindowFrame {
    let width = ((DEFAULT_WIDTH * scale).round() as u32 + border_width).min(area.width);
    let height = ((DEFAULT_HEIGHT * scale).round() as u32 + border_height).min(area.height);
    WindowFrame {
        x: area.x + ((area.width - width) / 2) as i32,
        y: area.y + ((area.height - height) / 2) as i32,
        width,
        height,
    }
}

pub(crate) fn open_or_focus_window(app: &AppHandle) {
    open_window_target(app, None);
}

pub(crate) fn open_window_target(app: &AppHandle, target: Option<WindowTarget>) {
    if target.is_some() {
        *TARGET.lock().unwrap() = target;
    }
    let app = app.clone();
    // WebView2 creation can deadlock on the synchronous tray or app event thread.
    tauri::async_runtime::spawn(async move {
        static OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _opening = OPENING.lock().await;
        if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            let _ = window.emit("window-target", ());
            emit_visibility(&window);
            if let Some(state) = app.try_state::<std::sync::Arc<crate::AppState>>() {
                state.remote.set_foreground(true).await;
            }
            return;
        }

        let builder =
            WebviewWindowBuilder::new(&app, WINDOW_LABEL, WebviewUrl::App("index.html".into()))
                .on_new_window(|url, _| {
                    // WebView2 consumes target="_blank"; Windows owns the default browser choice.
                    crate::shell::open_web_link(&url);
                    tauri::webview::NewWindowResponse::Deny
                })
                .title("Tacit")
                .inner_size(DEFAULT_WIDTH, DEFAULT_HEIGHT)
                .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
                .resizable(true)
                .center();
        #[cfg(windows)]
        let builder = builder.visible(false).transparent(true).effects(
            tauri::window::EffectsBuilder::new()
                .effect(tauri::window::Effect::Mica)
                .build(),
        );
        match builder.build() {
            Ok(window) => {
                let data_dir = app.try_state::<std::sync::Arc<crate::AppState>>().map(|state| state.paths.data_dir.clone());
                let _ = place_frame(&window, data_dir.as_deref().and_then(WindowFrame::load));
                #[cfg(windows)]
                {
                    let handle = window.clone();
                    if window
                        .with_webview(move |webview| {
                            let mut parent = Default::default();
                            if let Ok(hwnd) = handle.hwnd() {
                                if unsafe { webview.controller().ParentWindow(&mut parent) }.is_ok()
                                {
                                    caption::extend(hwnd.0.cast(), parent.0.cast());
                                }
                            }
                            let _ = handle.show();
                            let _ = handle.set_focus();
                        })
                        .is_err()
                    {
                        let _ = window.show();
                    }
                }
                if let Some(state) = app.try_state::<std::sync::Arc<crate::AppState>>() {
                    state.remote.set_foreground(true).await;
                }
                let handle = app.clone();
                let reader = window.clone();
                let last_frame = std::sync::Mutex::new(normal_frame(&window));
                window.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(_)) {
                        emit_visibility(&reader);
                    }
                    if matches!(event, tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)) {
                        if let Some(frame) = normal_frame(&reader) {
                            *last_frame.lock().unwrap() = Some(frame);
                        }
                    }
                    if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                        if let (Some(dir), Some(frame)) = (&data_dir, normal_frame(&reader).or(*last_frame.lock().unwrap())) {
                            if let Err(error) = frame.save(dir) {
                                eprintln!("Could not save the Tacit window frame: {error}");
                            }
                        }
                    }
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        let h = handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(state) = h.try_state::<std::sync::Arc<crate::AppState>>() {
                                state.remote.set_foreground(false).await;
                            }
                        });
                    }
                });
            }
            Err(error) => {
                eprintln!("Could not open the Tacit window: {error}");
            }
        }
    });
}

#[cfg(windows)]
#[path = "window_caption.rs"]
mod caption;

use crate::{
    config::CollectorSettings, plugins::PluginRunStatus, screen_text::logic::OcrLanguage,
    uploader::{SaveIssue, UploadStatus},
};
use serde::Serialize;

// These projections preserve the collector and plugin wire formats while giving
// the WebView the same camelCase fields at every level of get_status.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSettings {
    pub(crate) agent_sessions: bool,
    pub(crate) browser: bool,
    pub(crate) screen: bool,
    pub(crate) ocr: bool,
    pub(crate) audio: bool,
    pub(crate) wechat: bool,
    wechat_added: bool,
}

impl From<&CollectorSettings> for SourceSettings {
    fn from(settings: &CollectorSettings) -> Self {
        Self {
            agent_sessions: settings.agent_sessions,
            browser: settings.browser,
            screen: settings.screen,
            ocr: settings.ocr,
            audio: settings.audio,
            wechat: settings.wechat,
            wechat_added: settings.wechat_added,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRun {
    running: bool,
    last_run_at: Option<String>,
    accepted: Option<u64>,
    warnings: Vec<String>,
    elapsed_seconds: Option<u64>,
    error: Option<String>,
}

impl SourceRun {
    pub(crate) fn localize(&mut self, lang: crate::locale::Lang) {
        if let Some(error) = self.error.take() {
            self.error = Some(crate::locale::localize_known(&error, lang));
        }
    }
}

impl From<PluginRunStatus> for SourceRun {
    fn from(status: PluginRunStatus) -> Self {
        let (accepted, warnings) = status.summary.map_or((None, Vec::new()), |summary| {
            (
                Some(summary.accepted),
                summary
                    .warnings
                    .unwrap_or_default().into_iter().take(2)
                    .filter(|note| !note.is_empty() && note.chars().count() <= 80).collect(),
            )
        });
        Self {
            running: status.running,
            last_run_at: status.last_run_at,
            accepted,
            warnings,
            elapsed_seconds: status.elapsed_seconds,
            error: status.error,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenRun {
    last_run_at: Option<String>,
    accepted_total: u64,
    #[serde(skip)]
    pub(crate) last_screen_at: Option<String>,
    #[serde(skip)]
    pub(crate) last_ocr_at: Option<String>,
    /// Which language the screenshot recognizer reads (the settings page says how to add Chinese).
    ocr_language: OcrLanguage,
}

impl ScreenRun {
    pub(crate) fn new(status: UploadStatus, ocr_language: OcrLanguage) -> Self {
        Self {
            last_run_at: status.last_run_at,
            accepted_total: status.accepted_total,
            last_screen_at: status.last_screen_at,
            last_ocr_at: status.last_ocr_at,
            ocr_language,
        }
    }
}

/// Records of all sources that no backend confirmed yet.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub(crate) waiting: usize,
    issue: Option<SaveIssue>,
    /// Fixed category for the tray menu and the diagnostics.
    #[serde(skip)]
    pub(crate) problem: Option<&'static str>,
    #[serde(skip)]
    pub(crate) discarded: u64,
}

impl Delivery {
    /// `preparing`: this computer's own backend is still starting.
    pub(crate) fn new(status: &UploadStatus, preparing: bool) -> Self {
        Self {
            waiting: status.waiting,
            issue: status.issue(preparing),
            problem: status.problem_code(preparing),
            discarded: status.discarded(),
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn first_frame_centers_the_default_and_fills_a_smaller_work_area() {
        use super::{default_frame, WindowFrame};
        let large = WindowFrame { x: -1920, y: 24, width: 1920, height: 1040 };
        assert_eq!(default_frame(large, 1.0, 16, 40),
            WindowFrame { x: -1648, y: 84, width: 1376, height: 920 });
        let small = WindowFrame { width: 1024, height: 600, ..large };
        assert_eq!(default_frame(small, 1.25, 16, 40), small);
    }

    use super::*;
    use crate::uploader::Problem;

    #[test]
    fn source_status_distinguishes_added_from_enabled() {
        let settings = CollectorSettings {
            wechat_added: true,
            ..Default::default()
        };
        let status = serde_json::to_value(SourceSettings::from(&settings)).unwrap();
        assert_eq!(status["wechat"], false);
        assert_eq!(status["wechatAdded"], true);
    }

    #[test]
    fn status_uses_camel_case_for_run_times_and_pending_counts() {
        let time = "2026-01-14T09:00:00Z".to_owned();
        let source = SourceRun::from(PluginRunStatus {
            last_run_at: Some(time.clone()),
            ..Default::default()
        });
        let upload = UploadStatus { last_run_at: Some(time.clone()), waiting: 3, problem: Some(Problem::Unreachable), ..Default::default() };
        assert_eq!(serde_json::to_value(source).unwrap()["lastRunAt"], time);
        assert_eq!(serde_json::to_value(Delivery::new(&upload, false)).unwrap(), serde_json::json!({ "waiting": 3, "issue": "encrypted_on_disk" }));
        // Records wait while this computer's backend starts. That is not a problem.
        assert_eq!(serde_json::to_value(Delivery::new(&upload, true)).unwrap(), serde_json::json!({ "waiting": 3, "issue": null }));
        let screen = serde_json::to_value(ScreenRun::new(upload, OcrLanguage::Chinese)).unwrap();
        assert_eq!(screen["lastRunAt"], time);
    }
}
