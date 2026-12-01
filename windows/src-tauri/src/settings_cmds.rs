use crate::config::{
    atomic_write, current_configured_port, read_token, AppPaths, ConfiguredPort, APP_VERSION,
};
use crate::hub_supervisor::{configure_no_window, HubState};
use crate::plugins::RunResult;
use crate::{emit_status_changed, AppState, StatusSnapshot};
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc};
use std::time::Duration;
use tauri::{AppHandle, State};
use tokio::process::Command;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LocalSpaceKind {
    ViewerCache,
    OriginalAudio,
}

#[derive(serde::Deserialize)]
pub(crate) struct ConfirmedAudioFiles {
    scope: String,
    files: std::collections::HashSet<String>,
}

#[tauri::command]
pub(crate) async fn settings_local_space(
    state: State<'_, Arc<AppState>>,
    kind: LocalSpaceKind,
    reclaim: bool,
    selection: Option<ConfirmedAudioFiles>,
) -> Result<Value, String> {
    match kind {
        LocalSpaceKind::ViewerCache => {
            let (bytes, freed_bytes) = state.remote.viewer_cache_space(reclaim).await?;
            Ok(json!({ "bytes": bytes, "freedBytes": freed_bytes, "incomplete": false }))
        }
        LocalSpaceKind::OriginalAudio => {
            let route = state.remote.audio_cleanup_route().await?.1;
            if reclaim && selection.as_ref().map(|s| &s.scope) != Some(&route.scope) {
                return Err("local_space_changed".into());
            }
            let devices = route.device.as_slice();
            let candidates = state.audio.local_originals(devices.to_vec()).await?;
            let confirmed =
                crate::hub_api::saved_audio_transcripts(state.inner(), candidates.unverified_ids()).await;
            let samples = if candidates.needs_sample_check() {
                crate::hub_api::pending_audio_samples(state.inner()).await
            } else { None };
            // Network checks may take time. Reacquire the route and keep it through the final scan and unlink.
            let (_switch_lock, current) = state.remote.audio_cleanup_route().await?;
            if current != route { return Err("local_space_changed".into()); }
            let result = if reclaim {
                let selected = selection.ok_or("local_space_changed")?;
                state.audio.reclaim_originals(devices.to_vec(), confirmed, samples, selected.files).await?
            } else {
                candidates.space(devices, &confirmed, samples.as_ref())
            };
            Ok(json!({ "bytes": result.bytes, "freedBytes": result.freed_bytes, "incomplete": result.incomplete,
                       "selection": { "scope": route.scope, "files": result.file_tokens } }))
        }
    }
}

pub(crate) fn language_preference(paths: &AppPaths) -> String {
    crate::locale::preference(&paths.data_dir)
        .map_or("auto", |lang| lang.code())
        .into()
}

#[tauri::command]
pub(crate) fn settings_local(state: State<'_, Arc<AppState>>) -> Value {
    json!({
        "language": language_preference(&state.paths),
        "version": APP_VERSION,
        // 后台已确认就绪时用它实际监听的端口；还没起来时显示配置的端口（RA_PORT=0 这种临时端口此时未知）。
        "port": state.hub.ready_port().or(match current_configured_port(&state.paths.data_dir) {
            ConfiguredPort::Fixed(port) => Some(port),
            ConfiguredPort::Ephemeral => None,
        })
    })
}

#[tauri::command]
pub(crate) fn settings_language(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    language: String,
) -> Result<(), String> {
    if !matches!(language.as_str(), "auto" | "zh" | "en") {
        return Err("invalid_language".into());
    }
    atomic_write(
        &state.paths.data_dir.join("ui-language"),
        language.as_bytes(),
    )
    .map_err(|_| "language_save_failed".to_string())?;
    // Status text, the tray menu and the window follow the new language without a restart.
    crate::language_changed(&app);
    Ok(())
}

#[tauri::command]
pub(crate) async fn settings_run_source(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    source: String,
) -> Result<StatusSnapshot, String> {
    let settings = state.settings.read().await.clone();
    let enabled = match source.as_str() {
        "screen" => settings.screen,
        "agent-sessions" => settings.agent_sessions,
        "browser" => settings.browser,
        "audio" => settings.audio,
        _ => return Err("unknown_source".into()),
    };
    if !enabled || state.paused.load(Ordering::SeqCst) || state.quitting.load(Ordering::SeqCst) {
        return Err("source_inactive".into());
    }
    let has_backend = if state.remote.is_remote().await {
        state.remote.session().await.is_some()
    } else {
        state.hub.ready_port().is_some()
    };
    if !has_backend {
        return Err("background_unavailable".into());
    }
    if source == "audio" {
        // "Run now" for recording means: check retention and deletion requests with the background service now.
        state.audio.wake_sync();
    } else if source == "screen" {
        request_upload(&state).await?;
        emit_status_changed(&app);
    } else {
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || emit_status_changed(&app));
        match state.plugins.run_checked(&source, None, true, &on_change).await {
            RunResult::Done => {}
            RunResult::Failed => return Err("source_failed".into()),
            RunResult::Skipped | RunResult::Cancelled => return Err("source_inactive".into()),
        }
    }
    Ok(state.snapshot().await)
}

#[tauri::command]
pub(crate) async fn settings_sync_all(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<StatusSnapshot, String> {
    let has_backend = if state.remote.is_remote().await {
        state.remote.session().await.is_some()
    } else {
        state.hub.ready_port().is_some()
    };
    if state.quitting.load(Ordering::SeqCst) || !has_backend {
        return Err("background_unavailable".into());
    }
    // Read what can be read, then send everything: both must finish for the sync to count as done.
    let sources = if state.paused.load(Ordering::SeqCst) {
        Ok(())
    } else {
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || emit_status_changed(&app));
        state.plugins.run_enabled(None, false, on_change).await
    };
    let upload = request_upload(&state).await;
    sources?;
    upload?;
    Ok(state.snapshot().await)
}

// Use the uploader's existing queue, so a manual run cannot drain a batch
// concurrently with its timer or the capture thread. Done means delivered.
async fn request_upload(state: &AppState) -> Result<(), String> {
    state
        .uploader
        .flush_receipt(&state.capture_shared.on_records, Duration::from_secs(30))
        .await
        .map_err(|_| "upload_unavailable".to_string())
}

#[tauri::command]
pub(crate) async fn settings_import_history(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    range: String,
) -> Result<(), String> {
    let since = match range.as_str() {
        "recent" => (chrono::Utc::now() - chrono::Duration::days(7))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        "all" => "1990-01-01T00:00:00Z".into(),
        _ => return Err("invalid_import_range".into()),
    };
    if state.paused.load(Ordering::SeqCst) || state.quitting.load(Ordering::SeqCst) {
        return Err("source_inactive".into());
    }
    let has_backend = if state.remote.is_remote().await {
        state.remote.session().await.is_some()
    } else {
        state.hub.ready_port().is_some()
    };
    if !has_backend {
        return Err("background_unavailable".into());
    }
    let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || emit_status_changed(&app));
    run_history_plugins(&state, &since, on_change).await
}

async fn run_history_plugins(
    state: &AppState,
    since: &str,
    on_change: Arc<dyn Fn() + Send + Sync>,
) -> Result<(), String> {
    state.plugins.import_enabled(since, on_change).await
}

/// For diagnostics: a fixed category for the background service, never the message text.
/// A failure Tacit recognises (for example a missing database key) keeps its own category.
fn background_category(hub: &HubState) -> &'static str {
    match hub {
        HubState::Running => "running",
        HubState::Starting => "starting",
        HubState::Failed { message } => {
            crate::locale::message_code(message).unwrap_or("background_unavailable")
        }
    }
}

#[tauri::command]
pub(crate) async fn settings_diagnostic(state: State<'_, Arc<AppState>>) -> Result<Value, String> {
    let snapshot = state.snapshot().await;
    let hub = background_category(&snapshot.hub);
    let agent = state.plugins.status("agent-sessions").await;
    let browser = state.plugins.status("browser").await;
    let screen = state.uploader.status().await;
    Ok(json!({
        "version": APP_VERSION,
        "background_service": hub,
        "paused": snapshot.paused,
        "sources": snapshot.settings,
        "agent_sessions": { "running": agent.running, "failed": agent.error.is_some() },
        "browser": { "running": browser.running, "failed": browser.error.is_some() },
        "screen": { "sent": screen.accepted_total, "queued_batches": screen.outbox_files,
            "failed": screen.last_error.is_some() }
    }))
}

#[tauri::command]
pub(crate) async fn settings_export_keys(
    state: State<'_, Arc<AppState>>,
) -> Result<String, String> {
    let paths = &state.paths;
    let mut command = Command::new(&paths.bun_exe);
    configure_no_window(&mut command);
    command
        .arg(paths.hub_cli())
        .args(["keys", "export"])
        .env("RA_DATA_DIR", &paths.data_dir)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(15), command.output())
        .await
        .map_err(|_| "backup_failed")?
        .map_err(|_| "backup_failed")?;
    if !output.status.success() || output.stdout.is_empty() {
        return Err("backup_failed".into());
    }
    String::from_utf8(output.stdout).map_err(|_| "backup_failed".into())
}

#[tauri::command]
pub(crate) fn settings_open_status(
    state: State<'_, Arc<AppState>>,
    section: Option<String>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

        let dir = &state.paths.data_dir;
        let port = state.hub.ready_port().ok_or("background_unavailable")?;
        let token = read_token(dir).ok_or("background_unavailable")?;
        let mut url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}/"))
            .map_err(|_| "cannot_open_status")?;
        url.query_pairs_mut().append_pair("token", &token);
        let query = url.query().ok_or("cannot_open_status")?;
        let suffix = if section.as_deref() == Some("usage") {
            "&usage"
        } else {
            ""
        };
        let fragment = format!("{query}&status{suffix}");
        url.set_query(None);
        url.set_fragment(Some(&fragment));
        let url: Vec<u16> = std::ffi::OsStr::new(url.as_str())
            .encode_wide()
            .chain([0])
            .collect();
        let result = unsafe {
            ShellExecuteW(
                null_mut(),
                null(),
                url.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        (result as isize > 32)
            .then_some(())
            .ok_or("cannot_open_status".into())
    }
    #[cfg(not(windows))]
    {
        let _ = (state, section);
        Err("cannot_open_status".into())
    }
}

/// The background answers 400 for a configuration it refuses and 409 while another test is running.
fn model_test_error(status: u16) -> &'static str {
    match status {
        400 => "model_test_invalid",
        409 => "model_test_busy",
        _ => "model_test_failed",
    }
}

#[tauri::command]
pub(crate) async fn settings_test_model(
    state: State<'_, Arc<AppState>>,
    body: Value,
    language: String,
) -> Result<Value, String> {
    if state.remote.is_remote().await {
        let session = state
            .remote
            .session()
            .await
            .ok_or_else(|| "background_unavailable".to_string())?;
        let reply = session
            .send("settings.models.test", body, Duration::from_secs(76))
            .await
            .map_err(|_| "model_test_failed".to_string())?;
        if reply.status < 200 || reply.status >= 300 {
            return Err(model_test_error(reply.status).into());
        }
        return Ok(reply.body);
    }
    let dir = &state.paths.data_dir;
    let port = state.hub.ready_port().ok_or("background_unavailable")?;
    let token = read_token(dir).ok_or("background_unavailable")?;
    // The Hub allows up to 75s on this endpoint. The shared bridge times out after 15s.
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(76))
        .build()
        .map_err(|_| "model_test_failed")?
        .post(format!("http://127.0.0.1:{port}/v1/settings/models/test"))
        .bearer_auth(token)
        .header(
            reqwest::header::ACCEPT_LANGUAGE,
            if language == "zh" { "zh" } else { "en" },
        )
        .json(&body)
        .send()
        .await
        .map_err(|_| "model_test_failed")?;
    let status = response.status();
    if !status.is_success() {
        return Err(model_test_error(status.as_u16()).into());
    }
    response
        .json()
        .await
        .map_err(|_| "model_test_failed".into())
}

#[cfg(test)]
mod tests {
    use super::{background_category, model_test_error};
    use crate::hub_supervisor::{startup_message_for_code, HubState};
    use crate::locale::Lang;

    #[test]
    fn diagnostics_keep_the_failure_category_of_a_background_that_would_not_start() {
        let failed = |code, lang| HubState::Failed { message: startup_message_for_code(Some(code), lang) };
        assert_eq!(background_category(&failed("db_key_missing", Lang::Zh)), "db_key_missing");
        assert_eq!(background_category(&failed("db_migration_failed", Lang::En)), "db_migration_failed");
        assert_eq!(background_category(&failed("port_in_use", Lang::En)), "port_in_use");
        assert_eq!(
            background_category(&HubState::Failed { message: "something unrecognised".into() }),
            "background_unavailable"
        );
        assert_eq!(background_category(&HubState::Running), "running");
        assert_eq!(background_category(&HubState::Starting), "starting");
    }

    #[test]
    fn model_test_failures_keep_invalid_configuration_and_busy_apart() {
        assert_eq!(model_test_error(400), "model_test_invalid");
        assert_eq!(model_test_error(409), "model_test_busy");
        assert_eq!(model_test_error(500), "model_test_failed");
        assert_eq!(model_test_error(401), "model_test_failed");
    }
}
