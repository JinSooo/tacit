//! Retention and deletion, driven by the background service (`docs/contracts.md` 5.4):
//! every 5 minutes (and at start) `GET /v1/audio/sync?device=<id>` returns the retention days, a pending
//! "purge everything before" instant and conversations to delete; after acting, `POST /v1/audio/sync/ack`
//! tells the service so it stops sending them. Talks to the local service on the port the supervisor verified, or to
//! the paired backend through the collector's device session.

use super::logic::{self, valid_id, AudioMetadata};
use super::recorder::Shared;
use super::store::AudioStore;
use crate::transcribe::launcher::TranscribeState;
use crate::config::{atomic_write, read_device_id, read_token};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
#[cfg(test)]
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{watch, Notify};

pub const INTERVAL: Duration = Duration::from_secs(300);
const LOCAL_CLEANUP_INTERVAL: f64 = 600.0;
pub(super) const STATE_FILE: &str = "collector-audio-state.json";

#[derive(Debug, Clone, PartialEq)]
pub struct SyncReply {
    pub retention_days: u32,
    /// The text as sent (echoed back in the ack) and its parsed instant.
    pub purge_before: Option<(String, f64)>,
    pub delete_conversations: Vec<String>,
}

/// A purge time that cannot be read stops the round. The Mac reports it instead of skipping the round in silence.
fn purge_unreadable(value: &Value) -> bool {
    matches!(value.get("purge_before"), Some(Value::String(text)) if logic::parse_time(text).is_none())
}

/// Validate the retention fields independently of the individual deletion references.
pub fn parse_reply(value: &Value) -> Option<SyncReply> {
    let days = value.get("retention_days")?.as_u64().filter(|d| *d <= 365)? as u32;
    let purge_before = match value.get("purge_before") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some((text.clone(), logic::parse_time(text)?)),
        Some(_) => return None,
    };
    let references = value.get("delete_conversations")?.as_array()?;
    let delete_conversations: Vec<String> = references
        .iter()
        .filter_map(Value::as_str)
        .filter(|reference| valid_id(reference) || crate::segment_cut::valid_reference(reference))
        .map(str::to_owned)
        .collect();
    if !references.is_empty() && delete_conversations.is_empty() {
        return None;
    }
    // Unrecognized refs stay pending on the hub. Only a recognized original
    // conversation ID may be passed to the whole-directory cleanup.
    Some(SyncReply { retention_days: days, purge_before, delete_conversations })
}

/// What to acknowledge after `cleanup` ran, or `None` when there was nothing to acknowledge.
pub fn ack_body(device: &str, reply: &SyncReply, deleted: &[String]) -> Option<Value> {
    let acked: Vec<&String> = reply.delete_conversations.iter().filter(|id| deleted.contains(id)).collect();
    if reply.purge_before.is_none() && acked.is_empty() {
        return None;
    }
    let mut body = json!({ "device": device, "deleted": acked });
    if let Some((text, _)) = &reply.purge_before {
        body["purged_at"] = json!(text);
    }
    Some(body)
}

/// The active store's retention policy, with per-device entries for recordings from before stores were separated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Retention {
    /// The setting of the backend in use. 0 keeps everything.
    retention_days: u32,
    /// By the id this computer has at each backend.
    #[serde(default)]
    devices: BTreeMap<String, u32>,
    /// While records go to a backend on another device, it may stay out of reach for longer than the retention days:
    /// recordings nobody transcribed yet wait for it. Follows the connection, so it is never saved.
    #[serde(skip)]
    keep_pending: bool,
}

impl Retention {
    pub fn load(data_dir: &Path) -> Option<Self> {
        let text = std::fs::read_to_string(data_dir.join(STATE_FILE)).ok()?;
        let saved: Self = serde_json::from_str(&text).ok()?;
        saved.is_valid().then_some(saved)
    }

    /// The backend that knows this computer as `device` answered.
    fn learn(data_dir: &Path, device: &str, days: u32) -> Self {
        let mut devices = Self::load(data_dir).map(|saved| saved.devices).unwrap_or_default();
        devices.insert(device.into(), days);
        let next = Self { retention_days: days, devices, keep_pending: false };
        if let Ok(text) = serde_json::to_vec(&next) {
            let _ = atomic_write(&data_dir.join(STATE_FILE), &text);
        }
        next
    }

    pub fn is_valid(&self) -> bool {
        self.devices.values().chain([&self.retention_days]).all(|days| *days <= 365)
    }

    /// What nobody transcribed yet belongs to the backend in use.
    pub fn days(&self, meta: &AudioMetadata) -> u32 {
        meta.transcript_device.as_ref().and_then(|device| self.devices.get(device)).copied().unwrap_or(self.retention_days)
    }

    pub fn keep_pending(&self) -> bool {
        self.keep_pending
    }

    fn keeping_pending(self, keep_pending: bool) -> Self {
        Self { keep_pending, ..self }
    }

    #[cfg(test)]
    pub fn keep(days: u32) -> Self {
        Self { retention_days: days, devices: BTreeMap::new(), keep_pending: false }
    }
}

pub fn load_retention(data_dir: &Path) -> Option<u32> {
    Retention::load(data_dir).map(|saved| saved.retention_days)
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

pub struct SyncContext {
    pub data_dir: std::path::PathBuf,
    pub ready_port: watch::Receiver<Option<u16>>,
    pub remote: Option<Arc<crate::device::switch::RemoteCoordinator>>,
    pub shared: Arc<Shared>,
    pub wake: Arc<Notify>,
    /// The transcription process reads the closed conversations: nothing is deleted while it runs.
    pub transcribe: Arc<TranscribeState>,
}

impl SyncContext {
    fn cleanup_result<T, E>(&self, result: Result<T, E>) -> Option<T> {
        if result.is_err() { self.shared.sync_cleanup_failed.store(true, std::sync::atomic::Ordering::Relaxed); }
        result.ok()
    }

    fn store(&self, root: &Path) -> Result<Option<Arc<AudioStore>>, super::store::StoreError> {
        if let Some(store) = self.shared.store.lock().unwrap().as_ref().filter(|store| store.root() == root) {
            return Ok(Some(Arc::clone(store)));
        }
        AudioStore::open_existing_at(&self.data_dir, root.to_path_buf()).map(|store| store.map(Arc::new))
    }
}

pub async fn run(ctx: SyncContext, mut shutdown: watch::Receiver<bool>) {
    let client = match reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(20)).build() {
        Ok(c) => c,
        Err(_) => return,
    };
    let mut ready = ctx.ready_port.clone();
    let mut last_local_cleanup = 0.0;
    loop {
        if *shutdown.borrow() {
            return;
        }
        let audio_job = ctx.remote.as_ref().and_then(|remote| remote.try_audio_job());
        if (ctx.remote.is_none() || audio_job.is_some())
            && crate::device::switch::RemoteCoordinator::audio_can_start(&ctx.data_dir)
        {
            let port = *ready.borrow();
            let synced = if let Some(ref remote) = ctx.remote {
                if remote.is_remote().await {
                    run_once_remote(&ctx, remote).await
                } else if let Some(port) = port {
                    run_once(&ctx, &client, port).await
                } else {
                    false
                }
            } else if let Some(port) = port {
                run_once(&ctx, &client, port).await
            } else {
                false
            };
            if synced {
                last_local_cleanup = now();
            }
            if !synced || now() - last_local_cleanup >= LOCAL_CLEANUP_INTERVAL {
                // Offline: still honour the last retention we were told about.
                if local_cleanup(&ctx).await {
                    last_local_cleanup = now();
                }
            }
        }
        drop(audio_job);
        tokio::select! {
            _ = tokio::time::sleep(INTERVAL) => {}
            _ = ctx.wake.notified() => {}
            changed = ready.changed() => { if changed.is_err() { return; } }
            changed = shutdown.changed() => { if changed.is_err() || *shutdown.borrow() { return; } }
        }
    }
}

async fn local_cleanup(ctx: &SyncContext) -> bool {
    let Ok(root) = AudioStore::active_root(&ctx.data_dir) else { return false };
    let Ok(Some(store)) = ctx.store(&root) else { return false };
    let Some(_cleanup_guard) = ctx.transcribe.try_acquire_cleanup(Some(&ctx.data_dir)) else {
        return false;
    };
    let Some(retention) = Retention::load(AudioStore::state_dir(&ctx.data_dir, &root)) else {
        return true; // no backend has answered yet
    };
    let remote = match &ctx.remote {
        Some(remote) => remote.is_remote().await,
        None => false,
    };
    let retention = retention.keeping_pending(remote);
    let cleaned = tokio::task::spawn_blocking(move || store.cleanup(now(), &retention, None, &[]).is_ok())
        .await
        .unwrap_or(false);
    ctx.shared.local_cleanup_failed.store(!cleaned, std::sync::atomic::Ordering::Relaxed);
    cleaned
}

fn cleanup_reply(
    store: &AudioStore, retention: &Retention, reply: &SyncReply, owner: &str,
) -> Result<(Vec<String>, bool), super::store::StoreError> {
    let mut removed = crate::segment_cut::remove_fragments(store, &reply.delete_conversations, owner)?;
    let originals: Vec<_> = reply.delete_conversations.iter().filter(|id| valid_id(id)).cloned().collect();
    let deletion = store.cleanup(now(), retention, reply.purge_before.as_ref().map(|(_, t)| *t), &originals);
    let purged = match deletion {
        Err(super::store::StoreError::Busy) => {
            removed.extend(store.cleanup(now(), retention, None, &originals)?);
            false
        }
        result => {
            removed.extend(result?);
            true
        }
    };
    Ok((removed, purged))
}

/// One sync round. Returns true when the service answered and the reply was applied.
pub async fn run_once(ctx: &SyncContext, client: &reqwest::Client, port: u16) -> bool {
    let (Some(device), Some(token)) = (read_device_id(&ctx.data_dir), read_token(&ctx.data_dir)) else { return false };
    let base = format!("http://127.0.0.1:{port}");
    let Ok(response) = client
        .get(format!("{base}/v1/audio/sync"))
        .query(&[("device", device.as_str())])
        .bearer_auth(&token)
        .send()
        .await
    else {
        return false;
    };
    if !response.status().is_success() {
        return false;
    }
    let Some(raw) = response.json::<Value>().await.ok() else { return false };
    let Some(mut reply) = parse_reply(&raw) else {
        if purge_unreadable(&raw) { ctx.shared.sync_cleanup_failed.store(true, std::sync::atomic::Ordering::Relaxed); }
        return false;
    };
    let root = ctx.data_dir.join("audio");
    let retention = Retention::learn(&ctx.data_dir, &device, reply.retention_days);
    ctx.transcribe.observe_sync(&raw);
    // The transcription process is reading closed conversations: hold the cleanup guard across the
    // disk cleanup so no worker can start meanwhile (and wait for the next round if one is running).
    let Some(store) = ctx.cleanup_result(ctx.store(&root)) else { return false };
    let lock_dir = store.as_ref().map(|_| ctx.data_dir.as_path());
    let Some(_cleanup_guard) = ctx.transcribe.try_acquire_cleanup(lock_dir) else {
        return true;
    };

    let (deleted, purged) = match store {
        None => (reply.delete_conversations.clone(), true),
        Some(store) => {
            let job = reply.clone();
            let owner = device.clone();
            let result = tokio::task::spawn_blocking(move || {
                cleanup_reply(&store, &retention, &job, &owner)
            })
            .await;
            let Some(deleted) = ctx.cleanup_result(result).and_then(|result| ctx.cleanup_result(result)) else { return false };
            deleted
        }
    };
    ctx.shared.sync_cleanup_failed.store(false, std::sync::atomic::Ordering::Relaxed);
    if !purged { reply.purge_before = None; }
    if let Some(body) = ack_body(&device, &reply, &deleted) {
        let _ = client.post(format!("{base}/v1/audio/sync/ack")).bearer_auth(&token).json(&body).send().await;
    }
    true
}

async fn run_once_remote(ctx: &SyncContext, remote: &crate::device::switch::RemoteCoordinator) -> bool {
    let Some(session) = remote.session().await else { return false };
    if session.is_frozen().await {
        return false;
    }
    let device = session.device_id().await;
    let Ok(resp) = session.send("audio.sync", json!({}), Duration::from_secs(20)).await else {
        return false;
    };
    if resp.status != 200 {
        return false;
    }
    let raw = resp.body;
    let Some(mut reply) = parse_reply(&raw) else {
        if purge_unreadable(&raw) { ctx.shared.sync_cleanup_failed.store(true, std::sync::atomic::Ordering::Relaxed); }
        return false;
    };
    let Ok(root) = AudioStore::active_root(&ctx.data_dir) else { return false };
    let Some(store) = ctx.cleanup_result(ctx.store(&root)) else { return false };
    if let Some(active) = &store {
        let _ = active.save_voice(&device, &raw);
    }
    let retention = Retention::learn(AudioStore::state_dir(&ctx.data_dir, &root), &device, reply.retention_days).keeping_pending(true);
    ctx.transcribe.observe_sync(&raw);
    let lock_dir = store.as_ref().map(|_| ctx.data_dir.as_path());
    let Some(_cleanup_guard) = ctx.transcribe.try_acquire_cleanup(lock_dir) else {
        return true;
    };
    let (deleted, purged) = match store {
        // Nothing of this computer's is on disk. Until the shared folder from before 0.5 has been assigned it may
        // still hold this computer's recordings, so nothing is confirmed yet.
        None if AudioStore::legacy_audio_settled(&ctx.data_dir) => (reply.delete_conversations.clone(), true),
        None => return false,
        Some(store) => {
            let job = reply.clone();
            let owner = device.clone();
            let result = tokio::task::spawn_blocking(move || {
                cleanup_reply(&store, &retention, &job, &owner)
            })
            .await;
            let Some(deleted) = ctx.cleanup_result(result).and_then(|result| ctx.cleanup_result(result)) else { return false };
            deleted
        }
    };
    ctx.shared.sync_cleanup_failed.store(false, std::sync::atomic::Ordering::Relaxed);
    if !purged { reply.purge_before = None; }
    if let Some(body) = ack_body(&device, &reply, &deleted) {
        let _ = session.send("audio.sync.ack", body, Duration::from_secs(20)).await;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::logic::{iso, AudioSegment, AudioStatus, Track};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const A: &str = "01J00000000000000000000001";
    const B: &str = "01J00000000000000000000002";

    #[test]
    fn replies_are_validated_strictly() {
        let ok = parse_reply(&json!({ "retention_days": 7, "purge_before": null, "delete_conversations": [A], "voiceprint": null })).unwrap();
        assert_eq!(ok.retention_days, 7);
        assert_eq!(ok.delete_conversations, vec![A.to_string()]);
        assert!(ok.purge_before.is_none());
        let purge = parse_reply(&json!({ "retention_days": 0, "purge_before": "2026-11-29T01:02:03.000Z", "delete_conversations": [] })).unwrap();
        assert!(purge.purge_before.is_some());
        for bad in [
            json!({ "retention_days": 366, "delete_conversations": [] }),
            json!({ "retention_days": -1, "delete_conversations": [] }),
            json!({ "retention_days": 7 }),
            json!({ "retention_days": 7, "delete_conversations": ["../x"] }),
            json!({ "retention_days": 7, "delete_conversations": [1] }),
            json!({ "retention_days": 7, "purge_before": "yesterday", "delete_conversations": [] }),
            json!({ "retention_days": 7, "purge_before": 5, "delete_conversations": [] }),
            json!("nope"),
        ] {
            assert!(parse_reply(&bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn ack_lists_only_what_was_deleted_and_echoes_the_purge_instant() {
        let reply = SyncReply {
            retention_days: 7,
            purge_before: Some(("2026-11-29T01:02:03.000Z".into(), 1.0)),
            delete_conversations: vec![A.into(), B.into()],
        };
        let body = ack_body("win-abc12345", &reply, &[A.to_string()]).unwrap();
        assert_eq!(body, json!({ "device": "win-abc12345", "deleted": [A], "purged_at": "2026-11-29T01:02:03.000Z" }));
        let nothing = SyncReply { retention_days: 7, purge_before: None, delete_conversations: vec![] };
        assert!(ack_body("d", &nothing, &[]).is_none());
    }

    /// A tiny stand-in for the background service: serves one sync reply and records what is posted.
    async fn fake_hub(reply: Value) -> (u16, Arc<Mutex<Vec<(String, String)>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let mut data = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    data.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&data).to_string();
                    if let Some(split) = text.find("\r\n\r\n") {
                        let length = text[..split]
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                            .unwrap_or(0);
                        if data.len() >= split + 4 + length || n == 0 {
                            break;
                        }
                    } else if n == 0 {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&data).to_string();
                let first = text.lines().next().unwrap_or_default().to_string();
                let body = text.split("\r\n\r\n").nth(1).unwrap_or_default().to_string();
                assert!(text.to_ascii_lowercase().contains("authorization: bearer secret-token"));
                log.lock().unwrap().push((first.clone(), body));
                let payload = if first.starts_with("GET /v1/audio/sync?") { reply.to_string() } else { "{}".to_string() };
                let response = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}", payload.len());
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        (port, seen)
    }

    fn conversation(store: &AudioStore, id: &str, end: f64) {
        let mut meta = AudioMetadata::with_id(id.into(), end - 5.0);
        meta.segments.push(AudioSegment::new("sys-0001.enc".into(), Track::Sys, end - 4.0, end - 1.0, -20.0));
        meta.t_end = Some(iso(end));
        meta.transition(AudioStatus::Closed, end, None).unwrap();
        store.write_metadata(&meta).unwrap();
    }

    #[tokio::test]
    async fn a_round_applies_retention_purge_and_deletes_then_acknowledges() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("windows-device.json"), r#"{"device":"win-test0001"}"#).unwrap();
        std::fs::write(dir.path().join("token"), "secret-token\n").unwrap();
        let store = Arc::new(AudioStore::with_key(dir.path(), [3; 32]).unwrap());
        let t = now();
        conversation(&store, A, t - 30.0 * 86_400.0); // past retention
        conversation(&store, B, t - 60.0); // fresh, but listed for deletion
        let fresh = "01J00000000000000000000003";
        conversation(&store, fresh, t - 20.0); // stays

        let purge_at = iso(t - 3600.0);
        let reply = json!({ "retention_days": 7, "purge_before": purge_at, "delete_conversations": [B], "voiceprint": null, "sample_requests": [] });
        let (port, seen) = fake_hub(reply).await;
        let (_tx, ready) = watch::channel(Some(port));
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        *shared.store.lock().unwrap() = Some(Arc::clone(&store));
        let ctx = SyncContext { data_dir: dir.path().into(), ready_port: ready, shared: Arc::clone(&shared), wake: Arc::new(Notify::new()), transcribe: Arc::default(), remote: None };
        let client = reqwest::Client::new();

        assert!(run_once(&ctx, &client, port).await);

        let remaining: Vec<String> = store.conversations().unwrap().conversations.into_iter().map(|m| m.id).collect();
        assert_eq!(remaining, vec![fresh.to_string()]);
        assert_eq!(load_retention(dir.path()), Some(7));
        let seen = seen.lock().unwrap();
        assert!(seen[0].0.starts_with("GET /v1/audio/sync?device=win-test0001"), "{:?}", seen[0]);
        assert!(seen[1].0.starts_with("POST /v1/audio/sync/ack"), "{:?}", seen[1]);
        let ack: Value = serde_json::from_str(&seen[1].1).unwrap();
        assert_eq!(ack["device"], "win-test0001");
        assert_eq!(ack["deleted"], json!([B]));
        assert_eq!(ack["purged_at"], json!(purge_at));
    }

    #[tokio::test]
    async fn active_backend_purge_cannot_touch_the_outgoing_store_even_with_the_same_record_id() {
        use crate::device::binding::{write_hub_binding, HubBinding};
        let dir = tempfile::tempdir().unwrap();
        let key = crate::device::envelope::DeviceKeyPair::generate();
        let local = Arc::new(AudioStore::open(dir.path()).unwrap());
        conversation(&local, A, now() - 3600.0);
        write_hub_binding(dir.path(), &HubBinding::remote_committed(1, key.hub_id(), key.public_key_base64url())).unwrap();
        let remote = AudioStore::open(dir.path()).unwrap();
        conversation(&remote, A, now() - 3600.0);

        let (_, ready_port) = watch::channel(None);
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        *shared.store.lock().unwrap() = Some(local.clone());
        let ctx = SyncContext {
            data_dir: dir.path().into(), ready_port, shared, remote: None, wake: Arc::new(Notify::new()), transcribe: Arc::default(),
        };
        let purge = now();
        let active = ctx.store(&AudioStore::active_root(dir.path()).unwrap()).unwrap().unwrap();
        let reply = SyncReply { retention_days: 0, purge_before: Some((iso(purge), purge)), delete_conversations: vec![A.to_owned()] };
        assert!(cleanup_reply(&active, &Retention::keep(0), &reply, "win-example").unwrap().1);
        assert!(remote.conversations().unwrap().conversations.is_empty());
        assert_eq!(local.conversations().unwrap().conversations[0].id, A);
    }

    #[tokio::test]
    async fn a_backend_that_keeps_less_does_not_delete_what_this_computer_recorded_for_another_one() {
        let dir = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), [3; 32]).unwrap();
        let month = now() - 30.0 * 86_400.0;
        let untranscribed = "01J00000000000000000000003";
        for (id, device) in [(A, Some("win-aaaa2222")), (B, Some("win-bbbb3333")), (untranscribed, None)] {
            conversation(&store, id, month);
            let mut meta = store.conversations().unwrap().conversations.into_iter().find(|meta| meta.id == id).unwrap();
            meta.transcript_device = device.map(str::to_owned);
            store.write_metadata(&meta).unwrap();
        }
        let left = |store: &AudioStore| {
            let mut ids: Vec<_> = store.conversations().unwrap().conversations.into_iter().map(|meta| meta.id).collect();
            ids.sort();
            ids
        };
        // This computer's own backend keeps everything. Then it is connected to one that keeps seven days.
        Retention::learn(dir.path(), "win-aaaa2222", 0);
        let retention = Retention::learn(dir.path(), "win-bbbb3333", 7);
        store.cleanup(now(), &retention, None, &[]).unwrap();
        assert_eq!(left(&store), [A]);
        // Back home, and the setting changed there in the meantime.
        let retention = Retention::learn(dir.path(), "win-aaaa2222", 14);
        assert_eq!(Retention::load(dir.path()), Some(retention.clone()));
        store.cleanup(now(), &retention, None, &[]).unwrap();
        assert!(left(&store).is_empty());
        // A file of an earlier version knows only one period, which then holds for all recordings.
        std::fs::write(dir.path().join(STATE_FILE), r#"{"retention_days":9}"#).unwrap();
        assert_eq!(Retention::load(dir.path()), Some(Retention::keep(9)));
    }

    /// A backend on another device can be away for longer than the recordings are kept.
    #[tokio::test]
    async fn recordings_a_backend_elsewhere_has_not_got_yet_wait_for_it_unless_the_audio_is_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), [3; 32]).unwrap();
        let month = now() - 30.0 * 86_400.0;
        conversation(&store, A, month);
        conversation(&store, B, month);
        let mut saved = store.conversations().unwrap().conversations.into_iter().find(|meta| meta.id == B).unwrap();
        saved.transition(AudioStatus::Done, month + 60.0, None).unwrap();
        store.write_metadata(&saved).unwrap();
        let left = |store: &AudioStore| store.conversations().unwrap().conversations.into_iter().map(|meta| meta.id).collect::<Vec<_>>();

        let away = Retention::learn(dir.path(), "win-aaaa2222", 7).keeping_pending(true);
        store.cleanup(now(), &away, None, &[]).unwrap();
        assert_eq!(left(&store), [A], "what it has got expires as usual");
        store.cleanup(now(), &away, Some(now()), &[]).unwrap();
        assert!(left(&store).is_empty());

        // This computer's own backend is always there: nothing waits for it that long.
        conversation(&store, A, month);
        let home = Retention::load(dir.path()).unwrap();
        assert!(!home.keep_pending(), "which backend is in use is not remembered with the days");
        store.cleanup(now(), &home, None, &[]).unwrap();
        assert!(left(&store).is_empty());
    }

    /// What an earlier cut kept goes with its whole recording when the retention period ends.
    #[tokio::test]
    async fn a_fragment_that_is_gone_already_is_acknowledged_with_the_other_deletions() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("windows-device.json"), r#"{"device":"win-test0001"}"#).unwrap();
        std::fs::write(dir.path().join("token"), "secret-token").unwrap();
        let store = Arc::new(AudioStore::with_key(dir.path(), [3; 32]).unwrap());
        conversation(&store, A, now() - 60.0);
        conversation(&store, B, now() - 40.0);
        let (port, seen) = fake_hub(json!({
            "retention_days": 7, "delete_conversations": [format!("cut-{A}"), "../bad-ref", B],
        })).await;
        let (_tx, ready) = watch::channel(Some(port));
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        *shared.store.lock().unwrap() = Some(Arc::clone(&store));
        let ctx = SyncContext { data_dir: dir.path().into(), ready_port: ready, shared, wake: Arc::new(Notify::new()),
            transcribe: Arc::default(), remote: None };
        assert!(run_once(&ctx, &reqwest::Client::new(), port).await);
        let remaining = store.conversations().unwrap().conversations;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, A);
        let seen = seen.lock().unwrap();
        let (_, body) = seen.last().unwrap();
        assert_eq!(serde_json::from_str::<Value>(body).unwrap()["deleted"], json!([format!("cut-{A}"), B]));
    }

    /// The record of a conversation was deleted: the service queues it, the next round removes the local audio and
    /// acknowledges it, and while the transcription process is running (it reads closed conversations) the round
    /// waits instead.
    #[tokio::test]
    async fn a_deletion_waits_for_the_transcription_process_and_is_acknowledged_afterwards() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("windows-device.json"), r#"{"device":"win-test0001"}"#).unwrap();
        std::fs::write(dir.path().join("token"), "secret-token\n").unwrap();
        let store = Arc::new(AudioStore::with_key(dir.path(), [3; 32]).unwrap());
        conversation(&store, B, now() - 60.0);
        let reply = json!({ "retention_days": 7, "purge_before": null, "delete_conversations": [B], "voiceprint": null, "sample_requests": [] });
        let (port, seen) = fake_hub(reply).await;
        let (_tx, ready) = watch::channel(Some(port));
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        *shared.store.lock().unwrap() = Some(Arc::clone(&store));
        let transcribe = Arc::new(TranscribeState::default());
        let ctx = SyncContext { data_dir: dir.path().into(), ready_port: ready, shared, wake: Arc::new(Notify::new()), transcribe: Arc::clone(&transcribe), remote: None };
        let client = reqwest::Client::new();

        transcribe.running.store(true, Ordering::SeqCst);
        assert!(run_once(&ctx, &client, port).await);
        assert_eq!(store.conversations().unwrap().conversations.len(), 1, "still there while the worker reads");
        assert_eq!(seen.lock().unwrap().len(), 1, "no acknowledgement yet: only the sync call");

        transcribe.running.store(false, Ordering::SeqCst);
        assert!(run_once(&ctx, &client, port).await);
        assert!(store.conversations().unwrap().conversations.is_empty());
        let seen = seen.lock().unwrap();
        let ack: Value = serde_json::from_str(&seen.last().unwrap().1).unwrap();
        assert_eq!((ack["device"].as_str(), &ack["deleted"]), (Some("win-test0001"), &json!([B])));
    }

    #[tokio::test]
    async fn an_unreadable_purge_time_is_reported_instead_of_skipping_the_round_in_silence() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("windows-device.json"), r#"{"device":"win-test0001"}"#).unwrap();
        std::fs::write(dir.path().join("token"), "secret-token").unwrap();
        let store = AudioStore::with_key(dir.path(), [3; 32]).unwrap();
        conversation(&store, B, now() - 60.0);
        let (port, seen) = fake_hub(json!({ "retention_days": 7, "purge_before": "not a time", "delete_conversations": [] })).await;
        let (_tx, ready) = watch::channel(Some(port));
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        let ctx = SyncContext { data_dir: dir.path().into(), ready_port: ready, shared: Arc::clone(&shared), wake: Arc::new(Notify::new()), transcribe: Arc::default(), remote: None };
        assert!(!run_once(&ctx, &reqwest::Client::new(), port).await);
        assert!(shared.sync_cleanup_failed.load(std::sync::atomic::Ordering::Relaxed));
        assert_eq!(seen.lock().unwrap().len(), 1, "nothing is acknowledged");
        assert_eq!(store.conversations().unwrap().conversations.len(), 1);
    }

    #[tokio::test]
    async fn review_sync_defers_ack_until_the_audio_store_can_be_opened() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("windows-device.json"), r#"{"device":"win-test0001"}"#).unwrap();
        std::fs::write(dir.path().join("token"), "secret-token").unwrap();
        let store = AudioStore::with_key(dir.path(), [3; 32]).unwrap();
        conversation(&store, B, now() - 60.0);
        let meta = store.conversations().unwrap().conversations.remove(0);
        let path = store.directory(&meta).unwrap();
        let key_path = dir.path().join(super::super::store::KEY_FILE);
        std::fs::write(&key_path, b"invalid key").unwrap();
        let (port, seen) = fake_hub(json!({
            "retention_days": 7, "purge_before": iso(now()), "delete_conversations": [B],
        })).await;
        let (_tx, ready) = watch::channel(Some(port));
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        let ctx = SyncContext { data_dir: dir.path().into(), ready_port: ready, shared: Arc::clone(&shared), wake: Arc::new(Notify::new()), transcribe: Arc::default(), remote: None };
        let client = reqwest::Client::new();

        run_once(&ctx, &client, port).await;
        assert!(shared.sync_cleanup_failed.load(std::sync::atomic::Ordering::Relaxed));
        assert!(path.is_dir());
        assert_eq!(seen.lock().unwrap().len(), 1, "an inaccessible store cannot be acknowledged");

        std::fs::remove_file(key_path).unwrap();
        run_once(&ctx, &client, port).await;
        assert!(path.is_dir());
        assert_eq!(seen.lock().unwrap().len(), 2, "audio still exists without the key");

        *shared.store.lock().unwrap() = Some(Arc::new(store));
        assert!(run_once(&ctx, &client, port).await);
        assert!(!shared.sync_cleanup_failed.load(std::sync::atomic::Ordering::Relaxed));
        assert!(!path.exists());
        let assert_ack = || {
            let seen = seen.lock().unwrap();
            let (request, body) = seen.last().unwrap();
            assert!(request.starts_with("POST /v1/audio/sync/ack"));
            assert_eq!(serde_json::from_str::<Value>(body).unwrap()["deleted"], json!([B]));
        };
        assert_ack();

        *shared.store.lock().unwrap() = None;
        std::fs::remove_dir(dir.path().join("audio")).unwrap();
        assert!(run_once(&ctx, &client, port).await);
        assert_ack();
    }

    #[tokio::test]
    async fn without_identity_or_with_a_bad_reply_nothing_is_touched() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(AudioStore::with_key(dir.path(), [3; 32]).unwrap());
        conversation(&store, A, now() - 30.0 * 86_400.0);
        let (port, _seen) = fake_hub(json!({ "retention_days": 7, "delete_conversations": ["../evil"] })).await;
        let (_tx, ready) = watch::channel(Some(port));
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        *shared.store.lock().unwrap() = Some(Arc::clone(&store));
        let ctx = SyncContext { data_dir: dir.path().into(), ready_port: ready, shared, wake: Arc::new(Notify::new()), transcribe: Arc::default(), remote: None };
        let client = reqwest::Client::new();
        assert!(!run_once(&ctx, &client, port).await, "no device id / token yet");
        std::fs::write(dir.path().join("windows-device.json"), r#"{"device":"win-test0001"}"#).unwrap();
        std::fs::write(dir.path().join("token"), "secret-token").unwrap();
        assert!(!run_once(&ctx, &client, port).await, "invalid reply is rejected");
        assert_eq!(store.conversations().unwrap().conversations.len(), 1);
    }

    #[tokio::test]
    async fn offline_cleanup_uses_the_last_known_retention() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(AudioStore::with_key(dir.path(), [3; 32]).unwrap());
        conversation(&store, A, now() - 30.0 * 86_400.0);
        conversation(&store, B, now() - 60.0);
        let (_tx, ready) = watch::channel(None);
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        *shared.store.lock().unwrap() = Some(Arc::clone(&store));
        let ctx = SyncContext { data_dir: dir.path().into(), ready_port: ready, shared: Arc::clone(&shared), wake: Arc::new(Notify::new()), transcribe: Arc::default(), remote: None };
        assert!(local_cleanup(&ctx).await);
        assert_eq!(store.conversations().unwrap().conversations.len(), 2, "unknown retention deletes nothing");
        Retention::learn(dir.path(), "win-test0001", 7);
        assert!(local_cleanup(&ctx).await);
        let ids: Vec<String> = store.conversations().unwrap().conversations.into_iter().map(|m| m.id).collect();
        assert_eq!(ids, vec![B.to_string()]);
        Retention::learn(dir.path(), "win-test0001", 0); // keep forever
        assert!(local_cleanup(&ctx).await);
        assert_eq!(store.conversations().unwrap().conversations.len(), 1);
    }

    #[tokio::test]
    async fn cleanup_and_worker_are_mutually_exclusive_in_and_across_processes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("windows-device.json"), r#"{"device":"win-test0001"}"#).unwrap();
        std::fs::write(dir.path().join("token"), "secret-token\n").unwrap();
        let store = Arc::new(AudioStore::with_key(dir.path(), [3; 32]).unwrap());
        conversation(&store, B, now() - 60.0);
        let reply = json!({ "retention_days": 7, "purge_before": null, "delete_conversations": [B], "voiceprint": null, "sample_requests": [] });
        let (port, seen) = fake_hub(reply).await;
        let (_tx, ready) = watch::channel(Some(port));
        let shared = Shared::new(true, Arc::new(Default::default()), "auto".into());
        *shared.store.lock().unwrap() = Some(Arc::clone(&store));
        let transcribe = Arc::new(TranscribeState::default());
        let ctx = SyncContext { data_dir: dir.path().into(), ready_port: ready, shared, wake: Arc::new(Notify::new()), transcribe: Arc::clone(&transcribe), remote: None };
        let client = reqwest::Client::new();

        // 1) In-process: while cleanup holds the guard, the launcher's worker acquisition waits.
        let cleanup_guard = transcribe.try_acquire_cleanup(Some(dir.path())).expect("cleanup acquires guard");
        let t_clone = Arc::clone(&transcribe);
        let worker_task = tokio::spawn(async move { t_clone.acquire_worker().await });
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(!worker_task.is_finished(), "worker must wait while cleanup holds the guard");
        drop(cleanup_guard);
        let worker_guard = tokio::time::timeout(Duration::from_secs(1), worker_task).await.unwrap().unwrap();
        assert!(transcribe.is_running());
        assert!(transcribe.try_acquire_cleanup(Some(dir.path())).is_none(), "cleanup must not start while worker runs");
        drop(worker_guard);
        assert!(!transcribe.is_running());

        // 2) Cross-process: while an external worker holds WorkerLock, cleanup waits and does not ack.
        let external = crate::transcribe::launcher::WorkerLock::try_acquire(dir.path()).unwrap().expect("external lock");
        assert!(run_once(&ctx, &client, port).await);
        assert_eq!(store.conversations().unwrap().conversations.len(), 1, "not deleted while external worker holds lock");
        assert_eq!(seen.lock().unwrap().len(), 1, "no ack while external worker holds lock");
        assert!(!local_cleanup(&ctx).await, "local cleanup also yields to external worker lock");
        drop(external);

        // Once the external worker releases its lock, cleanup deletes and acknowledges.
        assert!(run_once(&ctx, &client, port).await);
        assert!(store.conversations().unwrap().conversations.is_empty());
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 3, "first sync + second sync + ack");
        assert!(seen[2].0.starts_with("POST /v1/audio/sync/ack"), "{:?}", seen[2]);
    }
}
