use crate::config::read_token;
use crate::AppState;
use chrono::{DateTime, Local, Utc};
use reqwest::{Client, Method};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tauri::State;
use tokio::sync::Mutex;

#[derive(Serialize)]
pub(crate) struct HubResponse {
    status: u16,
    body: Value,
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

/// The only port the window bridge may use: the one the managed backend announced and
/// identified as this data directory's backend. `None` means no request leaves the process.
fn ready_target(ready_port: Option<u16>) -> Result<u16, &'static str> {
    ready_port.ok_or("background_unavailable")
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
) -> Result<Option<Value>, String> {
    const INTERVAL: Duration = Duration::from_secs(30 * 60);
    static LAST_REQUEST: Mutex<Option<Instant>> = Mutex::const_new(None);

    // The service exposes a manual queue, so mirror the Mac window's admission rules here.
    // The service owns request deduplication, model cooldown and execution.
    let mut last_request = LAST_REQUEST.lock().await;
    if last_request.is_some_and(|at| at.elapsed() < INTERVAL) {
        return Ok(None);
    }
    let day = Local::now().format("%Y-%m-%d").to_string();
    let response = request(&state, Method::GET, &format!("/v1/days/{day}"), None, None).await?;
    let cutoff = response.body["detail"]["cutoff"]
        .as_str()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok());
    let recent = cutoff.is_some_and(|at| {
        Utc::now().signed_duration_since(at).num_seconds() < INTERVAL.as_secs() as i64
    });
    let has_drafts = response.body["drafts"]
        .as_array()
        .is_some_and(|items| !items.is_empty());
    if response.status != 200 || recent || !has_drafts {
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

#[cfg(test)]
mod tests {
    use super::{ready_target, valid_path};

    #[test]
    fn bridge_refuses_to_send_until_backend_is_identified() {
        assert_eq!(ready_target(None), Err("background_unavailable"));
        assert_eq!(ready_target(Some(47823)), Ok(47823));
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
