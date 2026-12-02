use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub(crate) const WINDOW_LABEL: &str = "main";

pub(crate) fn open_or_focus_window(app: &AppHandle) {
    let app = app.clone();
    // WebView2 creation can deadlock on the synchronous tray or app event thread.
    tauri::async_runtime::spawn(async move {
        static OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _opening = OPENING.lock().await;
        if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            if let Some(state) = app.try_state::<std::sync::Arc<crate::AppState>>() {
                state.remote.set_foreground(true).await;
            }
            return;
        }

        let builder =
            WebviewWindowBuilder::new(&app, WINDOW_LABEL, WebviewUrl::App("index.html".into()))
                .title("Tacit")
                .inner_size(1100.0, 760.0)
                .min_inner_size(760.0, 520.0)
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
                window.on_window_event(move |event| {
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
    uploader::ScreenUploadStatus,
};
use serde::Serialize;

// These projections preserve the collector and plugin wire formats while giving
// the WebView the same camelCase fields at every level of get_status.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSettings {
    agent_sessions: bool,
    browser: bool,
    screen: bool,
    ocr: bool,
    audio: bool,
    wechat: bool,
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
    warning: Option<String>,
    error: Option<String>,
}

impl SourceRun {
    pub(crate) fn localize(&mut self, lang: crate::locale::Lang) {
        if let Some(error) = self.error.take() {
            self.error = Some(crate::locale::localize_known(&error, lang));
        }
    }
}

impl ScreenRun {
    pub(crate) fn localize(&mut self, lang: crate::locale::Lang) {
        if let Some(error) = self.last_error.take() {
            self.last_error = Some(crate::locale::localize_known(&error, lang));
        }
    }
}

impl From<PluginRunStatus> for SourceRun {
    fn from(status: PluginRunStatus) -> Self {
        let (accepted, warning) = status.summary.map_or((None, None), |summary| {
            (
                Some(summary.accepted),
                summary
                    .warnings
                    .and_then(|warnings| warnings.into_iter().next()),
            )
        });
        Self {
            running: status.running,
            last_run_at: status.last_run_at,
            accepted,
            warning,
            error: status.error,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenRun {
    last_run_at: Option<String>,
    accepted_total: u64,
    outbox_files: usize,
    outbox_quarantined: u64,
    last_error: Option<String>,
    /// Which language the screenshot recognizer reads (the settings page says how to add Chinese).
    ocr_language: OcrLanguage,
}

impl ScreenRun {
    pub(crate) fn with_ocr_language(mut self, language: OcrLanguage) -> Self {
        self.ocr_language = language;
        self
    }
}

impl From<ScreenUploadStatus> for ScreenRun {
    fn from(status: ScreenUploadStatus) -> Self {
        Self {
            last_run_at: status.last_run_at,
            accepted_total: status.accepted_total,
            outbox_files: status.outbox_files,
            outbox_quarantined: status.outbox_quarantined,
            last_error: status.last_error,
            ocr_language: OcrLanguage::Chinese,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let screen = ScreenRun::from(ScreenUploadStatus {
            last_run_at: Some(time.clone()),
            outbox_files: 3,
            outbox_quarantined: 2,
            ..Default::default()
        });
        assert_eq!(serde_json::to_value(source).unwrap()["lastRunAt"], time);
        let screen = serde_json::to_value(screen).unwrap();
        assert_eq!(screen["lastRunAt"], time);
        assert_eq!(screen["outboxFiles"], 3);
        assert_eq!(screen["outboxQuarantined"], 2);
    }
}
