//! Unified encrypted Device Protocol v1 transport (`DeviceSession`) with direct-first routing,
//! automatic relay mailbox fallback, single downlink consumer, backoff, and `relay.moved` handling
//! (`docs/contracts.md` 6.2, 6.8, 6.9, 6.12.4).

use crate::device::binding::{
    remote_dir, save_relay_token, write_agent_link, write_remote_link, AgentLink, RelayCredentials, RelayMetadata, RemoteDeviceLink,
    AGENT_LINK_FILE,
};
use crate::device::envelope::{
    decode_base64url_exact, is_valid_device_id, open_response, open_response_value, random_nonce_base64url,
    seal_request, DeviceKeyPair, RequestPlaintext, ResponseEnvelope,
};
use crate::device::mail::{fingerprint, repeatable, Earlier, Letters, PostedBatch, Retired};
pub(crate) use crate::device::mail::Mail;
use crate::device::pairing::{build_direct_client, build_http_client, normalize_origin};
use super::projection::ProjectionCache;
use super::sync_text::{mailbox_url, wait_for_change, Page as SyncPage, MAX_RESPONSE_BYTES, WATCH_HEADER};
use chrono::{DateTime, NaiveDateTime, Utc};
use futures_util::SinkExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::sync::{oneshot, watch, Mutex, Notify, RwLock};
use tokio_tungstenite::{connect_async_with_config, tungstenite::{protocol::WebSocketConfig, Message}, MaybeTlsStream, WebSocketStream};

const DIRECT_RESPONSE_LIMIT: usize = 24 * 1024 * 1024;

pub const DIRECT_MAX_BYTES: usize = 4 * 1024 * 1024;
pub const RELAY_MAX_BYTES: usize = 640 * 1024;
const RETIRED_MAILBOXES: &str = "relay-retired.dpapi";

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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceReply {
    pub status: u16,
    pub body: Value,
    pub via_relay: bool,
}

async fn bounded_response(response: &mut reqwest::Response) -> Result<Option<Vec<u8>>, DeviceError> {
    if response.content_length().is_some_and(|len| len > DIRECT_RESPONSE_LIMIT as u64) {
        return Ok(None);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| DeviceError::Protocol)? {
        if chunk.len() > DIRECT_RESPONSE_LIMIT - body.len() {
            return Ok(None);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Some(body))
}

fn oversized_response(data_dir: &std::path::Path) -> DirectReply {
    let message = crate::locale::resolve(data_dir, crate::locale::Lang::detect()).pick("响应体超过限制", "Response body exceeds the limit");
    DirectReply::Rejected(DeviceReply { status: 413, body: json!({ "error": message }), via_relay: false })
}

enum DirectReply {
    Authenticated(DeviceReply),
    Rejected(DeviceReply),
}

#[derive(Debug, Clone)]
pub enum ProjectionPush {
    Delta(Value),
    Invalidate(Value),
    Hint(Value),
    Reset(Value),
}

pub(super) type EventStream = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

struct SessionInner {
    retired: bool,
    persist: bool,
    link: RemoteDeviceLink,
    relay_token: Option<String>,
    active_origin: Option<String>,
    channel: SessionChannel,
    relay_backoff: RelayBackoff,
    relay_disabled_auth: bool,
    last_relay_refresh: Option<Instant>,
    sync_link_revision: u64,
    sync_watch_retry: Option<Instant>,
    sync_route_suspended: bool,
}

type ProjectionCallback = Arc<dyn Fn(ProjectionPush) + Send + Sync>;

pub struct DeviceSession {
    data_dir: PathBuf,
    generation: u64,
    hub_pk_bytes: [u8; 32],
    device_keys: DeviceKeyPair,
    inner: RwLock<SessionInner>,
    /// Everybody waiting for the answer to one letter: an identical background request waits for the first one's answer.
    pending_relay: Mutex<HashMap<String, Vec<oneshot::Sender<Result<DeviceReply, DeviceError>>>>>,
    letters: std::sync::Mutex<Letters>,
    /// Taken before `letters` when both are needed.
    old_mailboxes: std::sync::Mutex<Retired>,
    /// An answer for `take_reply` arrived.
    answered: Notify,
    direct_probe: Mutex<Option<Instant>>,
    projection_hook: RwLock<Option<ProjectionCallback>>,
    pub(super) event_route_changed: Notify,
    // A second observer must not consume the event stream's route notification.
    direct_connections: watch::Sender<()>,
    relay_wake: Notify,
    sync_wake: Notify,
    sync_cache: OnceLock<Arc<ProjectionCache>>,
    foreground: AtomicBool,
    handing_off: AtomicBool,
    requests: RwLock<()>,
}

pub(super) fn read_enrolled_agent(data_dir: &std::path::Path, hub: &str, key: &str) -> Option<AgentLink> {
    let path = remote_dir(data_dir, hub).join(AGENT_LINK_FILE);
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || crate::config::is_redirected(&meta) || meta.len() > 4096 { return None; }
    let agent: AgentLink = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    (agent.hub_id == hub && agent.hub_pk == key && agent.device_id.starts_with("agent-")
        && is_valid_device_id(&agent.device_id) && normalize_origin(&agent.address, false).is_some()).then_some(agent)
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
        let letters = Self::open_mail_journal(&data_dir, &link).map_err(|_| DeviceError::Protocol)?;
        let old_mailboxes = Self::open_retired(&data_dir, &link);
        Ok(Self {
            data_dir,
            generation,
            hub_pk_bytes,
            device_keys,
            inner: RwLock::new(SessionInner {
                retired: false,
                persist: true,
                link,
                relay_token,
                active_origin,
                channel: initial_channel,
                relay_backoff: RelayBackoff::default(),
                relay_disabled_auth: false,
                last_relay_refresh: None,
                sync_link_revision: 0,
                sync_watch_retry: None,
                sync_route_suspended: false,
            }),
            pending_relay: Mutex::new(HashMap::new()),
            letters: std::sync::Mutex::new(letters),
            old_mailboxes: std::sync::Mutex::new(old_mailboxes),
            answered: Notify::new(),
            direct_probe: Mutex::new(None),
            projection_hook: RwLock::new(None),
            event_route_changed: Notify::new(),
            direct_connections: watch::Sender::new(()),
            relay_wake: Notify::new(),
            sync_wake: Notify::new(),
            sync_cache: OnceLock::new(),
            foreground: AtomicBool::new(false),
            handing_off: AtomicBool::new(false),
            requests: RwLock::new(()),
        })
    }

    fn persist_link(&self, inner: &SessionInner) {
        if !inner.retired && inner.persist {
            let _ = write_remote_link(&self.data_dir, &inner.link);
        }
    }

    fn refresh_agent_address(&self, inner: &SessionInner, origin: &str) {
        if inner.retired || !inner.persist { return; }
        if let Some(mut agent) = read_enrolled_agent(&self.data_dir, &inner.link.hub_id, &inner.link.hub_pk) {
            if agent.address != origin {
                agent.address = origin.to_owned();
                let _ = write_agent_link(&self.data_dir, &agent);
            }
        }
    }

    pub(super) async fn save_enrolled_agent(&self, device_id: &str) -> Result<(), String> {
        let inner = self.inner.read().await;
        let (false, true, false, SessionChannel::Direct { origin }) =
            (inner.retired, inner.persist, inner.link.frozen, &inner.channel) else { return Ok(()) };
        if inner.link.last_direct_addr.as_deref() != Some(origin) { return Ok(()); }
        write_agent_link(&self.data_dir, &AgentLink {
            hub_id: inner.link.hub_id.clone(),
            hub_pk: inner.link.hub_pk.clone(),
            device_id: device_id.to_owned(),
            address: origin.clone(),
        }).map_err(|_| "write_agent_link_failed".into())
    }

    pub(super) async fn disable_persistence(&self) {
        self.inner.write().await.persist = false;
    }

    pub(super) async fn begin_handoff(&self) -> Result<(), String> {
        self.handing_off.store(true, Ordering::SeqCst);
        let _drained = tokio::time::timeout(Duration::from_secs(30), self.requests.write())
            .await.map_err(|_| "requests_still_pending")?;
        Ok(())
    }

    pub(super) fn cancel_handoff(&self) {
        self.handing_off.store(false, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn is_handing_off(&self) -> bool {
        self.handing_off.load(Ordering::SeqCst)
    }

    pub(super) async fn retire(&self) {
        self.inner.write().await.retired = true;
        self.sync_wake.notify_one();
        self.event_route_changed.notify_one();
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

    pub(super) fn direct_connections(&self) -> watch::Receiver<()> {
        self.direct_connections.subscribe()
    }

    pub async fn is_frozen(&self) -> bool {
        self.inner.read().await.link.frozen
    }

    pub async fn direct_origin(&self) -> Option<String> {
        self.inner.read().await.active_origin.clone()
    }

    fn set_channel(&self, inner: &mut SessionInner, channel: SessionChannel) {
        if inner.channel != channel {
            inner.channel = channel;
            if matches!(inner.channel, SessionChannel::Direct { .. }) {
                self.direct_connections.send_replace(());
            }
            self.event_route_changed.notify_one();
        }
    }

    pub(super) async fn event_origin(&self) -> Option<String> {
        let inner = self.inner.read().await;
        match &inner.channel {
            SessionChannel::Direct { origin } if !inner.retired && !inner.link.frozen => Some(origin.clone()),
            _ => None,
        }
    }

    pub(crate) async fn subscribe_events(&self, origin: &str) -> Result<EventStream, DeviceError> {
        let origin = normalize_origin(origin, false).ok_or(DeviceError::Protocol)?;
        let endpoint = format!("ws{}/v1/device/events", &origin[4..]);
        let auth = RequestPlaintext {
            op: "events.subscribe".into(),
            ts: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            nonce: random_nonce_base64url(),
            body: json!({}),
        };
        let envelope = seal_request(&self.hub_pk_bytes, Some(&self.device_keys), Some(&self.device_id().await), &auth)
            .map_err(|_| DeviceError::Protocol)?;
        let frame = serde_json::to_string(&envelope).map_err(|_| DeviceError::Protocol)?;
        let config = WebSocketConfig::default().max_message_size(Some(8192)).max_frame_size(Some(8192));
        tokio::time::timeout(Duration::from_secs(4), async {
            let (mut socket, _) = connect_async_with_config(endpoint, Some(config), false).await.map_err(|_| DeviceError::Offline)?;
            socket.send(Message::Text(frame.into())).await.map_err(|_| DeviceError::Offline)?;
            Ok(socket)
        }).await.map_err(|_| DeviceError::TimedOut)?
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
        self.persist_link(&inner);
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
            inner.relay_backoff = RelayBackoff::default();
            self.configure_sync(&mut inner).await;
        }
        let reply = self.verify_reconnection(Duration::from_secs(20)).await;
        match reply {
            Ok(r) if r.status == 200 => {
                let mut inner = self.inner.write().await;
                inner.link.frozen = false;
                self.persist_link(&inner);
                if let SessionChannel::Direct { origin } = &inner.channel {
                    self.refresh_agent_address(&inner, origin);
                }
                Ok(inner.channel.clone())
            }
            Ok(r) if r.status == 403 => Err(DeviceError::PermissionDenied),
            Err(err) => Err(err),
            Ok(_) => Err(DeviceError::Protocol),
        }
    }

    pub(crate) async fn verify_reconnection(&self, timeout: Duration) -> Result<DeviceReply, DeviceError> {
        let hub = self.inner.read().await.link.hub_id.clone();
        let addresses = super::discovery::browse(&hub).await;
        self.send_with_policy(
            "status.get", json!({ "read_nonce": random_nonce_base64url() }), timeout, true, false, &addresses,
        ).await
    }

    /// Send an encrypted Device Protocol v1 operation.
    /// Prefers direct HTTP; falls back to relay mailbox when no direct address is reachable.
    pub async fn send(
        &self,
        op: &str,
        body: Value,
        timeout: Duration,
    ) -> Result<DeviceReply, DeviceError> {
        self.send_with_policy(op, body, timeout, true, false, &[]).await
    }

    pub(crate) async fn send_viewer(
        &self, op: &str, body: Value, timeout: Duration, allow_relay: bool,
    ) -> Result<DeviceReply, DeviceError> {
        self.send_with_policy(op, body, timeout, allow_relay, true, &[]).await
    }

    /// Only to an address that answers right now, never through the mailbox.
    pub(crate) async fn send_direct_only(&self, op: &str, body: Value, timeout: Duration) -> Result<DeviceReply, DeviceError> {
        self.send_with_policy(op, body, timeout, false, false, &[]).await
    }

    fn open_mail_journal(data_dir: &std::path::Path, link: &RemoteDeviceLink) -> std::io::Result<Letters> {
        let Some(relay) = &link.relay else { return Ok(Letters::default()) };
        Letters::open(Self::journal_path(data_dir, &link.hub_pk, &link.device_id, relay)?)
    }

    fn journal_path(data_dir: &std::path::Path, hub_pk: &str, device_id: &str, relay: &RelayMetadata) -> std::io::Result<PathBuf> {
        let identity = fingerprint("relay-journal", &json!([hub_pk, device_id, relay]));
        let name = format!("relay-{}.dpapi", identity.iter().map(|byte| format!("{byte:02x}")).collect::<String>());
        Ok(Self::hub_dir(data_dir, hub_pk)?.join(name))
    }

    /// The hub identity is derived from the verified key, never an unchecked path from a reply.
    fn hub_dir(data_dir: &std::path::Path, hub_pk: &str) -> std::io::Result<PathBuf> {
        let key = decode_base64url_exact::<32>(hub_pk).map_err(|_| std::io::ErrorKind::InvalidData)?;
        Ok(remote_dir(data_dir, &super::envelope::derive_hub_id(&key)))
    }

    fn open_retired(data_dir: &std::path::Path, link: &RemoteDeviceLink) -> Retired {
        let Ok(dir) = Self::hub_dir(data_dir, &link.hub_pk) else { return Retired::default() };
        Retired::open(dir.join(RETIRED_MAILBOXES), &link.hub_pk, &link.device_id, link.relay.as_ref(),
            |relay| Self::journal_path(data_dir, &link.hub_pk, &link.device_id, relay))
    }

    /// Moves to another mailbox, or to none, keeping the batches put into the old one until their receipts are read.
    /// False when nothing changed.
    fn replace_mailbox(&self, inner: &SessionInner, next: Option<&RelayMetadata>) -> bool {
        let journal = match next {
            Some(relay) => Self::journal_path(&self.data_dir, &inner.link.hub_pk, &inner.link.device_id, relay).and_then(Letters::open),
            None => Ok(Letters::default()),
        };
        let Ok(journal) = journal else { return false };
        let current = match (&inner.link.relay, &inner.relay_token) {
            (Some(meta), Some(token)) => Some(RelayCredentials {
                sync: meta.sync,
                url: meta.url.clone(), space: meta.space.clone(), up: meta.up.clone(), down: meta.down.clone(), token: token.clone(),
            }),
            _ => None,
        };
        let mut old = self.old_mailboxes();
        let mut letters = self.letters();
        if old.retire(current, &mut letters, next).is_err() {
            return false;
        }
        *letters = journal;
        true
    }

    /// Keep the attempted message and batch identity before the mailbox can receive it.
    pub(crate) async fn post_ingest(&self, body: Value, files: Vec<String>, count: usize) -> Result<String, DeviceError> {
        let _request = self.requests.read().await;
        let device_id = {
            let inner = self.inner.read().await;
            if inner.retired || self.handing_off.load(Ordering::SeqCst) {
                return Err(DeviceError::Offline);
            }
            if inner.link.frozen {
                return Err(DeviceError::Revoked);
            }
            inner.link.device_id.clone()
        };
        let plaintext = RequestPlaintext {
            op: "ingest".into(),
            ts: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            nonce: random_nonce_base64url(),
            body,
        };
        if serde_json::to_vec(&plaintext).map_err(|_| DeviceError::Protocol)?.len() > RELAY_MAX_BYTES {
            return Err(DeviceError::PayloadTooLarge);
        }
        let relay = self.mailbox().await?.ok_or(DeviceError::Offline)?;
        // Earlier batches go in first. A mailbox that cannot take them takes no new one.
        self.put_unsent(&relay, true).await?;
        let envelope = seal_request(&self.hub_pk_bytes, Some(&self.device_keys), Some(&device_id), &plaintext)
            .map_err(|_| DeviceError::Protocol)?;
        let batch = PostedBatch { nonce: plaintext.nonce.clone(), files, count, attempted_at: Utc::now(), delivered: false };
        {
            let inner = self.inner.read().await;
            if inner.link.relay.as_ref() != Some(&relay.metadata()) {
                return Err(DeviceError::Offline);
            }
            let sealed = serde_json::to_value(&envelope).map_err(|_| DeviceError::Protocol)?;
            self.letters().post(batch, sealed).map_err(|_| DeviceError::Protocol)?;
        }
        if let Err(error) = self.put_in_mailbox(&relay, &envelope, &plaintext.nonce, true).await {
            if matches!(error, DeviceError::PayloadTooLarge | DeviceError::RelayRateLimited) {
                self.finish_post(&plaintext.nonce).map_err(|_| DeviceError::Protocol)?;
            }
            return Err(error);
        }
        self.letters().delivered(&plaintext.nonce);
        Ok(plaintext.nonce)
    }

    /// Puts in again what the mailbox has not confirmed, under the same nonce, so the other computer answers it once.
    async fn put_unsent(&self, relay: &RelayCredentials, drain_when_full: bool) -> Result<(), DeviceError> {
        let unsent = self.letters().unsent();
        for (nonce, envelope) in unsent {
            match self.put_in_mailbox(relay, &envelope, &nonce, drain_when_full).await {
                Ok(()) => self.letters().delivered(&nonce),
                Err(DeviceError::PayloadTooLarge) => self.finish_post(&nonce).map_err(|_| DeviceError::Protocol)?,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub(crate) fn posted_batches(&self) -> Vec<PostedBatch> {
        let mut posted = self.letters().posted();
        posted.extend(self.old_mailboxes().posted());
        posted
    }

    /// The queue files the mailbox may hold: they stay for this computer when the backend changes.
    pub(crate) fn mailed_files(&self) -> std::collections::HashSet<String> {
        self.posted_batches().into_iter().flat_map(|mail| mail.files).collect()
    }

    pub(crate) fn posted_reply(&self, nonce: &str) -> Mail {
        let mail = self.letters().posted_reply(nonce);
        match mail {
            Mail::Gone => self.old_mailboxes().find(nonce).map_or(Mail::Gone, |letters| letters.posted_reply(nonce)),
            mail => mail,
        }
    }

    pub(crate) fn finish_post(&self, nonce: &str) -> std::io::Result<()> {
        self.letters().finish_post(nonce)?;
        self.old_mailboxes().finish_post(nonce)
    }

    pub(crate) async fn mail_arrived(&self) {
        self.answered.notified().await;
    }

    fn letters(&self) -> std::sync::MutexGuard<'_, Letters> {
        self.letters.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn old_mailboxes(&self) -> std::sync::MutexGuard<'_, Retired> {
        self.old_mailboxes.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The mailbox of this pairing, `None` without one. Fails while the mailbox asked for a pause.
    async fn mailbox(&self) -> Result<Option<RelayCredentials>, DeviceError> {
        let inner = self.inner.read().await;
        if let Some(error) = inner.relay_backoff.blocked(Instant::now()) {
            return Err(error);
        }
        Ok(match (&inner.link.relay, &inner.relay_token) {
            (Some(meta), Some(token)) if !inner.relay_disabled_auth => Some(RelayCredentials {
                sync: meta.sync,
                url: meta.url.clone(),
                space: meta.space.clone(),
                up: meta.up.clone(),
                down: meta.down.clone(),
                token: token.clone(),
            }),
            _ => None,
        })
    }

    /// Looks for a direct address again when none works, at most once in this time.
    pub(crate) async fn find_direct(&self, every: Duration) -> bool {
        if self.is_direct().await {
            return true;
        }
        {
            let mut last = self.direct_probe.lock().await;
            if last.is_some_and(|at| at.elapsed() < every) {
                return false;
            }
            *last = Some(Instant::now());
        }
        self.send_with_policy(
            "status.get", json!({ "read_nonce": random_nonce_base64url() }), Duration::from_secs(4), false, false, &[],
        ).await.is_ok_and(|reply| reply.status == 200) && self.is_direct().await
    }

    async fn send_with_policy(
        &self, op: &str, body: Value, timeout: Duration, allow_relay: bool, viewer: bool, discovered: &[String],
    ) -> Result<DeviceReply, DeviceError> {
        let _request = self.requests.read().await;
        if self.handing_off.load(Ordering::SeqCst) && op != "status.get" && !op.starts_with("history.import.") {
            if viewer {
                return Ok(DeviceReply { status: 409, body: json!({ "error": "switch_write_paused" }), via_relay: false });
            }
            return Err(DeviceError::Offline);
        }
        let (device_id, frozen, candidates) = {
            let inner = self.inner.read().await;
            if inner.retired {
                return Err(DeviceError::Offline);
            }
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
        let seal = |request: &RequestPlaintext| {
            seal_request(&self.hub_pk_bytes, Some(&self.device_keys), Some(&device_id), request)
                .map_err(|_| DeviceError::Protocol)
        };
        let mut envelope = seal(&plaintext)?;

        // 1. Try direct HTTP candidates (last working origin first).
        let active = self.inner.read().await.active_origin.clone();
        let mut ordered = Vec::with_capacity(candidates.len() + 1);
        if let Some(a) = active {
            ordered.push(a);
        }
        for c in discovered.iter().cloned().chain(candidates) {
            if !ordered.contains(&c) {
                ordered.push(c);
            }
        }

        let mut direct_attempted = false;
        for origin in ordered {
            if self.inner.read().await.retired {
                return Err(DeviceError::Offline);
            }
            // All addresses share the hub's nonce ledger. A lost reply can
            // leave the pull committed. Only reissue the read, never a write.
            if direct_attempted && op == "projection.pull" {
                plaintext.nonce = random_nonce_base64url();
                envelope = seal(&plaintext)?;
            }
            direct_attempted = true;
            match self
                .send_direct(&origin, &envelope, &plaintext.nonce, timeout)
                .await
            {
                Ok(DirectReply::Rejected(reply)) => return Ok(reply),
                Ok(DirectReply::Authenticated(reply)) => {
                    if reply.status == 401 {
                        return Err(self.authorization_failure(op).await);
                    }
                    let should_refresh_relay = {
                        let mut inner = self.inner.write().await;
                        let changed = !matches!(&inner.channel, SessionChannel::Direct { origin: previous } if previous == &origin);
                        inner.active_origin = Some(origin.clone());
                        self.set_channel(&mut inner, SessionChannel::Direct {
                            origin: origin.clone(),
                        });
                        inner.relay_disabled_auth = false;
                        let address_changed = inner.link.last_direct_addr.as_deref() != Some(origin.as_str());
                        if address_changed {
                            inner.link.last_direct_addr = Some(origin.clone());
                            self.persist_link(&inner);
                        }
                        if changed || address_changed {
                            self.refresh_agent_address(&inner, &origin);
                        }
                        let stale = inner
                            .last_relay_refresh
                            .is_none_or(|at| at.elapsed() > Duration::from_secs(600));
                        (200..300).contains(&reply.status) && op != "relay" && !is_live_record_read(op) && (changed || stale || op == "settings.relay.put")
                    };
                    if should_refresh_relay {
                        self.refresh_relay_direct(&origin).await;
                    }
                    return Ok(reply);
                }
                Err(DeviceError::Revoked) => {
                    return Err(self.authorization_failure(op).await);
                }
                Err(DeviceError::PayloadTooLarge) => return Err(DeviceError::PayloadTooLarge),
                // A viewer's request may have reached the hub. Never enqueue it on the relay
                // after an uncertain direct response, especially for destructive operations.
                Err(error) if viewer && error != DeviceError::Offline => return Err(error),
                Err(_) => continue,
            }
        }

        if self.inner.read().await.retired {
            return Err(DeviceError::Offline);
        }
        if !allow_relay {
            if direct_attempted {
                let mut inner = self.inner.write().await;
                if matches!(inner.channel, SessionChannel::Direct { .. }) {
                    self.set_channel(&mut inner, SessionChannel::Offline);
                }
            }
            return Err(DeviceError::Offline);
        }
        // 2. Fallback to relay mailbox if configured and not backed off.
        let relay_creds = self.mailbox().await?;

        let Some(relay) = relay_creds else {
            if direct_attempted {
                let mut inner = self.inner.write().await;
                self.set_channel(&mut inner, SessionChannel::Offline);
            }
            return Err(DeviceError::Offline);
        };

        if prepare_relay_read(&mut plaintext, direct_attempted) {
            envelope = seal(&plaintext)?;
        }
        if serde_json::to_vec(&plaintext)
            .map_err(|_| DeviceError::Protocol)?
            .len()
            > RELAY_MAX_BYTES
        {
            return Err(DeviceError::PayloadTooLarge);
        }

        let relay_timeout = if viewer && timeout == Duration::from_secs(30) {
            Duration::from_secs(35)
        } else {
            timeout
        };
        // What somebody asks for in a window is asked anew each time. A background request waits for its earlier answer.
        let reuse = !viewer && repeatable(op);
        // A withdrawal or reset can leave the cursor unchanged. Only the
        // local reuse key includes the revision, never the request on the wire.
        let print = match (op, self.sync_cache.get()) {
            ("projection.pull", Some(cache)) => fingerprint(op, &json!([cache.relay_pull_revision().await, plaintext.body])),
            _ => fingerprint(op, &plaintext.body),
        };
        let earlier = if reuse {
            self.letters().reserve(op, print, &plaintext.nonce, Instant::now())
        } else {
            self.letters().add(&plaintext.nonce, op, print, false, Instant::now());
            Earlier::None
        };
        let nonce = match earlier {
            Earlier::Answered(reply) if reply.status == 401 => return Err(self.authorization_failure(op).await),
            Earlier::Answered(reply) => return Ok(reply),
            Earlier::Full => return Err(DeviceError::TimedOut),
            Earlier::Waiting(nonce) => nonce,
            Earlier::None => {
                if let Err(error) = self.put_in_mailbox(&relay, &envelope, &plaintext.nonce, true).await {
                    self.letters().remove(&plaintext.nonce);
                    return Err(error);
                }
                plaintext.nonce
            }
        };
        let answer = self.wait_for_answer(&nonce, relay_timeout).await;
        if !reuse {
            if matches!(answer, Err(DeviceError::TimedOut)) {
                self.letters().abandon(&nonce);
            } else {
                self.letters().remove(&nonce);
            }
        }
        if answer.as_ref().is_ok_and(|reply| reply.status == 401) {
            return Err(self.authorization_failure(op).await);
        }
        answer
    }

    async fn authorization_failure(&self, op: &str) -> DeviceError {
        if !matches!(op, "operations.publish" | "operations.capabilities") {
            self.mark_frozen().await;
        }
        DeviceError::Revoked
    }

    async fn send_direct(
        &self,
        origin: &str,
        envelope: &crate::device::envelope::RequestEnvelope,
        nonce: &str,
        timeout: Duration,
    ) -> Result<DirectReply, DeviceError> {
        let client = build_direct_client(origin, timeout).map_err(|_| DeviceError::Offline)?;
        let mut resp = client
            .post(format!("{origin}/v1/device"))
            .json(envelope)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    DeviceError::TimedOut
                } else if e.is_connect() {
                    DeviceError::Offline
                } else {
                    DeviceError::Protocol
                }
            })?;
        match resp.status().as_u16() {
            200 => {
                let Some(body) = bounded_response(&mut resp).await? else { return Ok(oversized_response(&self.data_dir)) };
                let env: ResponseEnvelope = serde_json::from_slice(&body).map_err(|_| DeviceError::Protocol)?;
                let opened = open_response(&env, &self.device_keys, &self.hub_pk_bytes, nonce)
                    .map_err(|_| DeviceError::Protocol)?;
                Ok(DirectReply::Authenticated(DeviceReply {
                    status: opened.status,
                    body: opened.body,
                    via_relay: false,
                }))
            }
            401 => Err(DeviceError::Revoked),
            413 => Err(DeviceError::PayloadTooLarge),
            status @ (400 | 403 | 404 | 409 | 429 | 503) => {
                let wait = retry_after_header(&resp).map(str::to_owned);
                let Some(bytes) = bounded_response(&mut resp).await? else { return Ok(oversized_response(&self.data_dir)) };
                let mut body = serde_json::from_slice::<Value>(&bytes).unwrap_or_else(|_| json!({}));
                if let Some(wait) = wait.filter(|_| status == 429 && body.is_object() && body.get("retry_after").is_none()) {
                    body["retry_after"] = json!(retry_after_seconds(Some(&wait), Utc::now()));
                }
                Ok(DirectReply::Rejected(DeviceReply { status, body, via_relay: false }))
            }
            _ => Err(DeviceError::Protocol),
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
        let Ok(DirectReply::Authenticated(reply)) = self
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
                self.configure_sync(&mut inner).await;
                self.persist_link(&inner);
            }
        }
        if let Some(relay_val) = reply.body.get("relay") {
            self.apply_relay_update_locked(&mut inner, relay_val).await;
        }
    }

    async fn apply_relay_update_locked(&self, inner: &mut SessionInner, relay_val: &Value) {
        if inner.retired || !inner.persist {
            return;
        }
        if relay_val.is_null() {
            if inner.link.relay.is_some() || inner.relay_token.is_some() {
                if !self.replace_mailbox(inner, None) {
                    return;
                }
                inner.link.relay = None;
                inner.relay_token = None;
                inner.sync_route_suspended = false;
                let _ = save_relay_token(&self.data_dir, &inner.link.hub_id, None);
                self.persist_link(inner);
                self.configure_sync(inner).await;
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
        if inner.link.relay.as_ref() != Some(&meta) && !self.replace_mailbox(inner, Some(&meta)) {
            return;
        }
        if inner.link.relay.as_ref() != Some(&meta)
            || inner.relay_token.as_deref() != Some(creds.token.as_str())
        {
            inner.link.relay = Some(meta);
            inner.relay_token = Some(creds.token.clone());
            inner.sync_route_suspended = false;
            inner.relay_disabled_auth = false;
            inner.relay_backoff = RelayBackoff::default();
            let _ = save_relay_token(&self.data_dir, &inner.link.hub_id, Some(&creds.token));
            self.persist_link(inner);
            self.configure_sync(inner).await;
        }
    }

    async fn put_in_mailbox(
        &self,
        relay: &RelayCredentials,
        envelope: &impl Serialize,
        nonce: &str,
        drain_when_full: bool,
    ) -> Result<(), DeviceError> {
        let client = build_http_client(Duration::from_secs(15)).map_err(|_| DeviceError::Offline)?;
        let put_url = format!("{}/v1/spaces/{}/boxes/{}/messages/{}", relay.url, relay.space, relay.up, nonce);
        let result = self.relay_http(relay, client.put(&put_url).json(envelope)).await;
        match result.as_ref().map(|reply| reply.status().as_u16()) {
            Ok(200 | 201) => {
                self.set_channel(&mut *self.inner.write().await, SessionChannel::Relay);
                self.relay_wake.notify_one();
                Ok(())
            }
            Ok(413) => Err(DeviceError::PayloadTooLarge),
            status => {
                if drain_when_full && matches!(status, Ok(507)) {
                    // A full box still needs to be drained.
                    self.relay_wake.notify_one();
                }
                Err(result.err().unwrap_or(DeviceError::Offline))
            }
        }
    }

    async fn wait_for_answer(&self, nonce: &str, timeout: Duration) -> Result<DeviceReply, DeviceError> {
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending_relay.lock().await;
            // A worker or collector task can be cancelled while the mailbox is awaiting its reply.
            forget_closed(&mut pending);
            // The answer may have come between the request and this moment.
            if !pending.contains_key(nonce) {
                if let Mail::Answered(reply) = self.letters().take(nonce) {
                    return Ok(reply);
                }
            }
            pending.entry(nonce.to_string()).or_default().push(tx);
        }
        self.relay_wake.notify_one();
        let answer = tokio::time::timeout(timeout, rx).await;
        match answer {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(DeviceError::Offline),
            Err(_) => {
                // Only this caller gives up; somebody else may still wait for the same letter.
                forget_closed(&mut *self.pending_relay.lock().await);
                Err(DeviceError::TimedOut)
            }
        }
    }

    async fn mark_frozen(&self) {
        let mut inner = self.inner.write().await;
        inner.link.frozen = true;
        self.configure_sync(&mut inner).await;
        self.set_channel(&mut inner, SessionChannel::Offline);
        self.persist_link(&inner);
    }

    pub(crate) async fn relay_retry_after(&self) -> u64 {
        self.inner.read().await.relay_backoff.rate_until
            .map_or(0, |until| until.saturating_duration_since(Instant::now()).as_secs_f64().ceil() as u64)
    }

    async fn relay_http(
        &self, relay: &RelayCredentials, request: reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, DeviceError> {
        let previous = {
            let inner = self.inner.read().await;
            if inner.relay_disabled_auth {
                return Err(DeviceError::Offline);
            }
            if let Some(error) = inner.relay_backoff.blocked(Instant::now()) {
                return Err(error);
            }
            inner.relay_backoff
        };
        let result = request.bearer_auth(&relay.token).send().await;
        let mut inner = self.inner.write().await;
        if inner.link.relay.as_ref() != Some(&relay.metadata()) || inner.relay_token.as_deref() != Some(&relay.token) {
            return Err(DeviceError::Offline);
        }
        match result {
            Ok(response) => {
                let status = response.status().as_u16();
                let now = Instant::now();
                if (500..600).contains(&status) && status != 507 && inner.relay_backoff == previous {
                    inner.relay_backoff.network_failure(now);
                } else {
                    inner.relay_backoff.observe(previous, status, retry_after_header(&response), Utc::now(), now);
                }
                if matches!(status, 401 | 403) {
                    inner.relay_disabled_auth = true;
                } else if status == 429 {
                    if !matches!(inner.channel, SessionChannel::Direct { .. }) {
                        self.set_channel(&mut inner, SessionChannel::Offline);
                    }
                    return Err(DeviceError::RelayRateLimited);
                }
                Ok(response)
            }
            Err(_) => {
                if inner.relay_backoff == previous {
                    inner.relay_backoff.network_failure(Instant::now());
                }
                if !matches!(inner.channel, SessionChannel::Direct { .. }) {
                    self.set_channel(&mut inner, SessionChannel::Offline);
                }
                Err(DeviceError::Offline)
            }
        }
    }

    /// A retained or newly paired identity has no active runtime to receive replies.
    pub(super) async fn with_temporary_downlink<T>(&self, operation: impl std::future::Future<Output = T>) -> T {
        let pump = async {
            loop {
                tokio::select! {
                    _ = self.relay_wake.notified() => {}
                    _ = tokio::time::sleep(Duration::from_millis(1200)) => {}
                }
                self.poll_down_once().await;
            }
        };
        tokio::select! {
            result = operation => result,
            _ = pump => unreachable!("the temporary pump ends with its request"),
        }
    }

    /// Background single consumer for the relay `down` mailbox (`docs/contracts.md` 6.8.6, 6.12.4).
    /// Also periodically re-probes direct connectivity when currently on relay or offline.
    pub async fn run_downlink_pump(self: Arc<Self>, mut shutdown: watch::Receiver<bool>) {
        loop {
            if *shutdown.borrow() {
                return;
            }
            if !self.is_frozen().await {
                // Periodically probe direct reachability when on relay or offline (every 60s).
                self.find_direct(Duration::from_secs(60)).await;
                let _ = self.poll_down_once().await;
            }

            let has_pending = {
                let mut pending = self.pending_relay.lock().await;
                forget_closed(&mut pending);
                !pending.is_empty() || self.letters().expecting(Instant::now())
            };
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

    pub(super) async fn attach_sync_cache(&self, cache: Arc<ProjectionCache>) {
        let _ = self.sync_cache.set(cache);
        self.configure_sync(&mut *self.inner.write().await).await;
    }

    fn sync_credentials(inner: &SessionInner) -> Option<(&RelayMetadata, &str)> {
        if inner.retired || inner.link.frozen || inner.sync_route_suspended || inner.link.role != "admin" { return None; }
        let relay = inner.link.relay.as_ref().filter(|relay| relay.sync)?;
        Some((relay, inner.relay_token.as_deref()?))
    }

    pub(crate) async fn reconcile_sync_settings(&self, body: &Value) {
        let mut inner = self.inner.write().await;
        let outdated = inner.link.relay.as_ref().is_some_and(|relay| relay.sync
            && (body["sync"] != true || body["url"].as_str() != Some(relay.url.as_str())));
        if outdated {
            inner.sync_route_suspended = true;
            self.configure_sync(&mut inner).await;
            inner.last_relay_refresh = None;
        }
    }

    async fn configure_sync(&self, inner: &mut SessionInner) {
        inner.sync_link_revision = inner.sync_link_revision.wrapping_add(1);
        inner.sync_watch_retry = None;
        if let Some(cache) = self.sync_cache.get() {
            let scope = Self::sync_credentials(inner).and_then(|(relay, token)| {
                mailbox_url(relay)?;
                Some(fingerprint("sync-text-cache", &json!([inner.link.device_id,
                    inner.link.hub_pk, self.device_keys.public_key_base64url(), relay, token])))
            });
            cache.configure_sync(scope).await;
        }
        self.sync_wake.notify_one();
    }

    pub(super) async fn run_sync_text(&self, mut shutdown: watch::Receiver<bool>) {
        let Some(cache) = self.sync_cache.get() else { return };
        let Ok(client) = build_http_client(Duration::from_secs(27)) else { return };
        let mut failures = 0;
        while !*shutdown.borrow() {
            let step = tokio::select! {
                result = self.poll_sync_text(cache, &client) => result,
                _ = self.sync_wake.notified() => { failures = 0; continue; }
                _ = shutdown.changed() => return,
            };
            let delay = match step {
                Ok(seconds) => { failures = 0; seconds }
                Err(retry_after) => {
                    let delay = (30u64 << failures).min(300);
                    failures = (failures + 1).min(4);
                    delay.max(retry_after)
                }
            };
            let sleep = async {
                // Keep the retry delay while clearing copies that expire before the next request.
                let retry = Instant::now() + Duration::from_secs(delay);
                while let Some(expires) = cache.next_sync_expiry().await {
                    let until_expiry = expires.saturating_sub(Utc::now().timestamp_millis()).max(0) as u64;
                    let expiry = Instant::now() + Duration::from_millis(until_expiry);
                    if expiry >= retry { break; }
                    tokio::time::sleep_until(expiry.into()).await;
                    cache.sync_poll(Utc::now().timestamp_millis()).await;
                }
                tokio::time::sleep_until(retry.into()).await;
            };
            tokio::select! {
                _ = sleep => {}
                _ = self.sync_wake.notified() => { failures = 0; }
                _ = shutdown.changed() => return,
            }
        }
    }

    // Share the mailbox quota, but a denied grant must not disable the
    // ordinary downlink: it may hold the next authenticated relay address.
    async fn sync_http(&self, revision: u64, request: reqwest::RequestBuilder) -> Result<reqwest::Response, u64> {
        let previous = {
            let inner = self.inner.read().await;
            if inner.retired || inner.sync_link_revision != revision { return Err(0); }
            inner.relay_backoff
        };
        let remaining = |b: RelayBackoff| b.rate_until
            .map_or(0, |until| until.saturating_duration_since(Instant::now()).as_secs_f64().ceil() as u64);
        if remaining(previous) > 0 { return Err(remaining(previous)); }
        let response = request.send().await.map_err(|_| 0u64)?;
        let mut inner = self.inner.write().await;
        if inner.retired || inner.sync_link_revision != revision { return Err(0); }
        let status = response.status().as_u16();
        if status == 429 || previous.rate_until.is_some() {
            inner.relay_backoff.observe(previous, status, retry_after_header(&response), Utc::now(), Instant::now());
        }
        if status == 429 { return Err(remaining(inner.relay_backoff)); }
        Ok(response)
    }

    async fn poll_sync_text(&self, cache: &ProjectionCache, client: &reqwest::Client) -> Result<u64, u64> {
        let (revision, relay, token, device, offer_watch) = {
            let inner = self.inner.read().await;
            let Some((relay, token)) = Self::sync_credentials(&inner) else { return Ok(300) };
            (inner.sync_link_revision, relay.clone(), token.to_owned(), inner.link.device_id.clone(),
                inner.sync_watch_retry.is_none_or(|retry| retry <= Instant::now()))
        };
        let Some(url) = mailbox_url(&relay) else { return Ok(300) };
        let (reset, known) = cache.sync_poll(Utc::now().timestamp_millis()).await;
        let mut request = client.get(&url).bearer_auth(&token);
        if offer_watch { request = request.header(WATCH_HEADER, "1"); }
        if let Some(known) = &known { request = request.query(&[("wait", "20"), ("generation", known.as_str())]); }
        let started = Instant::now();
        let mut response = self.sync_http(revision, request).await?;
        let status = response.status().as_u16();
        if matches!(status, 401 | 403) {
            let inner = self.inner.read().await;
            if inner.sync_link_revision == revision && !inner.retired { cache.revoke_sync(reset).await; }
            return Ok(60);
        }
        if status != 200 { return Err(retry_after_seconds(retry_after_header(&response), Utc::now())); }

        if response.content_length().is_some_and(|size| size > MAX_RESPONSE_BYTES as u64) {
            cache.invalidate_sync(reset).await;
            return Err(0);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| 0u64)? {
            if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
                cache.invalidate_sync(reset).await;
                return Err(0);
            }
            bytes.extend_from_slice(&chunk);
        }
        let now = Utc::now().timestamp_millis();
        let page = SyncPage::open(&bytes, &relay, &device, &self.device_keys, &self.hub_pk_bytes, now);
        let (generation, watch, items) = {
            let inner = self.inner.read().await;
            if inner.sync_link_revision != revision || inner.retired { return Ok(1); }
            let Some(page) = page else {
                cache.invalidate_sync(reset).await;
                return Err(0);
            };
            let generation = page.generation().to_owned();
            (generation, page.watch, cache.accept_sync(reset, page, now).await)
        };
        if offer_watch && watch {
            // Sleep locally, bounded by the next expiry. A route change or
            // shutdown cancels this entire step in run_sync_text.
            let max_ms = cache.next_sync_expiry().await.map_or(300_000, |at|
                at.saturating_sub(Utc::now().timestamp_millis()).clamp(0, 300_000) as u64);
            let result = tokio::time::timeout(Duration::from_millis(max_ms),
                wait_for_change(&relay, &token, &generation)).await;
            if let Ok(Err(error)) = result {
                let mut inner = self.inner.write().await;
                if inner.sync_link_revision != revision || inner.retired { return Ok(1); }
                inner.sync_watch_retry = Some(Instant::now() + Duration::from_secs(300));
                if let tokio_tungstenite::tungstenite::Error::Http(response) = error {
                    if response.status().as_u16() == 429 {
                        let retry = response.headers().get("retry-after").and_then(|value| value.to_str().ok());
                        let previous = inner.relay_backoff;
                        inner.relay_backoff.observe(previous, 429, retry, Utc::now(), Instant::now());
                    }
                }
                return Ok(1);
            }
            return Ok(0);
        }
        if items.is_empty() { return Ok(22u64.saturating_sub(started.elapsed().as_secs()).max(2)); }
        let ack = client.post(format!("{url}/ack")).bearer_auth(token)
            .json(&json!({ "generation": generation, "items": items }));
        let response = self.sync_http(revision, ack).await?;
        match response.status().as_u16() {
            200 => Ok(1),
            409 => {
                cache.invalidate_sync(reset).await;
                Ok(1)
            }
            401 | 403 => {
                let inner = self.inner.read().await;
                if inner.sync_link_revision == revision && !inner.retired { cache.revoke_sync(reset).await; }
                Ok(60)
            }
            _ => Err(retry_after_seconds(retry_after_header(&response), Utc::now())),
        }
    }

    pub async fn poll_down_once(&self) -> bool {
        if !self.is_frozen().await {
            self.poll_retired().await;
        }
        let relay = {
            let inner = self.inner.read().await;
            if inner.link.frozen || inner.relay_disabled_auth {
                return false;
            }
            match (&inner.link.relay, &inner.relay_token) {
                (Some(meta), Some(token)) => RelayCredentials {
                    sync: meta.sync,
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
        let Ok(resp) = self.relay_http(&relay, client.get(&list_url)).await else {
            return false;
        };
        if resp.status().as_u16() != 200 {
            return false;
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
            let Ok(msg_resp) = self.relay_http(&relay, client.get(&msg_url)).await else {
                break;
            };
            if msg_resp.status().as_u16() == 200 {
                // A body cut off on the way is a failed fetch, not a malformed message: it stays for the next round.
                let Ok(body) = msg_resp.bytes().await else {
                    break;
                };
                if let Ok(env) = serde_json::from_slice::<ResponseEnvelope>(&body) {
                    if let Ok(val) = open_response_value(
                        &env,
                        &self.device_keys,
                        &self.hub_pk_bytes,
                        msg_id,
                    ) {
                        if !self.handle_down_message(msg_id, val).await {
                            break;
                        }
                    }
                }
                // Delete consumed (or undecryptable) messages, leaving failed fetches for retry.
                if self.relay_http(&relay, client.delete(&msg_url)).await.is_err() {
                    break;
                }
            }
        }
        // With room made, batches the mailbox did not take go in again. A switch waiting for requests comes first.
        if let Ok(_request) = self.requests.try_read() {
            if !self.handing_off.load(Ordering::SeqCst) && !self.inner.read().await.retired && !self.is_frozen().await {
                let _ = self.put_unsent(&relay, false).await;
            }
        }
        true
    }

    /// Reads the receipts of batches put into a mailbox this computer has since left.
    async fn poll_retired(&self) {
        let waiting = self.old_mailboxes().waiting(Utc::now());
        let Ok(client) = build_http_client(Duration::from_secs(15)) else { return };
        for (relay, nonces) in waiting {
            let base = format!("{}/v1/spaces/{}/boxes/{}/messages", relay.url, relay.space, relay.down);
            let mut ids = Vec::new();
            let mut after: Option<String> = None;
            loop {
                let url = match &after {
                    Some(cursor) => format!("{base}?limit=100&after={cursor}"),
                    None => format!("{base}?limit=100"),
                };
                let page = async { client.get(url).bearer_auth(&relay.token).send().await?.error_for_status()?.json::<Value>().await }.await;
                let Ok(page) = page else { break };
                let messages = page.get("messages").and_then(Value::as_array).cloned().unwrap_or_default();
                ids.extend(messages.iter().filter_map(|item| item.get("id")?.as_str())
                    .filter(|id| nonces.iter().any(|nonce| nonce == id)).map(str::to_owned));
                match page.get("next").and_then(Value::as_str) {
                    Some(next) if !messages.is_empty() && after.as_deref() != Some(next) => after = Some(next.to_owned()),
                    _ => break,
                }
            }
            for id in ids {
                let url = format!("{base}/{id}");
                let Ok(response) = client.get(&url).bearer_auth(&relay.token).send().await else { break };
                if response.status().as_u16() != 200 {
                    continue;
                }
                let Ok(body) = response.bytes().await else { break };
                let reply = serde_json::from_slice::<ResponseEnvelope>(&body).ok()
                    .and_then(|envelope| open_response_value(&envelope, &self.device_keys, &self.hub_pk_bytes, &id).ok())
                    .and_then(|value| Some(DeviceReply {
                        status: value.get("status")?.as_u64()? as u16, body: value.get("body")?.clone(), via_relay: true,
                    }));
                let Some(reply) = reply else { continue };
                if reply.status == 401 {
                    self.authorization_failure("ingest").await;
                }
                let saved = self.old_mailboxes().find(&id).and_then(|letters| letters.save_posted_reply(&id, &reply));
                if !matches!(saved, Some(Ok(()))) {
                    continue;
                }
                self.answered.notify_one();
                let _ = client.delete(&url).bearer_auth(&relay.token).send().await;
            }
        }
    }

    fn keep_late_answer(&self, msg_id: &str, reply: DeviceReply) {
        let mut letters = self.letters();
        if letters.answer(msg_id, reply, Instant::now()) {
            self.answered.notify_one();
        } else if let Some(cache) = self.sync_cache.get() {
            // The background poll interval can be as long as the answer's lifetime.
            if letters.op(msg_id).as_deref() == Some("projection.pull") {
                cache.wake_sync();
            }
        }
    }

    async fn handle_down_message(&self, msg_id: &str, value: Value) -> bool {
        // 1. An answer to one of our requests, whether or not somebody still waits for it.
        let reply = match (value.get("status").and_then(Value::as_u64), value.get("body")) {
            (Some(status), Some(body)) => Ok(DeviceReply { status: status as u16, body: body.clone(), via_relay: true }),
            _ => Err(DeviceError::Protocol),
        };
        // A late answer still tells that this computer was removed, whoever waited for it.
        if reply.as_ref().is_ok_and(|reply| reply.status == 401) {
            let op = self.letters().op(msg_id);
            if let Some(op) = op {
                self.authorization_failure(&op).await;
            }
        }
        let persisted = reply.as_ref().ok().and_then(|reply| self.letters().save_posted_reply(msg_id, reply));
        if let Some(result) = persisted {
            if result.is_err() { return false }
            self.answered.notify_one();
            return true;
        }
        if let Some(waiters) = self.pending_relay.lock().await.remove(msg_id) {
            let delivered = waiters.into_iter().fold(false, |delivered, waiter| waiter.send(reply.clone()).is_ok() || delivered);
            match reply {
                // Everybody gave up in the meantime: the next identical request takes it.
                Ok(reply) if !delivered => self.keep_late_answer(msg_id, reply),
                _ => self.letters().remove(msg_id),
            }
            return true;
        }
        if let Ok(reply) = reply {
            self.keep_late_answer(msg_id, reply);
            return true;
        }

        // 2. Otherwise inspect Hub-initiated push `kind`.
        let Some(kind) = value.get("kind").and_then(Value::as_str) else {
            return true;
        };
        match kind {
            "relay.moved" => {
                if let Some(relay_val) = value.get("relay") {
                    let mut inner = self.inner.write().await;
                    self.apply_relay_update_locked(&mut inner, relay_val).await;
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
        true
    }
}

/// Drops the waiters that stopped listening, and letters nobody waits for any more.
fn forget_closed(pending: &mut HashMap<String, Vec<oneshot::Sender<Result<DeviceReply, DeviceError>>>>) {
    pending.retain(|_, waiters| {
        waiters.retain(|waiter| !waiter.is_closed());
        !waiters.is_empty()
    });
}

fn retry_after_header(response: &reqwest::Response) -> Option<&str> {
    response.headers().get(reqwest::header::RETRY_AFTER).and_then(|value| value.to_str().ok())
}

pub(crate) fn retry_after_seconds(header: Option<&str>, now: DateTime<Utc>) -> u64 {
    const CAP: u64 = 6 * 3600;
    const HTTP_DATE: &str = "%a, %d %b %Y %H:%M:%S GMT";
    let Some(value) = header.map(str::trim).filter(|s| !s.is_empty()) else { return 0 };
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        let digits = value.trim_start_matches('0');
        return if digits.is_empty() { 0 } else { digits.parse::<u64>().unwrap_or(CAP).min(CAP) };
    }
    if value.len() != 29 {
        return 0;
    }
    NaiveDateTime::parse_from_str(value, HTTP_DATE).ok()
        .filter(|date| date.format(HTTP_DATE).to_string() == value)
        .map_or(0, |date| (date.and_utc() - now).num_seconds().clamp(0, CAP as i64) as u64)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct RelayBackoff {
    rate_delay: u64,
    rate_until: Option<Instant>,
    network_delay: u64,
    network_until: Option<Instant>,
}

impl RelayBackoff {
    fn blocked(self, at: Instant) -> Option<DeviceError> {
        if self.rate_until.is_some_and(|until| at < until) {
            Some(DeviceError::RelayRateLimited)
        } else if self.network_until.is_some_and(|until| at < until) {
            Some(DeviceError::Offline)
        } else {
            None
        }
    }

    fn observe(&mut self, previous: Self, status: u16, retry_after: Option<&str>, now: DateTime<Utc>, at: Instant) {
        // Two requests can leave before the first one starts a cooldown. Count that as one failure.
        if status == 429 && (self.rate_until == previous.rate_until || self.rate_until.is_none()) {
            self.rate_delay = (self.rate_delay * 2).clamp(60, 3600);
            let wait = self.rate_delay.max(retry_after_seconds(retry_after, now));
            self.rate_until = Some(at + Duration::from_secs(wait));
        } else if (200..300).contains(&status) && *self == previous {
            *self = Self::default();
        }
    }

    fn network_failure(&mut self, at: Instant) {
        self.network_delay = (self.network_delay * 2).clamp(30, 300);
        self.network_until = Some(at + Duration::from_secs(self.network_delay));
    }
}

fn is_live_record_read(op: &str) -> bool {
    matches!(op, "records.quote" | "records.agent-reads" | "decision.history" | "decision.history.get" | "conversations.detail"
        | "quote-marks.list" | "quote-marks.get" | "quote-marks.selection"
        | "diagnostic.case.get" | "operations.list" | "operations.trace" | "conversation.relisten.members")
}

// Keep mailbox reads public and give a live read its own nonce after a direct attempt.
fn prepare_relay_read(request: &mut RequestPlaintext, direct_attempted: bool) -> bool {
    let private_capable = matches!(
        request.op.as_str(),
        "records.get"
            | "records.list"
            | "records.sources"
            | "history.segments"
            | "conversations.detail"
            | "timeline.locate"
            | "days.active"
    );
    let made_public = private_capable && request
        .body
        .as_object_mut()
        .and_then(|body| body.remove("include_private"))
        .is_some();
    // A direct pull may have committed before its reply was lost. The
    // mailbox needs a new read; retain the original cursor and body.
    let retry_read = direct_attempted && (request.op == "projection.pull" || is_live_record_read(&request.op));
    if !made_public && !retry_read {
        return false;
    }
    request.nonce = random_nonce_base64url();
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn direct_fixture(dir: &std::path::Path, origin: String, hub: &DeviceKeyPair, device: DeviceKeyPair) -> DeviceSession {
        let link = RemoteDeviceLink {
            hub_id: hub.hub_id(), hub_pk: hub.public_key_base64url(), hub_name: None,
            device_id: "win-fixture2".into(), role: "admin".into(), addrs: Vec::new(),
            manual_addr: Some(origin), last_direct_addr: None, relay: None, frozen: false,
        };
        DeviceSession::new(dir.into(), 1, link, device, None).unwrap()
    }

    #[tokio::test]
    async fn sync_text_receipt_requires_durable_cache_and_revocation_removes_it() {
        use crate::device::envelope::seal_response_bytes;
        use crate::operation_trace::test_support::serve;

        let directory = tempfile::tempdir().unwrap();
        let data = directory.path().to_path_buf();
        let fixture: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/sync-text.json")).unwrap();
        let own = &fixture["windows"];
        let key = |value: &Value| DeviceKeyPair::from_hex(value["private_key_hex"].as_str().unwrap()).unwrap();
        let windows = key(own);
        let hub = key(&fixture["hub"]);
        let hub_id = hub.hub_id();
        let device = own["device"].as_str().unwrap().to_owned();
        let id = own["create"]["plain"]["record"]["id"].as_str().unwrap().to_owned();
        let space = fixture["space"].as_str().unwrap().to_owned();
        let generation = fixture["generation"].as_str().unwrap().to_owned();
        let mut grant = own["grant"]["plain"].clone();
        grant["expires"] = json!(Utc::now().timestamp_millis() + 60_000);
        let mut wire = own["grant"]["wire"].clone();
        wire["grant"] = json!(seal_response_bytes(&hub, &windows.public_key_bytes(), &generation,
            &serde_json::to_vec(&grant).unwrap(), None).unwrap());
        wire["messages"] = json!([own["create"]["message"]]);
        let expected_ack = json!({ "generation": generation, "items": [{
            "from": fixture["phone"]["box"], "slot": fixture["slot"], "rev": 1
        }] });

        let data_for_server = data.clone();
        let hub_for_server = hub_id.clone();
        let route = format!("/v1/spaces/{space}/sync");
        let mut count = 0;
        let (port, server) = serve(4, move |headers, body| {
            assert!(headers.to_ascii_lowercase().contains("authorization: bearer sync-fixture-token"));
            count += 1;
            match count {
                1 => {
                    assert!(headers.starts_with(&format!("GET {route} HTTP/")));
                    (200, wire.clone())
                }
                2 => {
                    assert!(headers.starts_with(&format!("POST {route}/ack HTTP/")));
                    assert!(remote_dir(&data_for_server, &hub_for_server).join("viewer-cache.enc").is_file());
                    assert_eq!(body, expected_ack);
                    (200, json!({"ok": true}))
                }
                _ => {
                    assert!(headers.starts_with(&format!("GET {route}?wait=20&generation=")));
                    (if count == 3 { 503 } else { 403 }, json!({}))
                }
            }
        }).await;

        let link = RemoteDeviceLink {
            hub_id: hub_id.clone(), hub_pk: hub.public_key_base64url(), device_id: device.clone(), hub_name: None,
            role: "admin".into(), addrs: vec![], manual_addr: None, last_direct_addr: None, frozen: false,
            relay: Some(RelayMetadata { sync: true, url: format!("http://127.0.0.1:{port}"), space,
                up: fixture["hub"]["box"].as_str().unwrap().into(), down: own["box"].as_str().unwrap().into() }),
        };
        let session = DeviceSession::new(data.clone(), 1, link, windows, Some("sync-fixture-token".into())).unwrap();
        let cache = Arc::new(ProjectionCache::open(&data, &hub_id));
        cache.bind_history(&device).await;
        session.attach_sync_cache(Arc::clone(&cache)).await;
        let client = build_http_client(Duration::from_secs(2)).unwrap();
        assert_eq!(session.poll_sync_text(&cache, &client).await, Ok(1));
        let reloaded = ProjectionCache::open(&data, &hub_id);
        assert_eq!(reloaded.sync_record(&device, &id).await.unwrap()["body"], "风铃放在东门。");
        for prefer_copy in [true, false] {
            let params = json!({ "q": "东门", "sync_search": prefer_copy });
            let search = reloaded.offline_read(&device, "records.list", &params, vec![]).await.unwrap();
            assert_eq!(search["records"][0]["sync_copy"], true);
        }
        let query = json!({ "q": "东门" });
        let search = reloaded.offline_read(&device, "records.list", &query, vec![]).await.unwrap();
        assert_eq!(search["records"], json!([]));

        assert_eq!(session.poll_sync_text(&cache, &client).await, Err(0));
        assert!(cache.sync_record(&device, &id).await.is_some());
        assert_eq!(session.poll_sync_text(&cache, &client).await, Ok(60));
        assert!(cache.sync_record(&device, &id).await.is_none());
        let reloaded = ProjectionCache::open(&data, &hub_id);
        assert!(reloaded.sync_record(&device, &id).await.is_none());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn diagnostic_401_keeps_the_link_and_business_401_freezes_it_at_either_layer() {
        use crate::operation_trace::test_support::serve;
        use crate::device::envelope::seal_response_bytes;
        for encrypted in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let hub = DeviceKeyPair::generate();
            let peer = DeviceKeyPair::from_raw_bytes(hub.private_key_bytes());
            let device = DeviceKeyPair::generate();
            let public = device.public_key_bytes();
            let (port, server) = serve(3, move |_, body| {
                if !encrypted {
                    return (401, json!({}));
                }
                let envelope = serde_json::from_value(body).unwrap();
                let request = super::super::envelope::open_request_bytes(&envelope, &peer, Some(&public)).unwrap();
                let request: RequestPlaintext = serde_json::from_slice(&request).unwrap();
                let wire = seal_response_bytes(&peer, &public, &request.nonce, br#"{"status":401,"body":{}}"#, None).unwrap();
                (200, serde_json::to_value(wire).unwrap())
            }).await;
            let session = direct_fixture(dir.path(), format!("http://127.0.0.1:{port}"), &hub, device);
            for op in ["operations.publish", "operations.capabilities", "ingest"] {
                let result = session.send(op, json!({}), Duration::from_secs(2)).await;
                assert_eq!(result.unwrap_err(), DeviceError::Revoked);
                assert_eq!(session.is_frozen().await, op == "ingest");
            }
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn receipts_in_a_mailbox_that_was_replaced_or_closed_are_still_read_after_a_restart() {
        use crate::device::mail::test_support::OtherComputer;
        let closed = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let moved = json!({ "url": format!("http://127.0.0.1:{closed}"), "space": "elsewhere", "up": "up2", "down": "down2", "token": "next" });
        for next in [moved, Value::Null] {
            let dir = tempfile::tempdir().unwrap();
            let (other, session) = OtherComputer::paired(dir.path()).await;
            let nonce = session.post_ingest(json!({ "records": [] }), vec!["batch".into()], 1).await.unwrap();
            {
                let mut inner = session.inner.write().await;
                session.apply_relay_update_locked(&mut inner, &next).await;
            }
            assert_eq!(session.link_snapshot().await.relay.is_some(), !next.is_null());
            assert_eq!(session.posted_batches().iter().map(|batch| batch.nonce.as_str()).collect::<Vec<_>>(), [nonce.as_str()]);

            let session = other.restart(dir.path(), &session, 1).await;
            assert!(matches!(session.posted_reply(&nonce), Mail::Waiting));
            other.answer(|_| (200, json!({ "accepted": 1, "duplicates": 0, "rejected": [] })));
            session.poll_down_once().await;
            assert!(matches!(session.posted_reply(&nonce), Mail::Answered(reply) if reply.status == 200));
            let session = other.restart(dir.path(), &session, 1).await;
            assert!(matches!(session.posted_reply(&nonce), Mail::Answered(_)), "the receipt is kept once the mailbox deleted it");
            session.finish_post(&nonce).unwrap();
            assert!(session.posted_batches().is_empty());
            let hub = DeviceSession::hub_dir(dir.path(), &session.link_snapshot().await.hub_pk).unwrap();
            assert!(!hub.join(RETIRED_MAILBOXES).exists(), "the old mailbox's token is gone with its last batch");
        }
    }

    #[tokio::test]
    async fn a_viewer_write_reports_the_switch_pause_before_sending() {
        let dir = tempfile::tempdir().unwrap();
        let (port, server) = crate::operation_trace::test_support::serve(1, |_, _| (409, json!({ "error": "fixture" }))).await;
        let hub = DeviceKeyPair::generate();
        let session = direct_fixture(dir.path(), format!("http://127.0.0.1:{port}"), &hub, DeviceKeyPair::generate());
        session.begin_handoff().await.unwrap();
        let send = || session.send_viewer("records.create", json!({}), Duration::from_secs(2), false);
        let paused = send().await.unwrap();
        assert_eq!(paused.status, 409);
        assert_eq!(paused.body["error"], "switch_write_paused");
        session.cancel_handoff();
        assert_eq!(send().await.unwrap().body["error"], "fixture");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn direct_responses_stop_at_the_cap_with_or_without_a_content_length() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for chunked in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let _ = socket.read(&mut [0; 4096]).await.unwrap();
                let headers = if chunked {
                    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".into()
                } else {
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", DIRECT_RESPONSE_LIMIT + 1)
                };
                socket.write_all(headers.as_bytes()).await.unwrap();
                if chunked {
                    let chunk = vec![b'x'; 1024 * 1024];
                    for _ in 0..25 {
                        socket.write_all(b"100000\r\n").await.unwrap();
                        socket.write_all(&chunk).await.unwrap();
                        socket.write_all(b"\r\n").await.unwrap();
                    }
                }
                // Leave the response unfinished. The client must return without waiting for EOF.
                std::future::pending::<()>().await;
            });
            let hub = DeviceKeyPair::generate();
            let session = direct_fixture(dir.path(), format!("http://127.0.0.1:{port}"), &hub, DeviceKeyPair::generate());
            let reply = session.send("records.get", json!({}), Duration::from_secs(3)).await.unwrap();
            assert_eq!(reply.status, 413);
            assert!(matches!(reply.body["error"].as_str(), Some("响应体超过限制" | "Response body exceeds the limit")));
            server.abort();
        }
    }

    #[test]
    fn relay_backoff_matches_the_shared_example() {
        let scenarios: Vec<Value> = serde_json::from_str(
            include_str!("../../../../schema/fixtures/relay-backoff.json")
        ).unwrap();
        assert!(!scenarios.is_empty());
        for scenario in scenarios {
            let start: DateTime<Utc> = scenario["now"].as_str().unwrap().parse().unwrap();
            let mut elapsed = Duration::ZERO;
            let at = Instant::now();
            let mut backoff = RelayBackoff::default();
            for response in scenario["responses"].as_array().unwrap() {
                let previous = backoff;
                let expected = response["pauseSeconds"].as_u64().unwrap();
                assert_eq!(backoff.blocked(at + elapsed), None);
                backoff.observe(previous, response["status"].as_u64().unwrap() as u16, response["retryAfter"].as_str(),
                    start + chrono::Duration::from_std(elapsed).unwrap(), at + elapsed);
                let actual = backoff.rate_until.map_or(0, |until| until.saturating_duration_since(at + elapsed).as_secs());
                assert_eq!(actual, expected, "{}", scenario["name"]);
                if expected > 0 {
                    assert_eq!(backoff.blocked(at + elapsed), Some(DeviceError::RelayRateLimited));
                }
                elapsed += Duration::from_secs(expected);
            }
        }
    }

    #[test]
    fn a_concurrent_success_does_not_discard_a_new_rate_limit() {
        let now = Utc::now();
        let at = Instant::now();
        let mut backoff = RelayBackoff::default();
        let previous = backoff;
        backoff.observe(previous, 429, Some("900"), now, at);
        backoff.observe(previous, 200, None, now, at);
        assert_eq!(backoff.blocked(at + Duration::from_secs(899)), Some(DeviceError::RelayRateLimited));
        assert_eq!(backoff.blocked(at + Duration::from_secs(900)), None);
    }

    #[test]
    fn live_reads_start_a_fresh_request_when_switching_channels() {
        for op in [
            "decision.history", "decision.history.get", "records.quote", "records.agent-reads", "conversations.detail",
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
    fn projection_fallback_retries_the_read_but_does_not_reissue_writes() {
        let page = json!({"cursor": 17, "epoch": 3, "limit": 50});
        let mut request = RequestPlaintext {
            op: "projection.pull".into(), ts: Utc::now().to_rfc3339(),
            nonce: "direct".into(), body: page.clone(),
        };
        assert!(!prepare_relay_read(&mut request, false));
        assert_eq!(request.nonce, "direct");
        assert!(prepare_relay_read(&mut request, true));
        assert_ne!(request.nonce, "direct");
        assert_eq!(request.body, page);
        let nonce = request.nonce.clone();
        for op in ["projection.ack", "ingest", "delete"] {
            request.op = op.into();
            assert!(!prepare_relay_read(&mut request, true));
            assert_eq!(request.nonce, nonce);
        }
    }

    #[tokio::test]
    async fn a_lost_direct_reply_retries_the_same_page_at_the_next_address_but_never_commits_a_write_twice() {
        use crate::device::envelope::{open_request_bytes, seal_response_bytes};
        use crate::operation_trace::test_support::serve;

        for op in ["projection.pull", "projection.ack", "ingest", "delete"] {
            let dir = tempfile::tempdir().unwrap();
            let hub = DeviceKeyPair::generate();
            let device = DeviceKeyPair::generate();
            let public = device.public_key_bytes();
            let body = match op {
                "projection.pull" => json!({"cursor":17,"epoch":3,"limit":50,"desktop_history":{"since":8,"cursor":"next"}}),
                "projection.ack" => json!({"cursor":17,"epoch":3}),
                "ingest" => json!({"records":[]}),
                _ => json!({"ids":["garden"]}),
            };
            let (tx, rx) = std::sync::mpsc::channel();
            let first = hub.clone();
            let (a, lost) = serve(1, move |_, wire| {
                let bytes = open_request_bytes(&serde_json::from_value(wire).unwrap(), &first, Some(&public)).unwrap();
                tx.send(serde_json::from_slice::<RequestPlaintext>(&bytes).unwrap()).unwrap();
                (200, json!({})) // The hub committed the nonce, but no usable response reached the client.
            }).await;
            let second = hub.clone();
            let (b, retry) = serve(if op == "projection.pull" { 2 } else { 1 }, move |_, wire| {
                let bytes = open_request_bytes(&serde_json::from_value(wire).unwrap(), &second, Some(&public)).unwrap();
                let request: RequestPlaintext = serde_json::from_slice(&bytes).unwrap();
                let response = if request.op == "relay" {
                    json!({"status":200,"body":{}})
                } else {
                    let committed = rx.try_recv().unwrap();
                    assert_eq!(request.op, op);
                    assert_eq!(request.body, committed.body);
                    let status = if request.nonce == committed.nonce { 400 } else { 200 };
                    json!({"status":status,"body":{"epoch":3,"cursor":18}})
                };
                let reply = seal_response_bytes(&second, &public, &request.nonce, response.to_string().as_bytes(), None).unwrap();
                (200, serde_json::to_value(reply).unwrap())
            }).await;
            let session = direct_fixture(dir.path(), format!("http://127.0.0.1:{a}"), &hub, device);
            session.inner.write().await.link.addrs.push(format!("http://127.0.0.1:{b}"));
            let reply = session.send(op, body, Duration::from_secs(2)).await.unwrap();
            assert_eq!(reply.status, if op == "projection.pull" { 200 } else { 400 }, "{op}");
            lost.await.unwrap();
            retry.await.unwrap();
        }
    }

    #[test]
    fn a_detail_continuation_reseals_the_public_cursor_on_fallback() {
        let cursor = json!({"offset":512, "sha256":"c".repeat(64)});
        let mut request = RequestPlaintext {
            op: "conversations.detail".into(),
            ts: Utc::now().to_rfc3339(),
            nonce: "direct".into(),
            body: json!({"record_id":"sample", "include_private":true,"detail_pages":true,"cursor":cursor}),
        };
        assert!(prepare_relay_read(&mut request, true));
        assert_ne!(request.nonce, "direct");
        assert_eq!(request.body, json!({"record_id":"sample","detail_pages":true,"cursor":cursor}));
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
