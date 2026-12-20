use crate::config::{
    atomic_write, current_configured_port, read_token, AppPaths, ConfiguredPort, APP_VERSION,
};
use crate::hub_supervisor::{configure_no_window, HubState};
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

/// Offered only after the backend failed to start. A working one is never stopped by this.
#[tauri::command]
pub(crate) async fn prepare_backend_again(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    if matches!(state.hub.state().await, HubState::Failed { .. }) {
        state.hub.prepare_again();
    }
    Ok(())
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
pub(crate) fn settings_local(app: AppHandle, state: State<'_, Arc<AppState>>) -> Value {
    json!({
        "language": language_preference(&state.paths),
        "version": APP_VERSION,
        "updaterConfigured": crate::updater::updater_configured(&app),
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
    if matches!(source.as_str(), "agent-sessions" | "browser") && !state.paths.runtime_components_available() {
        return Err("bundle_incomplete".into());
    }
    if source == "audio" {
        // "Run now" for recording means: check retention and deletion requests with the background service now.
        state.audio.wake_sync();
    } else if source == "screen" {
        request_upload(&state).await?;
        emit_status_changed(&app);
    } else {
        let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || emit_status_changed(&app));
        state.plugins.run_to_completion(&source, None, &on_change).await?;
    }
    Ok(state.snapshot().await)
}

#[derive(serde::Serialize)]
pub(crate) struct SyncAllResult {
    snapshot: StatusSnapshot,
    receipt: crate::plugins::HistoryImportResult,
}

#[tauri::command]
pub(crate) async fn settings_sync_all(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<SyncAllResult, String> {
    let has_backend = if state.remote.is_remote().await {
        state.remote.session().await.is_some()
    } else {
        state.hub.ready_port().is_some()
    };
    if state.quitting.load(Ordering::SeqCst) || !has_backend {
        return Err("background_unavailable".into());
    }
    // Read what can be read, then send everything. A source that fails is named in the receipt, like on the Mac;
    // sending must finish for the sync to count as done.
    let on_change: Arc<dyn Fn() + Send + Sync> = Arc::new(move || emit_status_changed(&app));
    let sources = state.plugins.read_enabled(None, false, on_change).await;
    let upload = request_upload(&state).await;
    let receipt = sources?;
    upload?;
    Ok(SyncAllResult { snapshot: state.snapshot().await, receipt })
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
) -> Result<crate::plugins::HistoryImportResult, String> {
    let since = match range.as_str() {
        "recent" => (chrono::Utc::now() - chrono::Duration::days(7))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        "all" => "1990-01-01T00:00:00Z".into(),
        _ => return Err("invalid_import_range".into()),
    };
    if state.quitting.load(Ordering::SeqCst) {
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
    state.plugins.import_enabled(&since, on_change).await
}

#[cfg(windows)]
fn windows_build() -> Option<u32> {
    #[repr(C)]
    struct Version {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform: u32,
        service_pack: [u16; 128],
    }
    // RtlGetVersion reports the running build regardless of the application's compatibility manifest.
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(version: *mut Version) -> i32;
    }
    let mut version = Version {
        size: std::mem::size_of::<Version>() as u32,
        major: 0, minor: 0, build: 0, platform: 0, service_pack: [0; 128],
    };
    (unsafe { RtlGetVersion(&mut version) } == 0).then_some(version.build)
}

#[cfg(not(windows))]
fn windows_build() -> Option<u32> { None }

fn diagnostic_system() -> Value {
    json!({ "platform": "Windows", "build": windows_build() })
}

#[tauri::command(async)]
pub(crate) fn diagnostic_button(state: State<'_, Arc<AppState>>, button: String) {
    state.uploader.journal.note_button(&button);
}

#[tauri::command]
pub(crate) fn diagnostic_report_context(state: State<'_, Arc<AppState>>, from_ms: i64, to_ms: i64) -> Value {
    let (buttons, incomplete) = crate::operation_trace::recent_buttons(&state.paths.data_dir, from_ms, to_ms);
    json!({ "version": APP_VERSION, "system": diagnostic_system(), "buttons": buttons, "incomplete": incomplete })
}

#[tauri::command]
pub(crate) fn diagnostic_open_issue(url: String) -> Result<(), String> {
    const ISSUE: &str = "https://github.com/JinSooo/tacit/issues/new?";
    if url.len() > 1800 || !url.starts_with(ISSUE) || !url.is_ascii() || url.bytes().any(|byte| byte <= b' ') {
        return Err("cannot_open_issue".into());
    }
    crate::shell::open(url).then_some(()).ok_or_else(|| "cannot_open_issue".into())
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

fn diagnostic_logs(dir: &std::path::Path) -> Vec<Value> {
    let logs = dir.join("logs");
    if !std::fs::symlink_metadata(&logs).is_ok_and(|meta| meta.is_dir() && !crate::config::is_redirected(&meta)) {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(logs) else { return Vec::new() };
    let mut files: Vec<_> = entries.flatten().collect();
    files.sort_by_key(|entry| entry.file_name());
    files.into_iter().filter_map(|entry| {
        let name = entry.file_name();
        let name = name.to_str()?;
        let plain = name.strip_suffix(".gz").unwrap_or(name);
        if !plain.ends_with(".log") && !plain.rsplit_once(".log.").is_some_and(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) {
            return None;
        }
        let meta = std::fs::symlink_metadata(entry.path()).ok()?;
        if !meta.is_file() || crate::config::is_redirected(&meta) {
            return None;
        }
        let modified = chrono::DateTime::<chrono::Utc>::from(meta.modified().ok()?).to_rfc3339();
        let fixed_name = matches!(name, "hub.log" | "distill.log" | "collector.log" | "setup.log").then_some(name);
        Some(json!({ "name": fixed_name, "bytes": meta.len(), "modified_at": modified }))
    }).collect()
}

/// Read only small, regular status files. The preview allows only fixed categories and typed fields.
fn diagnostic_status_file(dir: &std::path::Path, name: &str) -> Option<Value> {
    use std::io::Read;
    const LIMIT: u64 = 4096;
    let path = dir.join(name);
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || crate::config::is_redirected(&meta) || meta.len() > LIMIT {
        return None;
    }
    let mut data = Vec::new();
    std::fs::File::open(path).ok()?.take(LIMIT + 1).read_to_end(&mut data).ok()?;
    if data.len() as u64 > LIMIT {
        return None;
    }
    serde_json::from_slice(&data).ok()
}

fn diagnostic_startup_error(dir: &std::path::Path) -> Option<&'static str> {
    let status = diagnostic_status_file(dir, "hub-startup-error.json")?;
    Some(match status["code"].as_str()? {
        "db_key_missing" => "db_key_missing",
        "db_key_unreadable" => "db_key_unreadable",
        "master_key_unreadable" => "master_key_unreadable",
        "db_open_failed" => "db_open_failed",
        "db_migration_failed" => "db_migration_failed",
        "port_in_use" => "port_in_use",
        _ => "unknown",
    })
}

fn diagnostic_setup(dir: &std::path::Path, events: &[Value]) -> Option<Value> {
    let status = diagnostic_status_file(dir, "setup-status.json");
    let row = status.as_ref().filter(|value| value["ok"].is_boolean())
        .or_else(|| events.iter().rev().find(|event| event["code"] == "setup_finished" && event["component"] == "setup"))?;
    let at = chrono::DateTime::parse_from_rfc3339(row["at"].as_str()?).ok()?.to_rfc3339();
    let version = |key: &str| row[key].as_str().filter(|value| {
        value.len() <= 23 && value.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')
    });
    let reason = match row["reason"].as_str().or_else(|| row["name"].as_str()) {
        Some("bundle_incomplete") => Some("bundle_incomplete"),
        Some("database") => Some("database"),
        Some("background_blocked") => Some("background_blocked"),
        Some("service_unhealthy") => Some("service_unhealthy"),
        Some("port_in_use") => Some("port_in_use"),
        Some("dependencies") => Some("dependencies"),
        Some(_) => Some("unknown"),
        None => None,
    };
    Some(json!({
        "at": at, "version": version("version"), "build": version("build"),
        "ok": row["ok"].as_bool()?, "reason": reason, "exit_code": row["exit_code"].as_i64(),
    }))
}

pub(crate) fn delivery_problem_text(problem: &str, quarantined: u64, lang: crate::locale::Lang) -> Option<String> {
    Some(match problem {
        "outbox_quarantined" if lang == crate::locale::Lang::Zh => {
            return Some(format!("已隔离 {quarantined} 条损坏的待发送记录。"));
        }
        "outbox_quarantined" => "Damaged pending records were quarantined.",
        "outbox_degraded" => lang.pick(
            "待发送记录无法安全保存，请检查磁盘空间和数据目录；暂时只在内存中重试。",
            "Pending records are being retried in memory. Check disk space and access to the data folder.",
        ),
        "incomplete_receipt" => lang.pick("后台未确认完整接收，待发送记录已保留。",
            "The background service didn't confirm receipt of all records. Pending records are kept."),
        "needs_direct" => lang.pick("待发送队列中有记录需要直连上传。",
            "Some pending records need a direct connection to upload."),
        "remote_network" => lang.pick("远端后台暂不可用，待发送记录已保留。",
            "The remote background service is temporarily unavailable. Pending records are kept."),
        "remote_credentials" => lang.pick("远端后台连接凭据不可用，待发送记录已保留。",
            "Background service credentials are unavailable. Pending records are kept."),
        "upload_too_large" => lang.pick("待发送记录超过上传大小限制。", "Pending records exceed the upload size limit."),
        "binding_corrupt" => lang.pick("后台连接配置无法读取，待发送记录已保留。",
            "The background service connection settings couldn't be read. Pending records are kept."),
        "upload_rejected" => lang.pick("后台服务拒绝了记录。", "The background service rejected the records."),
        "network" => lang.pick("连不上后台服务", "Can't reach the background service."),
        "access_token_missing" => lang.pick("找不到后台服务的访问凭证。", "Restart Tacit to restore the background service credentials."),
        _ => return None,
    }.to_string())
}

#[tauri::command]
pub(crate) async fn settings_diagnostic(
    state: State<'_, Arc<AppState>>,
    reloads: State<'_, crate::page_reloads::PageReloads>,
) -> Result<Value, String> {
    let snapshot = state.snapshot().await;
    let hub = background_category(&snapshot.hub);
    let upload = state.uploader.status().await;
    let dir = state.paths.data_dir.clone();
    let (logs, events, startup_error, setup) = tokio::task::spawn_blocking(move || {
        let events = crate::diagnostic_log::recent_events(&dir);
        let startup = diagnostic_startup_error(&dir);
        let setup = diagnostic_setup(&dir, &events);
        (diagnostic_logs(&dir), events, startup, setup)
    }).await.map_err(|_| "diagnostics_unavailable")?;
    Ok(json!({
        "version": APP_VERSION,
        "system": diagnostic_system(),
        "architecture": std::env::consts::ARCH,
        "logs": logs,
        "recent_events": events,
        "page_reloads": reloads.inner(),
        "background_service": hub,
        "startup_error": startup_error,
        "setup": setup,
        "micQuietLevels": state.audio.shared.mic_quiet_levels.lock().unwrap().diagnostic(),
        "recording": {
            "updated_at": chrono::Utc::now().to_rfc3339(),
            "waiting": upload.waiting,
            "sent": upload.accepted_total,
            "rejected": upload.rejected_total,
            "dropped": upload.dropped_memory,
            "outbox_bytes": upload.outbox_bytes,
            "outbox_dropped": upload.outbox_dropped,
            "outbox_quarantined": upload.outbox_quarantined,
            "save_error": if snapshot.remote.binding_error.as_deref() == Some("binding_corrupt") {
                Some("binding_corrupt")
            } else { snapshot.delivery.problem },
            "transcription": snapshot.settings.audio.then(|| json!({ "pending": snapshot.audio.pending, "failed": snapshot.audio.failed })),
            "outbox_degraded": upload.outbox_degraded,
        },
    }))
}

#[tauri::command]
pub(crate) async fn settings_export_keys(
    state: State<'_, Arc<AppState>>,
) -> Result<String, String> {
    let paths = &state.paths;
    if !paths.runtime_components_available() {
        return Err("bundle_incomplete".into());
    }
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
    let port = state.hub.ready_port().ok_or("background_unavailable")?;
    let token = read_token(&state.paths.data_dir).ok_or("background_unavailable")?;
    let mut url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}/")).map_err(|_| "cannot_open_status")?;
    url.query_pairs_mut().append_pair("token", &token);
    let query = url.query().ok_or("cannot_open_status")?;
    let suffix = if section.as_deref() == Some("usage") { "&usage" } else { "" };
    let fragment = format!("{query}&status{suffix}");
    url.set_query(None);
    url.set_fragment(Some(&fragment));
    crate::shell::open(url.as_str()).then_some(()).ok_or_else(|| "cannot_open_status".into())
}

#[tauri::command]
pub(crate) async fn settings_test_model(
    state: State<'_, Arc<AppState>>,
    body: Value,
    language: String,
) -> Result<Value, String> {
    crate::openrouter::test_model(&state, body, &language).await
}

#[cfg(test)]
mod tests {
    use super::{background_category, delivery_problem_text, diagnostic_setup, diagnostic_startup_error};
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
    fn diagnostics_keep_safe_startup_and_setup_status() {
        let dir = tempfile::tempdir().unwrap();
        let startup = dir.path().join("hub-startup-error.json");
        std::fs::write(&startup, r#"{"code":"port_in_use","message":"fixture private detail"}"#).unwrap();
        assert_eq!(diagnostic_startup_error(dir.path()), Some("port_in_use"));
        std::fs::write(&startup, r#"{"code":"fixture private detail"}"#).unwrap();
        assert_eq!(diagnostic_startup_error(dir.path()), Some("unknown"));

        std::fs::write(dir.path().join("setup-status.json"), r#"{
            "at":"2026-01-01T09:00:00Z","version":"2.3.4","build":"567","ok":false,"exit_code":-1,
            "reason":"port_in_use","stderr":"fixture private detail"
        }"#).unwrap();
        let setup = diagnostic_setup(dir.path(), &[]).unwrap();
        assert_eq!(setup["reason"], "port_in_use");
        assert_eq!(setup["exit_code"], -1);
        assert!(setup.get("stderr").is_none());
    }

    #[test]
    fn save_problem_explains_quarantine_count_and_memory_retry() {
        assert_eq!(delivery_problem_text("outbox_quarantined", 3, Lang::Zh).as_deref(),
            Some("已隔离 3 条损坏的待发送记录。"));
        assert_eq!(delivery_problem_text("outbox_degraded", 0, Lang::Zh).as_deref(),
            Some("待发送记录无法安全保存，请检查磁盘空间和数据目录；暂时只在内存中重试。"));
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScreenExclusions {
    active: Option<Vec<crate::exclusions::Rule>>,
    recent_apps: Vec<String>,
}

#[tauri::command]
pub(crate) fn screen_exclusions(state: tauri::State<'_, Arc<AppState>>) -> ScreenExclusions {
    ScreenExclusions {
        active: crate::config::load_exclusions(&state.paths.data_dir).map(|rules| rules.active),
        recent_apps: state.capture_shared.recent_apps(),
    }
}

#[tauri::command]
pub(crate) async fn set_screen_exclusion(
    state: tauri::State<'_, Arc<AppState>>,
    kind: crate::exclusions::Kind,
    value: String,
    excluded: bool,
) -> Result<ScreenExclusions, &'static str> {
    let _serial = state.settings_write_lock.lock().await;
    let mut rules = crate::config::load_exclusions(&state.paths.data_dir).ok_or("unreadable_exclusions")?;
    rules.set(kind, &value, excluded, chrono::Utc::now().timestamp_millis())?;
    crate::config::save_exclusions(&state.paths.data_dir, &rules).map_err(|_| "exclusions_save_failed")?;
    state.plugins.cancel_plugin("browser");
    Ok(ScreenExclusions { active: Some(rules.active), recent_apps: state.capture_shared.recent_apps() })
}

#[tauri::command]
pub(crate) async fn pick_exclusion_app(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
) -> Result<Option<String>, &'static str> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|_| "invalid_app")?.0 as usize;
        tauri::async_runtime::spawn_blocking(move || {
            let Some(path) = crate::history_verification::pick_local_path(owner, false)? else { return Ok(None) };
            let name = std::path::Path::new(&path).file_name().and_then(|name| name.to_str()).ok_or("invalid_app")?;
            let name = name.to_lowercase();
            if !name.ends_with(".exe") {
                return Err("invalid_app");
            }
            Ok(Some(name))
        }).await.map_err(|_| "invalid_app")?
    }
    #[cfg(not(windows))]
    Err("invalid_app")
}
