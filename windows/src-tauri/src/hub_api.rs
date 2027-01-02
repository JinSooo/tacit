//! Window bridge between the NSH UI and either the local Hub (loopback HTTP + admin token)
//! or a paired remote Hub (encrypted Device Protocol v1 + encrypted ProjectionCache).

use crate::audio::{PendingSamples, SavedTranscript};
use crate::config::{read_device_id, read_token};
use crate::device::pairing::ParsedInvitation;
use crate::device::session::{retry_after_seconds, SessionChannel};
use crate::device::switch::{CheckedTarget, RemoteBackendSnapshot, SwitchPreview};
use crate::diagnostic_log;
use crate::hub_supervisor::configure_no_window;
use crate::remote_ops::{remote_request, request_timeout};
use crate::AppState;
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Local, NaiveDate, Utc};
use reqwest::{Client, Method};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as SyncMutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Emitter, State, Window};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};

#[derive(Serialize)]
pub(crate) struct HubResponse {
    pub(crate) status: u16,
    pub(crate) body: Value,
}

fn valid_path(path: &str) -> bool {
    path.strip_prefix("/v1/").is_some_and(|tail| {
        tail.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-._~:%".contains(&b))
                && !part.to_ascii_lowercase().contains("%2e")
        })
    })
}

/// The only port the window bridge may use in local mode: the one the managed backend announced and
/// identified as this data directory's backend. `None` means no request leaves the process.
fn ready_target(ready_port: Option<u16>) -> Result<u16, &'static str> {
    ready_port.ok_or("background_unavailable")
}

/// A note or a correction written in this window. It belongs to this computer, whatever the window sent.
pub(super) fn is_manual(body: &Option<Value>) -> bool {
    body.as_ref().and_then(|value| value["source"].as_str()).is_some_and(|source| source.starts_with("manual."))
}

fn device_backup_access(path: &str) -> bool {
    path.starts_with("/v1/settings/devices/") && path.ends_with("/backup")
}

fn mcp_access(path: &str) -> bool {
    path == "/v1/settings/mcp" || path.starts_with("/v1/settings/mcp/")
}

fn owner_only(path: &str) -> bool {
    mcp_access(path) || device_backup_access(path) || path.starts_with("/v1/media/")
        || path == "/v1/saved-passages" || path.starts_with("/v1/saved-passages/")
}

fn take_expected_generation(
    method: &Method, path: &str, query: &mut BTreeMap<String, String>, body: &mut Option<Value>,
) -> Result<Option<u64>, &'static str> {
    let bound_read = *method == Method::GET && path.starts_with("/v1/records/")
        && matches!(path.rsplit('/').next(), Some("quote" | "agent-reads"));
    let recent_deletion = *method == Method::POST
        && matches!(path, "/v1/privacy/forget/preview" | "/v1/privacy/forget");
    let quote_marks = path == "/v1/quote-marks" || path.starts_with("/v1/quote-marks/");
    let diagnostic_case = (*method == Method::POST && path == "/v1/diagnostic-cases")
        || (*method == Method::GET && path.starts_with("/v1/diagnostic-cases/"));
    let segment_write = *method != Method::GET && path.starts_with("/v1/days/") && path.contains("/segments/");
    let audio_cut = *method == Method::POST && matches!(path,
        "/v1/audio/cut/preview" | "/v1/audio/cut/status" | "/v1/audio/cut/commit" | "/v1/audio/cut/cancel");
    let generation = query.remove("backend_generation");
    if let Some(fields) = body.as_mut().and_then(Value::as_object_mut) {
        fields.remove("backend_generation");
    }
    if generation.is_some() || bound_read || recent_deletion || quote_marks || diagnostic_case || segment_write || audio_cut || owner_only(path) {
        generation.and_then(|value| value.parse::<u64>().ok()).map(Some).ok_or("background_unavailable")
    } else {
        Ok(None)
    }
}

pub(crate) async fn request(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<BTreeMap<String, String>>,
    body: Option<Value>,
) -> Result<HubResponse, String> {
    if !valid_path(path) {
        return Err("invalid_api_path".into());
    }
    let mut query = query.unwrap_or_default();
    let mut body = body;
    if let Some(generation) = take_expected_generation(&method, path, &mut query, &mut body)? {
        let binding = state.remote.live_read_binding().await
            .filter(|&(current, _)| current == generation).ok_or("background_unavailable")?;
        if binding.1 && owner_only(path) {
            return Err("background_unavailable".into());
        }
        let reply = if binding.1 {
            remote_request(state, method, path, Some(&query), body, Some(binding)).await?
        } else {
            let port = ready_target(state.hub.ready_port())?;
            let token = read_token(&state.paths.data_dir).ok_or("background_unavailable")?;
            if state.remote.live_read_binding().await != Some(binding) {
                return Err("background_unavailable".into());
            }
            let reply = local_request_to(state, method, path, Some(query), body, port, &token).await?;
            if state.hub.ready_port() != Some(port) || read_token(&state.paths.data_dir).as_ref() != Some(&token) {
                return Err("background_unavailable".into());
            }
            reply
        };
        return (state.remote.live_read_binding().await == Some(binding))
            .then_some(reply).ok_or_else(|| "background_unavailable".into());
    }
    if state.remote.is_remote().await {
        return remote_request(state, method, path, Some(&query), body, None).await;
    }
    query.remove("sync_search");
    local_request(state, method, path, Some(query), body).await
}

async fn local_request(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<BTreeMap<String, String>>,
    body: Option<Value>,
) -> Result<HubResponse, String> {
    // Never send the admin token to an unverified service on loopback.
    let port = ready_target(state.hub.ready_port())?;
    let token = read_token(&state.paths.data_dir).ok_or("background_unavailable")?;
    local_request_to(state, method, path, query, body, port, &token).await
}

async fn local_request_to(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<BTreeMap<String, String>>,
    mut body: Option<Value>,
    port: u16,
    token: &str,
) -> Result<HubResponse, String> {
    static CLIENT: OnceLock<Result<Client, reqwest::Error>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(2))
                .build()
        })
        .as_ref()
        .map_err(|_| "background_unavailable")?;
    let directory = &state.paths.data_dir;
    if method == Method::POST && path == "/v1/records" && is_manual(&body) {
        let device = read_device_id(directory).ok_or("background_unavailable")?;
        if let Some(record) = body.as_mut() {
            record["device"] = json!(device);
        }
    }
    let timeout = request_timeout(&method, path, false);
    let sample = method == Method::GET && path.starts_with("/v1/audio/samples/");
    let organize = (method == Method::GET && path == "/v1/distill/requests")
        .then(|| query.as_ref()?.get("request").cloned()).flatten();
    let mut outgoing = client
        .request(method, format!("http://127.0.0.1:{port}{path}"))
        .timeout(timeout)
        .bearer_auth(token)
        .header(reqwest::header::ACCEPT_LANGUAGE, state.current_lang().code());
    if let Some(query) = query {
        outgoing = outgoing.query(&query);
    }
    if let Some(body) = body {
        outgoing = outgoing.json(&body);
    }

    let request = outgoing.build().map_err(|_| "background_unavailable")?;
    let response = retry_busy(|| async {
        let request = request.try_clone().ok_or("background_unavailable")?;
        client.execute(request).await.map_err(|_| "background_unavailable")
    }, |reply| reply.status().as_u16()).await?;
    let status = response.status().as_u16();
    let mime = sample.then(|| response.headers().get(reqwest::header::CONTENT_TYPE)?.to_str().ok().map(str::to_owned)).flatten();
    let retry_after = (status == 429)
        .then(|| response.headers().get(reqwest::header::RETRY_AFTER)?.to_str().ok().map(str::to_owned))
        .flatten();
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "background_unavailable")?;
    let mut body = if let Some(mime) = mime.filter(|_| (200..300).contains(&status)) {
        json!({ "mime": mime, "data_base64": STANDARD.encode(bytes) })
    } else if bytes.is_empty() {
        Value::Null
    } else if let Ok(json) = serde_json::from_slice(&bytes) {
        json
    } else {
        Value::String(String::from_utf8_lossy(&bytes).into_owned())
    };
    if let Some(retry_after) = retry_after {
        if body.is_object() && body.get("retry_after").is_none() {
            body["retry_after"] = json!(retry_after_seconds(Some(&retry_after), Utc::now()));
        }
    }
    if let Some(id) = organize {
        if let Some(requests) = body.get_mut("requests").and_then(Value::as_array_mut) {
            requests.retain(|item| item["id"] == id && item["kind"] == "organize_now");
        }
    }
    Ok(HubResponse { status, body })
}

/// The Hub rolls back the entire operation before reporting a busy write lock.
pub(crate) async fn retry_busy<T, E, F>(send: impl Fn() -> F, status: impl Fn(&T) -> u16) -> Result<T, E>
where
    F: std::future::Future<Output = Result<T, E>>,
{
    for delay in [1, 2] {
        let reply = send().await?;
        if status(&reply) != 503 {
            return Ok(reply);
        }
        drop(reply);
        tokio::time::sleep(Duration::from_secs(delay)).await;
    }
    send().await
}

pub(crate) async fn pending_audio_samples(state: &AppState) -> Option<PendingSamples> {
    let (device, reply) = if state.remote.is_remote().await {
        let session = state.remote.session().await?;
        if session.channel().await == SessionChannel::Offline { return None; }
        let reply = session.send("audio.sync", json!({}), Duration::from_secs(8)).await.ok()?;
        (session.device_id().await, (reply.status == 200).then_some(reply.body)?)
    } else {
        let device = read_device_id(&state.paths.data_dir)?;
        let query = BTreeMap::from([("device".into(), device.clone())]);
        let reply = local_request(state, Method::GET, "/v1/audio/sync", Some(query), None).await.ok()?;
        (device, (reply.status == 200).then_some(reply.body)?)
    };
    let ids = reply["sample_requests"].as_array()?.iter()
        .map(|r| r["conversation_ref"].as_str().map(str::to_owned)).collect::<Option<_>>()?;
    Some(PendingSamples { device, ids })
}

/// Verify older windows.audio records through the existing read paths. Bypass the
/// viewer LRU so an already deleted record cannot serve as delivery evidence.
pub(crate) async fn saved_audio_transcripts(
    state: &Arc<AppState>,
    ids: Vec<&str>,
) -> HashMap<String, SavedTranscript> {
    let mut confirmed = HashMap::new();
    if ids.is_empty() {
        return confirmed;
    }
    if state.remote.is_remote().await {
        let Some(session) = state.remote.session().await else { return confirmed };
        if session.channel().await == SessionChannel::Offline || session.role().await == "collect" {
            return confirmed;
        }
        let include_private = session.is_direct().await && session.role().await == "admin";
        for ids in ids.chunks(50) {
            let mut body = json!({ "ids": ids });
            if include_private {
                body["include_private"] = Value::Bool(true);
            }
            loop {
                let Ok(reply) = session.send("records.get", body.clone(), Duration::from_secs(8)).await else {
                    return confirmed;
                };
                if reply.status != 200 {
                    return confirmed;
                }
                if let Some(records) = reply.body["records"].as_array() {
                    confirmed.extend(records.iter().filter_map(SavedTranscript::from_record));
                }
                let Some(cursor) = reply.body["next_cursor"].as_str() else { break };
                if body["cursor"].as_str() == Some(cursor) {
                    break;
                }
                body["cursor"] = json!(cursor);
            }
        }
    } else if state.hub.ready_port().is_some() {
        for ids in ids.chunks(8) {
            let mut batch = tokio::task::JoinSet::new();
            for &id in ids {
                let state = Arc::clone(state);
                let path = format!("/v1/records/{id}");
                batch.spawn(async move { local_request(&state, Method::GET, &path, None, None).await });
            }
            while let Some(result) = batch.join_next().await {
                if let Ok(Ok(HubResponse { status: 200, body })) = result {
                    confirmed.extend(SavedTranscript::from_record(&body));
                }
            }
            if state.remote.is_remote().await || state.hub.ready_port().is_none() {
                break;
            }
        }
    }
    confirmed
}

pub(super) async fn local_agents_cli(state: &AppState, args: &[&str]) -> Result<HubResponse, String> {
    let mut cmd = Command::new(&state.paths.bun_exe);
    configure_no_window(&mut cmd);
    cmd.arg(state.paths.hub_cli())
        .args(args)
        .env("RA_DATA_DIR", &state.paths.data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let timeout = if matches!(args.get(1), Some(&"connect" | &"disconnect")) { 120 } else { 20 };
    cmd.kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(timeout), cmd.output())
        .await
        .map_err(|_| "background_unavailable".to_string())?
        .map_err(|_| "background_unavailable".to_string())?;
    if !out.status.success() {
        return Ok(HubResponse {
            status: 500,
            body: json!({ "error": "agent_command_failed" }),
        });
    }
    let val = serde_json::from_slice(&out.stdout).unwrap_or(Value::Null);
    Ok(HubResponse {
        status: 200,
        body: val,
    })
}

// Native operations run independently of the JavaScript Promise. Give Ask a
// cancellation handle only after registration, so even an immediate abort can signal it.
static NEXT_ASK: AtomicU64 = AtomicU64::new(1);
static ACTIVE_ASKS: SyncMutex<BTreeMap<String, oneshot::Sender<()>>> = SyncMutex::new(BTreeMap::new());

struct AskHandle(String);

impl Drop for AskHandle {
    fn drop(&mut self) {
        ACTIVE_ASKS.lock().unwrap().remove(&self.0);
    }
}

async fn cancellable_ask<T>(
    registered: impl FnOnce(String) -> Result<(), String>,
    request: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let id = AskHandle(NEXT_ASK.fetch_add(1, Ordering::Relaxed).to_string());
    let (send, receive) = oneshot::channel();
    ACTIVE_ASKS.lock().unwrap().insert(id.0.clone(), send);
    registered(id.0.clone())?;
    tokio::select! {
        biased;
        _ = receive => Err("cancelled".into()),
        reply = request => reply,
    }
}

pub(crate) fn hub_cancel_ask(id: String) {
    if let Some(sender) = ACTIVE_ASKS.lock().unwrap().remove(&id) {
        let _ = sender.send(());
    }
}

#[cfg(windows)]
fn mcp_window_active(window: &Window) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    // NSH's native child owns keyboard focus. Check the foreground top-level
    // window instead of requiring WM_SETFOCUS on its Tauri parent.
    !crate::capture::is_session_locked() && window.hwnd().is_ok_and(|owner| {
        // SAFETY: reads the current foreground handle without dereferencing it.
        !owner.0.is_null() && owner.0 == unsafe { GetForegroundWindow() }
    })
}

// Keep secret material entirely in the native process, including copy failures.
fn mcp_key_reply(body: &Value, copy: impl FnOnce(String) -> bool) -> Result<Value, String> {
    let id = body["id"].as_str().ok_or("background_unavailable")?;
    let secret = body["secret"].as_str().filter(|s| s.starts_with("tacit_mcp_")).ok_or("background_unavailable")?;
    Ok(json!({ "id": id, "copied": copy(secret.to_owned()) }))
}

pub(crate) async fn hub_request(
    state: State<'_, Arc<AppState>>,
    window: Window,
    method: String,
    path: String,
    query: Option<BTreeMap<String, String>>,
    body: Option<Value>,
    cancel_channel: Option<u64>,
) -> Result<HubResponse, String> {
    let method = match method.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        _ => return Err("invalid_api_method".into()),
    };
    let ask = method == Method::POST && path == "/v1/ask";
    let creating_mcp_key = method == Method::POST && path == "/v1/settings/mcp/keys";
    #[cfg(windows)]
    if mcp_access(&path) && method != Method::GET && !mcp_window_active(&window) {
        return Err("background_unavailable".into());
    }
    let section = match path.as_str() {
        "/v1/settings/devices" if method == Method::GET => Some("devices"),
        "/v1/settings/relay" if method == Method::GET => Some("relay"),
        _ => None,
    };
    let future = request(&state, method, &path, query, body);
    if let Some(channel) = cancel_channel.filter(|_| ask) {
        return cancellable_ask(move |id| {
            window.emit_to(tauri::EventTarget::window(window.label()), "ask-registered",
                serde_json::json!({ "channel": channel, "id": id })).map_err(|_| "cancelled".to_owned())
        }, future).await;
    }
    let mut reply = future.await;
    if creating_mcp_key {
        if let Ok(response) = &mut reply {
            if (200..300).contains(&response.status) {
                response.body = mcp_key_reply(&response.body, |secret| {
                    #[cfg(windows)]
                    if !mcp_window_active(&window) { return false; }
                    crate::clipboard::copy_secret(window, secret).is_ok()
                })?;
            }
        }
    }
    if let (Some(section), Some(reason)) = (section, read_failure(&reply)) {
        diagnostic_log::record(&state.paths.data_dir, diagnostic_log::Event::SettingsReadFailed { section, reason });
    }
    reply
}

/// The Mac's categories (`HubError.Reason`). A backend that does not know the path yet is no failure.
fn read_failure(reply: &Result<HubResponse, String>) -> Option<&'static str> {
    match reply {
        Err(reason) if reason == "timed_out" => Some("timed_out"),
        Err(_) => Some("unreachable"),
        Ok(reply) => match reply.status {
            200..300 | 404 => None,
            500.. => Some("server"),
            _ => Some("other"),
        },
    }
}

pub(crate) async fn catch_up_today(
    state: State<'_, Arc<AppState>>,
    canonical_day: String,
) -> Result<Option<Value>, String> {
    const INTERVAL: Duration = Duration::from_secs(30 * 60);
    static LAST_REQUEST: Mutex<Option<Instant>> = Mutex::const_new(None);

    // The service exposes a manual queue, so mirror the Mac window's admission rules here.
    // The service owns request deduplication, model cooldown and execution.
    let mut last_request = LAST_REQUEST.lock().await;
    let last_request_age = last_request.map(|at| at.elapsed());
    if last_request_age.is_some_and(|age| age < INTERVAL) {
        return Ok(None);
    }
    let day = &canonical_day;
    if day.len() != 10 || NaiveDate::parse_from_str(day, "%Y-%m-%d").is_err() {
        return Err("invalid_api_path".into());
    }
    let binding = state.remote.live_read_binding().await.ok_or("background_unavailable")?;
    let generation = BTreeMap::from([("backend_generation".into(), binding.0.to_string())]);
    let response = request(&state, Method::GET, &format!("/v1/days/{day}"), Some(generation.clone()), None).await?;
    let now = Utc::now();
    let cutoff = response.body["detail"]["cutoff"]
        .as_str()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok());
    let drafts = response.body["drafts"].as_array().map_or(0, Vec::len);
    let cutoff_age = cutoff.map(|at| now.signed_duration_since(at));
    if response.status != 200
        || !catch_up_due(drafts, cutoff_age, last_request_age)
        || !current_day(&response.body, day, now)
    {
        return Ok(None);
    }

    if binding.1 {
        let session = state.remote.session().await.ok_or("background_unavailable")?;
        if state.remote.live_read_binding().await != Some(binding) {
            return Err("background_unavailable".into());
        }
        let queued = session.send_viewer("timeline.catch-up", json!({ "date": day }), Duration::from_secs(30), false)
            .await.map_err(|_| "background_unavailable")?;
        if state.remote.live_read_binding().await != Some(binding) {
            return Err("background_unavailable".into());
        }
        if queued.status == 200 {
            *last_request = Some(Instant::now());
            return Ok(queued.body.get("request").filter(|item| !item.is_null()).cloned());
        }
        return Ok(None);
    }
    let queued = request(
        &state,
        Method::POST,
        "/v1/distill/requests",
        Some(generation),
        Some(json!({ "kind": "regen_days", "from": day, "to": day })),
    )
    .await?;
    if matches!(queued.status, 200 | 202) {
        *last_request = Some(Instant::now());
        return Ok(Some(queued.body));
    }
    Ok(None)
}

/// The admission rule the Mac, Windows and Android windows share (schema/fixtures/timeline-catch-up.json):
/// only drafts can be caught up, and nothing new can be ready within half an hour of the last polish or request.
fn catch_up_due(drafts: usize, cutoff_age: Option<chrono::TimeDelta>, last_request_age: Option<Duration>) -> bool {
    const INTERVAL_SECONDS: i64 = 30 * 60;
    drafts > 0
        && cutoff_age.is_none_or(|age| age.num_seconds() >= INTERVAL_SECONDS)
        && last_request_age.is_none_or(|age| age.as_secs() >= INTERVAL_SECONDS as u64)
}

fn current_day(page: &Value, date: &str, now: DateTime<Utc>) -> bool {
    let parse = |key| page.get(key).and_then(Value::as_str).and_then(|value| {
        DateTime::parse_from_rfc3339(value).ok().map(|at| at.with_timezone(&Utc))
    });
    match (parse("day_start"), parse("day_end")) {
        (Some(start), Some(end)) => start <= now && now < end,
        _ => page.get("day_start").is_none() && page.get("day_end").is_none()
            && now.with_timezone(&Local).format("%Y-%m-%d").to_string() == date,
    }
}

pub(crate) fn open_logs_folder(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let logs = state.paths.data_dir.join("logs");
    std::fs::create_dir_all(&logs).map_err(|_| "cannot_open_folder")?;
    open_folder(&logs)
}

pub(crate) fn open_data_folder(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    open_folder(&state.paths.data_dir)
}

pub(crate) fn open_folder(dir: &std::path::Path) -> Result<(), String> {
    crate::shell::open(dir).then_some(()).ok_or_else(|| "cannot_open_folder".into())
}

// --- Remote backend wizard & lifecycle Tauri commands ---

pub(crate) async fn remote_state(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    Ok(state.remote.snapshot().await)
}

pub(crate) fn remote_parse_invite(
    state: State<'_, Arc<AppState>>,
    uri: String,
) -> Result<ParsedInvitation, String> {
    state.remote.parse_invite(&uri)
}

pub(crate) async fn remote_check_connection(
    state: State<'_, Arc<AppState>>,
    uri: String,
    manual_addr: Option<String>,
    repairing: Option<bool>,
) -> Result<CheckedTarget, String> {
    state
        .remote
        .check_connection(&uri, manual_addr, repairing.unwrap_or(false))
        .await
}

pub(crate) async fn remote_cancel_pending(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.remote.cancel_pending().await
}

pub(crate) async fn remote_switch_preview(
    state: State<'_, Arc<AppState>>,
) -> Result<SwitchPreview, String> {
    state.remote.switch_preview(state.hub.ready_port()).await
}

pub(crate) async fn remote_commit_switch(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    // Best-effort flush of local records before stopping the local Hub.
    let _ = state
        .uploader
        .flush_receipt(&state.capture_shared.on_records, Duration::from_secs(5))
        .await;
    state.remote.commit_switch(&state.hub).await
}

pub(crate) async fn remote_reconnect_retained(
    state: State<'_, Arc<AppState>>,
    hub_id: String,
    manual_addr: Option<String>,
) -> Result<CheckedTarget, String> {
    state.remote.reconnect_retained(&hub_id, manual_addr.as_deref()).await
}

pub(crate) async fn remote_dismiss_unfinished_pairing(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.dismiss_unfinished_pairing().await
}

pub(crate) async fn remote_reauthenticate(
    state: State<'_, Arc<AppState>>,
    manual_addr: Option<String>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.reauthenticate(manual_addr).await
}

pub(crate) async fn remote_pause_import(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.set_import_paused(true).await
}

pub(crate) async fn remote_resume_import(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.set_import_paused(false).await
}

pub(crate) async fn remote_recover_switch(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.recover_switch(&state.hub).await
}

pub(crate) async fn remote_cancel_return(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.cancel_return().await
}

pub(crate) async fn remote_import_issue(
    state: State<'_, Arc<AppState>>,
    id: String,
    retry: bool,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.change_import_issue(&id, retry).await
}

pub(crate) async fn remote_return_preview(
    state: State<'_, Arc<AppState>>,
) -> Result<Value, String> {
    let empty = state.remote.return_is_empty(&state.hub).await?;
    let mailed = state.remote.session().await.map(|session| session.mailed_files());
    let pending = state.uploader.return_count(mailed).await.map_err(|_| "return_count_unavailable")?;
    Ok(json!({ "empty": empty, "pending": pending }))
}

pub(crate) async fn remote_switch_back(
    state: State<'_, Arc<AppState>>,
    allow_empty: bool,
) -> Result<RemoteBackendSnapshot, String> {
    state.uploader.save_all().await;
    state.remote.return_to_local(&state.hub, allow_empty).await
}

pub(crate) async fn remote_delete_backup(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.delete_local_backup().await
}

#[cfg(test)]
mod tests {
    use super::{catch_up_due, current_day, ready_target, valid_path};
    use serde_json::{json, Value};
    use std::time::Duration;

    #[tokio::test]
    async fn a_busy_delete_replays_the_request_after_one_and_two_seconds() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::time::Instant;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let endpoint = format!("http://{}/v1/records/fixture", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut received = Vec::new();
            for status in ["503 Service Unavailable", "503 Service Unavailable", "200 OK"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") { request.push(socket.read_u8().await.unwrap()); }
                assert!(request.starts_with(b"DELETE /v1/records/fixture HTTP/1.1\r\n"));
                received.push(Instant::now());
                socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes())
                    .await.unwrap();
            }
            received
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let reply = super::retry_busy(|| client.delete(&endpoint).send(), |reply| reply.status().as_u16()).await.unwrap();
        assert_eq!(reply.status(), 200);
        let received = server.await.unwrap();
        assert!(received[1] - received[0] >= Duration::from_secs(1));
        assert!(received[2] - received[1] >= Duration::from_secs(2));
    }

    #[tokio::test]
    async fn cancelling_ask_closes_the_pending_http_request() {
        use super::{cancellable_ask, hub_cancel_ask};
        use tokio::io::AsyncReadExt;
        use tokio::sync::oneshot;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let endpoint = format!("http://{}/v1/ask", listener.local_addr().unwrap());
        let (id_tx, id_rx) = oneshot::channel();
        let registered = move |id| id_tx.send(id).map_err(|_| "cancelled".to_owned());
        let ask = tokio::spawn(cancellable_ask(registered, async move {
            reqwest::Client::builder().no_proxy().build().unwrap().post(endpoint).send().await.map_err(|e| e.to_string())
        }));
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await.unwrap().unwrap();
        let mut buffer = [0u8; 1024];
        assert!(tokio::time::timeout(Duration::from_secs(3), socket.read(&mut buffer)).await.unwrap().unwrap() > 0);
        hub_cancel_ask(id_rx.await.unwrap());
        assert_eq!(ask.await.unwrap().unwrap_err(), "cancelled");
        let mut rest = Vec::new();
        tokio::time::timeout(Duration::from_secs(3), socket.read_to_end(&mut rest)).await.unwrap().unwrap();
    }

    #[test]
    fn mcp_secrets_never_reach_the_renderer() {
        let body = json!({ "id": "sample", "secret": "tacit_mcp_example" });
        for copied in [true, false] {
            let reply = super::mcp_key_reply(&body, |key| {
                assert_eq!(key, "tacit_mcp_example");
                copied
            }).unwrap();
            assert_eq!(reply, json!({ "id": "sample", "copied": copied }));
        }
    }

    #[test]
    fn segment_requests_require_a_generation_and_strip_it_from_the_wire_payload() {
        use super::take_expected_generation;
        use reqwest::Method;
        use std::collections::BTreeMap;

        for (method, path) in [
            (Method::PATCH, "/v1/days/2026-11-24/segments/fixture"),
            (Method::DELETE, "/v1/days/2026-11-24/segments/fixture"),
            (Method::POST, "/v1/days/2026-11-24/segments/fixture/exclude"),
            (Method::POST, "/v1/audio/cut/commit"),
            (Method::GET, "/v1/saved-passages"),
            (Method::GET, "/v1/saved-passages/status"),
            (Method::POST, "/v1/saved-passages/note"),
            (Method::DELETE, "/v1/saved-passages/01J00000000000000000000001"),
            (Method::PUT, "/v1/settings/devices/android-example/backup"),
            (Method::GET, "/v1/settings/mcp"),
            (Method::POST, "/v1/settings/mcp/keys"),
            (Method::POST, "/v1/settings/mcp/retry"),
            (Method::PUT, "/v1/settings/mcp/sharing"),
            (Method::DELETE, "/v1/settings/mcp/keys/0123456789abcdef"),
        ] {
            assert_eq!(take_expected_generation(&method, path, &mut BTreeMap::new(), &mut None), Err("background_unavailable"));
            let mut query = BTreeMap::from([("backend_generation".into(), "12".into())]);
            let mut body = Some(json!({ "backend_generation": 12, "record_ids": ["fixture-id"], "expected_description": "old" }));
            assert_eq!(take_expected_generation(&method, path, &mut query, &mut body), Ok(Some(12)));
            assert!(query.is_empty());
            assert_eq!(body, Some(json!({ "record_ids": ["fixture-id"], "expected_description": "old" })));
        }
    }

    #[test]
    fn bridge_refuses_to_send_until_backend_is_identified() {
        assert_eq!(ready_target(None), Err("background_unavailable"));
        assert_eq!(ready_target(Some(47823)), Ok(47823));
    }

    #[test]
    fn catch_up_matches_the_shared_fixture() {
        let samples: Vec<Value> =
            serde_json::from_str(include_str!("../../../schema/fixtures/timeline-catch-up.json")).unwrap();
        assert!(!samples.is_empty());
        let seconds = |value: &Value| value.as_f64().map(|minutes| (minutes * 60.0) as i64);
        for sample in samples {
            let name = sample["name"].as_str().unwrap();
            let cutoff_age = seconds(&sample["cutoffMinutesAgo"]).map(chrono::TimeDelta::seconds);
            let last_request_age = seconds(&sample["lastRequestMinutesAgo"]).map(|age| Duration::from_secs(age as u64));
            let drafts = sample["drafts"].as_u64().unwrap() as usize;
            assert_eq!(catch_up_due(drafts, cutoff_age, last_request_age), sample["request"].as_bool().unwrap(), "{name}");
        }
    }

    #[test]
    fn catch_up_uses_the_backend_day_even_when_the_viewer_has_passed_midnight() {
        let page = json!({
            "day_start": "2026-12-03T00:00:00+08:00",
            "day_end": "2026-12-04T00:00:00+08:00"
        });
        assert!(current_day(&page, "2026-12-03", "2026-12-04T00:30:00+09:00".parse().unwrap()));
        assert!(!current_day(&page, "2026-12-03", "2026-12-04T01:00:00+09:00".parse().unwrap()));
    }

    #[test]
    fn bridge_stays_below_versioned_api_root() {
        assert!(valid_path("/v1/days/2026-01-14/segments/example%3Aid"));
        for path in [
            "/v1",
            "/v1/",
            "//localhost/v1/status",
            "http://localhost/v1/status",
            "/v1/../status",
            "/v1/%2E./status",
            "/v1/status?host=elsewhere",
            "/v1/status#fragment",
            "/v1/\\status",
        ] {
            assert!(!valid_path(path), "{path}");
        }
    }
}
