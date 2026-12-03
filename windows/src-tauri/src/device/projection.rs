//! Encrypted local projection cache and background sync (`docs/contracts.md` 6.9).
//!
//! Stores hub-pushed `day` (up to 90 days), `project`, `thread`, `project_context`, and `now`
//! entities in `<data_dir>/remote-<hub_id>/viewer-cache.enc` encrypted via DPAPI / AES-GCM.
//! On-demand original records (`records.get`) live strictly in a volatile memory LRU cache
//! and are cleared immediately on `record_gone`, window close, or backend switch.

use crate::config::{atomic_write, is_redirected};
use crate::device::binding::remote_dir;
use crate::device::session::{DeviceError, DeviceReply, DeviceSession, ProjectionPush};
use crate::outbox::{default_cipher, OutboxCipher};
use chrono::{Duration as ChronoDuration, Local};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::{fs, io};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex, Notify, RwLock};

const CACHE_FILE: &str = "viewer-cache.enc";
const DAY_RETENTION_DAYS: i64 = 90;
const RECORD_LRU_LIMIT: usize = 200;
const RECORD_LRU_TTL: Duration = Duration::from_secs(600);
const MAX_CACHE_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct CacheSnapshot {
    #[serde(skip)]
    generation: u64,
    #[serde(skip)]
    retired: bool,
    version: u32,
    epoch: u64,
    cursor: u64,
    days: BTreeMap<String, Value>,
    projects: HashMap<String, Value>,
    project_contexts: HashMap<String, Value>,
    threads: HashMap<String, Value>,
    now: Option<Value>,
}

struct MemoryRecord {
    value: Value,
    stored_at: Instant,
}

pub struct ProjectionCache {
    cache_path: PathBuf,
    cipher: Arc<dyn OutboxCipher>,
    state: RwLock<CacheSnapshot>,
    records_lru: Mutex<HashMap<String, MemoryRecord>>,
    synced_once: AtomicBool,
    sync_lock: Mutex<()>,
    wake: Notify,
}

impl ProjectionCache {
    pub fn open(data_dir: &Path, hub_id: &str) -> Self {
        let cache_path = remote_dir(data_dir, hub_id).join(CACHE_FILE);
        let cipher: Arc<dyn OutboxCipher> = Arc::from(default_cipher());
        let state = load_snapshot(&cache_path, cipher.as_ref()).unwrap_or_else(|| CacheSnapshot {
            version: 1,
            ..Default::default()
        });
        let has_data = state.epoch > 0 || state.cursor > 0 || !state.days.is_empty();
        Self {
            cache_path,
            cipher,
            state: RwLock::new(state),
            records_lru: Mutex::new(HashMap::new()),
            synced_once: AtomicBool::new(has_data),
            sync_lock: Mutex::new(()),
            wake: Notify::new(),
        }
    }

    pub fn wake_sync(&self) {
        self.wake.notify_one();
    }

    pub fn has_synced(&self) -> bool {
        self.synced_once.load(Ordering::Relaxed)
    }

    pub async fn clear_memory(&self) {
        self.records_lru.lock().await.clear();
    }

    pub async fn clear_all(&self) {
        let mut state = self.state.write().await;
        self.reset_locked(&mut state).await;
    }

    async fn reset_locked(&self, state: &mut CacheSnapshot) {
        state.reset();
        self.records_lru.lock().await.clear();
        self.synced_once.store(false, Ordering::Relaxed);
        let _ = fs::remove_file(&self.cache_path);
    }

    /// Discard in-flight writes from a runtime that no longer owns this cache file.
    pub async fn retire(&self) {
        self.state.write().await.retired = true;
    }

    pub async fn file_space(&self, reclaim: bool) -> io::Result<(u64, u64)> {
        let mut state = self.state.write().await;
        let (remaining, freed) = file_space(&self.cache_path, reclaim)?;
        if reclaim {
            state.reset();
            self.records_lru.lock().await.clear();
            self.synced_once.store(false, Ordering::Relaxed);
            drop(state);
            self.wake_sync();
        }
        Ok((remaining, freed))
    }

    pub fn inactive_file_space(data_dir: &Path, hub_id: &str, reclaim: bool) -> io::Result<(u64, u64)> {
        file_space(&remote_dir(data_dir, hub_id).join(CACHE_FILE), reclaim)
    }

    pub async fn generation(&self) -> u64 {
        self.state.read().await.generation
    }

    /// Reject responses started before a cache clear or route change, including private reads.
    pub async fn remember_record(&self, generation: u64, id: String, value: &Value) -> bool {
        let state = self.state.read().await;
        if state.retired || state.generation != generation { return false; }
        // Never cache private records across reads.
        if value.get("sensitivity").and_then(Value::as_str) == Some("private") {
            return true;
        }
        let mut lru = self.records_lru.lock().await;
        if lru.len() >= RECORD_LRU_LIMIT {
            let now = Instant::now();
            lru.retain(|_, v| now.duration_since(v.stored_at) < RECORD_LRU_TTL);
            if lru.len() >= RECORD_LRU_LIMIT {
                if let Some(oldest) = lru
                    .iter()
                    .min_by_key(|(_, v)| v.stored_at)
                    .map(|(k, _)| k.clone())
                {
                    lru.remove(&oldest);
                }
            }
        }
        lru.insert(
            id,
            MemoryRecord {
                value: value.clone(),
                stored_at: Instant::now(),
            },
        );
        true
    }

    pub async fn get_cached_record(&self, id: &str) -> Option<Value> {
        let mut lru = self.records_lru.lock().await;
        if let Some(entry) = lru.get(id) {
            if entry.stored_at.elapsed() < RECORD_LRU_TTL {
                return Some(entry.value.clone());
            }
            lru.remove(id);
        }
        None
    }

    pub async fn get_day(&self, date: &str) -> Option<Value> {
        self.state.read().await.days.get(date).cloned()
    }

    pub async fn cached_active_days(&self, month: &str) -> Vec<String> {
        let prefix = format!("{month}-");
        self.state
            .read()
            .await
            .days
            .range(prefix.clone()..)
            .take_while(|(date, _)| date.starts_with(&prefix))
            .filter(|(_, day)| {
                day["detail"]["summary"].as_str().is_some_and(|text| !text.trim().is_empty())
                    || day["detail"]["items"].as_array().is_some_and(|items| !items.is_empty())
                    || day["drafts"].as_array().is_some_and(|items| !items.is_empty())
            })
            .map(|(date, _)| date.clone())
            .collect()
    }

    pub async fn list_projects(&self) -> Value {
        let state = self.state.read().await;
        let mut projects: Vec<Value> = state.projects.values().cloned().collect();
        projects.sort_by(|a, b| {
            let am = a.get("last_ms").and_then(Value::as_i64).unwrap_or(0);
            let bm = b.get("last_ms").and_then(Value::as_i64).unwrap_or(0);
            bm.cmp(&am).then_with(|| {
                let ai = a.get("id").and_then(Value::as_str).unwrap_or("");
                let bi = b.get("id").and_then(Value::as_str).unwrap_or("");
                ai.cmp(bi)
            })
        });
        json!({ "projects": projects })
    }

    pub async fn get_project(&self, id: &str) -> Option<Value> {
        self.state.read().await.projects.get(id).cloned()
    }

    pub async fn get_project_context(&self, id: &str) -> Value {
        let state = self.state.read().await;
        if let Some(ctx) = state.project_contexts.get(id) {
            if let Some(threads) = ctx.get("threads") {
                return json!({ "threads": threads });
            }
        }
        json!({ "threads": [] })
    }

    pub async fn get_thread(&self, id: &str) -> Option<Value> {
        self.state.read().await.threads.get(id).cloned()
    }

    pub async fn get_now(&self) -> Value {
        let now = self.state.read().await.now.clone();
        json!({ "now": now })
    }

    /// Apply a relay push notification (`projection.delta` / `invalidate` / `hint` / `reset`).
    pub async fn handle_push(&self, push: ProjectionPush) {
        let mut state = self.state.write().await;
        if state.retired {
            return;
        }
        match push {
            ProjectionPush::Reset(_) => {
                self.reset_locked(&mut state).await;
                self.wake_sync();
            }
            ProjectionPush::Invalidate(payload) => {
                if let Some(items) = payload.get("items").and_then(Value::as_array) {
                    let mut lru = self.records_lru.lock().await;
                    let already_pulled = payload["epoch"].as_u64() == Some(state.epoch)
                        && payload["to_seq"].as_u64().is_some_and(|seq| seq <= state.cursor);
                    for item in items {
                        let kind = item.get("kind").and_then(Value::as_str).unwrap_or("");
                        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
                        if !already_pulled || kind == "record_gone" {
                            remove_entity(&mut state, &mut lru, kind, id);
                        }
                    }
                    if !already_pulled {
                        state.generation = state.generation.wrapping_add(1);
                        if state.epoch != 0 {
                            let _ = save_snapshot(&self.cache_path, self.cipher.as_ref(), &state);
                        }
                    }
                }
                self.wake_sync();
            }
            ProjectionPush::Delta(payload) => {
                let epoch = payload.get("epoch").and_then(Value::as_u64).unwrap_or(0);
                let to_seq = payload.get("to_seq").and_then(Value::as_u64).unwrap_or(0);
                let from_seq = payload.get("from_seq").and_then(Value::as_u64).unwrap_or(0);
                let more = payload.get("more").and_then(Value::as_bool).unwrap_or(false);
                let need_pull = if state.epoch == 0 || state.epoch != epoch {
                    // Unsolicited updates cannot establish the baseline after a clear.
                    true
                } else if to_seq <= state.cursor {
                    false
                } else if from_seq > state.cursor + 1 {
                    true
                } else {
                    if let Some(changes) = payload.get("changes").and_then(Value::as_array) {
                        let fresh = changes.partition_point(|change| {
                            change["seq"].as_u64().is_some_and(|seq| seq <= state.cursor)
                        });
                        let mut lru = self.records_lru.lock().await;
                        apply_changes_locked(&mut state, &mut lru, &changes[fresh..]);
                        state.cursor = to_seq;
                        prune_days(&mut state);
                        let _ = save_snapshot(&self.cache_path, self.cipher.as_ref(), &state);
                        self.synced_once.store(true, Ordering::Relaxed);
                    }
                    more
                };
                if need_pull {
                    self.wake_sync();
                }
            }
            ProjectionPush::Hint(_) => {
                self.wake_sync();
            }
        }
    }

    /// Pull incremental projection updates from the remote Hub and acknowledge them after persisting.
    pub async fn sync_once(&self, session: &DeviceSession) -> Result<(), DeviceError> {
        if session.is_frozen().await {
            return Err(DeviceError::Revoked);
        }
        self.sync_with(|op, body, timeout| session.send(op, body, timeout)).await
    }

    async fn sync_with<F>(
        &self,
        send: impl Fn(&'static str, Value, Duration) -> F,
    ) -> Result<(), DeviceError>
    where
        F: std::future::Future<Output = Result<DeviceReply, DeviceError>>,
    {
        let _guard = self.sync_lock.lock().await;
        let mut generation = self.state.read().await.generation;
        for _page in 0..40 {
            let (cursor, epoch) = {
                let s = self.state.read().await;
                if s.retired || s.generation != generation {
                    return Ok(());
                }
                (s.cursor, s.epoch)
            };
            let mut body = json!({
                "cursor": cursor,
                "limit": 50,
            });
            if cursor > 0 && epoch > 0 {
                body["epoch"] = json!(epoch);
            } else {
                body["window_days"] = json!(DAY_RETENTION_DAYS);
            }

            let reply = send("projection.pull", body, Duration::from_secs(25)).await?;
            let mut state = self.state.write().await;
            if state.retired || state.generation != generation {
                return Ok(());
            }
            if (state.cursor, state.epoch) != (cursor, epoch) {
                self.wake_sync();
                return Ok(());
            }
            if reply.status == 403 {
                // Demoted to `collect`: clear cached summaries.
                self.reset_locked(&mut state).await;
                return Err(DeviceError::PermissionDenied);
            }
            if reply.status != 200 {
                return Err(DeviceError::Protocol);
            }

            let reset = reply
                .body
                .get("reset")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let resp_epoch = reply
                .body
                .get("epoch")
                .and_then(Value::as_u64)
                .unwrap_or(epoch);
            let resp_cursor = reply
                .body
                .get("cursor")
                .and_then(Value::as_u64)
                .unwrap_or(cursor);
            let more = reply
                .body
                .get("more")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            if reset {
                self.reset_locked(&mut state).await;
                generation = state.generation;
                if reply.body.get("kind").and_then(Value::as_str) == Some("projection.reset") {
                    // Former viewer demoted to collect: withdrawal control message requires no ack.
                    return Ok(());
                }
                if more {
                    continue;
                }
                return Ok(());
            }

            let changes = reply
                .body
                .get("changes")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();

            let advanced = {
                let mut lru = self.records_lru.lock().await;
                apply_changes_locked(&mut state, &mut lru, &changes);
                generation = state.generation;
                let changed = resp_epoch != state.epoch
                    || resp_cursor != state.cursor
                    || !changes.is_empty();
                state.epoch = resp_epoch;
                state.cursor = resp_cursor;
                prune_days(&mut state);
                if resp_cursor > 0 || !changes.is_empty() {
                    let _ = save_snapshot(&self.cache_path, self.cipher.as_ref(), &state);
                }
                self.synced_once.store(true, Ordering::Relaxed);
                changed
            };
            drop(state);

            if advanced && resp_epoch > 0 {
                let _ = send(
                    "projection.ack",
                    json!({ "epoch": resp_epoch, "cursor": resp_cursor }),
                    Duration::from_secs(15),
                )
                .await;
            }

            if !more {
                break;
            }
        }
        Ok(())
    }

    /// Background sync loop (foreground 30s, background 5m, plus immediate wake on push/mutation).
    pub async fn run_sync_loop(
        self: Arc<Self>,
        session: Arc<DeviceSession>,
        foreground: Arc<AtomicBool>,
        mut shutdown: watch::Receiver<bool>,
    ) {
        loop {
            if *shutdown.borrow() {
                return;
            }
            if !session.is_frozen().await {
                let _ = self.sync_once(&session).await;
            }
            let interval = if foreground.load(Ordering::Relaxed) {
                Duration::from_secs(30)
            } else {
                Duration::from_secs(300)
            };
            tokio::select! {
                _ = tokio::time::sleep(interval) => {}
                _ = self.wake.notified() => {}
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        return;
                    }
                }
            }
        }
    }
}

impl CacheSnapshot {
    fn reset(&mut self) {
        *self = Self {
            version: 1,
            generation: self.generation.wrapping_add(1),
            retired: self.retired,
            ..Default::default()
        };
    }
}

fn file_space(path: &Path, reclaim: bool) -> io::Result<(u64, u64)> {
    let parent = path.parent().expect("projection cache is in a remote directory");
    match fs::symlink_metadata(parent) {
        Ok(info) if info.is_dir() && !is_redirected(&info) => {}
        Ok(_) => return Err(io::Error::other("invalid cache directory")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok((0, 0)),
        Err(error) => return Err(error),
    }
    let size = match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() && !is_redirected(&info) => info.len(),
        Ok(_) => return Err(io::Error::other("invalid cache file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok((0, 0)),
        Err(error) => return Err(error),
    };
    if !reclaim {
        return Ok((size, 0));
    }
    match fs::remove_file(path) {
        Ok(()) => Ok((0, size)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok((0, 0)),
        Err(error) => Err(error),
    }
}

fn apply_changes_locked(
    state: &mut CacheSnapshot,
    lru: &mut HashMap<String, MemoryRecord>,
    changes: &[Value],
) {
    if changes.iter().any(|change| change["kind"].as_str() == Some("record_gone")) {
        state.generation = state.generation.wrapping_add(1);
    }
    for change in changes {
        let op = change.get("op").and_then(Value::as_str).unwrap_or("");
        let kind = change.get("kind").and_then(Value::as_str).unwrap_or("");
        let id = change.get("id").and_then(Value::as_str).unwrap_or("");
        if op == "delete" || kind == "record_gone" {
            remove_entity(state, lru, kind, id);
            continue;
        }
        if op == "upsert" {
            let Some(data) = change.get("data").cloned() else {
                continue;
            };
            match kind {
                "day" => {
                    state.days.insert(id.to_string(), data);
                }
                "project" => {
                    state.projects.insert(id.to_string(), data);
                }
                "project_context" => {
                    state.project_contexts.insert(id.to_string(), data);
                }
                "thread" => {
                    state.threads.insert(id.to_string(), data);
                }
                "now" => {
                    state.now = Some(data);
                }
                _ => {}
            }
        }
    }
}

fn remove_entity(
    state: &mut CacheSnapshot,
    lru: &mut HashMap<String, MemoryRecord>,
    kind: &str,
    id: &str,
) {
    match kind {
        "day" => {
            state.days.remove(id);
        }
        "project" => {
            state.projects.remove(id);
        }
        "project_context" => {
            state.project_contexts.remove(id);
        }
        "thread" => {
            state.threads.remove(id);
        }
        "now" => {
            state.now = None;
        }
        "record_gone" => {
            lru.remove(id);
        }
        _ => {}
    }
}

fn prune_days(state: &mut CacheSnapshot) {
    let cutoff = (Local::now().date_naive() - ChronoDuration::days(DAY_RETENTION_DAYS))
        .format("%Y-%m-%d")
        .to_string();
    state.days.retain(|date, _| date.as_str() >= cutoff.as_str());
}

fn load_snapshot(path: &Path, cipher: &dyn OutboxCipher) -> Option<CacheSnapshot> {
    let encrypted = fs::read(path).ok()?;
    let plain = cipher.decrypt(&encrypted).ok()?;
    serde_json::from_slice(&plain).ok()
}

fn save_snapshot(path: &Path, cipher: &dyn OutboxCipher, state: &CacheSnapshot) -> Result<(), ()> {
    let mut snapshot = state.clone();
    let mut plain = serde_json::to_vec(&snapshot).map_err(|_| ())?;
    // Enforce 128 MiB cap by pruning oldest days beyond 30 days.
    if plain.len() > MAX_CACHE_BYTES {
        let cutoff = (Local::now().date_naive() - ChronoDuration::days(30))
            .format("%Y-%m-%d")
            .to_string();
        snapshot.days.retain(|date, _| date.as_str() >= cutoff.as_str());
        plain = serde_json::to_vec(&snapshot).map_err(|_| ())?;
    }
    let encrypted = cipher.encrypt(&plain).map_err(|_| ())?;
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    atomic_write(path, &encrypted).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn reply(body: Value) -> Result<DeviceReply, DeviceError> {
        Ok(DeviceReply { status: 200, body, via_relay: false })
    }

    #[tokio::test]
    async fn projection_cache_applies_upserts_deletes_and_persists_encrypted() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "hub123");
        cache.sync_with(|_, _, _| async { reply(json!({ "epoch": 1, "cursor": 0 })) }).await.unwrap();
        let day_key = Local::now().format("%Y-%m-%d").to_string();
        let day_start = format!("{day_key}T00:00:00+09:00");
        cache
            .handle_push(ProjectionPush::Delta(json!({
                "kind": "projection.delta",
                "epoch": 1,
                "from_seq": 1,
                "to_seq": 2,
                "more": false,
                "changes": [
                    { "seq": 1, "op": "upsert", "kind": "day", "id": day_key, "data": { "date": day_key, "day_start": day_start, "detail": { "summary": "测试日" } } },
                    { "seq": 2, "op": "upsert", "kind": "project", "id": "p1", "data": { "id": "p1", "name": "示例项目", "last_ms": 100 } }
                ]
            })))
            .await;

        assert!(cache.get_day(&day_key).await.is_some());
        assert_eq!(cache.get_project("p1").await.unwrap()["name"], "示例项目");

        // Reload from encrypted file on disk.
        let reloaded = ProjectionCache::open(dir.path(), "hub123");
        assert_eq!(reloaded.get_day(&day_key).await.unwrap()["day_start"], day_start);
        assert_eq!(reloaded.cached_active_days(&day_key[..7]).await, vec![day_key.clone()]);
        assert_eq!(reloaded.get_project("p1").await.unwrap()["name"], "示例项目");

        // Invalidate removes immediately.
        reloaded.remember_record(reloaded.generation().await, "rec1".into(), &json!({ "id": "rec1", "body": "hello" })).await;
        assert!(reloaded.get_cached_record("rec1").await.is_some());
        reloaded
            .handle_push(ProjectionPush::Invalidate(json!({
                "kind": "projection.invalidate",
                "epoch": 1,
                "to_seq": 3,
                "items": [{ "kind": "day", "id": day_key }, { "kind": "record_gone", "id": "rec1" }]
            })))
            .await;
        assert!(reloaded.get_day(&day_key).await.is_none());
        assert!(reloaded.get_cached_record("rec1").await.is_none());

        let before_pull = reloaded.generation().await;
        reloaded.sync_with(|op, _, _| async move {
            if op == "projection.pull" {
                reply(json!({ "epoch": 1, "cursor": 4, "changes": [
                    { "seq": 4, "op": "delete", "kind": "record_gone", "id": "rec1" }
                ] }))
            } else {
                reply(json!({ "ok": true }))
            }
        }).await.unwrap();
        assert!(reloaded.generation().await > before_pull);
        assert!(!reloaded.remember_record(before_pull, "rec1".into(), &json!({ "id": "rec1" })).await);
    }

    #[tokio::test]
    async fn local_space_clear_discards_inflight_projection_and_restarts_from_zero() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "hub123");
        let day = Local::now().format("%Y-%m-%d").to_string();
        let current = json!([
            { "seq": 1, "kind": "project", "id": "p1", "op": "upsert", "data": { "id": "p1", "name": "Fictional archive" } },
            { "seq": 2, "kind": "day", "id": day, "op": "upsert", "data": { "date": day, "detail": { "summary": "Fictional day" } } }
        ]);
        cache.sync_with(|op, _, _| {
            let changes = current.clone();
            async move {
                if op == "projection.pull" { reply(json!({ "epoch": 1, "cursor": 2, "changes": changes })) }
                else { reply(json!({ "ok": true })) }
            }
        }).await.unwrap();
        let previous = cache.generation().await;
        let record = json!({ "id": "rec1", "body": "synthetic transcript" });
        assert!(cache.remember_record(previous, "rec1".into(), &record).await);
        let (before, _) = cache.file_space(false).await.unwrap();
        assert_eq!(cache.get_cached_record("rec1").await.as_ref(), Some(&record));
        assert!(before > 0);
        assert!(cache.get_day(&day).await.is_some());
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let bytes = fs::read(&cache.cache_path).unwrap();
            assert!(serde_json::from_slice::<CacheSnapshot>(&bytes).is_err());
            let held = fs::OpenOptions::new().read(true).share_mode(1).open(&cache.cache_path).unwrap();
            assert!(cache.file_space(true).await.is_err());
            assert_eq!(cache.file_space(false).await.unwrap(), (before, 0));
            assert!(cache.get_day(&day).await.is_some());
            drop(held);
        }
        let sidecar = cache.cache_path.with_file_name("import-state.json");
        fs::write(&sidecar, b"pending import").unwrap();
        let other = ProjectionCache::open(dir.path(), "other-hub");
        save_snapshot(&other.cache_path, other.cipher.as_ref(), &cache.state.read().await.clone()).unwrap();

        let pull_started = Notify::new();
        let pull_released = Notify::new();
        let stale = json!({ "epoch": 1, "cursor": 3,
            "changes": [{ "seq": 3, "kind": "project", "id": "stale", "op": "upsert", "data": { "name": "Stale" } }] });
        let sync = cache.sync_with(|op, body, _| {
            let released = &pull_released;
            let started = &pull_started;
            let stale = stale.clone();
            async move {
                assert_eq!(op, "projection.pull", "the stale response must not be acknowledged");
                assert_eq!(body["cursor"], 2);
                started.notify_one();
                released.notified().await;
                reply(stale)
            }
        });
        let clear = async {
            pull_started.notified().await;
            assert_eq!(cache.file_space(true).await.unwrap(), (0, before));
            assert!(cache.get_cached_record("rec1").await.is_none());
            assert!(!cache.remember_record(previous, "rec1".into(), &record).await);
            assert!(cache.get_cached_record("rec1").await.is_none());
            tokio::time::timeout(Duration::from_secs(1), cache.wake.notified()).await.expect("clearing wakes the sync loop");
            pull_released.notify_one();
        };
        let (synced, ()) = tokio::join!(sync, clear);
        synced.unwrap();
        cache.handle_push(ProjectionPush::Delta(json!({
            "epoch": 1, "from_seq": 1, "to_seq": 2, "changes": current,
        }))).await;
        assert_eq!(cache.file_space(false).await.unwrap(), (0, 0));
        assert!(cache.get_project("p1").await.is_none());
        assert!(cache.get_project("stale").await.is_none());
        assert!(cache.get_day(&day).await.is_none());

        let restarted = ProjectionCache::open(dir.path(), "hub123");
        let offline = restarted.sync_with(|_, _, _| async { Err(DeviceError::Offline) }).await;
        assert_eq!(offline, Err(DeviceError::Offline));
        assert_eq!(restarted.file_space(false).await.unwrap(), (0, 0));
        assert!(!restarted.has_synced());
        restarted.sync_with(|op, body, _| {
            let changes = current.clone();
            async move {
                if op == "projection.pull" {
                    assert_eq!(body["cursor"], 0);
                    assert_eq!(body["window_days"], DAY_RETENTION_DAYS);
                    reply(json!({ "epoch": 1, "cursor": 2, "changes": changes }))
                } else {
                    assert_eq!(body["cursor"], 2);
                    reply(json!({ "ok": true }))
                }
            }
        }).await.unwrap();
        restarted.handle_push(ProjectionPush::Invalidate(json!({
            "epoch": 1, "to_seq": 2, "items": [{ "kind": "day", "id": day }],
        }))).await;
        assert!(restarted.get_project("p1").await.is_some());
        assert!(restarted.get_day(&day).await.is_some());
        let (rebuilt, _) = restarted.file_space(false).await.unwrap();
        assert!(rebuilt > 0);
        assert_eq!(fs::read(sidecar).unwrap(), b"pending import");
        assert!(other.file_space(false).await.unwrap().0 > 0);
        println!("viewer cache: before={before} B, cleared=0 B, offline restart=0 B, online pull cursor=0, rebuilt={rebuilt} B; other hub cache and import state preserved");
    }
}
