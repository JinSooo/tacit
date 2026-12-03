//! Unified encrypted Device Protocol v1 transport (`DeviceSession`) with direct-first routing,
//! automatic relay mailbox fallback, single downlink consumer, backoff, and `relay.moved` handling
//! (`docs/contracts.md` 6.2, 6.8, 6.9, 6.12.4).

use crate::device::binding::{
    save_relay_token, write_remote_link, RelayCredentials, RemoteDeviceLink,
};
use crate::device::envelope::{
    decode_base64url_exact, open_response, open_response_value, random_nonce_base64url,
    seal_request, DeviceKeyPair, RequestPlaintext, ResponseEnvelope,
};
use crate::device::pairing::{build_direct_client, build_http_client, normalize_origin, probe_hello};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::sync::{oneshot, watch, Mutex, Notify, RwLock};

pub const DIRECT_MAX_BYTES: usize = 4 * 1024 * 1024;
pub const RELAY_MAX_BYTES: usize = 640 * 1024;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum DeviceError {
    #[error("device_revoked")]
    Revoked,
    #[error("permission_denied")]
    PermissionDenied,
    #[error("payload_too_large")]
    PayloadTooLarge,
    #[error("offline")]
    Offline,
    #[error("timed_out")]
    TimedOut,
    #[error("relay_rate_limited")]
    RelayRateLimited,
    #[error("protocol_error")]
    Protocol,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SessionChannel {
    Direct { origin: String },
    Relay,
    Offline,
}

#[derive(Debug, Clone)]
pub struct DeviceReply {
    pub status: u16,
    pub body: Value,
    pub via_relay: bool,
}

#[derive(Debug, Clone)]
pub enum ProjectionPush {
    Delta(Value),
    Invalidate(Value),
    Hint(Value),
    Reset(Value),
}

struct SessionInner {
    link: RemoteDeviceLink,
    relay_token: Option<String>,
    active_origin: Option<String>,
    channel: SessionChannel,
    relay_backoff_until: Option<Instant>,
    relay_backoff_secs: u64,
    relay_disabled_auth: bool,
    last_relay_refresh: Option<Instant>,
}

type ProjectionCallback = Arc<dyn Fn(ProjectionPush) + Send + Sync>;

pub struct DeviceSession {
    data_dir: PathBuf,
    generation: u64,
    hub_pk_bytes: [u8; 32],
    device_keys: DeviceKeyPair,
    inner: RwLock<SessionInner>,
    pending_relay: Mutex<HashMap<String, oneshot::Sender<Result<DeviceReply, DeviceError>>>>,
    projection_hook: RwLock<Option<ProjectionCallback>>,
    relay_wake: Notify,
    foreground: AtomicBool,
}

impl DeviceSession {
    pub fn new(
        data_dir: PathBuf,
        generation: u64,
        link: RemoteDeviceLink,
        device_keys: DeviceKeyPair,
        relay_token: Option<String>,
    ) -> Result<Self, DeviceError> {
        let hub_pk_bytes =
            decode_base64url_exact::<32>(&link.hub_pk).map_err(|_| DeviceError::Protocol)?;
        let active_origin = link.last_direct_addr.clone();
        let initial_channel = if let Some(ref origin) = active_origin {
            SessionChannel::Direct {
                origin: origin.clone(),
            }
        } else if link.relay.is_some() && relay_token.is_some() {
            SessionChannel::Relay
        } else {
            SessionChannel::Offline
        };
        Ok(Self {
            data_dir,
            generation,
            hub_pk_bytes,
            device_keys,
            inner: RwLock::new(SessionInner {
                link,
                relay_token,
                active_origin,
                channel: initial_channel,
                relay_backoff_until: None,
                relay_backoff_secs: 0,
                relay_disabled_auth: false,
                last_relay_refresh: None,
            }),
            pending_relay: Mutex::new(HashMap::new()),
            projection_hook: RwLock::new(None),
            relay_wake: Notify::new(),
            foreground: AtomicBool::new(false),
        })
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn set_foreground(&self, visible: bool) {
        self.foreground.store(visible, Ordering::Relaxed);
        if visible {
            self.relay_wake.notify_one();
        }
    }

    pub async fn set_projection_hook(&self, hook: ProjectionCallback) {
        *self.projection_hook.write().await = Some(hook);
    }

    pub async fn link_snapshot(&self) -> RemoteDeviceLink {
        self.inner.read().await.link.clone()
    }

    pub async fn device_id(&self) -> String {
        self.inner.read().await.link.device_id.clone()
    }

    pub async fn hub_id(&self) -> String {
        self.inner.read().await.link.hub_id.clone()
    }

    pub async fn hub_pk(&self) -> String {
        self.inner.read().await.link.hub_pk.clone()
    }

    pub async fn hub_name(&self) -> String {
        let inner = self.inner.read().await;
        inner
            .link
            .hub_name
            .clone()
            .unwrap_or_else(|| inner.link.hub_id.clone())
    }

    pub async fn role(&self) -> String {
        self.inner.read().await.link.role.clone()
    }

    pub async fn channel(&self) -> SessionChannel {
        self.inner.read().await.channel.clone()
    }

    pub async fn is_direct(&self) -> bool {
        matches!(self.inner.read().await.channel, SessionChannel::Direct { .. })
    }

    pub async fn is_frozen(&self) -> bool {
        self.inner.read().await.link.frozen
    }

    pub async fn direct_origin(&self) -> Option<String> {
        self.inner.read().await.active_origin.clone()
    }

    pub async fn max_batch_bytes(&self) -> usize {
        if self.is_direct().await {
            DIRECT_MAX_BYTES
        } else {
            RELAY_MAX_BYTES
        }
    }

    /// Update manual direct address (e.g. when re-authenticating or user updates server URL).
    pub async fn set_manual_addr(&self, addr: Option<String>) {
        let mut inner = self.inner.write().await;
        inner.link.manual_addr = addr.clone();
        if let Some(origin) = addr {
            inner.active_origin = Some(origin);
        }
        let _ = write_remote_link(&self.data_dir, &inner.link);
    }

    /// Clear frozen state and re-verify against the remote Hub using `status.get`.
    pub async fn reauthenticate(&self, manual_addr: Option<&str>) -> Result<SessionChannel, DeviceError> {
        if let Some(raw) = manual_addr.map(str::trim).filter(|s| !s.is_empty()) {
            let origin = normalize_origin(raw, false).ok_or(DeviceError::Protocol)?;
            self.set_manual_addr(Some(origin)).await;
        }
        {
            let mut inner = self.inner.write().await;
            inner.link.frozen = false;
            inner.relay_disabled_auth = false;
            inner.relay_backoff_until = None;
            inner.relay_backoff_secs = 0;
        }
        let reply = self
            .send(
                "status.get",
                json!({ "read_nonce": random_nonce_base64url() }),
                Duration::from_secs(20),
            )
            .await;
        match reply {
            Ok(r) if r.status == 200 => {
                let mut inner = self.inner.write().await;
                inner.link.frozen = false;
                let _ = write_remote_link(&self.data_dir, &inner.link);
                Ok(inner.channel.clone())
            }
            Ok(r) if r.status == 403 => Err(DeviceError::PermissionDenied),
            Err(err) => Err(err),
            Ok(_) => Err(DeviceError::Protocol),
        }
    }

    /// Send an encrypted Device Protocol v1 operation.
    /// Prefers direct HTTP; falls back to relay mailbox when no direct address is reachable.
    pub async fn send(
        &self,
        op: &str,
        body: Value,
        timeout: Duration,
    ) -> Result<DeviceReply, DeviceError> {
        let (device_id, frozen, candidates) = {
            let inner = self.inner.read().await;
            (
                inner.link.device_id.clone(),
                inner.link.frozen,
                inner.link.candidate_direct_addrs(),
            )
        };
        if frozen {
            return Err(DeviceError::Revoked);
        }

        let mut plaintext = RequestPlaintext {
            op: op.to_string(),
            ts: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            nonce: random_nonce_base64url(),
            body,
        };
        let envelope = seal_request(
            &self.hub_pk_bytes,
            Some(&self.device_keys),
            Some(&device_id),
            &plaintext,
        )
        .map_err(|_| DeviceError::Protocol)?;

        // 1. Try direct HTTP candidates (last working origin first).
        let active = self.inner.read().await.active_origin.clone();
        let mut ordered = Vec::with_capacity(candidates.len() + 1);
        if let Some(a) = active {
            ordered.push(a);
        }
        for c in candidates {
            if !ordered.contains(&c) {
                ordered.push(c);
            }
        }

        let mut direct_attempted = false;
        for origin in ordered {
            direct_attempted = true;
            match self
                .send_direct(&origin, &envelope, &plaintext.nonce, timeout)
                .await
            {
                Ok(reply) => {
                    let should_refresh_relay = {
                        let mut inner = self.inner.write().await;
                        let changed = inner.active_origin.as_deref() != Some(origin.as_str())
                            || !matches!(inner.channel, SessionChannel::Direct { .. });
                        inner.active_origin = Some(origin.clone());
                        inner.channel = SessionChannel::Direct {
                            origin: origin.clone(),
                        };
                        inner.relay_disabled_auth = false;
                        if inner.link.last_direct_addr.as_deref() != Some(origin.as_str()) {
                            inner.link.last_direct_addr = Some(origin.clone());
                            let _ = write_remote_link(&self.data_dir, &inner.link);
                        }
                        let stale = inner
                            .last_relay_refresh
                            .is_none_or(|at| at.elapsed() > Duration::from_secs(600));
                        op != "relay" && !is_live_record_read(op) && (changed || stale)
                    };
                    if should_refresh_relay {
                        self.refresh_relay_direct(&origin).await;
                    }
                    return Ok(reply);
                }
                Err(DeviceError::Revoked) => {
                    self.mark_frozen().await;
                    return Err(DeviceError::Revoked);
                }
                Err(DeviceError::PayloadTooLarge) => return Err(DeviceError::PayloadTooLarge),
                Err(_) => continue,
            }
        }

        // 2. Fallback to relay mailbox if configured and not backed off.
        let relay_creds = {
            let inner = self.inner.read().await;
            if inner.relay_disabled_auth {
                None
            } else if let Some(until) = inner.relay_backoff_until {
                if Instant::now() < until {
                    return Err(DeviceError::RelayRateLimited);
                }
                match (&inner.link.relay, &inner.relay_token) {
                    (Some(meta), Some(token)) => Some(RelayCredentials {
                        url: meta.url.clone(),
                        space: meta.space.clone(),
                        up: meta.up.clone(),
                        down: meta.down.clone(),
                        token: token.clone(),
                    }),
                    _ => None,
                }
            } else {
                match (&inner.link.relay, &inner.relay_token) {
                    (Some(meta), Some(token)) => Some(RelayCredentials {
                        url: meta.url.clone(),
                        space: meta.space.clone(),
                        up: meta.up.clone(),
                        down: meta.down.clone(),
                        token: token.clone(),
                    }),
                    _ => None,
                }
            }
        };

        let Some(relay) = relay_creds else {
            if direct_attempted {
                let mut inner = self.inner.write().await;
                inner.channel = SessionChannel::Offline;
            }
            return Err(DeviceError::Offline);
        };

        let reseal = prepare_relay_read(&mut plaintext, direct_attempted);
        let envelope = if reseal {
            seal_request(
                &self.hub_pk_bytes,
                Some(&self.device_keys),
                Some(&device_id),
                &plaintext,
            )
            .map_err(|_| DeviceError::Protocol)?
        } else {
            envelope
        };
        if serde_json::to_vec(&plaintext)
            .map_err(|_| DeviceError::Protocol)?
            .len()
            > RELAY_MAX_BYTES
        {
            return Err(DeviceError::PayloadTooLarge);
        }

        self.send_via_relay(&relay, &envelope, &plaintext.nonce, timeout)
            .await
    }

    async fn send_direct(
        &self,
        origin: &str,
        envelope: &crate::device::envelope::RequestEnvelope,
        nonce: &str,
        timeout: Duration,
    ) -> Result<DeviceReply, DeviceError> {
        let client = build_direct_client(origin, timeout).map_err(|_| DeviceError::Offline)?;
        let resp = client
            .post(format!("{origin}/v1/device"))
            .json(envelope)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    DeviceError::TimedOut
                } else {
                    DeviceError::Offline
                }
            })?;
        match resp.status().as_u16() {
            200 => {
                let env: ResponseEnvelope = resp.json().await.map_err(|_| DeviceError::Protocol)?;
                let opened = open_response(&env, &self.device_keys, &self.hub_pk_bytes, nonce)
                    .map_err(|_| DeviceError::Protocol)?;
                Ok(DeviceReply {
                    status: opened.status,
                    body: opened.body,
                    via_relay: false,
                })
            }
            401 => Err(DeviceError::Revoked),
            413 => Err(DeviceError::PayloadTooLarge),
            _ => Err(DeviceError::Offline),
        }
    }

    async fn refresh_relay_direct(&self, origin: &str) {
        let device_id = self.inner.read().await.link.device_id.clone();
        let nonce = random_nonce_base64url();
        let plaintext = RequestPlaintext {
            op: "relay".into(),
            ts: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            nonce: nonce.clone(),
            body: json!({}),
        };
        let Ok(envelope) = seal_request(
            &self.hub_pk_bytes,
            Some(&self.device_keys),
            Some(&device_id),
            &plaintext,
        ) else {
            return;
        };
        let Ok(reply) = self
            .send_direct(origin, &envelope, &nonce, Duration::from_secs(10))
            .await
        else {
            return;
        };
        if reply.status != 200 {
            return;
        }
        let mut inner = self.inner.write().await;
        inner.last_relay_refresh = Some(Instant::now());
        if let Some(role) = reply.body.get("role").and_then(Value::as_str) {
            if matches!(role, "collect" | "view" | "admin") && inner.link.role != role {
                inner.link.role = role.to_string();
                let _ = write_remote_link(&self.data_dir, &inner.link);
            }
        }
        if let Some(relay_val) = reply.body.get("relay") {
            self.apply_relay_update_locked(&mut inner, relay_val);
        }
    }

    fn apply_relay_update_locked(&self, inner: &mut SessionInner, relay_val: &Value) {
        if relay_val.is_null() {
            if inner.link.relay.is_some() || inner.relay_token.is_some() {
                inner.link.relay = None;
                inner.relay_token = None;
                let _ = save_relay_token(&self.data_dir, &inner.link.hub_id, None);
                let _ = write_remote_link(&self.data_dir, &inner.link);
            }
            return;
        }
        let Ok(mut creds) = serde_json::from_value::<RelayCredentials>(relay_val.clone()) else {
            return;
        };
        let Some(norm) = normalize_origin(&creds.url, false) else {
            return;
        };
        creds.url = norm;
        let meta = creds.metadata();
        if inner.link.relay.as_ref() != Some(&meta)
            || inner.relay_token.as_deref() != Some(creds.token.as_str())
        {
            inner.link.relay = Some(meta);
            inner.relay_token = Some(creds.token.clone());
            inner.relay_disabled_auth = false;
            inner.relay_backoff_until = None;
            inner.relay_backoff_secs = 0;
            let _ = save_relay_token(&self.data_dir, &inner.link.hub_id, Some(&creds.token));
            let _ = write_remote_link(&self.data_dir, &inner.link);
        }
    }

    async fn send_via_relay(
        &self,
        relay: &RelayCredentials,
        envelope: &crate::device::envelope::RequestEnvelope,
        nonce: &str,
        timeout: Duration,
    ) -> Result<DeviceReply, DeviceError> {
        let client = build_http_client(Duration::from_secs(15)).map_err(|_| DeviceError::Offline)?;
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending_relay.lock().await;
            // A worker or collector task can be cancelled while the mailbox is awaiting its reply.
            pending.retain(|_, waiter| !waiter.is_closed());
            pending.insert(nonce.to_string(), tx);
        }

        let put_url = format!(
            "{}/v1/spaces/{}/boxes/{}/messages/{}",
            relay.url, relay.space, relay.up, nonce
        );
        let put_result = client
            .put(&put_url)
            .bearer_auth(&relay.token)
            .json(envelope)
            .send()
            .await;

        let resp = match put_result {
            Ok(r) => r,
            Err(_) => {
                self.pending_relay.lock().await.remove(nonce);
                self.record_relay_network_failure().await;
                return Err(DeviceError::Offline);
            }
        };

        let status = resp.status().as_u16();
        if matches!(status, 401 | 403) {
            self.pending_relay.lock().await.remove(nonce);
            let mut inner = self.inner.write().await;
            inner.relay_disabled_auth = true;
            inner.channel = SessionChannel::Offline;
            return Err(DeviceError::Offline);
        }
        if status == 429 {
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok());
            self.pending_relay.lock().await.remove(nonce);
            self.record_relay_rate_limit(retry_after).await;
            return Err(DeviceError::RelayRateLimited);
        }
        if status == 507 {
            self.pending_relay.lock().await.remove(nonce);
            // Space full: do not pause downlink polling so we can still drain messages.
            self.relay_wake.notify_one();
            return Err(DeviceError::Offline);
        }
        if !matches!(status, 200 | 201) {
            self.pending_relay.lock().await.remove(nonce);
            self.record_relay_network_failure().await;
            return Err(DeviceError::Offline);
        }

        {
            let mut inner = self.inner.write().await;
            inner.channel = SessionChannel::Relay;
            inner.relay_backoff_until = None;
            inner.relay_backoff_secs = 0;
        }
        self.relay_wake.notify_one();

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(DeviceError::Offline),
            Err(_) => {
                self.pending_relay.lock().await.remove(nonce);
                Err(DeviceError::TimedOut)
            }
        }
    }

    async fn mark_frozen(&self) {
        let mut inner = self.inner.write().await;
        inner.link.frozen = true;
        inner.channel = SessionChannel::Offline;
        let _ = write_remote_link(&self.data_dir, &inner.link);
    }

    async fn record_relay_rate_limit(&self, retry_after_secs: Option<u64>) {
        let mut inner = self.inner.write().await;
        let next = if let Some(ra) = retry_after_secs {
            ra.clamp(60, 6 * 3600)
        } else if inner.relay_backoff_secs < 60 {
            60
        } else {
            (inner.relay_backoff_secs.saturating_mul(2)).min(3600)
        };
        inner.relay_backoff_secs = next;
        inner.relay_backoff_until = Some(Instant::now() + Duration::from_secs(next));
        inner.channel = SessionChannel::Offline;
    }

    async fn record_relay_network_failure(&self) {
        let mut inner = self.inner.write().await;
        let next = if inner.relay_backoff_secs < 30 {
            30
        } else {
            (inner.relay_backoff_secs.saturating_mul(2)).min(300)
        };
        inner.relay_backoff_secs = next;
        inner.relay_backoff_until = Some(Instant::now() + Duration::from_secs(next));
        inner.channel = SessionChannel::Offline;
    }

    /// Background single consumer for the relay `down` mailbox (`docs/contracts.md` 6.8.6, 6.12.4).
    /// Also periodically re-probes direct connectivity when currently on relay or offline.
    pub async fn run_downlink_pump(self: Arc<Self>, mut shutdown: watch::Receiver<bool>) {
        let mut last_direct_probe = Instant::now();
        loop {
            if *shutdown.borrow() {
                return;
            }
            if !self.is_frozen().await {
                // Periodically probe direct reachability when on relay or offline (every 60s).
                if !self.is_direct().await && last_direct_probe.elapsed() >= Duration::from_secs(60)
                {
                    last_direct_probe = Instant::now();
                    let (hub_id, candidates) = {
                        let inner = self.inner.read().await;
                        (inner.link.hub_id.clone(), inner.link.candidate_direct_addrs())
                    };
                    for origin in candidates {
                        if probe_hello(&origin, &hub_id).await {
                            {
                                let mut inner = self.inner.write().await;
                                inner.active_origin = Some(origin.clone());
                                inner.channel = SessionChannel::Direct {
                                    origin: origin.clone(),
                                };
                                inner.relay_disabled_auth = false;
                            }
                            self.refresh_relay_direct(&origin).await;
                            break;
                        }
                    }
                }
                let _ = self.poll_down_once().await;
            }

            let has_pending = !self.pending_relay.lock().await.is_empty();
            let interval = if has_pending {
                Duration::from_millis(1200)
            } else if self.foreground.load(Ordering::Relaxed) {
                Duration::from_secs(30)
            } else {
                Duration::from_secs(300)
            };

            tokio::select! {
                _ = tokio::time::sleep(interval) => {}
                _ = self.relay_wake.notified() => {}
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        return;
                    }
                }
            }
        }
    }

    pub async fn poll_down_once(&self) -> bool {
        let relay = {
            let inner = self.inner.read().await;
            if inner.link.frozen || inner.relay_disabled_auth {
                return false;
            }
            if let Some(until) = inner.relay_backoff_until {
                if Instant::now() < until {
                    return false;
                }
            }
            match (&inner.link.relay, &inner.relay_token) {
                (Some(meta), Some(token)) => RelayCredentials {
                    url: meta.url.clone(),
                    space: meta.space.clone(),
                    up: meta.up.clone(),
                    down: meta.down.clone(),
                    token: token.clone(),
                },
                _ => return false,
            }
        };

        let Ok(client) = build_http_client(Duration::from_secs(15)) else {
            return false;
        };
        let list_url = format!(
            "{}/v1/spaces/{}/boxes/{}/messages?limit=50",
            relay.url, relay.space, relay.down
        );
        let Ok(resp) = client.get(&list_url).bearer_auth(&relay.token).send().await else {
            self.record_relay_network_failure().await;
            return false;
        };
        let status = resp.status().as_u16();
        if matches!(status, 401 | 403) {
            let mut inner = self.inner.write().await;
            inner.relay_disabled_auth = true;
            return false;
        }
        if status == 429 {
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok());
            self.record_relay_rate_limit(retry_after).await;
            return false;
        }
        if status != 200 {
            return false;
        }
        {
            let mut inner = self.inner.write().await;
            inner.relay_backoff_until = None;
            inner.relay_backoff_secs = 0;
        }
        let Ok(listing) = resp.json::<Value>().await else {
            return false;
        };
        let Some(messages) = listing.get("messages").and_then(Value::as_array) else {
            return true;
        };

        for item in messages {
            let Some(msg_id) = item.get("id").and_then(Value::as_str) else {
                continue;
            };
            let msg_url = format!(
                "{}/v1/spaces/{}/boxes/{}/messages/{}",
                relay.url, relay.space, relay.down, msg_id
            );
            let Ok(msg_resp) = client.get(&msg_url).bearer_auth(&relay.token).send().await else {
                continue;
            };
            if msg_resp.status().as_u16() == 200 {
                if let Ok(env) = msg_resp.json::<ResponseEnvelope>().await {
                    if let Ok(val) = open_response_value(
                        &env,
                        &self.device_keys,
                        &self.hub_pk_bytes,
                        msg_id,
                    ) {
                        self.handle_down_message(msg_id, val).await;
                    }
                }
            }
            // Always delete processed (or undecryptable) message from down box.
            let _ = client.delete(&msg_url).bearer_auth(&relay.token).send().await;
        }
        true
    }

    async fn handle_down_message(&self, msg_id: &str, value: Value) {
        // 1. Check if this matches an in-flight relay request waiter.
        if let Some(waiter) = self.pending_relay.lock().await.remove(msg_id) {
            if let (Some(status), Some(body)) = (
                value.get("status").and_then(Value::as_u64),
                value.get("body").cloned(),
            ) {
                let _ = waiter.send(Ok(DeviceReply {
                    status: status as u16,
                    body,
                    via_relay: true,
                }));
            } else {
                let _ = waiter.send(Err(DeviceError::Protocol));
            }
            return;
        }

        // 2. Otherwise inspect Hub-initiated push `kind`.
        let Some(kind) = value.get("kind").and_then(Value::as_str) else {
            return;
        };
        match kind {
            "relay.moved" => {
                if let Some(relay_val) = value.get("relay") {
                    let mut inner = self.inner.write().await;
                    self.apply_relay_update_locked(&mut inner, relay_val);
                }
            }
            "projection.delta" => {
                if let Some(hook) = self.projection_hook.read().await.clone() {
                    hook(ProjectionPush::Delta(value));
                }
            }
            "projection.invalidate" => {
                if let Some(hook) = self.projection_hook.read().await.clone() {
                    hook(ProjectionPush::Invalidate(value));
                }
            }
            "projection.hint" => {
                if let Some(hook) = self.projection_hook.read().await.clone() {
                    hook(ProjectionPush::Hint(value));
                }
            }
            "projection.reset" => {
                if let Some(hook) = self.projection_hook.read().await.clone() {
                    hook(ProjectionPush::Reset(value));
                }
            }
            _ => {}
        }
    }
}

fn is_live_record_read(op: &str) -> bool {
    matches!(op, "records.quote" | "records.agent-reads" | "decision.history" | "decision.history.get"
        | "quote-marks.list" | "quote-marks.get" | "quote-marks.selection"
        | "diagnostic.case.get" | "operations.list" | "operations.trace")
}

// Keep mailbox reads public and give a live read its own nonce after a direct attempt.
fn prepare_relay_read(request: &mut RequestPlaintext, direct_attempted: bool) -> bool {
    if direct_attempted && is_live_record_read(&request.op) {
        request.nonce = random_nonce_base64url();
        return true;
    }
    if !matches!(
        request.op.as_str(),
        "records.get"
            | "records.list"
            | "records.sources"
            | "history.segments"
            | "conversations.detail"
            | "timeline.locate"
            | "days.active"
    ) {
        return false;
    }
    if request
        .body
        .as_object_mut()
        .and_then(|body| body.remove("include_private"))
        .is_none()
    {
        return false;
    }
    request.nonce = random_nonce_base64url();
    true
}

#[cfg(test)]
mod relay_read_tests {
    use super::*;

    #[test]
    fn live_reads_start_a_fresh_request_when_switching_channels() {
        for op in [
            "decision.history", "decision.history.get", "records.quote", "records.agent-reads",
            "diagnostic.case.get", "operations.list", "operations.trace",
        ] {
            let body = json!({ "thread_id": "garden" });
            let mut request = RequestPlaintext {
                op: op.into(),
                ts: Utc::now().to_rfc3339(),
                nonce: "direct".into(),
                body: body.clone(),
            };
            assert!(!prepare_relay_read(&mut request, false));
            assert!(prepare_relay_read(&mut request, true));
            assert_eq!(request.body, body);
            assert_ne!(request.nonce, "direct");
        }
    }

    #[test]
    fn a_private_capable_direct_lookup_reseals_as_a_public_read_on_fallback() {
        let mut request = RequestPlaintext {
            op: "timeline.locate".into(),
            ts: Utc::now().to_rfc3339(),
            nonce: "direct".into(),
            body: json!({"record_id": "sample", "include_private": true}),
        };
        assert!(prepare_relay_read(&mut request, true));
        assert_eq!(request.body, json!({"record_id": "sample"}));
        assert_ne!(request.nonce, "direct");
        let nonce = request.nonce.clone();
        assert!(!prepare_relay_read(&mut request, true));
        assert_eq!(request.nonce, nonce);
    }
}
