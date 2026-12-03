mod app_icons;
mod autostart;
mod capture_state;
mod history_verification;
mod extension_sources;
mod hub_api;
mod recording_pause;
mod settings_cmds;
pub mod audio;
pub mod capture;
pub mod config;
pub mod device;
pub mod hub_supervisor;
pub mod locale;
mod operation_trace;
pub mod outbox;
pub mod plugins;
pub mod policy;
pub mod record;
pub mod redaction;
pub mod screen_text;
pub mod segmenter;
pub mod transcribe;
pub mod uploader;
mod updater;
pub mod wechat;
mod window;

use crate::audio::{AudioService, AudioSnapshot};
use crate::capture::{CaptureHandle, CaptureShared};
use crate::capture_state::{Observation, Target};
use crate::config::{
    load_collector_settings, save_collector_settings, update_source_enabled_serialized, AppPaths,
    CollectorSettings,
};
use crate::device::switch::{RemoteBackendSnapshot, RemoteCoordinator};
use crate::hub_supervisor::{HubState, HubSupervisor};
use crate::locale::Lang;
use crate::plugins::PluginRunner;
use crate::recording_pause::{PauseAction, RecordingPause};
use crate::uploader::{spawn_uploader_loop, Uploader};
use crate::wechat::{collector::WeChatCollector, WeChatRun};
use crate::window::{open_or_focus_window, ScreenRun, SourceRun, SourceSettings, WINDOW_LABEL};
use chrono::{DateTime, Utc};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent};
use tokio::sync::{mpsc, watch, Mutex as AsyncMutex, Notify, RwLock};

const TRAY_ID: &str = "tacit-tray";
const MENU_OPEN: &str = "open";
const MENU_PAUSE: &str = "pause";
const MENU_SYNC: &str = "sync";
const MENU_QUIT: &str = "quit";

const ICON_RECORDING: &[u8] = include_bytes!("../icons/tray-recording.png");
const ICON_PAUSED: &[u8] = include_bytes!("../icons/tray-paused.png");
const ICON_WARNING: &[u8] = include_bytes!("../icons/tray-warning.png");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusSnapshot {
    pub lang: String,
    pub paused: bool,
    pub paused_until: Option<DateTime<Utc>>,
    pub initial_history_choice: bool,
    pub hub: HubState,
    pub remote: RemoteBackendSnapshot,
    pub settings: SourceSettings,
    pub agent_sessions: SourceRun,
    pub browser: SourceRun,
    pub screen: ScreenRun,
    pub audio: AudioSnapshot,
    pub wechat: WeChatRun,
    pub(crate) extension_sources: extension_sources::ExtensionSources,
}

pub struct AppState {
    pub paths: AppPaths,
    pub lang: Lang,
    pub paused: Arc<AtomicBool>,
    initial_history_choice: AtomicBool,
    recording_pause: RecordingPause,
    pub settings: Arc<RwLock<CollectorSettings>>,
    pub settings_write_lock: Arc<AsyncMutex<()>>,
    pub capture_shared: Arc<CaptureShared>,
    pub ocr_models: Arc<screen_text::models::OcrModelDownloader>,
    pub capture_handle: Mutex<Option<CaptureHandle>>,
    pub hub: Arc<HubSupervisor>,
    pub remote: Arc<RemoteCoordinator>,
    pub plugins: Arc<PluginRunner>,
    pub uploader: Arc<Uploader>,
    pub audio: Arc<AudioService>,
    wechat: Arc<WeChatCollector>,
    pub shutdown_tx: watch::Sender<bool>,
    pub quitting: Arc<AtomicBool>,
    pub tray_pause_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    pub tray_icon: Mutex<Option<TrayIcon<tauri::Wry>>>,
    pub bg_handles: Mutex<Vec<tauri::async_runtime::JoinHandle<()>>>,
}

impl AppState {
    /// The language to speak right now: the choice saved in settings, else the system language.
    pub fn current_lang(&self) -> Lang {
        locale::resolve(&self.paths.data_dir, self.lang)
    }

    pub async fn snapshot(&self) -> StatusSnapshot {
        let lang = self.current_lang();
        // Messages written before a language change are shown in the language chosen now.
        let local = |message: String| locale::localize_known(&message, lang);
        let remote = self.remote.snapshot().await;
        let mut hub = if remote.binding_error.is_some() {
            HubState::Failed {
                message: lang
                    .pick(
                        "后台连接配置已损坏，请重新配对远端后台。",
                        "Remote backend configuration is damaged. Re-pair to reconnect.",
                    )
                    .to_string(),
            }
        } else if remote.mode == "remote" {
            if remote.frozen {
                HubState::Failed {
                    message: lang
                        .pick(
                            "远端后台暂时无法验证这台电脑，请在设置里恢复连接或重新配对。",
                            "The remote backend could not verify this computer. Restore the connection or re-pair in Settings.",
                        )
                        .to_string(),
                }
            } else {
                HubState::Running
            }
        } else {
            let mut local_hub = self.hub.state().await;
            if let HubState::Failed { message } = &mut local_hub {
                *message = local(std::mem::take(message));
            }
            local_hub
        };
        let _ = &mut hub;
        let mut agent_sessions: SourceRun = self.plugins.status("agent-sessions").await.into();
        let mut browser: SourceRun = self.plugins.status("browser").await.into();
        let ocr_language = tokio::task::spawn_blocking(screen_text::ocr_language)
            .await
            .unwrap_or(screen_text::logic::OcrLanguage::None);
        let mut screen: ScreenRun = ScreenRun::from(self.uploader.status().await).with_ocr_language(ocr_language);
        agent_sessions.localize(lang);
        browser.localize(lang);
        screen.localize(lang);
        let settings = SourceSettings::from(&*self.settings.read().await);
        let paused_until = self.recording_pause.deadline();
        StatusSnapshot {
            lang: lang.code().to_string(),
            paused: self.paused.load(Ordering::SeqCst),
            paused_until,
            initial_history_choice: self.initial_history_choice.load(Ordering::SeqCst),
            hub,
            remote,
            settings,
            agent_sessions,
            browser,
            screen,
            audio: self.audio.snapshot(),
            wechat: self.wechat.snapshot(),
            extension_sources: extension_sources::snapshot(self).await,
        }
    }
}

fn emit_status_changed(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // Background parts started during setup can report a change before the state is
        // managed; skip it, the window and tray read a fresh snapshot once they exist.
        let Some(state) = handle.try_state::<Arc<AppState>>() else {
            return;
        };
        let snap = state.snapshot().await;
        update_tray_appearance(&state, &snap);
        if let Some(window) = handle.get_webview_window(WINDOW_LABEL) {
            let _ = window.emit("status-changed", &snap);
        }
    });
}

fn update_tray_appearance(state: &AppState, snap: &StatusSnapshot) {
    if let Ok(guard) = state.tray_pause_item.lock() {
        if let Some(item) = guard.as_ref() {
            let label = if snap.paused {
                state.current_lang().pick("继续记录", "Resume recording")
            } else {
                state.current_lang().pick("暂停记录", "Pause recording")
            };
            let _ = item.set_text(label);
        }
    }

    if let Ok(guard) = state.tray_icon.lock() {
        if let Some(tray) = guard.as_ref() {
            let icon_bytes = if snap.paused {
                ICON_PAUSED
            } else if matches!(snap.hub, HubState::Failed { .. }) {
                ICON_WARNING
            } else {
                ICON_RECORDING
            };
            if let Ok(img) = Image::from_bytes(icon_bytes) {
                let _ = tray.set_icon(Some(img));
            }
        }
    }
}

fn notify_collectors_of_pause(state: &AppState, paused: bool) {
    if paused {
        state.plugins.cancel_all();
    }
    state.audio.wake();
    #[cfg(windows)]
    if let Some(thread) = state.capture_shared.wechat_thread.get() {
        thread.unpark();
    }
}

fn apply_recording_pause(app: &AppHandle, state: &AppState, action: PauseAction) {
    if state.initial_history_choice.load(Ordering::SeqCst) {
        return;
    }
    let changed = state.recording_pause.apply_to_collector(
        action,
        Utc::now(),
        &state.paused,
        &state.uploader.journal,
        |paused| notify_collectors_of_pause(state, paused),
    );
    if changed {
        emit_status_changed(app);
    }
}

fn sync_plugins_action(app: &AppHandle) {
    let state = app.state::<Arc<AppState>>();
    let notify_handle = app.clone();
    let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        emit_status_changed(&notify_handle);
    });
    state.plugins.trigger_manual_sync(on_change);
}

fn quit_action(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if stop_services(&handle).await {
            handle.exit(0);
        }
    });
}

/// Stops capture, plugins and the background service the way quitting does, so the database
/// is closed cleanly. Returns false when a quit is already under way. Used by quit and by the
/// in-app update before the installer replaces the files.
pub(crate) async fn stop_services(app: &AppHandle) -> bool {
    let state = app.state::<Arc<AppState>>();
    if state.quitting.swap(true, Ordering::SeqCst) {
        return false;
    }
    state.ocr_models.shutdown();
    // Audio close (3s) + capture stop (2s) + backend grace (5s) + process-tree kill (2s) must fit.
    let total_budget = std::time::Duration::from_secs(15);
    #[cfg(windows)]
    if let Some(thread) = state.capture_shared.wechat_thread.get() {
        thread.unpark();
    }
    let _ = tokio::time::timeout(total_budget, async {
        // Close the conversation in progress and stop both tracks before anything else goes away.
        let audio = Arc::clone(&state.audio);
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            tokio::task::spawn_blocking(move || audio.shutdown()),
        )
        .await;
        let cap = state.capture_handle.lock().ok().and_then(|mut g| g.take());
        if let Some(mut cap) = cap {
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                tokio::task::spawn_blocking(move || cap.stop()),
            )
            .await;
        }
        let _ = state.shutdown_tx.send(true);
        state.remote.shutdown().await;
        state.plugins.cancel_all();
        let handles: Vec<_> = state
            .bg_handles
            .lock()
            .map(|mut g| g.drain(..).collect())
            .unwrap_or_default();
        state.plugins.stop_all_and_wait().await;
        for h in handles {
            let _ = h.await;
        }
    })
    .await;
    true
}

#[tauri::command]
async fn get_status(state: tauri::State<'_, Arc<AppState>>) -> Result<StatusSnapshot, String> {
    Ok(state.snapshot().await)
}

#[tauri::command]
async fn set_source_enabled(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    source: String,
    enabled: bool,
) -> Result<StatusSnapshot, String> {
    let _updated = update_source_enabled_serialized(
        &state.paths.data_dir,
        &state.settings,
        &state.settings_write_lock,
        &state.capture_shared.screen_enabled,
        &state.capture_shared.ocr_enabled,
        &source,
        enabled,
        |updated, changed| {
            if source == "audio" {
                state.audio.set_enabled(updated.audio);
            }
            if let (true, Some(target)) = (changed, Target::builtin(&source)) {
                state
                    .uploader
                    .journal
                    .observe_current_capture(Observation::Source(target, enabled));
            }
        },
    )
    .await?;
    if !enabled && matches!(source.as_str(), "agent-sessions" | "browser") {
        state.plugins.cancel_plugin(&source);
    }
    #[cfg(windows)]
    if (_updated.screen && _updated.ocr) || _updated.wechat {
        state.ocr_models.ensure_background();
    }
    #[cfg(windows)]
    if source == "wechat" && enabled {
        if let Some(thread) = state.capture_shared.wechat_thread.get() {
            thread.unpark();
        }
    }
    emit_status_changed(&app);
    Ok(state.snapshot().await)
}

#[tauri::command]
async fn set_recording_pause(
    app: AppHandle,
    action: PauseAction,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<StatusSnapshot, String> {
    apply_recording_pause(&app, &state, action);
    Ok(state.snapshot().await)
}

#[tauri::command]
async fn sync_plugins_now(app: AppHandle) -> Result<(), String> {
    sync_plugins_action(&app);
    Ok(())
}

/// The tray menu in the language chosen now, with the pause item (its text follows the paused state).
fn build_tray_menu<M: Manager<tauri::Wry>>(
    app: &M,
    state: &AppState,
) -> tauri::Result<(Menu<tauri::Wry>, MenuItem<tauri::Wry>)> {
    let lang = state.current_lang();
    let paused = state.paused.load(Ordering::SeqCst);
    let open_item = MenuItem::with_id(
        app,
        MENU_OPEN,
        lang.pick("打开 Tacit", "Open Tacit"),
        true,
        None::<&str>,
    )?;
    let pause_item = MenuItem::with_id(
        app,
        MENU_PAUSE,
        if paused {
            lang.pick("继续记录", "Resume recording")
        } else {
            lang.pick("暂停记录", "Pause recording")
        },
        true,
        None::<&str>,
    )?;
    let sync_item = MenuItem::with_id(
        app,
        MENU_SYNC,
        lang.pick("立即同步 AI 会话和浏览器", "Sync AI sessions and browser"),
        true,
        None::<&str>,
    )?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(
        app,
        MENU_QUIT,
        lang.pick("退出", "Quit"),
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(app, &[&open_item, &pause_item, &sync_item, &sep, &quit_item])?;
    Ok((menu, pause_item))
}

/// Called after the language setting changes: relabel the tray menu and tell the window.
pub(crate) fn language_changed(app: &AppHandle) {
    let state = app.state::<Arc<AppState>>();
    if let Ok((menu, pause_item)) = build_tray_menu(app, &state) {
        if let Ok(guard) = state.tray_icon.lock() {
            if let Some(tray) = guard.as_ref() {
                let _ = tray.set_menu(Some(menu));
            }
        }
        if let Ok(mut guard) = state.tray_pause_item.lock() {
            *guard = Some(pause_item);
        }
    }
    emit_status_changed(app);
}

fn setup_tray(app: &tauri::App, state: &Arc<AppState>) -> tauri::Result<()> {
    let (menu, pause_item) = build_tray_menu(app, state)?;

    let icon = Image::from_bytes(ICON_RECORDING)?;
    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("Tacit")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            MENU_OPEN => open_or_focus_window(app),
            MENU_PAUSE => {
                let state = app.state::<Arc<AppState>>();
                apply_recording_pause(app, &state, PauseAction::Toggle);
            }
            MENU_SYNC => sync_plugins_action(app),
            MENU_QUIT => quit_action(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                open_or_focus_window(tray.app_handle());
            }
            _ => {}
        })
        .build(app)?;

    if let Ok(mut guard) = state.tray_pause_item.lock() {
        *guard = Some(pause_item);
    }
    if let Ok(mut guard) = state.tray_icon.lock() {
        *guard = Some(tray);
    }
    Ok(())
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            open_or_focus_window(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            app_icons::app_icon,
            autostart::autostart_is_enabled,
            autostart::autostart_set,
            hub_api::hub_request,
            hub_api::catch_up_today,
            hub_api::open_logs_folder,
            hub_api::remote_state,
            hub_api::remote_parse_invite,
            hub_api::remote_check_connection,
            hub_api::remote_cancel_pending,
            hub_api::remote_switch_preview,
            hub_api::remote_commit_switch,
            hub_api::remote_reconnect_retained,
            hub_api::remote_reauthenticate,
            hub_api::remote_pause_import,
            hub_api::remote_resume_import,
            hub_api::remote_switch_back,
            hub_api::remote_delete_backup,
            get_status,
            set_source_enabled,
            set_recording_pause,
            sync_plugins_now,
            settings_cmds::settings_local,
            settings_cmds::settings_language,
            settings_cmds::settings_run_source,
            settings_cmds::settings_sync_all,
            settings_cmds::settings_import_history,
            settings_cmds::settings_diagnostic,
            settings_cmds::settings_local_space,
            settings_cmds::settings_export_keys,
            history_verification::settings_pick_history_backup,
            history_verification::settings_pick_backup_destination,
            history_verification::settings_create_backup,
            history_verification::settings_finish_initial_history_choice,
            history_verification::settings_incremental_backup_status,
            history_verification::settings_save_incremental_backup,
            history_verification::settings_list_backup_points,
            history_verification::settings_restore_local_backup,
            extension_sources::extension_pick_path,
            extension_sources::extension_manage,
            extension_sources::extension_run,
            history_verification::settings_verify_history_backup,
            settings_cmds::settings_open_status,
            screen_text::screen_text_open_language_settings,
            settings_cmds::settings_test_model,
            updater::update_notice,
            updater::skip_update,
            updater::check_update,
            updater::install_update,
            audio::recovery::audio_recovery_day,
            audio::recovery::audio_recovery_play,
            audio::recovery::audio_recovery_retry,
            audio::audio_microphones,
            audio::audio_set_microphone,
            audio::audio_open_microphone_settings,
            transcribe::audio_voice_sample,
            transcribe::audio_voice_resolved,
        ])
        .setup(|app| {
            crate::config::migrate_legacy_data_dir(
                std::env::var_os("RA_DATA_DIR").map(std::path::PathBuf::from),
                std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from),
                std::env::var_os("HOME").map(std::path::PathBuf::from),
            )?;
            let paths = AppPaths::resolve();
            let _ = std::fs::create_dir_all(&paths.data_dir);
            updater::start(app.handle(), &paths.data_dir);
            let lang = Lang::detect();
            let mut settings = load_collector_settings(&paths.data_dir);

            // Enable login autostart by default on first run unless disabled for isolated tests.
            let skip_autostart = std::env::var("TACIT_NO_AUTOSTART")
                .ok()
                .as_deref()
                .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
            if !settings.autostart_initialized && !skip_autostart && autostart::set(true).is_ok() {
                settings.autostart_initialized = true;
                let _ = save_collector_settings(&paths.data_dir, &settings);
            } else if !skip_autostart {
                autostart::normalize();
            }

            let quitting = Arc::new(AtomicBool::new(false));
            let (rec_tx, rec_rx) = mpsc::unbounded_channel();
            let ocr_models = Arc::new(screen_text::models::OcrModelDownloader::new(
                paths.data_dir.clone(),
                paths.bun_exe.clone(),
                paths.hub_cli(),
            ));
            #[cfg(windows)]
            if (settings.screen && settings.ocr) || settings.wechat {
                ocr_models.ensure_background();
            }
            let capture_shared = Arc::new(
                CaptureShared::new(
                    paths.data_dir.clone(),
                    rec_tx,
                    settings.screen,
                    settings.ocr,
                )
                .with_ocr_models(Arc::clone(&ocr_models)),
            );

            let paused = Arc::clone(&capture_shared.paused);
            let initial_history_choice = history_verification::await_initial_history_choice(&paths.data_dir);
            paused.store(initial_history_choice, Ordering::SeqCst);
            let audio_enabled = settings.audio;
            let settings_lock = Arc::new(RwLock::new(settings));
            let settings_write_lock = Arc::new(AsyncMutex::new(()));
            let (shutdown_tx, shutdown_rx) = watch::channel(false);

            let hub = Arc::new(HubSupervisor::new(paths.clone(), lang));
            let remote = Arc::new(RemoteCoordinator::new(paths.clone()));
            let ready_port_rx = hub.ready_port_rx();
            let uploader = Arc::new(
                Uploader::new(paths.data_dir.clone(), lang, ready_port_rx.clone())
                    .with_remote(Arc::clone(&remote)),
            );
            let plugins = Arc::new(
                PluginRunner::new(
                    paths.clone(),
                    lang,
                    Arc::clone(&paused),
                    Arc::clone(&settings_lock),
                    ready_port_rx,
                    shutdown_rx.clone(),
                )
                .with_remote(Arc::clone(&remote))
                .with_journal(Arc::clone(&uploader.journal)),
            );

            let notify_handle = app.handle().clone();
            let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                emit_status_changed(&notify_handle);
            });

            let capture_handle = CaptureHandle::start(Arc::clone(&capture_shared));
            #[cfg(windows)]
            let wechat = WeChatCollector::start(
                Arc::clone(&capture_shared),
                Arc::clone(&settings_lock),
                Arc::clone(&quitting),
                Arc::clone(&on_change),
            );
            #[cfg(not(windows))]
            let wechat = Arc::new(WeChatCollector::default());

            let audio = AudioService::start(
                &paths,
                audio_enabled,
                Arc::clone(&paused),
                Arc::clone(&on_change),
            );
            let audio_handle = audio.spawn_sync(
                uploader.ready_port_rx(),
                Some(Arc::clone(&remote)),
                shutdown_rx.clone(),
            );
            let transcribe_handle = audio.spawn_transcriber(
                Arc::clone(&uploader.journal),
                uploader.ready_port_rx(),
                Some(Arc::clone(&remote)),
                shutdown_rx.clone(),
            );
            let uploader_handle =
                spawn_uploader_loop(Arc::clone(&uploader), rec_rx, shutdown_rx.clone());
            let operations_handle = tauri::async_runtime::spawn(operation_trace::publish_loop(
                Arc::clone(&uploader.journal),
                uploader.ready_port_rx(),
                Arc::clone(&remote),
                shutdown_rx.clone(),
            ));
            let hub_handle =
                Arc::clone(&hub).spawn(shutdown_rx.clone(), Arc::clone(&on_change));
            let plugin_handle = Arc::clone(&plugins).spawn_scheduler(Arc::clone(&on_change));

            // Start remote runtime (if bound to a remote Hub) and periodic `collector.status` reporter.
            let remote_boot = Arc::clone(&remote);
            let capture_binding_changed = Arc::new(Notify::new());
            let remote_cb = {
                let capture_binding_changed = Arc::clone(&capture_binding_changed);
                let on_change = Arc::clone(&on_change);
                Arc::new(move || {
                    capture_binding_changed.notify_one();
                    on_change();
                })
            };
            let status_uploader = Arc::clone(&uploader);
            let status_settings = Arc::clone(&settings_lock);
            let mut status_shutdown = shutdown_rx;
            let remote_handle = tauri::async_runtime::spawn(async move {
                remote_boot.set_on_change(remote_cb).await;
                remote_boot.start_if_remote().await;
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    tokio::select! {
                        _ = ticker.tick() => {
                            if let Some(session) = remote_boot.session().await {
                                if !session.is_frozen().await {
                                    let up = status_uploader.status().await;
                                    let audio_on = status_settings.read().await.audio;
                                    let transcription = if audio_on {
                                        serde_json::json!({ "pending": 0, "failed": 0 })
                                    } else {
                                        serde_json::Value::Null
                                    };
                                    let _ = session.send("collector.status", serde_json::json!({
                                        "time": crate::record::format_local_iso(chrono::Utc::now().timestamp_millis()),
                                        "transcription": transcription,
                                        "outbox_bytes": up.outbox_bytes,
                                        "outbox_dropped": up.outbox_dropped,
                                        "outbox_degraded": up.outbox_quarantined > 0,
                                        "hub_busy": 0,
                                        "queue_peak": up.pending_memory,
                                    }), std::time::Duration::from_secs(15)).await;
                                }
                            }
                        }
                        changed = status_shutdown.changed() => {
                            if changed.is_err() || *status_shutdown.borrow() { break; }
                        }
                    }
                }
            });

            let state = Arc::new(AppState {
                paths,
                lang,
                paused,
                initial_history_choice: AtomicBool::new(initial_history_choice),
                recording_pause: RecordingPause::default(),
                settings: settings_lock,
                settings_write_lock,
                capture_shared,
                ocr_models,
                capture_handle: Mutex::new(Some(capture_handle)),
                hub,
                remote,
                plugins,
                uploader,
                audio,
                wechat,
                shutdown_tx,
                quitting,
                tray_pause_item: Mutex::new(None),
                tray_icon: Mutex::new(None),
                bg_handles: Mutex::new(vec![
                    uploader_handle,
                    hub_handle,
                    plugin_handle,
                    audio_handle,
                    transcribe_handle,
                    remote_handle,
                    operations_handle,
                ]),
            });

            setup_tray(app, &state)?;
            app.manage(Arc::clone(&state));
            let capture_sampler = tauri::async_runtime::spawn(capture_state::run_sampler(
                Arc::clone(&state),
                capture_binding_changed,
            ));
            let timer_app = app.handle().clone();
            let timer_state = Arc::clone(&state);
            let timer = tauri::async_runtime::spawn(async move {
                timer_state
                    .recording_pause
                    .run_timer(timer_state.shutdown_tx.subscribe(), || {
                        apply_recording_pause(&timer_app, &timer_state, PauseAction::Expire);
                    })
                    .await;
            });
            if let Ok(mut handles) = state.bg_handles.lock() {
                handles.push(timer);
                handles.push(capture_sampler);
            }

            if !std::env::args().any(|a| a == "--autostart")
                || std::env::args().any(|a| a == "--show")
                || std::env::var("TACIT_SHOW_WINDOW").ok().as_deref() == Some("1")
            {
                open_or_focus_window(app.handle());
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Tacit");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                state.ocr_models.shutdown();
            }
        }
        if let RunEvent::ExitRequested { api, .. } = event {
            let quitting = app_handle
                .try_state::<Arc<AppState>>()
                .is_some_and(|s| s.quitting.load(Ordering::SeqCst));
            if !quitting {
                // Closing the main window destroys its WebView while keeping Tacit in the tray.
                api.prevent_exit();
            }
        }
    });
}
