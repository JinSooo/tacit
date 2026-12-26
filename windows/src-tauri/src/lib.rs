mod agent_command;
mod app_icons;
mod autostart;
mod capture_state;
mod clipboard;
mod history_verification;
mod extension_sources;
mod exclusions;
mod hub_api;
mod remote_ops;
mod recording_pause;
mod session_tools;
mod settings_cmds;
mod visual;
mod share;
mod shell;
mod openrouter;
pub mod audio;
mod segment_cut;
pub mod capture;
pub mod config;
pub mod device;
pub mod hub_supervisor;
pub mod locale;
mod operation_trace;
mod page_reloads;
pub mod outbox;
pub mod plugins;
pub mod policy;
pub mod record;
pub mod redaction;
pub mod screen_text;
pub mod segmenter;
mod system_timezone;
mod user_export;
pub mod transcribe;
pub mod uploader;
mod updater;
pub mod wechat;
mod window;
mod panel;
mod language_sync;
mod tray;
mod diagnostic_log;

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
use crate::recording_pause::{PauseAction, PauseResult, RecordingPause};
use crate::uploader::{spawn_uploader_loop, Uploader};
use crate::wechat::{collector::WeChatCollector, forward::session as wechat_import, WeChatRun};
use crate::window::{open_or_focus_window, Delivery, ScreenRun, SourceRun, SourceSettings, WINDOW_LABEL};
use chrono::{DateTime, Utc};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, RunEvent};
use tokio::sync::{mpsc, watch, Mutex as AsyncMutex, Notify, RwLock};

/// The installer runs `Tacit.exe --quit` before replacing files, so a recording in progress is closed and saved.
const QUIT_ARGUMENT: &str = "--quit";
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusSnapshot {
    pub lang: String,
    pub paused: bool,
    pub paused_until: Option<DateTime<Utc>>,
    pub pause_save_warning: Option<&'static str>,
    pub initial_history_choice: bool,
    pub first_speech_model_download: bool,
    pub new_appearance_default: bool,
    pub source_device: Option<String>,
    pub hub: HubState,
    pub remote: RemoteBackendSnapshot,
    pub settings: SourceSettings,
    pub agent_sessions: SourceRun,
    pub browser: SourceRun,
    pub screen: ScreenRun,
    pub delivery: Delivery,
    pub delivery_problem: Option<String>,
    pub screen_exclusions_blocked: bool,
    pub audio: AudioSnapshot,
    pub wechat: WeChatRun,
    pub(crate) extension_sources: extension_sources::ExtensionSources,
}

pub struct AppState {
    pub paths: AppPaths,
    pub lang: Lang,
    pub paused: Arc<AtomicBool>,
    initial_history_choice: AtomicBool,
    recording_pause: Arc<RecordingPause>,
    agent_control: agent_command::AgentControl,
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
                            "这台电脑的配对已失效，请在「设置 › 设备 › 当前后台」重新配对。",
                            "This computer’s pairing is no longer valid. Pair again in Settings › Devices › Current background service.",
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
        let upload = self.uploader.status().await;
        let preparing = remote.mode != "remote" && matches!(hub, HubState::Starting);
        let delivery = Delivery::new(&upload, preparing);
        let delivery_problem = if remote.binding_error.as_deref() == Some("binding_corrupt") {
            settings_cmds::delivery_problem_text("binding_corrupt", upload.outbox_quarantined, lang)
        } else { upload.problem_text(preparing, lang) };
        let screen = ScreenRun::new(upload, ocr_language);
        agent_sessions.localize(lang);
        browser.localize(lang);
        let settings = SourceSettings::from(&*self.settings.read().await);
        let pause = self.recording_pause.state();
        let initial_history_choice = self.initial_history_choice.load(Ordering::SeqCst);
        StatusSnapshot {
            lang: lang.code().to_string(),
            paused: self.paused.load(Ordering::SeqCst),
            paused_until: pause.current.map(|pause| pause.until),
            pause_save_warning: pause.save_failed.then(|| {
                if pause.current.is_some() {
                    lang.pick("暂停未保存。重启后可能提前继续记录，或补读暂停期间的活动。", "Pause not saved. After restart, Tacit may resume recording early or import activity from the pause.")
                } else {
                    lang.pick("记录状态未保存。重启后可能再次暂停，或补读暂停期间的活动。", "Recording status not saved. After restart, Tacit may pause again or import activity from the pause.")
                }
            }),
            initial_history_choice,
            first_speech_model_download: initial_history_choice
                && settings.audio && !audio::models::FILES.iter().all(|file| self.paths.data_dir.join("models").join(file).is_file()),
            new_appearance_default: config::uses_new_appearance(&self.paths.data_dir),
            source_device: remote.device_id.clone().or_else(|| config::read_device_id(&self.paths.data_dir)),
            screen_exclusions_blocked: config::load_exclusions(&self.paths.data_dir).is_none(),
            hub,
            remote,
            settings,
            agent_sessions,
            browser,
            screen,
            delivery,
            delivery_problem,
            audio: self.audio.snapshot(),
            wechat: self.wechat.snapshot(),
            extension_sources: extension_sources::snapshot(self).await,
        }
    }
}

fn emit_status_changed(app: &AppHandle) {
    language_sync::CHANGED.notify_one();
    let handle = app.clone();
    let tray_revision = tray::next_revision();
    tauri::async_runtime::spawn(async move {
        // Background parts started during setup can report a change before the state is
        // managed; skip it, the window and tray read a fresh snapshot once they exist.
        let Some(state) = handle.try_state::<Arc<AppState>>() else {
            return;
        };
        let snap = state.snapshot().await;
        panel::align_cache(&snap);
        for label in [WINDOW_LABEL, panel::LABEL] {
            if let Some(window) = handle.get_webview_window(label) {
                let _ = window.emit("status-changed", &snap);
            }
        }
        tray::refresh(&handle, &state, &snap, tray_revision).await;
    });
}

fn notify_collectors_of_pause(state: &AppState, paused: bool) {
    if paused {
        state.capture_shared.breaks.fetch_add(1, Ordering::SeqCst);
        state.plugins.cancel_all();
    } else {
        // An import running during a pause needs the shortened deadline after a resume.
        for name in plugins::BUILTIN_PLUGINS {
            state.plugins.cancel_plugin(name);
        }
    }
    state.audio.wake();
    #[cfg(windows)]
    if let Some(thread) = state.capture_shared.wechat_thread.get() {
        thread.unpark();
    }
}

fn change_recording_pause(app: &AppHandle, state: &AppState, action: PauseAction) -> PauseResult {
    if state.initial_history_choice.load(Ordering::SeqCst) {
        return PauseResult::NotReady;
    }
    let result = state.recording_pause.apply_to_collector(
        action,
        Utc::now(),
        &state.paused,
        &state.uploader.journal,
        |paused| notify_collectors_of_pause(state, paused),
    );
    if matches!(result, PauseResult::Changed | PauseResult::SaveFailed) {
        emit_status_changed(app);
    }
    result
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
    // Audio close (8s) + capture stop (2s) + backend grace (5s) + process-tree kill (2s) must fit.
    // The installer waits longer than this before it stops Tacit itself (windows/hooks.nsh).
    let total_budget = std::time::Duration::from_secs(20);
    #[cfg(windows)]
    if let Some(thread) = state.capture_shared.wechat_thread.get() {
        thread.unpark();
    }
    let _ = tokio::time::timeout(total_budget, async {
        // Close the conversation in progress and stop both tracks before anything else goes away.
        // Writing the end of a long one to a slow disk takes seconds; cutting it short loses the last words.
        let audio = Arc::clone(&state.audio);
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(8),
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
    set_source_enabled_inner(&app, &state, &source, enabled).await
}

async fn set_source_enabled_inner(
    app: &AppHandle,
    state: &AppState,
    source: &str,
    enabled: bool,
) -> Result<StatusSnapshot, String> {
    let _updated = update_source_enabled_serialized(
        &state.paths.data_dir,
        &state.settings,
        &state.settings_write_lock,
        &state.capture_shared.screen_enabled,
        &state.capture_shared.ocr_enabled,
        source,
        enabled,
        |updated, changed| {
            if source == "audio" {
                state.audio.set_enabled(updated.audio);
            }
            if source == "wechat" && !updated.wechat {
                state.capture_shared.breaks.fetch_add(1, Ordering::SeqCst);
            }
            if let (true, Some(target)) = (changed, Target::builtin(source)) {
                state
                    .uploader
                    .journal
                    .observe_current_capture(Observation::Source(target, enabled));
            }
        },
    )
    .await?;
    if !enabled && matches!(source, "agent-sessions" | "browser") {
        state.plugins.cancel_plugin(source);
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
    emit_status_changed(app);
    Ok(state.snapshot().await)
}

#[tauri::command]
async fn set_recording_pause(
    app: AppHandle,
    action: PauseAction,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<StatusSnapshot, String> {
    match change_recording_pause(&app, &state, action) {
        PauseResult::NotReady | PauseResult::Refused => Err("recording_pause_unavailable".into()),
        PauseResult::SaveFailed => Err("recording_pause_save_failed".into()),
        PauseResult::Changed | PauseResult::Unchanged => Ok(state.snapshot().await),
    }
}

#[tauri::command]
async fn sync_plugins_now(app: AppHandle) -> Result<(), String> {
    sync_plugins_action(&app);
    Ok(())
}

pub(crate) fn language_changed(app: &AppHandle) {
    emit_status_changed(app);
}

/// Builds that rehearse the installer run next to an installed Tacit. Their folders are fixed when they are built,
/// because the installer starts Tacit again without our environment. `e2e.env` there can set further variables.
#[cfg(feature = "test-update-base")]
pub fn isolate_test_build() {
    let home = std::path::Path::new(env!("TACIT_E2E_HOME", "set TACIT_E2E_HOME to a throwaway folder"));
    let local = home.join("AppData").join("Local");
    for (name, dir) in [
        ("RA_DATA_DIR", home.join("data")),
        ("LOCALAPPDATA", local),
        ("APPDATA", home.join("AppData").join("Roaming")),
        ("USERPROFILE", home.to_path_buf()),
        ("HOME", home.to_path_buf()),
    ] {
        let _ = std::fs::create_dir_all(&dir);
        std::env::set_var(name, dir);
    }
    std::env::set_var("TACIT_NO_AUTOSTART", "1");
    for line in std::fs::read_to_string(home.join("e2e.env")).unwrap_or_default().lines() {
        if let Some((name, value)) = line.split_once('=') {
            std::env::set_var(name.trim(), value.trim());
        }
    }
}

pub fn run() {
    let startup_args: Vec<_> = std::env::args().collect();
    #[cfg(windows)]
    if !agent_command::is_open_arg(&startup_args) {
        device::firewall::run_helper_if_requested();
    }
    let context = tauri::generate_context!();
    let control_launch = agent_command::control_arg(&startup_args).is_some();
    #[cfg(windows)]
    if control_launch {
        agent_command::require_running_instance(&context.config().identifier);
    }
    let app = tauri::Builder::default()
        .manage(page_reloads::PageReloads::new())
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(payload) = agent_command::control_arg(&args) {
                agent_command::receive_control(app, payload);
            } else if agent_command::is_open_arg(&args) {
                agent_command::open_arg(app, &args);
            } else if args.get(1).is_some_and(|arg| arg == QUIT_ARGUMENT) {
                quit_action(app);
            } else {
                let files = args.into_iter().skip(1).map(Into::into);
                wechat_import::offer(app, wechat_import::paths(files, std::path::Path::new(&cwd)));
                open_or_focus_window(app);
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_window_event(|window, event| {
            use tauri::{DragDropEvent, WindowEvent};
            if window.label() == WINDOW_LABEL {
                if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                    let files = paths.iter().map(|path| path.as_os_str().to_owned());
                    wechat_import::offer(window.app_handle(), wechat_import::paths(files, std::path::Path::new("")));
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            visual::visual_settings, visual::visual_update, visual::visual_preview,
            wechat_import::wechat_import_next,
            wechat_import::wechat_import_action,
            app_icons::app_icon,
            autostart::autostart_is_enabled,
            autostart::autostart_set,
            hub_api::hub_request,
            panel::reads_shown,
            panel::panel_fit,
            panel::panel_cached_reads,
            panel::panel_store_reads,
            panel::panel_invalidate_reads,
            panel::panel_dismiss,
            panel::panel_open_target,
            window::take_window_target,
            window::set_reader_title,
            window::close_reader_window,
            agent_command::take_agent_link,
            hub_api::hub_cancel_ask,
            hub_api::catch_up_today,
            hub_api::open_logs_folder,
            hub_api::open_data_folder,
            hub_api::remote_state,
            hub_api::remote_parse_invite,
            hub_api::remote_check_connection,
            hub_api::remote_cancel_pending,
            hub_api::remote_switch_preview,
            hub_api::remote_commit_switch,
            hub_api::remote_reconnect_retained,
            hub_api::remote_dismiss_unfinished_pairing,
            hub_api::remote_reauthenticate,
            hub_api::remote_pause_import,
            hub_api::remote_resume_import,
            hub_api::remote_recover_switch,
            hub_api::remote_cancel_return,
            hub_api::remote_return_preview,
            hub_api::remote_import_issue,
            hub_api::remote_switch_back,
            hub_api::remote_delete_backup,
            device::refresh_device_discovery,
            device::device_firewall,
            device::allow_device_port,
            device::offline_hub_port,
            device::set_offline_hub_port,
            device::waiting_records,
            get_status,
            set_source_enabled,
            set_recording_pause,
            settings_cmds::screen_exclusions,
            settings_cmds::set_screen_exclusion,
            settings_cmds::pick_exclusion_app,
            session_tools::session_tools,
            session_tools::set_session_tool_enabled,
            sync_plugins_now,
            settings_cmds::prepare_backend_again,
            settings_cmds::settings_local,
            settings_cmds::settings_language,
            settings_cmds::settings_run_source,
            settings_cmds::settings_sync_all,
            settings_cmds::settings_import_history,
            settings_cmds::settings_diagnostic,
            settings_cmds::diagnostic_button,
            page_reloads::note_page_reload,
            settings_cmds::diagnostic_report_context,
            settings_cmds::diagnostic_open_issue,
            shell::agent_open_installer,
            shell::reveal_task_path,
            shell::calendar_week_start,
            share::share_text,
            settings_cmds::settings_local_space,
            settings_cmds::settings_export_keys,
            clipboard::copy_secret,
            user_export::settings_pick_folder,
            user_export::settings_export_records,
            user_export::settings_import_records,
            history_verification::settings_pick_history_backup,
            history_verification::settings_pick_backup_destination,
            history_verification::settings_create_backup,
            history_verification::settings_finish_initial_history_choice,
            history_verification::settings_incremental_backup_status,
            history_verification::settings_estimate_backup,
            history_verification::settings_backup_space,
            history_verification::settings_prune_backup,
            history_verification::settings_save_incremental_backup,
            history_verification::settings_disconnect_cloud_backup,
            history_verification::settings_list_backup_points,
            history_verification::settings_verify_backup_recovery,
            history_verification::settings_restore_local_backup,
            extension_sources::extension_pick_path,
            extension_sources::extension_manage,
            extension_sources::extension_run,
            history_verification::settings_verify_history_backup,
            settings_cmds::settings_open_status,
            screen_text::screen_text_open_language_settings,
            settings_cmds::settings_test_model,
            openrouter::authorize_openrouter,
            openrouter::cancel_openrouter,
            openrouter::test_openrouter,
            openrouter::save_openrouter,
            updater::update_notice,
            updater::skip_update,
            updater::check_update,
            updater::install_update,
            audio::recovery::audio_recovery_day,
            audio::recovery::audio_recovery_play,
            audio::playback::conversation_audio_available,
            audio::playback::conversation_audio_range,
            audio::recovery::audio_recovery_retry,
            audio::refinement::audio_refinement_options,
            audio::refinement::audio_refinement_start,
            audio::refinement::audio_refinement_state,
            audio::transcription::audio_transcription_status,
            audio::transcription::audio_transcription_save,
            audio::transcription::audio_transcription_key,
            audio::transcription::audio_transcription_test,
            audio::transcription::audio_transcription_quality,
            audio::transcription::audio_transcription_cancel,
            audio::audio_microphones,
            panel::panel_audio_level,
            audio::audio_set_microphone,
            audio::audio_open_microphone_settings,
            transcribe::audio_voice_sample,
            transcribe::audio_voice_resolved,
        ])
        .setup(move |app| {
            // A running Tacit has already received the request through the single-instance plugin.
            if control_launch || startup_args.get(1).is_some_and(|arg| arg == QUIT_ARGUMENT) {
                std::process::exit(0);
            }
            crate::config::migrate_legacy_data_dir(
                std::env::var_os("RA_DATA_DIR").map(std::path::PathBuf::from),
                std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from),
                std::env::var_os("HOME").map(std::path::PathBuf::from),
            )?;
            #[cfg(windows)]
            agent_command::remember_install_location();
            let paths = AppPaths::resolve();
            let _ = std::fs::create_dir_all(&paths.data_dir);
            diagnostic_log::watch_panics(&paths.data_dir);
            diagnostic_log::record(&paths.data_dir, diagnostic_log::Event::Started { at_login: startup_args.iter().any(|arg| arg == "--autostart") });
            let fresh = config::claim_first_start(&paths.data_dir);
            visual::initialize(&paths.data_dir, fresh);
            let lang = Lang::detect();
            // Fix the old queue's owner before switch recovery can change the binding.
            if let Err(error) = Uploader::assign_legacy_outbox(&paths.data_dir) {
                eprintln!("Could not sort the earlier outbox by backend: {error}");
            }
            let outbox_owned = Uploader::legacy_outbox_owned(&paths.data_dir);
            // The same for the recordings, also when there are none yet: later local recordings must never move.
            if let Err(error) = audio::store::AudioStore::assign_legacy_audio(&paths.data_dir) {
                eprintln!("Could not sort the earlier recordings by backend: {error}");
            }
            let hub = Arc::new(HubSupervisor::new(paths.clone(), lang));
            let remote = Arc::new(RemoteCoordinator::new(paths.clone()));
            if outbox_owned {
                tauri::async_runtime::block_on(remote.start(&hub));
            }
            let initial_history_choice = loop {
                match history_verification::await_initial_history_choice(&paths.data_dir) {
                    Ok(pending) => break pending,
                    Err(()) if history_verification::retry_initial_history_preparation(lang) => {}
                    Err(()) => std::process::exit(0),
                }
            };
            updater::start(app.handle(), &paths.data_dir, &paths.runtime_dir);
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
                    rec_tx.clone(),
                    settings.screen,
                    settings.ocr,
                )
                .with_ocr_models(Arc::clone(&ocr_models)),
            );

            let paused = Arc::clone(&capture_shared.paused);
            let recording_pause = Arc::new(RecordingPause::load(&paths.data_dir, Utc::now()));
            paused.store(initial_history_choice || recording_pause.deadline().is_some(), Ordering::SeqCst);
            let audio_enabled = settings.audio;
            let settings_lock = Arc::new(RwLock::new(settings));
            let settings_write_lock = Arc::new(AsyncMutex::new(()));
            let (shutdown_tx, shutdown_rx) = watch::channel(false);

            let ready_port_rx = hub.ready_port_rx();
            let uploader = Arc::new(
                Uploader::new(paths.data_dir.clone(), ready_port_rx.clone())
                    .block_unassigned_outbox(!outbox_owned)
                    .with_remote(Arc::clone(&remote))
                    .with_capture_queue(&rec_tx),
            );
            remote.attach_uploader(&uploader);
            // A switch cut off after its binding changed still has waiting records to move.
            if let Err(error) = uploader.finish_handover() {
                eprintln!("Could not move the waiting records to the new backend: {error}");
            }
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
                .with_recording_pause(Arc::clone(&recording_pause))
                .with_journal(Arc::clone(&uploader.journal)),
            );

            let notify_handle = app.handle().clone();
            let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                emit_status_changed(&notify_handle);
            });
            let _ = device::projection::PROJECTION_CHANGED.set(Arc::clone(&on_change));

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

            if RemoteCoordinator::audio_can_start(&paths.data_dir) {
                segment_cut::recover_at_launch(app.handle(), &paths.data_dir);
            }
            let audio = AudioService::start(
                &paths,
                audio_enabled,
                Arc::clone(&paused),
                Arc::clone(&on_change),
            );
            remote.attach_audio(&audio);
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
                spawn_uploader_loop(Arc::clone(&uploader), rec_rx, shutdown_rx.clone(), Arc::clone(&on_change));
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
            let status_audio = Arc::clone(&audio);
            let status_settings = Arc::clone(&settings_lock);
            let mut status_shutdown = shutdown_rx;
            let remote_handle = tauri::async_runtime::spawn(async move {
                remote_boot.set_on_change(remote_cb).await;
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    tokio::select! {
                        _ = ticker.tick() => {
                            if let Some(session) = remote_boot.session().await {
                                if !session.is_frozen().await {
                                    let report = agent_command::collector_report(
                                        status_settings.read().await.audio, &status_audio.snapshot(), &status_uploader.status().await,
                                    );
                                    let _ = session.send("collector.status", report, std::time::Duration::from_secs(15)).await;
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
                recording_pause,
                agent_control: agent_command::AgentControl::new(),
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

            tray::setup(app, lang)?;
            app.manage(Arc::clone(&state));
            let cut_task = tauri::async_runtime::spawn(segment_cut::run(app.handle().clone(), Arc::clone(&state), state.shutdown_tx.subscribe()));
            if let Ok(mut handles) = state.bg_handles.lock() { handles.push(cut_task); }
            let cwd = std::env::current_dir().unwrap_or_default();
            let archives = if agent_command::is_open_arg(&startup_args) { Vec::new() }
                else { wechat_import::paths(std::env::args_os().skip(1), &cwd) };
            wechat_import::Service::start(app.handle(), &state.paths.data_dir, archives);
            emit_status_changed(app.handle());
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
                        change_recording_pause(&timer_app, &timer_state, PauseAction::Expire);
                    })
                    .await;
            });
            if let Ok(mut handles) = state.bg_handles.lock() {
                handles.push(timer);
                handles.push(capture_sampler);
                handles.push(tauri::async_runtime::spawn(language_sync::run(Arc::clone(&state), app.handle().clone())));
                handles.push(tauri::async_runtime::spawn(agent_command::report_status(Arc::clone(&state))));
                #[cfg(windows)]
                handles.push(tauri::async_runtime::spawn(device::discovery::advertise(Arc::clone(&state))));
            }

            if !agent_command::open_arg(app.handle(), &startup_args)
                && (initial_history_choice || !startup_args.iter().any(|a| a == "--autostart")
                    || startup_args.iter().any(|a| a == "--show")
                    || std::env::var("TACIT_SHOW_WINDOW").ok().as_deref() == Some("1"))
            {
                open_or_focus_window(app.handle());
            }

            Ok(())
        })
        .build(context)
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
