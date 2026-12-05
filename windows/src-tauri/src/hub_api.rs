//! Window bridge between the React UI and either the local Hub (loopback HTTP + admin token)
//! or a paired remote Hub (encrypted Device Protocol v1 + encrypted ProjectionCache).

use crate::audio::{PendingSamples, SavedTranscript};
use crate::config::{read_device_id, read_token};
use crate::device::pairing::ParsedInvitation;
use crate::device::projection::ProjectionCache;
use crate::device::session::{DeviceError, DeviceSession, ProjectionPush, SessionChannel};
use crate::device::switch::{CheckedTarget, RemoteBackendSnapshot, SwitchPreview};
use crate::hub_supervisor::configure_no_window;
use crate::AppState;
use chrono::{DateTime, Local, NaiveDate, Utc};
use reqwest::{Client, Method};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tauri::State;
use tokio::process::Command;
use tokio::sync::Mutex;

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

fn decode_segment(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

/// The only port the window bridge may use in local mode: the one the managed backend announced and
/// identified as this data directory's backend. `None` means no request leaves the process.
fn ready_target(ready_port: Option<u16>) -> Result<u16, &'static str> {
    ready_port.ok_or("background_unavailable")
}

fn is_manual_correction(body: &Option<Value>) -> bool {
    body.as_ref()
        .and_then(|value| value.get("source"))
        .and_then(Value::as_str)
        == Some("manual.correction")
}

async fn request(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<BTreeMap<String, String>>,
    body: Option<Value>,
) -> Result<HubResponse, String> {
    if !valid_path(path) {
        return Err("invalid_api_path".into());
    }
    let bound_read = method == Method::GET && path.starts_with("/v1/records/")
        && matches!(path.rsplit('/').next(), Some("quote" | "agent-reads"));
    let recent_deletion = method == Method::POST
        && matches!(path, "/v1/privacy/forget/preview" | "/v1/privacy/forget");
    let quote_marks = path == "/v1/quote-marks" || path.starts_with("/v1/quote-marks/");
    let diagnostic_case = (method == Method::POST && path == "/v1/diagnostic-cases")
        || (method == Method::GET && path.starts_with("/v1/diagnostic-cases/"));
    if bound_read || recent_deletion || quote_marks || diagnostic_case {
        let mut query = query.unwrap_or_default();
        let generation = query.remove("backend_generation")
            .and_then(|value| value.parse::<u64>().ok()).ok_or("background_unavailable")?;
        let binding = state.remote.live_read_binding().await
            .filter(|&(current, _)| current == generation).ok_or("background_unavailable")?;
        let reply = if binding.1 {
            remote_request(state, method, path, Some(&query), body).await?
        } else {
            let port = ready_target(state.hub.ready_port())?;
            let token = read_token(&state.paths.data_dir).ok_or("background_unavailable")?;
            let reply = local_request(state, method, path, Some(query), body).await?;
            if state.hub.ready_port() != Some(port) || read_token(&state.paths.data_dir).as_ref() != Some(&token) {
                return Err("background_unavailable".into());
            }
            reply
        };
        return (state.remote.live_read_binding().await == Some(binding))
            .then_some(reply).ok_or_else(|| "background_unavailable".into());
    }
    if method == Method::POST && path.starts_with("/v1/days/") && path.ends_with("/exclude") {
        let generation = query.as_ref().and_then(|fields| fields.get("backend_generation"))
            .and_then(|value| value.parse::<u64>().ok()).ok_or("background_unavailable")?;
        let binding = state.remote.live_read_binding().await
            .filter(|&(current, _)| current == generation).ok_or("background_unavailable")?;
        let reply = if binding.1 {
            remote_request(state, method, path, None, body).await?
        } else {
            local_request(state, method, path, None, body).await?
        };
        return (state.remote.live_read_binding().await == Some(binding))
            .then_some(reply).ok_or_else(|| "background_unavailable".into());
    }
    if state.remote.is_remote().await {
        return remote_request(state, method, path, query.as_ref(), body).await;
    }
    local_request(state, method, path, query, body).await
}

async fn local_request(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<BTreeMap<String, String>>,
    mut body: Option<Value>,
) -> Result<HubResponse, String> {
    static CLIENT: OnceLock<Result<Client, reqwest::Error>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(2))
                .timeout(Duration::from_secs(15))
                .build()
        })
        .as_ref()
        .map_err(|_| "background_unavailable")?;
    let directory = &state.paths.data_dir;
    // Only talk to the backend this app launched and identified (see `verify_hub_identity`):
    // another local service on the same port must never see the admin token.
    let port = ready_target(state.hub.ready_port())?;
    let token = read_token(directory).ok_or("background_unavailable")?;
    if method == Method::POST && path == "/v1/records" && is_manual_correction(&body) {
        let device = read_device_id(directory).ok_or("background_unavailable")?;
        if let Some(record) = body.as_mut() {
            record["device"] = json!(device);
        }
    }
    let mut outgoing = client
        .request(method, format!("http://127.0.0.1:{port}{path}"))
        .bearer_auth(token)
        .header(reqwest::header::ACCEPT_LANGUAGE, state.current_lang().code());
    if let Some(query) = query {
        outgoing = outgoing.query(&query);
    }
    if let Some(body) = body {
        outgoing = outgoing.json(&body);
    }

    let response = outgoing
        .send()
        .await
        .map_err(|_| "background_unavailable")?;
    let status = response.status().as_u16();
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "background_unavailable")?;
    let body = if bytes.is_empty() {
        Value::Null
    } else if let Ok(json) = serde_json::from_slice(&bytes) {
        json
    } else {
        Value::String(String::from_utf8_lossy(&bytes).into_owned())
    };
    Ok(HubResponse { status, body })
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

async fn local_agents_cli(state: &AppState, args: &[&str]) -> Result<HubResponse, String> {
    let mut cmd = Command::new(&state.paths.bun_exe);
    configure_no_window(&mut cmd);
    cmd.arg(state.paths.hub_cli())
        .args(args)
        .env("RA_DATA_DIR", &state.paths.data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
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

fn query_map(
    query: Option<&BTreeMap<String, String>>,
    str_keys: &[&str],
    num_keys: &[&str],
    bool_keys: &[&str],
) -> Map<String, Value> {
    let mut map = Map::new();
    let Some(q) = query else { return map };
    for &k in str_keys {
        if let Some(v) = q.get(k) {
            map.insert(k.to_string(), Value::String(v.clone()));
        }
    }
    for &k in num_keys {
        if let Some(v) = q.get(k) {
            if let Ok(n) = v.parse::<i64>() {
                map.insert(k.to_string(), Value::Number(n.into()));
            }
        }
    }
    for &k in bool_keys {
        if let Some(v) = q.get(k) {
            map.insert(k.to_string(), Value::Bool(v == "1" || v == "true"));
        }
    }
    map
}

fn map_device_err(err: DeviceError) -> String {
    match err {
        DeviceError::Revoked => "device_revoked".into(),
        DeviceError::PermissionDenied => "permission_denied".into(),
        DeviceError::PayloadTooLarge => "payload_too_large".into(),
        DeviceError::RelayRateLimited => "relay_rate_limited".into(),
        DeviceError::TimedOut => "timed_out".into(),
        DeviceError::Offline | DeviceError::Protocol => "background_unavailable".into(),
    }
}

async fn send_op(
    session: &DeviceSession,
    op: &str,
    body: Value,
    timeout: Duration,
) -> Result<HubResponse, String> {
    let reply = session
        .send(op, body, timeout)
        .await
        .map_err(map_device_err)?;
    Ok(HubResponse {
        status: reply.status,
        body: reply.body,
    })
}

async fn ensure_projection_synced(proj: &ProjectionCache, session: &DeviceSession) {
    if !proj.has_synced() {
        let _ = proj.sync_once(session).await;
    }
}

async fn remote_request(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<&BTreeMap<String, String>>,
    body: Option<Value>,
) -> Result<HubResponse, String> {
    let parts: Vec<String> = path
        .trim_start_matches("/v1/")
        .split('/')
        .map(decode_segment)
        .collect();
    let segs: Vec<&str> = parts.iter().map(String::as_str).collect();

    // AI tools live on THIS Windows machine even when the background service is remote.
    if segs == ["settings", "agents"] && method == Method::GET {
        return local_agents_cli(state, &["agents", "status-json"]).await;
    }
    if segs.len() == 3 && segs[0] == "settings" && segs[1] == "agents" && method == Method::PUT {
        let connected = body
            .as_ref()
            .and_then(|v| v.get("connected"))
            .and_then(Value::as_bool)
            .ok_or_else(|| "invalid_api_path".to_string())?;
        let action = if connected { "connect" } else { "disconnect" };
        return local_agents_cli(state, &["agents", action, segs[2]]).await;
    }

    let session = state
        .remote
        .session()
        .await
        .ok_or_else(|| "background_unavailable".to_string())?;
    let proj = state
        .remote
        .projection()
        .await
        .ok_or_else(|| "background_unavailable".to_string())?;
    let allow_private = session.is_direct().await && session.role().await == "admin";
    let timeout = Duration::from_secs(25);
    let obj_body = || match body.clone() {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };

    match (method, segs.as_slice()) {
        // --- Projection-backed views (`day`, `projects`, `project_context`, `threads`, `now`) ---
        (Method::GET, ["days", "active"]) => {
            let mut m = query_map(query, &["month", "time_zone"], &[], &[]);
            if session.channel().await == SessionChannel::Offline {
                let month = m.get("month").and_then(Value::as_str).unwrap_or_default();
                if month.len() != 7 || NaiveDate::parse_from_str(&format!("{month}-01"), "%Y-%m-%d").is_err() {
                    return Ok(HubResponse { status: 400, body: json!({ "error": "invalid_month" }) });
                }
                return Ok(HubResponse {
                    status: 200,
                    body: json!({ "month": month, "dates": proj.cached_active_days(month).await }),
                });
            }
            if allow_private {
                m.insert("include_private".into(), Value::Bool(true));
            }
            send_op(&session, "days.active", Value::Object(m), timeout).await
        }
        (Method::GET, ["days", date]) => {
            let online = session.channel().await != SessionChannel::Offline;
            if online {
                ensure_projection_synced(&proj, &session).await;
            }
            if let Some(day) = proj.get_day(date).await {
                return Ok(HubResponse {
                    status: 200,
                    body: day,
                });
            }
            // The first read can catch a newly generated day. A missing neighbor
            // in the same viewport read should not start another projection pull.
            let skip_missing_sync = query
                .and_then(|q| q.get("skip_missing_sync"))
                .is_some_and(|value| value == "1");
            if online && !skip_missing_sync {
                let _ = proj.sync_once(&session).await;
                if let Some(day) = proj.get_day(date).await {
                    return Ok(HubResponse {
                        status: 200,
                        body: day,
                    });
                }
            }
            Ok(HubResponse {
                status: 404,
                body: json!({ "error": "not_found" }),
            })
        }
        (Method::GET, ["projects"]) => {
            ensure_projection_synced(&proj, &session).await;
            Ok(HubResponse {
                status: 200,
                body: proj.list_projects().await,
            })
        }
        (Method::GET, ["projects", id]) => {
            ensure_projection_synced(&proj, &session).await;
            match proj.get_project(id).await {
                Some(p) => Ok(HubResponse { status: 200, body: p }),
                None => Ok(HubResponse {
                    status: 404,
                    body: json!({ "error": "not_found" }),
                }),
            }
        }
        (Method::GET, ["projects", id, "context"]) => {
            ensure_projection_synced(&proj, &session).await;
            Ok(HubResponse {
                status: 200,
                body: proj.get_project_context(id).await,
            })
        }
        (Method::GET, ["projects", id, "pending-evidence"]) => {
            send_op(&session, "project.evidence", json!({ "project_id": id }), timeout).await
        }
        (Method::GET, ["projects", project, "pending-evidence", id]) => {
            fetch_remote_record(&session, &proj, id, false, Some(project)).await
        }
        (Method::GET, ["quote-marks"]) => {
            let fields = query_map(query, &["q", "from", "to", "source", "cursor"], &[], &[]);
            send_op(&session, "quote-marks.list", Value::Object(fields), timeout).await
        }
        (Method::GET, ["quote-marks", "selection"]) => {
            let fields = query_map(query, &["record_id", "version_id"], &["start", "end"], &[]);
            send_op(&session, "quote-marks.selection", Value::Object(fields), timeout).await
        }
        (Method::PUT, ["quote-marks", "selection"]) => {
            send_op(&session, "quote-marks.set", body.unwrap_or_else(|| json!({})), timeout).await
        }
        (Method::GET, ["quote-marks", id]) => {
            send_op(&session, "quote-marks.get", json!({ "id": id }), timeout).await
        }
        (Method::GET, ["records", id, kind @ ("quote" | "agent-reads")]) => {
            let (op, mut fields) = if *kind == "quote" {
                ("records.quote", query_map(query, &["version_id", "project_id"], &["start", "end"], &[]))
            } else {
                ("records.agent-reads", query_map(query, &["cursor"], &["limit"], &[]))
            };
            fields.insert("record_id".into(), json!(id));
            let generation = proj.generation().await;
            let reply = send_op(&session, op, Value::Object(fields), timeout).await?;
            let current = state.remote.session().await;
            if !current.as_ref().is_some_and(|current| Arc::ptr_eq(current, &session))
                || session.is_frozen().await || proj.generation().await != generation
            {
                return Err("background_unavailable".into());
            }
            Ok(reply)
        }
        (Method::DELETE, ["projects", id]) => {
            let res = send_op(&session, "project.remove", json!({ "id": id }), timeout).await?;
            if res.status == 200 {
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::GET, ["threads", id]) => {
            ensure_projection_synced(&proj, &session).await;
            match proj.get_thread(id).await {
                Some(t) => Ok(HubResponse { status: 200, body: t }),
                None => Ok(HubResponse {
                    status: 404,
                    body: json!({ "error": "not_found" }),
                }),
            }
        }
        (Method::GET, ["threads", id, "decision-history", rest @ ..]) if rest.len() <= 1 => {
            let reply = if let [fact] = rest {
                let mut args = query_map(query, &["record_id"], &["offset"], &[]);
                args.insert("thread_id".into(), json!(id));
                args.insert("fact_id".into(), json!(fact));
                send_op(&session, "decision.history.get", Value::Object(args), timeout).await?
            } else {
                send_op(&session, "decision.history", json!({ "thread_id": id }), timeout).await?
            };
            if !state.remote.session().await.is_some_and(|current| Arc::ptr_eq(&current, &session)) {
                return Err("background_unavailable".into());
            }
            Ok(reply)
        }
        (Method::GET, ["now"]) => {
            ensure_projection_synced(&proj, &session).await;
            Ok(HubResponse {
                status: 200,
                body: proj.get_now().await,
            })
        }

        // --- On-demand original record & timeline reads ---
        (Method::GET, ["records", "sources"]) => {
            let mut m = query_map(query, &["from", "to"], &[], &[]);
            if allow_private { m.insert("include_private".into(), Value::Bool(true)); }
            send_op(&session, "records.sources", Value::Object(m), timeout).await
        }
        (Method::GET, ["records"]) => {
            let mut m = query_map(
                query,
                &["from", "to", "device", "source", "q", "cursor"],
                &["limit"],
                &["body"],
            );
            if allow_private {
                m.insert("include_private".into(), Value::Bool(true));
            }
            send_op(&session, "records.list", Value::Object(m), timeout).await
        }
        (Method::GET, ["records", id]) => {
            if !allow_private {
                if let Some(cached) = proj.get_cached_record(id).await {
                    return Ok(HubResponse {
                        status: 200,
                        body: cached,
                    });
                }
            }
            fetch_remote_record(&session, &proj, id, allow_private, None).await
        }
        (Method::POST, ["records"]) => {
            let correction = is_manual_correction(&body);
            let mut record = body.unwrap_or_else(|| json!({}));
            if correction {
                record["device"] = json!(session.device_id().await);
            }
            let res = send_op(&session, "records.create", record, timeout).await?;
            if res.status == 200 {
                if correction
                    && (res.body["accepted"].as_u64() == Some(1)
                        || res.body["duplicates"].as_u64() == Some(1))
                {
                    proj.clear_memory().await;
                }
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::DELETE, ["records", id]) => {
            let res = send_op(&session, "delete", json!({ "ids": [id] }), timeout).await?;
            if res.status == 200 {
                proj.clear_memory().await;
                proj.wake_sync();
                if res.body.get("deleted").and_then(Value::as_u64) == Some(0) {
                    return Ok(HubResponse {
                        status: 404,
                        body: json!({ "error": "记录不存在" }),
                    });
                }
            }
            Ok(res)
        }
        (Method::GET, ["history", "segments"]) => {
            let mut m = query_map(query, &["from", "to", "device"], &[], &[]);
            if allow_private {
                m.insert("include_private".into(), Value::Bool(true));
            }
            send_op(&session, "history.segments", Value::Object(m), timeout).await
        }
        (Method::GET, ["conversations", id]) => {
            let mut m = Map::new();
            m.insert("record_id".into(), Value::String((*id).to_string()));
            if allow_private {
                m.insert("include_private".into(), Value::Bool(true));
            }
            send_op(&session, "conversations.detail", Value::Object(m), timeout).await
        }
        (Method::GET, ["timeline"]) => {
            let m = query_map(query, &["project_id", "thread_id", "q", "before"], &["limit"], &[]);
            send_op(&session, "timeline.query", Value::Object(m), timeout).await
        }
        (Method::GET, ["timeline", "record", id]) => {
            let body = if allow_private {
                json!({ "record_id": id, "include_private": true })
            } else {
                json!({ "record_id": id })
            };
            send_op(&session, "timeline.locate", body, timeout).await
        }

        // --- Timeline edits, pending, facts, distill ---
        (Method::POST, ["privacy", "forget", "preview"]) =>
            send_op(&session, "privacy.forget.preview", Value::Object(obj_body()), timeout).await,
        (Method::POST, ["privacy", "forget"]) => {
            let res = send_op(&session, "privacy.forget", Value::Object(obj_body()), timeout).await?;
            if res.status == 200 {
                proj.clear_memory().await;
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::PATCH, ["days", date, "segments", id]) => {
            let mut m = obj_body();
            m.insert("date".into(), Value::String((*date).to_string()));
            m.insert("id".into(), Value::String((*id).to_string()));
            let res = send_op(&session, "segment.correct", Value::Object(m), timeout).await?;
            if res.status == 200 {
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::DELETE, ["days", date, "segments", id]) => {
            let mut m = obj_body();
            m.insert("date".into(), Value::String((*date).to_string()));
            m.insert("id".into(), Value::String((*id).to_string()));
            let res = send_op(&session, "segment.delete", Value::Object(m), timeout).await?;
            if res.status == 200 {
                proj.clear_memory().await;
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::POST, ["days", date, "segments", id, "exclude"]) => {
            let mut m = obj_body();
            m.insert("date".into(), Value::String((*date).to_string()));
            m.insert("id".into(), Value::String((*id).to_string()));
            let res = send_op(&session, "segment.exclude", Value::Object(m), timeout).await?;
            if res.status == 200 {
                let invalidation = &res.body["invalidation"];
                let push = match invalidation["kind"].as_str() {
                    Some("projection.invalidate") => ProjectionPush::Invalidate(invalidation.clone()),
                    Some("projection.reset") => ProjectionPush::Reset(invalidation.clone()),
                    _ => return Err("background_unavailable".into()),
                };
                proj.handle_push(push).await;
            }
            Ok(res)
        }
        (Method::GET, ["pending"]) => send_op(&session, "pending.list", json!({}), timeout).await,
        (Method::POST, ["pending", id]) => {
            let mut m = obj_body();
            m.insert("id".into(), Value::String((*id).to_string()));
            let res = send_op(&session, "pending.resolve", Value::Object(m), timeout).await?;
            if res.status == 200 {
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::POST, ["facts"]) => {
            let res = send_op(
                &session,
                "facts.create",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await?;
            if res.status == 200 {
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::POST, ["facts", id, "detach"]) => {
            let res = send_op(&session, "facts.detach", json!({ "id": id }), timeout).await?;
            if res.status == 200 {
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::GET, ["distill", "requests"]) => {
            send_op(&session, "distill.list", json!({}), timeout).await
        }
        (Method::POST, ["distill", "requests"]) => {
            send_op(
                &session,
                "distill.request",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }

        // --- Audio & speakers ---
        (Method::GET, ["audio", "settings"]) => {
            send_op(&session, "audio.settings.get", json!({}), timeout).await
        }
        (Method::PUT, ["audio", "settings"]) => {
            send_op(
                &session,
                "audio.settings.put",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }
        (Method::POST, ["audio", "purge"]) => {
            send_op(&session, "audio.purge", json!({}), timeout).await
        }
        (Method::GET, ["speakers"]) => send_op(&session, "speakers.list", json!({}), timeout).await,

        // --- Status, runtime logs, audit, security events ---
        (Method::GET, ["status"]) => send_op(&session, "status.get", json!({}), timeout).await,
        (Method::POST, ["diagnostic-cases"]) => {
            send_op(
                &session,
                "diagnostic.case.create",
                body.unwrap_or_else(|| json!({})),
                Duration::from_secs(95),
            )
            .await
        }
        (Method::GET, ["diagnostic-cases", id]) => {
            send_op(
                &session,
                "diagnostic.case.get",
                json!({ "id": id }),
                Duration::from_secs(95),
            )
            .await
        }
        (Method::GET, ["runtime", "models"]) => {
            let m = query_map(query, &["cursor"], &["limit"], &[]);
            send_op(&session, "runtime.models", Value::Object(m), timeout).await
        }
        (Method::GET, ["runtime", "calls", id]) => {
            send_op(&session, "runtime.call", json!({ "id": id }), timeout).await
        }
        (Method::GET, ["runtime", "background"]) => {
            let m = query_map(query, &["source"], &[], &[]);
            send_op(&session, "runtime.background", Value::Object(m), timeout).await
        }
        (Method::GET, ["audit"]) => {
            let m = query_map(query, &["cursor", "tool"], &["limit"], &[]);
            send_op(&session, "audit.list", Value::Object(m), timeout).await
        }
        (Method::GET, ["settings", "security-events"]) => {
            send_op(&session, "settings.security-events.list", json!({}), timeout).await
        }
        (Method::POST, ["settings", "security-events", id, "ack"]) => {
            send_op(
                &session,
                "settings.security-events.ack",
                json!({ "id": id }),
                timeout,
            )
            .await
        }

        // --- Settings: hub, models, keys, general, relay, devices ---
        (Method::GET, ["settings", "hub"]) => {
            send_op(&session, "settings.hub.get", json!({}), timeout).await
        }
        (Method::PUT, ["settings", "hub"]) => {
            send_op(
                &session,
                "settings.hub.put",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }
        (Method::GET, ["settings", "models"]) => {
            send_op(&session, "settings.models.get", json!({}), timeout).await
        }
        (Method::PUT, ["settings", "models"]) => {
            send_op(
                &session,
                "settings.models.put",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }
        (Method::POST, ["settings", "models", "local"]) => {
            send_op(
                &session,
                "settings.models.local",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }
        (Method::POST, ["settings", "models", "test"]) => {
            send_op(
                &session,
                "settings.models.test",
                body.unwrap_or_else(|| json!({})),
                Duration::from_secs(76),
            )
            .await
        }
        (Method::PUT, ["settings", "keys", provider]) => {
            let mut m = obj_body();
            m.insert("provider".into(), Value::String((*provider).to_string()));
            send_op(&session, "settings.keys.put", Value::Object(m), timeout).await
        }
        (Method::DELETE, ["settings", "keys", provider]) => {
            send_op(
                &session,
                "settings.keys.delete",
                json!({ "provider": provider }),
                timeout,
            )
            .await
        }
        (Method::GET, ["settings", "general"]) => {
            send_op(&session, "settings.general.get", json!({}), timeout).await
        }
        (Method::PUT, ["settings", "general"]) => {
            send_op(
                &session,
                "settings.general.put",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }
        (Method::GET, ["settings", "relay"]) => {
            send_op(&session, "settings.relay.get", json!({}), timeout).await
        }
        (Method::PUT, ["settings", "relay"]) => {
            send_op(
                &session,
                "settings.relay.put",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }
        (Method::POST, ["settings", "relay", "test"]) => {
            send_op(
                &session,
                "settings.relay.test",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }
        (Method::GET, ["settings", "devices"]) => {
            send_op(&session, "devices.list", json!({}), timeout).await
        }
        (Method::POST, ["settings", "devices", "pairing"]) => {
            send_op(
                &session,
                "devices.pairing.create",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await
        }
        (Method::DELETE, ["settings", "devices", "pairing"]) => {
            send_op(&session, "devices.pairing.cancel", json!({}), timeout).await
        }
        (Method::DELETE, ["settings", "devices", id]) => {
            send_op(&session, "devices.remove", json!({ "id": id }), timeout).await
        }
        (Method::PUT, ["settings", "devices", id, "role"]) => {
            let mut m = obj_body();
            m.insert("id".into(), Value::String((*id).to_string()));
            send_op(&session, "devices.role.update", Value::Object(m), timeout).await
        }

        _ => Err("unsupported_remote_route".into()),
    }
}

fn append_record_body(record: &mut Value, page: &Value) {
    if let (Some(previous), Some(next)) = (record["body"].as_str(), page["body"].as_str()) {
        record["body"] = Value::String(format!("{previous}{next}"));
    }
}

fn append_record_page(record: &mut Value, page: &Value) {
    append_record_body(record, page);
    let Some(parts) = page.get("corrections").and_then(Value::as_array) else {
        return;
    };
    if !record["corrections"].is_array() {
        record["corrections"] = json!([]);
    }
    if let Some(corrections) = record["corrections"].as_array_mut() {
        for part in parts {
            if let Some(last) = corrections
                .last_mut()
                .filter(|last| last["id"] == part["id"])
            {
                append_record_body(last, part);
            } else {
                corrections.push(part.clone());
            }
        }
    }
}

/// Reassemble a possibly paginated `records.get` response for a single record ID.
async fn fetch_remote_record(
    session: &DeviceSession,
    proj: &ProjectionCache,
    id: &str,
    include_private: bool,
    pending_project: Option<&str>,
) -> Result<HubResponse, String> {
    let generation = proj.generation().await;
    let mut assembled: Option<Value> = None;
    let mut cursor: Option<String> = None;
    // A valid 200,000-code-point body may take more than 20 pages when JSON escaping expands it.
    for _page in 0..128 {
        let (op, mut req) = if let Some(project) = pending_project {
            ("project.evidence.get", json!({ "project_id": project, "record_id": id }))
        } else {
            let mut body = json!({ "ids": [id], "include_corrections": true });
            if include_private {
                body["include_private"] = Value::Bool(true);
            }
            ("records.get", body)
        };
        if let Some(ref c) = cursor {
            req["cursor"] = Value::String(c.clone());
        }
        let reply = session
            .send(op, req, Duration::from_secs(25))
            .await
            .map_err(map_device_err)?;
        if reply.status != 200 {
            return Ok(HubResponse {
                status: reply.status,
                body: reply.body,
            });
        }
        if let Some(records) = reply.body.get("records").and_then(Value::as_array) {
            for rec in records {
                if rec.get("redacted_private").and_then(Value::as_bool) == Some(true) {
                    return Ok(HubResponse {
                        status: 403,
                        body: json!({ "error": "private_requires_direct" }),
                    });
                }
                match &mut assembled {
                    None => assembled = Some(rec.clone()),
                    Some(existing) => append_record_page(existing, rec),
                }
            }
        }
        cursor = reply
            .body
            .get("next_cursor")
            .and_then(Value::as_str)
            .map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    if cursor.is_some() {
        return Ok(HubResponse {
            status: 413,
            body: json!({ "error": "record_too_large" }),
        });
    }
    match assembled {
        Some(record) => {
            let valid = if pending_project.is_some() {
                proj.generation().await == generation
            } else {
                proj.remember_record(generation, id.to_string(), &record).await
            };
            if !valid {
                return Err("background_unavailable".into());
            }
            Ok(HubResponse {
                status: 200,
                body: record,
            })
        }
        None => Ok(HubResponse {
            status: 404,
            body: json!({ "error": "记录不存在" }),
        }),
    }
}

#[tauri::command]
pub(crate) async fn hub_request(
    state: State<'_, Arc<AppState>>,
    method: String,
    path: String,
    query: Option<BTreeMap<String, String>>,
    body: Option<Value>,
) -> Result<HubResponse, String> {
    let method = match method.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        _ => return Err("invalid_api_method".into()),
    };
    request(&state, method, &path, query, body).await
}

#[tauri::command]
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
    let response = request(&state, Method::GET, &format!("/v1/days/{day}"), None, None).await?;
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

    *last_request = Some(Instant::now());
    let queued = request(
        &state,
        Method::POST,
        "/v1/distill/requests",
        None,
        Some(json!({ "kind": "regen_days", "from": day, "to": day })),
    )
    .await?;
    Ok(matches!(queued.status, 200 | 202).then_some(queued.body))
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

#[tauri::command]
pub(crate) fn open_logs_folder(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    #[cfg(windows)]
    {
        // ShellExecute opens exactly this directory, including paths containing spaces.
        use std::os::windows::ffi::OsStrExt;
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

        let dir = state.paths.data_dir.join("logs");
        std::fs::create_dir_all(&dir).map_err(|_| "cannot_open_logs")?;
        let dir: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
        let result = unsafe {
            ShellExecuteW(
                null_mut(),
                null(),
                dir.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        (result as isize > 32)
            .then_some(())
            .ok_or_else(|| "cannot_open_logs".into())
    }

    #[cfg(not(windows))]
    {
        let _ = state;
        Err("cannot_open_logs".into())
    }
}

// --- Remote backend wizard & lifecycle Tauri commands ---

#[tauri::command]
pub(crate) async fn remote_state(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    Ok(state.remote.snapshot().await)
}

#[tauri::command]
pub(crate) fn remote_parse_invite(
    state: State<'_, Arc<AppState>>,
    uri: String,
) -> Result<ParsedInvitation, String> {
    state.remote.parse_invite(&uri)
}

#[tauri::command]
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

#[tauri::command]
pub(crate) async fn remote_cancel_pending(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.remote.cancel_pending().await;
    Ok(())
}

#[tauri::command]
pub(crate) async fn remote_switch_preview(
    state: State<'_, Arc<AppState>>,
) -> Result<SwitchPreview, String> {
    state.remote.switch_preview(state.hub.ready_port()).await
}

#[tauri::command]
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

#[tauri::command]
pub(crate) async fn remote_reconnect_retained(
    state: State<'_, Arc<AppState>>,
    hub_id: String,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.reconnect_retained(&hub_id, &state.hub).await
}

#[tauri::command]
pub(crate) async fn remote_reauthenticate(
    state: State<'_, Arc<AppState>>,
    manual_addr: Option<String>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.reauthenticate(manual_addr).await
}

#[tauri::command]
pub(crate) async fn remote_pause_import(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    Ok(state.remote.pause_import().await)
}

#[tauri::command]
pub(crate) async fn remote_resume_import(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    Ok(state.remote.resume_import().await)
}

#[tauri::command]
pub(crate) async fn remote_switch_back(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.switch_back_to_local(&state.hub).await
}

#[tauri::command]
pub(crate) async fn remote_delete_backup(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteBackendSnapshot, String> {
    state.remote.delete_local_backup().await
}

#[cfg(test)]
mod tests {
    use super::{append_record_page, catch_up_due, current_day, ready_target, valid_path};
    use serde_json::{json, Value};
    use std::time::Duration;

    #[test]
    fn bridge_reassembles_long_corrections_without_losing_the_original() {
        let mut record = json!({ "id": "seed", "body": "种" });
        append_record_page(&mut record, &json!({ "id": "seed", "body": "子" }));
        for page in [
            json!({ "id": "seed", "corrections": [{ "id": "first", "body": "菜豆" }] }),
            json!({ "id": "seed", "corrections": [{ "id": "second", "body": "豌", "sensitivity": "private" }] }),
            json!({ "id": "seed", "corrections": [{ "id": "second", "body": "豆" }] }),
        ] {
            append_record_page(&mut record, &page);
        }
        assert_eq!(record["body"], "种子");
        assert_eq!(
            record["corrections"],
            json!([
                { "id": "first", "body": "菜豆" },
                { "id": "second", "body": "豌豆", "sensitivity": "private" },
            ])
        );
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
