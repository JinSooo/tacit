use crate::{config::read_token, AppState};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use reqwest::{Client, Method, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tauri::State;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{oneshot, Mutex},
    time::timeout,
};

const ENDPOINT: &str = "https://openrouter.ai/api/v1";
/// For the person to sign in or sign up in the browser, as on the Mac.
const AUTH_TIME: Duration = Duration::from_secs(180);
const FAILED: &str = "openrouter_authorization_failed";
const UNAVAILABLE: &str = "background_unavailable";
static DRAFT: Mutex<Authorization> = Mutex::const_new(Authorization {
    listening: None,
    authorized: None,
});

fn nonce() -> String {
    let mut bytes = [0; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

struct Grant {
    state: String,
    path: String,
    verifier: String,
}

impl Grant {
    fn new() -> Self {
        Self {
            state: nonce(),
            path: format!("/tacit/{}", nonce()),
            verifier: nonce(),
        }
    }

    fn url(&self, port: u16) -> Url {
        let callback = format!("http://localhost:{port}{}", self.path);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(self.verifier.as_bytes()));
        let mut url = Url::parse("https://openrouter.ai/auth").unwrap();
        url.query_pairs_mut()
            .append_pair("callback_url", &callback)
            .append_pair("state", &self.state)
            .append_pair("key_label", "Tacit")
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        url
    }

    fn code(&self, request: &str, port: u16) -> Option<String> {
        let mut lines = request.split("\r\n");
        let mut first = lines.next()?.split_whitespace();
        if first.next()? != "GET" {
            return None;
        }
        let (path, query) = first.next()?.split_once('?')?;
        if path != self.path || first.next()? != "HTTP/1.1" || first.next().is_some() {
            return None;
        }
        let mut hosts = lines
            .take_while(|line| !line.is_empty())
            .filter_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("host").then_some(value.trim())
            });
        let host = hosts.next()?.to_ascii_lowercase();
        if hosts.next().is_some() || host != format!("localhost:{port}") {
            return None;
        }
        let url = Url::parse(&format!("http://localhost/?{query}")).ok()?;
        let mut pairs = url.query_pairs();
        let mut check = pairs.by_ref().filter(|(name, _)| name == "state");
        if check.next()?.1 != self.state || check.next().is_some() {
            return None;
        }
        let mut codes = url.query_pairs().filter(|(name, _)| name == "code");
        let code = codes.next()?.1;
        (!code.is_empty() && codes.next().is_none()).then(|| code.into_owned())
    }

    async fn exchange(&self, code: String) -> Result<String, &'static str> {
        let reply: Value = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build().map_err(|_| FAILED)?
            .post(format!("{ENDPOINT}/auth/keys"))
            .json(&json!({ "code": code, "code_verifier": self.verifier, "code_challenge_method": "S256" }))
            .send().await.map_err(|_| FAILED)?
            .error_for_status().map_err(|_| FAILED)?
            .json().await.map_err(|_| FAILED)?;
        reply["key"]
            .as_str()
            .filter(|key| !key.is_empty())
            .map(str::to_owned)
            .ok_or(FAILED)
    }
}

async fn callback(
    listener: TcpListener,
    ipv6: Option<TcpListener>,
    grant: &Grant,
    port: u16,
    lang: &str,
) -> Result<String, &'static str> {
    loop {
        let (mut stream, _) = if let Some(other) = &ipv6 {
            tokio::select! { first = listener.accept() => first, second = other.accept() => second }
        } else {
            listener.accept().await
        }
        .map_err(|_| FAILED)?;
        let code = timeout(
            Duration::from_secs(2),
            read_callback(&mut stream, grant, port),
        )
        .await
        .ok()
        .flatten();
        let (status, message) = match (code.is_some(), lang) {
            (true, "zh") => ("200 OK", "请返回 Tacit 继续。可以关闭此页。"),
            (true, _) => (
                "200 OK",
                "Return to Tacit to continue. You can close this page.",
            ),
            (false, "zh") => ("400 Bad Request", "这次授权请求无效。请返回 Tacit 重试。"),
            (false, _) => (
                "400 Bad Request",
                "Invalid authorization request. Return to Tacit and try again.",
            ),
        };
        let response = format!("HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{message}", message.len());
        let _ = timeout(
            Duration::from_secs(1),
            stream.write_all(response.as_bytes()),
        )
        .await;
        if let Some(code) = code {
            return Ok(code);
        }
    }
}

async fn read_callback(stream: &mut TcpStream, grant: &Grant, port: u16) -> Option<String> {
    let mut data = [0u8; 8192];
    let mut length = 0;
    while length < data.len() {
        let count = stream.read(&mut data[length..]).await.ok()?;
        if count == 0 {
            return None;
        }
        length += count;
        if let Some(end) = data[..length]
            .windows(4)
            .position(|bytes| bytes == b"\r\n\r\n")
        {
            return grant.code(std::str::from_utf8(&data[..end]).ok()?, port);
        }
    }
    None
}

#[derive(Clone, PartialEq, Eq)]
enum Backend {
    Local {
        generation: u64,
        port: u16,
        token: String,
    },
    Remote {
        generation: u64,
    },
}

async fn backend(state: &AppState) -> Result<Backend, &'static str> {
    let (generation, remote) = state.remote.live_read_binding().await.ok_or(UNAVAILABLE)?;
    if remote {
        let session = state.remote.session().await.ok_or(UNAVAILABLE)?;
        return session
            .is_direct()
            .await
            .then_some(Backend::Remote { generation })
            .ok_or(UNAVAILABLE);
    }
    let port = state.hub.ready_port().ok_or(UNAVAILABLE)?;
    let token = read_token(&state.paths.data_dir).ok_or(UNAVAILABLE)?;
    Ok(Backend::Local {
        generation,
        port,
        token,
    })
}

struct Authorization {
    listening: Option<(String, oneshot::Sender<()>)>,
    authorized: Option<(String, Backend, String)>,
}

#[tauri::command]
pub(crate) async fn authorize_openrouter(
    state: State<'_, Arc<AppState>>,
    draft: String,
    language: String,
) -> Result<(), String> {
    let (sender, receiver) = oneshot::channel();
    {
        let mut pending = DRAFT.lock().await;
        if pending
            .listening
            .as_ref()
            .is_some_and(|(id, _)| id == &draft)
            || pending
                .authorized
                .as_ref()
                .is_some_and(|(id, _, _)| id == &draft)
        {
            return Err(FAILED.into());
        }
        // A canceled replacement must leave the earlier credentials available for testing.
        pending.listening = Some((draft.clone(), sender));
    }
    let grant = Grant::new();
    let result = tokio::select! {
        _ = receiver => Err(FAILED),
        outcome = async {
            let binding = backend(&state).await?;
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|_| FAILED)?;
            let port = listener.local_addr().map_err(|_| FAILED)?.port();
            let ipv6 = TcpListener::bind(("::1", port)).await.ok();
            if !crate::shell::open(grant.url(port).as_str()) { return Err(FAILED); }
            let code = timeout(AUTH_TIME, callback(listener, ipv6, &grant, port, &language)).await
                .map_err(|_| "openrouter_authorization_timeout")??;
            let key = grant.exchange(code).await?;
            if backend(&state).await? != binding { return Err(UNAVAILABLE); }
            Ok((binding, key))
        } => outcome,
    };
    let mut pending = DRAFT.lock().await;
    if pending
        .listening
        .as_ref()
        .is_none_or(|(id, _)| id != &draft)
    {
        return Err(FAILED.into());
    }
    pending.listening = None;
    let (binding, key) = result?;
    pending.authorized = Some((draft, binding, key));
    Ok(())
}

#[tauri::command]
pub(crate) async fn cancel_openrouter(draft: String) {
    let mut pending = DRAFT.lock().await;
    if pending
        .listening
        .as_ref()
        .is_some_and(|(id, _)| id == &draft)
    {
        // Dropping the sender wakes the receiver and releases the listener.
        pending.listening = None;
    }
    if pending
        .authorized
        .as_ref()
        .is_some_and(|(id, _, _)| id == &draft)
    {
        pending.authorized = None;
    }
}

async fn key_for(draft: &str) -> Result<(Backend, String), String> {
    DRAFT
        .lock()
        .await
        .authorized
        .as_ref()
        .filter(|(id, _, _)| id == draft)
        .map(|(_, binding, key)| (binding.clone(), key.clone()))
        .ok_or_else(|| FAILED.into())
}

fn is_openrouter(config: &Value) -> bool {
    config["provider"] == "openai-compatible"
        && config["base_url"].as_str().is_some_and(|address| {
            address
                .trim_end_matches('/')
                .trim_end_matches("/chat/completions")
                == ENDPOINT
        })
}

#[tauri::command]
pub(crate) async fn test_openrouter(
    state: State<'_, Arc<AppState>>,
    draft: String,
    mut body: Value,
    language: String,
) -> Result<Value, String> {
    if !is_openrouter(&body["config"]) {
        return Err("model_test_invalid".into());
    }
    let (binding, key) = key_for(&draft).await?;
    body["key"] = Value::String(key);
    send_model_test(&state, binding, &body, &language).await
}

pub(crate) async fn test_model(state: &AppState, body: Value, language: &str) -> Result<Value, String> {
    send_model_test(state, backend(state).await?, &body, language).await
}

static MODEL_TEST: Mutex<()> = Mutex::const_new(());

async fn run_model_test<F>(send: impl Fn() -> F) -> Result<Value, String>
where
    F: std::future::Future<Output = Result<(u16, Value), String>>,
{
    let _running = MODEL_TEST.try_lock().map_err(|_| "model_test_busy")?;
    let (status, reply) = crate::hub_api::retry_busy(send, |reply| reply.0).await?;
    match status {
        200..=299 => Ok(reply),
        400 => Err("model_test_invalid".into()),
        409 => Err("model_test_busy".into()),
        _ => Err("model_test_failed".into()),
    }
}

async fn send_model_test(state: &AppState, binding: Backend, body: &Value, lang: &str) -> Result<Value, String> {
    run_model_test(|| async {
        let result = send_once(
            state, &binding, "settings.models.test", Method::POST, "/v1/settings/models/test",
            body, lang, Duration::from_secs(76),
        ).await.map_err(|error| if error == FAILED { "model_test_failed".into() } else { error })?;
        if backend(state).await? != binding {
            return Err(UNAVAILABLE.into());
        }
        Ok(result)
    }).await
}

#[tauri::command]
pub(crate) async fn save_openrouter(
    state: State<'_, Arc<AppState>>,
    draft: String,
    tier: String,
    mut body: Value,
    language: String,
) -> Result<Value, String> {
    if !matches!(tier.as_str(), "minute" | "hour" | "day" | "vision")
        || !is_openrouter(&body["tiers"][&tier])
        || !body["credentials"].is_object()
        || !body["revision"].is_string()
    {
        return Err(FAILED.into());
    }
    let (binding, key) = key_for(&draft).await?;
    body["credentials"][&tier] = Value::String(key);
    let (status, result) = send_once(
        &state,
        &binding,
        "settings.models.put",
        Method::PUT,
        "/v1/settings/models",
        &body,
        &language,
        Duration::from_secs(15),
    )
    .await?;
    if !(200..300).contains(&status) { return Err(FAILED.into()); }
    cancel_openrouter(draft).await;
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
async fn send_once(
    state: &AppState,
    binding: &Backend,
    op: &str,
    method: Method,
    path: &str,
    body: &Value,
    lang: &str,
    limit: Duration,
) -> Result<(u16, Value), String> {
    if backend(state).await? != *binding {
        return Err(UNAVAILABLE.into());
    }
    match binding {
        Backend::Local { port, token, .. } => {
            let reply = Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(2))
                .timeout(limit)
                .build()
                .map_err(|_| FAILED)?
                .request(method, format!("http://127.0.0.1:{port}{path}"))
                .bearer_auth(token)
                .header(
                    reqwest::header::ACCEPT_LANGUAGE,
                    if lang == "zh" { "zh" } else { "en" },
                )
                .json(body)
                .send()
                .await
                .map_err(|_| FAILED)?;
            let status = reply.status();
            let body = if status.is_success() { reply.json().await.map_err(|_| FAILED)? } else { Value::Null };
            Ok((status.as_u16(), body))
        }
        Backend::Remote { .. } => {
            let session = state.remote.session().await.ok_or(UNAVAILABLE)?;
            if backend(state).await? != *binding {
                return Err(UNAVAILABLE.into());
            }
            let reply = session.send(op, body.clone(), limit).await.map_err(|_| FAILED)?;
            Ok((reply.status, reply.body))
        }
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn model_test_retries_busy_responses_while_rejecting_concurrent_tests() {
        use std::cell::Cell;
        use tokio::time::Instant;

        let attempts = Cell::new(0);
        let started = Instant::now();
        let reply = super::run_model_test(|| async {
            let count = attempts.get() + 1;
            attempts.set(count);
            let other = super::run_model_test(|| async { panic!("a model test is already running") }).await;
            assert_eq!(other.unwrap_err(), "model_test_busy");
            assert!(started.elapsed() >= Duration::from_secs(match count { 1 => 0, 2 => 1, _ => 3 }));
            Ok((if count <= 2 { 503 } else { 200 }, json!({"ok": true})))
        }).await.unwrap();
        assert_eq!(attempts.get(), 3);
        assert_eq!(reply, json!({"ok": true}));
        for (status, error) in [(400, "model_test_invalid"), (409, "model_test_busy"), (500, "model_test_failed")] {
            assert_eq!(super::run_model_test(|| async { Ok((status, Value::Null)) }).await.unwrap_err(), error);
        }
    }

    use super::*;

    async fn request(port: u16, path: &str, state: &str) -> std::io::Result<String> {
        let mut client = TcpStream::connect(("127.0.0.1", port)).await?;
        client.write_all(format!("GET {path}?state={state}&code=sample HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n").as_bytes()).await?;
        let mut result = String::new();
        client.read_to_string(&mut result).await?;
        Ok(result)
    }

    #[test]
    fn openrouter_uses_pkce_and_rejects_numeric_hosts_and_duplicate_codes() {
        let grant = Grant::new();
        let url = grant.url(5050);
        assert!(!url.as_str().contains(&grant.verifier));
        assert!(url
            .query_pairs()
            .any(|(name, value)| name == "code_challenge_method" && value == "S256"));
        for (host, extra) in [("127.0.0.1", ""), ("localhost", "&code=another")] {
            let request = format!(
                "GET {}?state={}&code=sample{extra} HTTP/1.1\r\nHost: {host}:5050",
                grant.path, grant.state
            );
            assert!(grant.code(&request, 5050).is_none());
        }
    }

    #[tokio::test]
    async fn openrouter_accepts_only_the_matching_callback_then_closes() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let grant = Grant::new();
        let (path, state) = (grant.path.clone(), grant.state.clone());
        let waiting =
            tokio::spawn(async move { callback(listener, None, &grant, port, "en").await });
        assert!(request(port, &path, "wrong")
            .await
            .unwrap()
            .starts_with("HTTP/1.1 400"));
        assert!(request(port, "/unrelated", &state)
            .await
            .unwrap()
            .starts_with("HTTP/1.1 400"));
        assert!(!waiting.is_finished());
        assert!(request(port, &path, &state)
            .await
            .unwrap()
            .starts_with("HTTP/1.1 200"));
        assert_eq!(waiting.await.unwrap().unwrap(), "sample");
        assert!(request(port, &path, &state).await.is_err());
    }

    #[tokio::test]
    async fn openrouter_deadline_closes_the_listener_even_with_a_stalled_client() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let _stalled = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        assert!(timeout(
            Duration::from_millis(25),
            callback(listener, None, &Grant::new(), port, "en")
        )
        .await
        .is_err());
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }
}
