//! HTTP routes available to a viewer attached to a paired backend.

mod conversation;

use crate::device::projection::ProjectionCache;
use crate::device::session::{DeviceError, DeviceReply, DeviceSession, ProjectionPush, SessionChannel};
use crate::hub_api::{is_manual, local_agents_cli, retry_busy, HubResponse};
use crate::AppState;
use chrono::NaiveDate;
use reqwest::Method;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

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

pub(crate) fn request_timeout(method: &Method, path: &str, remote: bool) -> Duration {
    Duration::from_secs(match (method, path) {
        (&Method::POST, "/v1/ask") => 230,
        (&Method::POST, "/v1/settings/models/test") | (&Method::PUT, "/v1/settings/relay") => 75,
        (&Method::POST, "/v1/settings/models/catalog" | "/v1/settings/models/local") => 8,
        (&Method::POST, "/v1/audio/cut/commit") => 30,
        (&Method::GET, "/v1/health" | "/v1/status") => 3,
        (&Method::GET, "/v1/settings/devices" | "/v1/settings/relay" | "/v1/settings/security-events") => 5,
        (&Method::PUT, path) if path.starts_with("/v1/settings/agents/") => 120,
        (_, path) if remote && (path == "/v1/diagnostic-cases" || path.starts_with("/v1/diagnostic-cases/")) => 95,
        _ if remote => 30,
        _ => 20,
    })
}

struct RemoteOperation {
    name: &'static str,
    payload: Value,
}

fn op(name: &'static str, payload: impl Into<Value>) -> RemoteOperation {
    RemoteOperation { name, payload: payload.into() }
}

fn translate(
    method: Method,
    segs: &[&str],
    query: Option<&BTreeMap<String, String>>,
    body: Option<&Value>,
) -> Option<RemoteOperation> {
    let input = || body.cloned().unwrap_or_else(|| json!({}));
    let with_path = |key: &str, value: &str| {
        let mut fields = body.and_then(Value::as_object).cloned().unwrap_or_default();
        fields.insert(key.into(), json!(value));
        fields
    };
    let with_version = |mut fields: Map<String, Value>| {
        if !fields.contains_key("expected_version_id") {
            fields.extend(query_map(query, &["expected_version_id"], &[], &[]));
        }
        fields
    };

    Some(match (method, segs) {
        (Method::PATCH, ["projects", id]) => op("project.rename", with_path("id", id)),
        (Method::POST, ["projects", id, "merge"]) => op("project.merge", with_path("id", id)),
        (Method::PATCH, ["threads", id]) => op("thread.status", with_path("id", id)),
        (Method::GET, ["records", id, "wechat-chat-link"]) => op("wechat.chat-link.get", json!({ "id": id })),
        (Method::POST, ["records", id, "wechat-chat-link"]) => op("wechat.chat-link.undo", with_path("id", id)),
        (Method::POST, ["settings", "models", "catalog"]) => op("settings.models.catalog", input()),
        (Method::POST, ["ask"]) => op("ask", input()),
        (Method::POST, ["distill", "requests"]) if body.and_then(|b| b["kind"].as_str()) == Some("organize_now")
            && body.and_then(Value::as_object).is_some_and(|b| b.len() == 1) =>
            op("timeline.organize-now", json!({})),
        (Method::GET, ["distill", "requests"]) if query.is_some_and(|q| q.contains_key("request")) =>
            op("timeline.organize-status", query_map(query, &["request"], &[], &[])),
        (Method::PATCH, ["conversations", id, "participant-alias"]) => {
            // Both endpoints validate the record ID. Reject a body naming a different recording.
            if !body.is_some_and(|b| b["record_id"].as_str() == Some(*id)) {
                return None;
            }
            op("conversation.alias.set", input())
        }
        (Method::POST, ["records"]) => {
            let fields = body.and_then(Value::as_object).cloned().unwrap_or_default();
            op("records.create", with_version(fields))
        }
        (Method::DELETE, ["records", id]) =>
            op("delete", with_version(Map::from_iter([("ids".into(), json!([id]))]))),
        (Method::DELETE, ["records"]) =>
            op("delete", json!({ "ids": body.and_then(|body| body.get("ids")) })),
        (Method::GET, ["audio", "samples", id]) => op("audio.sample.get", json!({ "id": id })),
        (Method::POST, ["audio", "conversation-relisten", "members"]) => op("conversation.relisten.members", input()),
        (Method::POST, ["audio", "conversation-relisten"]) => op("conversation.relisten.set", input()),
        (Method::GET, ["audio", "sync"]) => op("audio.sync", query_map(query, &[], &["conversation_relisten"], &[])),
        (Method::POST, ["audio", "cut", "preview"]) => op("audio.cut.preview", input()),
        (Method::POST, ["audio", "cut", "status"]) => op("audio.cut.status", input()),
        (Method::POST, ["audio", "cut", "commit"]) => op("audio.cut.commit", input()),
        (Method::POST, ["audio", "cut", "cancel"]) => op("audio.cut.cancel", input()),
        (Method::GET, ["settings", "copy"]) => op("settings.copy", json!({})),
        (Method::PUT, ["settings", "devices", id, "name"]) => op("devices.rename", with_path("id", id)),
        (Method::PUT, ["settings", "devices", id, "role"]) => op("devices.role.update", with_path("id", id)),
        (Method::GET, ["operations", "capabilities"]) => op("operations.capabilities", json!({})),
        (Method::GET, ["operations"]) => op("operations.list",
            query_map(query, &["cursor", "operation", "trace_id", "status", "from", "to"], &["limit"], &[])),
        (Method::GET, ["operations", trace]) => op("operations.trace", json!({ "trace_id": trace })),
        _ => return None,
    })
}

fn normalize_reply(reply: DeviceReply) -> HubResponse {
    let DeviceReply { status, mut body, .. } = reply;
    // The old hub's unknown-operation message is distinct from its other 400 responses.
    if (status == 400 && body["error"] == "设备操作无效")
        || (status == 404 && body["error"] == "接口不存在")
    {
        body["code"] = json!("upgrade_required");
    }
    HubResponse { status, body }
}

fn translated_reply(reply: HubResponse, op: &str, single_delete: bool) -> HubResponse {
    if op == "delete" && single_delete && reply.status == 200 {
        return if reply.body["deleted"].as_u64().is_some_and(|count| count > 0) {
            HubResponse { status: 200, body: json!({ "deleted": true }) }
        } else {
            HubResponse { status: 404, body: json!({ "error": "记录不存在" }) }
        };
    }
    if op == "timeline.organize-status" && reply.status == 200 {
        let mut requests: Vec<_> = reply.body.get("request").filter(|request| request.is_object()).cloned().into_iter().collect();
        for request in &mut requests {
            request["kind"] = json!("organize_now");
        }
        return HubResponse { status: 200, body: json!({ "requests": requests }) };
    }
    reply
}

async fn send_translated<F>(
    operation: RemoteOperation,
    timeout: Duration,
    single_delete: bool,
    send: impl FnOnce(&'static str, Value, Duration) -> F,
) -> Result<HubResponse, String>
where
    F: std::future::Future<Output = Result<HubResponse, String>>,
{
    let reply = send(operation.name, operation.payload, timeout).await?;
    Ok(translated_reply(reply, operation.name, single_delete))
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

/// What may also travel through the mailbox: reads, and the few changes the Mac lets through as well
/// (`RemoteDeviceSession.relayAllowed`), which end the same however often they arrive. The mailbox takes messages
/// while the hub is asleep, so any other change could still happen after the window reported that it failed.
fn relay_allowed(op: &str, body: &Value) -> bool {
    let extra = &body["context"]["extra"];
    matches!(op, "quote-marks.set" | "conversation.relisten.set" | "diagnostic.case.create")
        || (op == "records.create" && body["source"] == "manual.correction" && body["sensitivity"] != "private"
            && (extra["conversation_line_correction"].is_object() || extra["conversation_speaker_correction"].is_object()))
        || matches!(op,
        "days.active" | "project.evidence" | "project.evidence.get"
        | "records.get" | "records.list" | "records.sources" | "records.quote" | "records.agent-reads"
        | "quote-marks.list" | "quote-marks.selection" | "quote-marks.get" | "decision.history" | "decision.history.get"
        | "history.segments" | "conversations.detail" | "conversation.relisten.members" | "timeline.query" | "timeline.locate"
        | "timeline.organize-status" | "distill.list" | "audio.settings.get" | "audio.sync" | "speakers.list"
        | "status.get" | "diagnostics.get" | "diagnostic.case.get" | "operations.list" | "operations.trace"
        | "operations.capabilities" | "runtime.models" | "runtime.call" | "runtime.background" | "audit.list"
        | "settings.security-events.list" | "settings.hub.get" | "settings.models.get" | "settings.general.get"
        | "settings.relay.get" | "devices.list" | "pending.list")
}

async fn send_op(
    session: &DeviceSession,
    op: &str,
    body: Value,
    timeout: Duration,
) -> Result<HubResponse, String> {
    let allow_relay = relay_allowed(op, &body);
    send_viewer_op(session, op, body, timeout, allow_relay).await
}

async fn send_viewer_op(
    session: &DeviceSession,
    op: &str,
    body: Value,
    timeout: Duration,
    allow_relay: bool,
) -> Result<HubResponse, String> {
    match retry_busy(|| session.send_viewer(op, body.clone(), timeout, allow_relay), |reply| reply.status).await {
        Ok(reply) => Ok(normalize_reply(reply)),
        Err(DeviceError::RelayRateLimited) => Ok(HubResponse {
            status: 429,
            body: json!({ "error": "relay_rate_limited", "retry_after": session.relay_retry_after().await }),
        }),
        Err(DeviceError::PayloadTooLarge) => Ok(HubResponse { status: 413, body: json!({ "error": "payload_too_large" }) }),
        Err(error) => Err(map_device_err(error)),
    }
}

async fn offline_records(
    state: &AppState, session: &DeviceSession, proj: &ProjectionCache, op: &str, params: &Value,
) -> Result<HubResponse, String> {
    if session.is_frozen().await || session.role().await != "admin" {
        return Err("permission_denied".into());
    }
    let owner = session.device_id().await;
    let generation = proj.generation().await;
    // A saved detail is keyed by ID. Avoid opening the pending batches and audio store on a hit.
    let mut row = None;
    if op == "records.get" {
        row = proj.offline_read(&owner, op, params, Vec::new()).await;
    }
    if row.is_none() {
        let pending = state.uploader.pending_records(&owner).await;
        row = proj.offline_read(&owner, op, params, pending).await;
    }
    if !state.remote.session().await.is_some_and(|s| std::ptr::eq(s.as_ref(), session))
        || proj.generation().await != generation || session.is_frozen().await || session.role().await != "admin" {
        return Err("background_unavailable".into());
    }
    row.map(|body| HubResponse { status: 200, body }).ok_or_else(|| "background_unavailable".into())
}


async fn read_records(
    state: &AppState, session: &DeviceSession, proj: &ProjectionCache, op: &str, mut params: Value, timeout: Duration,
) -> Result<HubResponse, String> {
    if params["cursor"].as_str().is_some_and(|s| s.starts_with("offline.")) {
        return offline_records(state, session, proj, op, &params).await;
    }
    if params["sync_search"] == true && session.role().await == "admin" && !session.is_frozen().await
        && proj.sync_search_matches(&session.device_id().await, &params).await
    {
        return offline_records(state, session, proj, op, &params).await;
    }
    let remote_params = params.as_object_mut().and_then(|fields| fields.remove("sync_search"));
    let relay = relay_allowed(op, &params);
    let result = retry_busy(|| session.send_viewer(op, params.clone(), timeout, relay), |reply| reply.status).await;
    if let Some(value) = remote_params { params["sync_search"] = value; }
    match result {
        Ok(reply) => {
            if op == "records.list" && reply.status == 200 {
                proj.accept_formal_records(reply.body["records"].as_array().into_iter().flatten()).await;
            }
            Ok(normalize_reply(reply))
        },
        Err(DeviceError::Offline | DeviceError::TimedOut) => offline_records(state, session, proj, op, &params).await,
        Err(DeviceError::RelayRateLimited) => Ok(HubResponse {
            status: 429, body: json!({ "error": "relay_rate_limited", "retry_after": session.relay_retry_after().await }),
        }),
        Err(DeviceError::PayloadTooLarge) => Ok(HubResponse { status: 413, body: json!({ "error": "payload_too_large" }) }),
        Err(error) => Err(map_device_err(error)),
    }
}

async fn guarded_write<F>(
    body: Value,
    probe: impl FnOnce() -> F,
) -> Result<Value, String>
where
    F: std::future::Future<Output = Result<bool, String>>,
{
    if let Some(fields) = body.as_object() {
        if (fields.contains_key("expected_version_id") || fields.contains_key("expected_description")) && !probe().await? {
            return Err("write_guard_required".into());
        }
    }
    Ok(body)
}

async fn prepare_guarded_write(proj: &ProjectionCache, session: &DeviceSession, body: Value) -> Result<Value, String> {
    guarded_write(body, || async {
        if proj.write_guard().await != Some(true) {
            // A legacy Hub can upgrade without a new viewer session.
            proj.sync_once(session).await.map_err(map_device_err)?;
        }
        proj.write_guard().await.ok_or_else(|| "background_unavailable".into())
    }).await
}

async fn ensure_projection_synced(proj: &ProjectionCache, session: &DeviceSession) {
    if !proj.has_synced() {
        let _ = proj.sync_once(session).await;
    }
}

async fn cached_task_list(
    proj: &ProjectionCache, session: &DeviceSession, query: Option<&BTreeMap<String, String>>,
) -> Result<HubResponse, String> {
    if session.channel().await != SessionChannel::Offline {
        ensure_projection_synced(proj, session).await;
    }
    if !proj.has_synced() && session.channel().await == SessionChannel::Offline {
        return Err("background_unavailable".into());
    }
    let field = |key| query.and_then(|query| query.get(key)).map(String::as_str);
    Ok(match proj.list_threads(field("project"), field("status"), field("cursor"), field("limit")).await {
        Ok(body) => HubResponse { status: 200, body },
        Err(error) => HubResponse { status: 400, body: json!({ "error": error }) },
    })
}

async fn cached_or_remote_timeline<F>(
    proj: &ProjectionCache, mut query: Value, remote: impl FnOnce(Value) -> F,
) -> Result<HubResponse, String>
where
    F: std::future::Future<Output = Result<HubResponse, String>>,
{
    if !proj.has_synced() { return remote(query).await; }
    let (field, id) = match (query["project_id"].as_str(), query["thread_id"].as_str(), query.get("q")) {
        (Some(id), None, None) => ("project_id", id),
        (None, Some(id), None) => ("thread_id", id),
        _ => return remote(query).await,
    };
    let before = query["before"].as_str();
    let limit = query.get("limit").map_or(Some(15), Value::as_u64).filter(|n| (1..=31).contains(n));
    let Some(limit) = limit.map(|limit| limit as usize).filter(|_| {
        !id.is_empty() && id.encode_utf16().count() <= 128
            && before.is_none_or(|date| date.len() == 10 && NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok())
    }) else { return remote(query).await };
    let (cutoff, mut days, more) = proj.cached_timeline(field, id, before, limit).await;
    if before.is_some_and(|before| before <= cutoff.as_str()) {
        return remote(query).await;
    }
    let mut next = Value::Null;
    if more {
        next = days.last().unwrap()["date"].clone();
    } else {
        query["before"] = json!(cutoff);
        query["limit"] = json!((limit - days.len()).max(1));
        match remote(query).await {
            Ok(reply) if reply.status == 200 => {
                if let Some(older) = reply.body["days"].as_array() {
                    if days.len() == limit {
                        if !older.is_empty() { next = days.last().unwrap()["date"].clone(); }
                    } else {
                        days.extend(older.iter().cloned());
                        next = reply.body["next_cursor"].clone();
                    }
                }
            }
            Ok(reply) if matches!(reply.status, 401 | 403) => return Ok(reply),
            Err(error) if matches!(error.as_str(), "device_revoked" | "permission_denied" | "cancelled") => return Err(error),
            _ => {}
        }
    }
    Ok(HubResponse { status: 200, body: json!({ "days": days, "next_cursor": next }) })
}

/// A withdrawal that arrives while a read is under way also withdraws its answer, so the backend is asked again.
async fn read_until_settled<F>(proj: &ProjectionCache, read: impl Fn() -> F) -> Result<HubResponse, String>
where
    F: std::future::Future<Output = Result<HubResponse, String>>,
{
    for _ in 0..3 {
        let generation = proj.generation().await;
        let reply = read().await;
        if proj.generation().await == generation {
            return reply;
        }
    }
    Err("background_unavailable".into())
}

pub(crate) async fn remote_request(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<&BTreeMap<String, String>>,
    body: Option<Value>,
    expected_binding: Option<(u64, bool)>,
) -> Result<HubResponse, String> {
    if method == Method::GET {
        if let Some(proj) = state.remote.projection().await {
            return read_until_settled(&proj, || {
                remote_request_once(state, Method::GET, path, query, body.clone(), expected_binding)
            }).await;
        }
    }
    remote_request_once(state, method, path, query, body, expected_binding).await
}

async fn remote_request_once(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<&BTreeMap<String, String>>,
    body: Option<Value>,
    expected_binding: Option<(u64, bool)>,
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
    let timeout = request_timeout(&method, path, true);
    if expected_binding.is_some() && state.remote.live_read_binding().await != expected_binding {
        return Err("background_unavailable".into());
    }

    if method != Method::GET {
        let path_id = match segs.as_slice() {
            ["records" | "conversations", id, ..] => Some(*id),
            _ => None,
        };
        let body = body.as_ref().unwrap_or(&Value::Null);
        let ids = ["id", "record_id", "corrects", "expected_version_id"].into_iter()
            .filter_map(|key| body[key].as_str()).chain(path_id)
            .chain(["ids", "record_ids"].into_iter().flat_map(|key| body[key].as_array().into_iter().flatten())
                .filter_map(Value::as_str));
        for id in ids {
            if proj.has_sync_record(id).await {
                return Ok(HubResponse { status: 403, body: json!({ "error": "permission_denied" }) });
            }
        }
    }

    if let Some(mut operation) = translate(method.clone(), &segs, query, body.as_ref()) {
        let op = operation.name;
        if op == "records.create" && is_manual(&body) {
            operation.payload["device"] = json!(session.device_id().await);
        }
        operation.payload = prepare_guarded_write(&proj, &session, operation.payload).await?;
        let single_delete = matches!((method.clone(), segs.as_slice()), (Method::DELETE, ["records", _]));
        let session = session.as_ref();
        let reply = send_translated(operation, timeout, single_delete, |name, payload, limit| async move {
            send_op(session, name, payload, limit).await
        }).await?;
        if op == "delete" && reply.status == 409 { proj.clear_memory().await; }
        if op == "records.create" && body.as_ref().is_some_and(|body| body["source"] == "manual.correction")
            && (reply.status == 409 || reply.body["accepted"] == 1 || reply.body["duplicates"] == 1)
        {
            proj.clear_memory().await;
        }
        if (200..300).contains(&reply.status) {
            match op {
                "records.create" => proj.wake_sync(),
                "delete" | "wechat.chat-link.undo" | "conversation.alias.set" | "conversation.relisten.set" | "audio.cut.commit" => {
                    proj.clear_memory().await;
                    proj.wake_sync();
                }
                "project.rename" | "project.merge" | "thread.status" | "timeline.organize-now" => proj.wake_sync(),
                _ => {}
            }
        }
        return Ok(reply);
    }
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
            let reply = send_op(&session, op, Value::Object(fields), timeout).await?;
            let current = state.remote.session().await;
            if !current.as_ref().is_some_and(|current| Arc::ptr_eq(current, &session)) || session.is_frozen().await {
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
        (Method::GET, ["threads"]) => {
            cached_task_list(&proj, &session, query).await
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
            read_records(state, &session, &proj, "records.sources", Value::Object(m), timeout).await
        }
        (Method::GET, ["records"]) => {
            let mut m = query_map(
                query,
                &["from", "to", "device", "source", "q", "cursor"],
                &["limit"],
                &["body", "sync_search"],
            );
            if allow_private {
                m.insert("include_private".into(), Value::Bool(true));
            }
            read_records(state, &session, &proj, "records.list", Value::Object(m), timeout).await
        }
        (Method::GET, ["records", id]) => {
            if let Some(cached) = proj.get_cached_record(id, allow_private).await {
                return Ok(HubResponse { status: 200, body: cached });
            }
            if session.role().await == "admin" && !session.is_frozen().await {
                if let Some(body) = proj.sync_record(&session.device_id().await, id).await {
                    return Ok(HubResponse { status: 200, body });
                }
            }
            match fetch_remote_record(&session, &proj, id, allow_private, None).await {
                Err(e) if e == "offline_record" => offline_records(state, &session, &proj, "records.get", &json!({"id":id})).await,
                reply => reply,
            }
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
            conversation::read(Value::Object(m), |request| {
                send_op(&session, "conversations.detail", request, timeout)
            }).await
        }
        (Method::GET, ["timeline"]) => {
            let m = query_map(query, &["project_id", "thread_id", "q", "before"], &["limit"], &[]);
            let online = session.channel().await != SessionChannel::Offline;
            if online {
                ensure_projection_synced(&proj, &session).await;
            }
            cached_or_remote_timeline(&proj, Value::Object(m), |payload| async {
                if !online { return Err("background_unavailable".into()); }
                send_op(&session, "timeline.query", payload, timeout).await
            }).await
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
            let payload = prepare_guarded_write(&proj, &session, Value::Object(m)).await?;
            let res = send_op(&session, "segment.correct", payload, timeout).await?;
            if res.status == 200 {
                proj.wake_sync();
            }
            Ok(res)
        }
        (Method::DELETE, ["days", date, "segments", id]) => {
            let mut m = obj_body();
            m.insert("date".into(), Value::String((*date).to_string()));
            m.insert("id".into(), Value::String((*id).to_string()));
            let payload = prepare_guarded_write(&proj, &session, Value::Object(m)).await?;
            let res = send_op(&session, "segment.delete", payload, timeout).await?;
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
                timeout,
            )
            .await
        }
        (Method::GET, ["diagnostic-cases", id]) => {
            send_op(
                &session,
                "diagnostic.case.get",
                json!({ "id": id }),
                timeout,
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
            if m.get("source").is_none_or(|source| source == "hub") {
                send_op(&session, "diagnostics.get", json!({}), timeout).await
            } else {
                send_op(&session, "runtime.background", Value::Object(m), timeout).await
            }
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
                timeout,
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
            let reply = send_op(
                &session,
                "settings.relay.put",
                body.unwrap_or_else(|| json!({})),
                timeout,
            )
            .await?;
            if reply.status == 200 { session.reconcile_sync_settings(&reply.body).await; }
            Ok(reply)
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
        (Method::PATCH, ["conversations", _, "participant-alias"]) =>
            Ok(HubResponse { status: 400, body: json!({ "error": "场内名字参数无效" }) }),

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
    let operation = if let Some(project) = pending_project {
        op("project.evidence.get", json!({ "project_id": project, "record_id": id }))
    } else {
        let mut body = json!({ "ids": [id], "include_corrections": true });
        if include_private { body["include_private"] = Value::Bool(true); }
        op("records.get", body)
    };
    let reply = read_record_pages(operation.payload, |body| {
        let name = operation.name;
        async move {
            if pending_project.is_some() { return send_op(session, name, body, Duration::from_secs(30)).await; }
            let allow_relay = relay_allowed(name, &body);
            match retry_busy(|| session.send_viewer(name, body.clone(), Duration::from_secs(30), allow_relay), |reply| reply.status).await {
                Ok(reply) => Ok(normalize_reply(reply)),
                Err(DeviceError::Offline | DeviceError::TimedOut) => Err("offline_record".into()),
                Err(DeviceError::RelayRateLimited) => Ok(HubResponse {
                    status: 429, body: json!({ "error": "relay_rate_limited", "retry_after": session.relay_retry_after().await }),
                }),
                Err(DeviceError::PayloadTooLarge) => Ok(HubResponse { status: 413, body: json!({ "error": "payload_too_large" }) }),
                Err(error) => Err(map_device_err(error)),
            }
        }
    }).await?;
    if reply.status == 200 && pending_project.is_none()
        && !proj.remember_record(generation, id.to_string(), &reply.body).await
    {
        return Err("background_unavailable".into());
    }
    if reply.status == 200 && pending_project.is_none() {
        proj.accept_formal_records(std::iter::once(&reply.body)).await;
    }
    Ok(reply)
}

pub(crate) async fn read_record_pages<F>(request: Value, send: impl Fn(Value) -> F) -> Result<HubResponse, String>
where
    F: std::future::Future<Output = Result<HubResponse, String>>,
{
    for _ in 0..2 {
        let reply = read_record_attempt(&request, &send).await?;
        if reply.status != 409 { return Ok(reply); }
    }
    read_record_attempt(&request, &send).await
}

async fn read_record_attempt<F>(request: &Value, send: &impl Fn(Value) -> F) -> Result<HubResponse, String>
where
    F: std::future::Future<Output = Result<HubResponse, String>>,
{
    let mut assembled: Option<Value> = None;
    let mut cursor: Option<String> = None;
    // A valid 200,000-code-point body may take more than 20 pages when JSON escaping expands it.
    for _page in 0..128 {
        let mut body = request.clone();
        if let Some(ref c) = cursor {
            body["cursor"] = Value::String(c.clone());
        }
        let reply = send(body).await?;
        if reply.status != 200 {
            return Ok(reply);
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
        Some(record) => Ok(HubResponse { status: 200, body: record }),
        None => Ok(HubResponse {
            status: 404,
            body: json!({ "error": "记录不存在" }),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_read_is_repeated_when_its_record_was_withdrawn_meanwhile() {
        use crate::device::session::ProjectionPush;
        let dir = tempfile::tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "hub123");
        cache.sync_with(|op, _, _| async move {
            Ok(DeviceReply {
                status: 200, via_relay: false,
                body: if op == "projection.pull" { json!({ "epoch": 1, "cursor": 6 }) } else { json!({ "ok": true }) },
            })
        }).await.unwrap();
        let asked = std::cell::Cell::new(0);
        let reply = read_until_settled(&cache, || {
            asked.set(asked.get() + 1);
            let first = asked.get() == 1;
            let cache = &cache;
            async move {
                if !first {
                    return Ok(HubResponse { status: 404, body: json!({ "error": "记录不存在" }) });
                }
                cache.handle_push(ProjectionPush::Invalidate(json!({
                    "epoch": 1, "to_seq": 5, "items": [{ "kind": "record_gone", "id": "gone" }]
                }))).await;
                Ok(HubResponse { status: 200, body: json!({ "id": "gone", "body": "虚构的苗圃清单" }) })
            }
        }).await.unwrap();
        assert_eq!((reply.status, asked.get()), (404, 2));
    }

    #[tokio::test]
    async fn legacy_writes_are_blocked_until_support_is_advertised() {
        let dir = tempfile::tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "guard-hub");
        let record = json!({ "ids": ["seed"], "expected_version_id": "revision-1" });
        let segment = json!({ "id": "planting", "expected_description": "Water tomorrow" });
        for (i, advertised) in [false, true].into_iter().enumerate() {
            for (body, field) in [(&record, "expected_version_id"), (&segment, "expected_description")] {
                let payload = guarded_write(body.clone(), || async {
                    if cache.write_guard().await != Some(true) {
                        cache.sync_with(|op, _, _| async move {
                            let mut body = json!({ "epoch": 1, "cursor": i + 1 });
                            if op == "projection.pull" && advertised {
                                body["write_guard"] = json!(true);
                            }
                            Ok(DeviceReply { status: 200, body, via_relay: false })
                        }).await.map_err(map_device_err)?;
                    }
                    cache.write_guard().await.ok_or_else(|| "background_unavailable".into())
                }).await;
                if advertised { assert_eq!(payload.unwrap().get(field), body.get(field)); }
                else { assert_eq!(payload.unwrap_err(), "write_guard_required"); }
            }
        }
        let no_wire_reply = guarded_write(record, || async { Err("background_unavailable".into()) }).await;
        assert_eq!(no_wire_reply, Err("background_unavailable".into()));
    }

    #[tokio::test]
    async fn record_conflicts_restart_pagination_twice_without_mixing_revisions() {
        let req = json!({ "ids": ["seed"], "include_corrections": true });
        let asked = std::cell::RefCell::new(Vec::new());
        let result = read_record_pages(req.clone(), |payload| {
            let mut asked = asked.borrow_mut();
            asked.push(payload);
            let status = if matches!(asked.len(), 2 | 4) { 409 } else { 200 };
            let body = match asked.len() {
                1 | 3 => json!({ "records": [{ "id": "seed", "body": "discard me" }], "next_cursor": "stale" }),
                5 => json!({ "records": [{ "id": "seed", "body": "fresh " }], "next_cursor": "current" }),
                6 => json!({ "records": [{ "id": "seed", "body": "seedlings" }] }),
                _ => json!({ "error": "record changed" }),
            };
            std::future::ready(Ok(HubResponse { status, body }))
        }).await.unwrap();
        assert_eq!(result.body["body"], "fresh seedlings");
        let asked = asked.into_inner();
        assert_eq!((&asked[0], &asked[2], &asked[4]), (&req, &req, &req));
        assert_eq!(asked[5]["cursor"], "current");

        let calls = std::cell::Cell::new(0);
        let result = read_record_pages(req, |_| {
            calls.set(calls.get() + 1);
            std::future::ready(Ok(HubResponse { status: 409, body: json!({ "error": "record changed" }) }))
        }).await.unwrap();
        assert_eq!((result.status, calls.get()), (409, 3));
    }

    #[tokio::test]
    async fn project_and_task_timelines_and_task_list_are_available_after_an_offline_restart() {
        use crate::device::binding::RemoteDeviceLink;
        use crate::device::envelope::{derive_hub_id, DeviceKeyPair};

        let directory = tempfile::tempdir().unwrap();
        let cache = ProjectionCache::open(directory.path(), "offline-hub");
        let date = chrono::Local::now().format("%Y-%m-%d").to_string();
        cache.sync_with(|op, _, _| {
            let date = &date;
            async move {
                let body = if op == "projection.pull" { json!({ "epoch": 1, "cursor": 2, "changes": [
                    { "seq": 1, "kind": "day", "op": "upsert", "id": date, "data": {
                        "date": date, "detail": { "items": [
                            { "id": "b", "project_id": "garden", "thread_id": "seed", "record_ids": ["r1"], "t_start": "2026-11-21T09:00:00Z" },
                            { "id": "a", "project_id": "garden", "thread_id": "seed", "record_ids": ["r2"], "t_start": "2026-11-21T10:00:00+01:00" },
                            { "id": "c", "project_id": "garden" },
                            { "id": "d", "project_id": "shed", "record_ids": ["r3"] }
                        ]}
                    }},
                    { "seq": 2, "kind": "thread", "op": "upsert", "id": "seed", "data":
                        { "id": "seed", "project_id": "garden", "status": "active", "last_ms": 10 } }
                ] }) } else { json!({ "ok": true }) };
                Ok(DeviceReply { status: 200, body, via_relay: false })
            }
        }).await.unwrap();
        let cache = ProjectionCache::open(directory.path(), "offline-hub");
        for query in [json!({ "project_id": "garden" }), json!({ "thread_id": "seed" })] {
            let result = cached_or_remote_timeline(&cache, query, |_| async { Err("background_unavailable".into()) }).await.unwrap();
            let items = result.body["days"][0]["items"].as_array().unwrap();
            assert_eq!(items.iter().map(|item| item["id"].as_str().unwrap()).collect::<Vec<_>>(), ["a", "b"]);
            assert_eq!(result.body["next_cursor"], Value::Null);
        }

        let keys = DeviceKeyPair::generate();
        let link = RemoteDeviceLink {
            hub_id: derive_hub_id(&keys.public_key_bytes()), hub_pk: keys.public_key_base64url(), device_id: "win-abcdefgh".into(),
            hub_name: None, role: "view".into(), addrs: vec![], manual_addr: None, last_direct_addr: None, relay: None, frozen: false,
        };
        let session = DeviceSession::new(directory.path().to_path_buf(), 0, link, DeviceKeyPair::generate(), None).unwrap();
        assert_eq!(session.channel().await, SessionChannel::Offline);
        let filter = BTreeMap::from([("project".into(), "garden".into()), ("status".into(), "active".into())]);
        let result = cached_task_list(&cache, &session, Some(&filter)).await.unwrap();
        assert_eq!(result.body["threads"][0]["id"], "seed");
    }

    #[tokio::test]
    async fn new_routes_round_trip_through_a_backend_with_http_shaped_replies() {
        let conflict = json!({ "error": "changed", "current_revision_id": "new", "alias_revision": null });
        let sample = json!({ "mime": "audio/wav", "data_base64": "UklGRg==" });
        let ask = json!({ "question": "When do we plant?", "history": [], "scope": { "time_zone": "UTC" }, "language": "en" });
        let note = json!({ "source": "manual.correction", "corrects": "r", "context": { "extra": { "conversation_line_correction": { "revision_id": "v" } } } });
        let alias = json!({ "v": 1, "record_id": "r", "revision_id": "v", "alias_revision": "a", "expected_alias_revision": null, "line_index": 2, "name": "Fixture" });
        let pick = json!({ "v": 1, "request": { "scope": "shared", "members": ["r"] } });
        let cut_status = json!({ "v": 1, "op": "cut" });
        let relisten = json!({ "record_id": "r", "revision_id": "v", "batch_id": "b", "lines": [
            { "line_index": 0, "original_text": "one line", "replacement": "a line" }
        ] });
        let status = json!({ "id": "q", "status": "running" });
        let cases = [
            ("PATCH", "projects/nursery", None, json!({"name":"New"}), "project.rename", json!({"id":"nursery","name":"New"}), 200, json!({"name":"New"})),
            ("POST", "projects/nursery/merge", None, json!({"target":"garden"}), "project.merge", json!({"id":"nursery","target":"garden"}), 200, json!({"id":"garden"})),
            ("PATCH", "threads/labels", None, json!({"status":"done"}), "thread.status", json!({"id":"labels","status":"done"}), 200, json!({"status":"done"})),
            ("GET", "records/r/wechat-chat-link", None, Value::Null, "wechat.chat-link.get", json!({"id":"r"}), 200, json!({"link":null})),
            ("POST", "records/r/wechat-chat-link", None, json!({"target":"chat"}), "wechat.chat-link.undo", json!({"id":"r","target":"chat"}), 200, json!({"undone":true})),
            ("POST", "settings/models/catalog", None, json!({"preset":"qwen"}), "settings.models.catalog", json!({"preset":"qwen"}), 200, json!({"models":["fixture"]})),
            ("POST", "ask", None, ask.clone(), "ask", ask, 200, json!({"status":"answered","sentences":[]})),
            ("POST", "distill/requests", None, json!({"kind":"organize_now"}), "timeline.organize-now", json!({}), 202, json!({"request":status,"already_organizing":false,"cooldown":null})),
            ("GET", "distill/requests", Some(("request", "q")), Value::Null, "timeline.organize-status", json!({"request":"q"}), 200, json!({"request":status,"cooldown":null})),
            ("PATCH", "conversations/r/participant-alias", None, alias.clone(), "conversation.alias.set", alias, 200, json!({"name":"Fixture","alias_revision":"a"})),
            ("POST", "records", None, note.clone(), "records.create", note, 200, json!({"accepted":1,"duplicates":0,"rejected":[]})),
            ("POST", "records", Some(("expected_version_id", "v")), json!({"source":"manual.correction","corrects":"r"}), "records.create",
                json!({"source":"manual.correction","corrects":"r","expected_version_id":"v"}), 200, json!({"accepted":1})),
            ("DELETE", "records/r", Some(("expected_version_id", "v")), Value::Null, "delete", json!({"ids":["r"],"expected_version_id":"v"}), 200, json!({"deleted":1})),
            ("DELETE", "records", None, json!({"ids":["r","s"]}), "delete", json!({"ids":["r","s"]}), 200, json!({"deleted":2})),
            ("GET", "audio/samples/s", None, Value::Null, "audio.sample.get", json!({"id":"s"}), 200, sample),
            ("GET", "audio/sync", Some(("conversation_relisten", "1")), Value::Null, "audio.sync", json!({"conversation_relisten":1}), 200, json!({"sample_requests":[]})),
            ("POST", "audio/conversation-relisten/members", None, json!({"record_id":"r"}), "conversation.relisten.members", json!({"record_id":"r"}), 200, json!({"members":[]})),
            ("POST", "audio/conversation-relisten", None, relisten.clone(), "conversation.relisten.set", relisten, 200, json!({"duplicate":false})),
            ("POST", "audio/cut/preview", None, pick.clone(), "audio.cut.preview", pick, 200, json!({"ready":false})),
            ("POST", "audio/cut/status", None, cut_status.clone(), "audio.cut.status", cut_status.clone(), 200, json!({"state":"preview"})),
            ("POST", "audio/cut/cancel", None, cut_status.clone(), "audio.cut.cancel", cut_status, 200, json!({"state":"cancelled"})),
            ("POST", "audio/cut/commit", None, json!({"v":1,"planMac":"proof"}), "audio.cut.commit", json!({"v":1,"planMac":"proof"}), 200, json!({"state":"committed"})),
            ("GET", "settings/copy", None, Value::Null, "settings.copy", json!({}), 200, json!({"models":null})),
            ("PUT", "settings/devices/android-sample/name", None, json!({"id":"wrong","name":"随身"}), "devices.rename",
                json!({"id":"android-sample","name":"随身"}), 200, json!({"id":"android-sample","name":"随身"})),
            ("PUT", "settings/devices/android-sample/role", None, json!({"role":"view","manage_shared":true}), "devices.role.update",
                json!({"id":"android-sample","role":"view","manage_shared":true}), 200, json!({"role":"view","manage_shared":true})),
            ("GET", "operations", Some(("limit","8")), Value::Null, "operations.list", json!({"limit":8}), 200, json!({"runs":[]})),
            ("GET", "operations/trace", None, Value::Null, "operations.trace", json!({"trace_id":"trace"}), 200, json!({"run":{}})),
            ("GET", "operations/capabilities", None, Value::Null, "operations.capabilities", json!({}), 200, json!({"version":1})),
        ];
        for (verb, path, query, body, expected_op, expected_payload, http_status, success) in cases {
            let method: Method = verb.parse().unwrap();
            let route: Vec<_> = path.split('/').collect();
            let query = query.map(|(k, v)| BTreeMap::from([(k.into(), v.into())]));
            let timeout = request_timeout(&method, &format!("/v1/{path}"), true);
            let single_delete = verb == "DELETE" && path == "records/r";
            for (code, backend, expected) in [
                (http_status, success.clone(), match expected_op {
                    "delete" if single_delete => json!({"deleted":true}),
                    "timeline.organize-status" => json!({"requests":[{"id":"q","status":"running","kind":"organize_now"}]}),
                    _ => success,
                }),
                (400, json!({"error":"设备操作无效"}), json!({"error":"设备操作无效","code":"upgrade_required"})),
                (400, json!({"error":"invalid input"}), json!({"error":"invalid input"})),
                (403, json!({"error":"denied"}), json!({"error":"denied"})),
                (404, json!({"error":"not found"}), json!({"error":"not found"})),
                (409, conflict.clone(), conflict.clone()),
                (429, json!({"error":"wait","retry_after":75}), json!({"error":"wait","retry_after":75})),
            ] {
                let operation = translate(method.clone(), &route, query.as_ref(), (!body.is_null()).then_some(&body)).unwrap();
                let reply = send_translated(operation, timeout, single_delete, |name, payload, _| {
                    assert_eq!(name, expected_op, "{verb} /v1/{path}");
                    assert_eq!(payload, expected_payload, "{verb} /v1/{path}");
                    assert!(payload.get("backend_generation").is_none());
                    std::future::ready(Ok(normalize_reply(DeviceReply { status: code, body: backend, via_relay: false })))
                }).await.unwrap();
                assert_eq!(reply.status, code, "{verb} /v1/{path}");
                assert_eq!(reply.body, expected, "{verb} /v1/{path}");
            }
        }
    }

    #[test]
    fn the_mailbox_takes_the_same_changes_as_on_the_mac() {
        let fix = |kind: &str| json!({ "source": "manual.correction", "context": { "extra": { kind: { "revision_id": "v" } } } });
        assert!(relay_allowed("records.create", &fix("conversation_line_correction")));
        assert!(relay_allowed("records.create", &fix("conversation_speaker_correction")));
        assert!(!relay_allowed("records.create", &fix("something_else")));
        let mut private = fix("conversation_line_correction");
        private["sensitivity"] = json!("private");
        assert!(!relay_allowed("records.create", &private));
        for op in ["quote-marks.set", "conversation.relisten.set", "diagnostic.case.create", "records.get"] {
            assert!(relay_allowed(op, &Value::Null), "{op}");
        }
        for op in ["delete", "segment.delete", "project.merge", "ask", "settings.models.save"] {
            assert!(!relay_allowed(op, &Value::Null), "{op}");
        }
    }

    #[tokio::test]
    async fn viewer_writes_are_never_left_in_a_mailbox_for_a_sleeping_hub() {
        use crate::device::binding::{RelayCredentials, RemoteDeviceLink};
        use crate::device::envelope::{derive_hub_id, DeviceKeyPair};

        let directory = tempfile::tempdir().unwrap();
        let mailbox = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let relay = RelayCredentials {
            sync: false,
            url: format!("http://{}", mailbox.local_addr().unwrap()),
            space: "fixture-space".into(),
            up: "fixture-up".into(),
            down: "fixture-down".into(),
            token: "fixture-token".into(),
        };
        let keys = DeviceKeyPair::generate();
        let link = RemoteDeviceLink {
            hub_id: derive_hub_id(&keys.public_key_bytes()), hub_pk: keys.public_key_base64url(),
            device_id: "win-aaaaaaaa".into(), hub_name: None, role: "admin".into(),
            addrs: vec![], manual_addr: None, last_direct_addr: None, relay: Some(relay.metadata()), frozen: false,
        };
        let session = DeviceSession::new(directory.path().to_path_buf(), 0, link, DeviceKeyPair::generate(), Some(relay.token)).unwrap();
        for (op, body) in [
            ("project.rename", json!({"id":"garden","name":"Nursery"})),
            ("privacy.forget", json!({"minutes":5})),
            ("records.create", json!({"source":"manual.note"})),
            ("audio.cut.commit", json!({"v":1})),
        ] {
            let result = send_op(&session, op, body, Duration::from_millis(50)).await;
            assert_eq!(result.err().as_deref(), Some("background_unavailable"));
        }
        assert!(tokio::time::timeout(Duration::from_millis(50), mailbox.accept()).await.is_err());
    }

    #[tokio::test]
    async fn a_direct_viewer_action_retries_a_busy_hub_and_preserves_the_next_error() {
        use crate::device::binding::RemoteDeviceLink;
        use crate::device::envelope::{derive_hub_id, DeviceKeyPair, RequestEnvelope, RequestPlaintext, open_request_bytes};
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let hub = DeviceKeyPair::generate();
        let device = DeviceKeyPair::generate();
        let public_key = device.public_key_bytes();
        let link = RemoteDeviceLink {
            hub_id: derive_hub_id(&hub.public_key_bytes()), hub_pk: hub.public_key_base64url(), device_id: "win-abcdefgh".into(),
            hub_name: None, role: "admin".into(), addrs: vec![], manual_addr: None, last_direct_addr: Some(origin),
            relay: None, frozen: false,
        };
        let input = json!({ "id": "garden", "name": "Nursery" });
        let expected = input.clone();
        let fixture = tokio::spawn(async move {
            let mut nonces = std::collections::HashSet::new();
            for status in ["503 Service Unavailable", "503 Service Unavailable", "409 Conflict"] {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                assert_eq!(line, "POST /v1/device HTTP/1.1\r\n");
                let mut length = 0;
                loop {
                    line.clear();
                    socket.read_line(&mut line).await.unwrap();
                    if line == "\r\n" { break; }
                    if let Some(value) = line.strip_prefix("content-length:") { length = value.trim().parse().unwrap(); }
                }
                let mut bytes = vec![0; length];
                socket.read_exact(&mut bytes).await.unwrap();
                let envelope: RequestEnvelope = serde_json::from_slice(&bytes).unwrap();
                let plain = open_request_bytes(&envelope, &hub, Some(&public_key)).unwrap();
                let action: RequestPlaintext = serde_json::from_slice(&plain).unwrap();
                assert_eq!(action.op, "project.rename");
                assert_eq!(action.body, expected);
                assert!(nonces.insert(action.nonce));
                let body = r#"{"error":"fixture"}"#;
                let reply = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                socket.get_mut().write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let directory = tempfile::tempdir().unwrap();
        let session = DeviceSession::new(directory.path().to_path_buf(), 0, link, device, None).unwrap();
        let result = send_op(&session, "project.rename", input, Duration::from_secs(2)).await.unwrap();
        assert_eq!(result.status, 409);
        fixture.await.unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn paired_windows_reads_a_day_renames_and_asks_on_a_real_hub() {
        use crate::device::binding::RemoteDeviceLink;
        use crate::device::pairing::{pair_with_invitation, parse_invitation};
        use futures_util::StreamExt;
        use std::process::Stdio;
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::process::Command;

        let directory = tempfile::tempdir().unwrap();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../hub/test/fixtures/windows-remote-hub.ts");
        let mut hub = Command::new("bun").arg(path).kill_on_drop(true).env("TMPDIR", directory.path())
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
        let mut stdout = BufReader::new(hub.stdout.take().unwrap()).lines();
        let info = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(line) = stdout.next_line().await.unwrap() {
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if value.get("uri").is_some() {
                        return value;
                    }
                }
            }
            panic!("fixture exited before pairing");
        }).await.expect("fixture started");
        let origin = info["origin"].as_str().unwrap();
        let invitation = parse_invitation(info["uri"].as_str().unwrap()).unwrap();
        let target = pair_with_invitation(&invitation, Some(origin), None, "Fixture PC").await.unwrap();
        assert!(target.device_id.starts_with("win-"));
        let own_id = target.device_id.clone();
        let link = RemoteDeviceLink {
            hub_id: target.hub_id.clone(), hub_pk: target.hub_pk, device_id: target.device_id,
            hub_name: Some(target.hub_name), role: target.role, addrs: target.addrs, manual_addr: target.manual_addr,
            last_direct_addr: Some(origin.into()), relay: None, frozen: false,
        };
        let cache = ProjectionCache::open(directory.path(), &link.hub_id);
        let session = DeviceSession::new(directory.path().to_path_buf(), 0, link, target.device_keys, None).unwrap();

        cache.sync_once(&session).await.unwrap();
        let name = json!({"name": "  工作站  "});
        let op = translate(Method::PUT, &["settings", "devices", &own_id, "name"], None, Some(&name)).unwrap();
        let reply = send_translated(op, Duration::from_secs(10), false, |op, body, timeout| {
            send_op(&session, op, body, timeout)
        }).await.unwrap();
        assert_eq!(reply.status, 200, "{}", reply.body);
        let list = send_op(&session, "devices.list", json!({}), Duration::from_secs(10)).await.unwrap();
        assert!(list.body["devices"].as_array().unwrap().iter().any(|d| d["id"] == own_id && d["name"] == "工作站"));
        let day = cache.get_day(info["date"].as_str().unwrap()).await.unwrap();
        assert_eq!(day["date"], info["date"]);
        let record_id = info["record"].as_str().unwrap();
        let record = fetch_remote_record(&session, &cache, record_id, false, None).await.unwrap();
        assert_eq!(record.status, 200, "{}", record.body);
        assert_eq!(record.body["body"], "The lighthouse opening is next Friday.");
        let mut events = session.subscribe_events(origin).await.unwrap();
        let initial = tokio::time::timeout(Duration::from_secs(3), events.next()).await.unwrap().unwrap().unwrap();
        let head: Value = serde_json::from_str(initial.to_text().unwrap()).unwrap();
        assert!(head["epoch"].as_u64().is_some());
        assert_eq!(head["urgent"], false);
        let rename = json!({ "name": "Harbor Lighthouse" });
        let operation = translate(Method::PATCH, &["projects", "lighthouse"], None, Some(&rename)).unwrap();
        let reply = send_translated(operation, Duration::from_secs(20), false, |op, body, timeout| {
            send_op(&session, op, body, timeout)
        }).await.unwrap();
        assert_eq!(reply.status, 200, "{}", reply.body);
        let wait_for_name = async {
            loop {
                if cache.get_project("lighthouse").await.unwrap()["name"] == rename["name"] { break; }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::select! {
            _ = cache.read_events(&session, origin, events) => panic!("fixture's event stream closed"),
            changed = tokio::time::timeout(Duration::from_secs(3), wait_for_name) => {
                changed.expect("the event advances the cache without waiting for a polling interval");
            }
        }

        let ask = json!({ "question": "When does the lighthouse open?", "language": "en", "scope": { "time_zone": "UTC" } });
        let operation = translate(Method::POST, &["ask"], None, Some(&ask)).unwrap();
        let timeout = request_timeout(&Method::POST, "/v1/ask", true);
        let reply = send_translated(operation, timeout, false, |op, body, timeout| {
            send_viewer_op(&session, op, body, timeout, false)
        }).await.unwrap();
        assert_eq!(reply.status, 200, "{}", reply.body);
        assert_eq!(reply.body["status"], "answered", "{}", reply.body);
        assert_eq!(reply.body["evidence"][0]["record_id"], info["record"]);
        drop(hub.stdin.take());
        assert!(tokio::time::timeout(Duration::from_secs(10), hub.wait()).await.unwrap().unwrap().success());
    }

    #[test]
    fn slow_routes_use_the_mac_deadlines() {
        for (verb, path, seconds) in [
            (Method::POST, "/v1/ask", 230),
            (Method::POST, "/v1/settings/models/test", 75),
            (Method::POST, "/v1/settings/models/catalog", 8),
            (Method::POST, "/v1/audio/cut/commit", 30),
        ] {
            for remote in [false, true] {
                assert_eq!(request_timeout(&verb, path, remote).as_secs(), seconds, "{path}");
            }
        }
        assert_eq!(request_timeout(&Method::POST, "/v1/settings/relay/test", false).as_secs(), 20);
        assert_eq!(request_timeout(&Method::POST, "/v1/settings/relay/test", true).as_secs(), 30);
        assert_eq!(request_timeout(&Method::POST, "/v1/diagnostic-cases", true).as_secs(), 95);
    }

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

}
