//! Retention and deletion, driven by the background service (`docs/contracts.md` 5.4):
//! every 5 minutes (and at start) `GET /v1/audio/sync?device=<id>` returns the retention days, a pending
//! "purge everything before" instant and conversations to delete; after acting, `POST /v1/audio/sync/ack`
//! tells the service so it stops sending them. Talks only to the local service on the port the supervisor verified.

use super::logic::{self, valid_id};
use super::recorder::Shared;
use super::store::AudioStore;
use crate::transcribe::launcher::TranscribeState;
use crate::config::{atomic_write, read_device_id, read_token};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{watch, Notify};

pub const INTERVAL: Duration = Duration::from_secs(300);
const LOCAL_CLEANUP_INTERVAL: f64 = 600.0;
const STATE_FILE: &str = "collector-audio-state.json";

#[derive(Debug, Clone, PartialEq)]
pub struct SyncReply {
    pub retention_days: u32,
    /// The text as sent (echoed back in the ack) and its parsed instant.
    pub purge_before: Option<(String, f64)>,
    pub delete_conversations: Vec<String>,
}

/// Validates the reply like the Mac collector does; anything unexpected is rejected as a whole.
pub fn parse_reply(value: &Value) -> Option<SyncReply> {
    let days = value.get("retention_days")?.as_u64().filter(|d| *d <= 365)? as u32;
    let purge_before = match value.get("purge_before") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some((text.clone(), logic::parse_time(text)?)),
        Some(_) => return None,
    };
    let delete_conversations: Vec<String> = value
        .get("delete_conversations")?
        .as_array()?
        .iter()
        .map(|v| v.as_str().map(str::to_string))
        .collect::<Option<_>>()?;
    delete_conversations.iter().all(|id| valid_id(id)).then_some(SyncReply { retention_days: days, purge_before, delete_conversations })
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

pub fn load_retention(data_dir: &Path) -> Option<u32> {
    let text = std::fs::read_to_string(data_dir.join(STATE_FILE)).ok()?;
    let days = serde_json::from_str::<Value>(&text).ok()?.get("retention_days")?.as_u64()?;
    (days <= 365).then_some(days as u32)
}

fn save_retention(data_dir: &Path, days: u32) {
    let _ = atomic_write(&data_dir.join(STATE_FILE), json!({ "retention_days": days }).to_string().as_bytes());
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
    /// The audio store, opened only if audio was ever recorded (never creates a key just to clean up).
    fn store(&self) -> Option<Arc<AudioStore>> {
        if let Some(store) = self.shared.store.lock().unwrap().clone() {
            return Some(store);
        }
        if !self.data_dir.join("audio").is_dir() || !self.data_dir.join(super::store::KEY_FILE).is_file() {
            return None;
        }
        let store = Arc::new(AudioStore::open(&self.data_dir).ok()?);
        *self.shared.store.lock().unwrap() = Some(Arc::clone(&store));
        Some(store)
    }
}

pub async fn run(ctx: SyncContext, mut shutdown: watch::Receiver<bool>) {
    if let Some(days) = load_retention(&ctx.data_dir) {
        ctx.shared.retention_days.store(i64::from(days), Ordering::SeqCst);
    }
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
        tokio::select! {
            _ = tokio::time::sleep(INTERVAL) => {}
            _ = ctx.wake.notified() => {}
            changed = ready.changed() => { if changed.is_err() { return; } }
            changed = shutdown.changed() => { if changed.is_err() || *shutdown.borrow() { return; } }
        }
    }
}

async fn local_cleanup(ctx: &SyncContext) -> bool {
    let days = ctx.shared.retention_days.load(Ordering::SeqCst);
    let Some(store) = ctx.store() else { return false };
    let Some(_cleanup_guard) = ctx.transcribe.try_acquire_cleanup(Some(&ctx.data_dir)) else {
        return false;
    };
    if days <= 0 {
        return true; // unknown, or keep forever
    }
    tokio::task::spawn_blocking(move || store.cleanup(now(), days as u32, None, &[]).is_ok())
        .await
        .unwrap_or(false)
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
    let Some(reply) = parse_reply(&raw) else { return false };
    ctx.shared.retention_days.store(i64::from(reply.retention_days), Ordering::SeqCst);
    save_retention(&ctx.data_dir, reply.retention_days);
    ctx.transcribe.observe_sync(&raw);
    // The transcription process is reading closed conversations: hold the cleanup guard across the
    // disk cleanup so no worker can start meanwhile (and wait for the next round if one is running).
    let store = ctx.store();
    let lock_dir = store.as_ref().map(|_| ctx.data_dir.as_path());
    let Some(_cleanup_guard) = ctx.transcribe.try_acquire_cleanup(lock_dir) else {
        return true;
    };

    let deleted = match store {
        None if std::fs::symlink_metadata(ctx.data_dir.join("audio"))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => reply.delete_conversations.clone(),
        // A missing key or an unreadable store is not evidence that the audio is gone.
        None => return false,
        Some(store) => {
            let job = reply.clone();
            let result = tokio::task::spawn_blocking(move || {
                store.cleanup(now(), job.retention_days, job.purge_before.as_ref().map(|(_, t)| *t), &job.delete_conversations)
            })
            .await;
            let Ok(Ok(deleted)) = result else { return false };
            deleted
        }
    };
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
    let Some(reply) = parse_reply(&raw) else { return false };
    ctx.shared.retention_days.store(i64::from(reply.retention_days), Ordering::SeqCst);
    save_retention(&ctx.data_dir, reply.retention_days);
    ctx.transcribe.observe_sync(&raw);
    let store = ctx.store();
    let lock_dir = store.as_ref().map(|_| ctx.data_dir.as_path());
    let Some(_cleanup_guard) = ctx.transcribe.try_acquire_cleanup(lock_dir) else {
        return true;
    };
    let deleted = match store {
        None if std::fs::symlink_metadata(ctx.data_dir.join("audio"))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => reply.delete_conversations.clone(),
        None => return false,
        Some(store) => {
            let job = reply.clone();
            let result = tokio::task::spawn_blocking(move || {
                store.cleanup(now(), job.retention_days, job.purge_before.as_ref().map(|(_, t)| *t), &job.delete_conversations)
            })
            .await;
            let Ok(Ok(deleted)) = result else { return false };
            deleted
        }
    };
    if let Some(body) = ack_body(&device, &reply, &deleted) {
        let _ = session.send("audio.sync.ack", body, Duration::from_secs(20)).await;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::logic::{iso, AudioMetadata, AudioSegment, AudioStatus, Track};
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
        assert_eq!(shared.retention_days.load(Ordering::SeqCst), 7);
        assert_eq!(load_retention(dir.path()), Some(7));
        let seen = seen.lock().unwrap();
        assert!(seen[0].0.starts_with("GET /v1/audio/sync?device=win-test0001"), "{:?}", seen[0]);
        assert!(seen[1].0.starts_with("POST /v1/audio/sync/ack"), "{:?}", seen[1]);
        let ack: Value = serde_json::from_str(&seen[1].1).unwrap();
        assert_eq!(ack["device"], "win-test0001");
        assert_eq!(ack["deleted"], json!([B]));
        assert_eq!(ack["purged_at"], json!(purge_at));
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
        assert!(path.is_dir());
        assert_eq!(seen.lock().unwrap().len(), 1, "an inaccessible store cannot be acknowledged");

        std::fs::remove_file(key_path).unwrap();
        run_once(&ctx, &client, port).await;
        assert!(path.is_dir());
        assert_eq!(seen.lock().unwrap().len(), 2, "audio still exists without the key");

        *shared.store.lock().unwrap() = Some(Arc::new(store));
        assert!(run_once(&ctx, &client, port).await);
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
        shared.retention_days.store(7, Ordering::SeqCst);
        assert!(local_cleanup(&ctx).await);
        let ids: Vec<String> = store.conversations().unwrap().conversations.into_iter().map(|m| m.id).collect();
        assert_eq!(ids, vec![B.to_string()]);
        shared.retention_days.store(0, Ordering::SeqCst); // keep forever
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
