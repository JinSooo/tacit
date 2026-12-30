//! Encrypted local projection cache and background sync (`docs/contracts.md` 6.9).
//!
//! Stores hub-pushed `day` (up to 90 days), `project`, `thread`, `project_context`, and `now`
//! entities in `<data_dir>/remote-<hub_id>/viewer-cache.enc` encrypted via DPAPI / AES-GCM.
//! On-demand original records (`records.get`) live strictly in a volatile memory LRU cache
//! and are cleared immediately on `record_gone`, window close, or backend switch.

use super::sync_text::{Page as SyncPage, Receipt as SyncReceipt, SyncText};
use crate::config::{atomic_write, is_redirected};
use crate::device::binding::remote_dir;
use crate::device::session::{DeviceError, DeviceReply, DeviceSession, EventStream, ProjectionPush};
use crate::outbox::{default_cipher, OutboxCipher};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Duration as ChronoDuration, Local, Utc};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::{fs, io};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex, Notify, RwLock};
use tokio_tungstenite::tungstenite::Message;

const CACHE_FILE: &str = "viewer-cache.enc";
const DAY_RETENTION_DAYS: i64 = 90;
const ARCHIVED_THREAD_RETENTION_DAYS: i64 = 30;
const RECORD_LRU_LIMIT: usize = 200;
const RECORD_LRU_BYTES: usize = 50 * 1024 * 1024;
const RECORD_LRU_TTL: Duration = Duration::from_secs(600);
const MAX_CACHE_BYTES: usize = 128 * 1024 * 1024;
pub(crate) static PROJECTION_CHANGED: OnceLock<Arc<dyn Fn() + Send + Sync>> = OnceLock::new();

fn notify_projection_changed() {
    if let Some(notify) = PROJECTION_CHANGED.get() { notify(); }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct CacheSnapshot {
    #[serde(skip)]
    generation: u64,
    // A mailbox pull can outlive its waiter. Unrelated changes to temporary
    // phone copies must not send the same request again while the hub is off.
    #[serde(skip)]
    relay_pull_revision: u64,
    // Keep the withdrawal across subsequent upserts until every reader has seen it.
    #[serde(skip)]
    withdrawal: Option<Withdrawal>,
    #[serde(skip)]
    retired: bool,
    #[serde(skip)]
    pending_ack: Option<PendingAck>,
    #[serde(skip)]
    write_guard: Option<bool>,
    version: u32,
    epoch: u64,
    cursor: u64,
    days: BTreeMap<String, Value>,
    projects: HashMap<String, Value>,
    project_contexts: HashMap<String, Value>,
    threads: HashMap<String, Value>,
    now: Option<Value>,
    #[serde(default)]
    history: OfflineHistory,
    #[serde(default, skip_serializing_if = "sync_empty")]
    sync_text: SyncText,
    #[serde(skip)]
    sync_reset: u64,
}

fn sync_empty(sync: &SyncText) -> bool { !sync.has_state() }

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RevisionCheckpoint {
    version: String,
    since: u64,
    pending: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct OfflineHistory {
    owner: String,
    since: u64,
    next: Option<String>,
    rows: HashMap<String, HistoryRecord>,
    #[serde(default)]
    withdrawn: HashSet<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    revisions: HashMap<String, RevisionCheckpoint>,
    #[serde(skip)]
    pending_checkpoint: bool,
}

// History dominates the cache. Keep the same v1 JSON object on disk without
// retaining a JSON map and eleven separately allocated keys for every record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct HistoryRecord {
    id: Box<str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version_id: Option<Box<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<Box<str>>,
    source: Box<str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<Box<str>>,
    t_start: HistoryTime,
    // Older pages omitted t_end, while an event can have an explicit null.
    #[serde(default, deserialize_with = "present_end", skip_serializing_if = "Option::is_none")]
    t_end: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<Box<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<Box<str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_expired: Option<bool>,
    sensitivity: Box<str>,
}

fn present_end<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(transparent)]
struct HistoryTime {
    text: Box<str>,
    #[serde(skip)]
    millis: Option<i64>,
}

impl<'de> Deserialize<'de> for HistoryTime {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = Box::<str>::deserialize(deserializer)?;
        let millis = DateTime::parse_from_rfc3339(&text).ok().map(|t| t.timestamp_millis());
        Ok(Self { text, millis })
    }
}

// Lowercasing cannot introduce or remove these characters. Searching the
// original UTF-8 directly also avoids allocating one String per recording.
fn literal_character(c: char) -> bool {
    matches!(c, '0'..='9' | '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}')
}

fn ascii_probe(c: u8) -> bool {
    // A dotted capital I and the Kelvin sign can produce ASCII on lowercase.
    c.is_ascii_lowercase() && !matches!(c, b'i' | b'k')
}

fn offline_terms(query: &str) -> (Vec<&str>, Vec<&str>) {
    // A pasted table can repeat the same header hundreds of times. Test
    // each folded term only once per row and preserve first-occurrence order.
    let mut seen = HashSet::new();
    query.split_whitespace().filter(|word| seen.insert(*word))
        .partition(|word| word.chars().all(literal_character))
}

impl OfflineHistory {
    fn request(&self) -> Value {
        // The cursor is saved with its records. After a crash only the last
        // uncheckpointed additions can be replayed.
        let mut body = json!({ "since": self.since, "limit": 500 });
        if let Some(cursor) = &self.next { body["cursor"] = json!(cursor); }
        body
    }

    fn visible(row: &Value) -> Option<HistoryRecord> {
        if row["sensitivity"] != "normal" || row["redacted_private"] == true { return None; }
        let mut row = HistoryRecord::deserialize(row).ok()?;
        if row.source.ends_with(".screen") || row.source.ends_with(".browser") || row.body_expired == Some(true) {
            row.body = None;
            row.body_expired = Some(true);
        }
        Some(row)
    }

    fn apply(&mut self, page: &Value) -> Result<bool, DeviceError> {
        let through = page["through"].as_u64().filter(|&v| v >= self.since).ok_or(DeviceError::Protocol)?;
        let rows = page["records"].as_array().ok_or(DeviceError::Protocol)?;
        self.next = page["next_cursor"].as_str().map(str::to_owned);
        let mut replaced = false;
        for row in rows.iter().filter_map(Self::visible) {
            if let Some(version) = row.version_id.as_deref().filter(|v| *v != row.id.as_ref()
                && (self.withdrawn.contains(row.id.as_ref()) || self.withdrawn.contains(*v))) {
                self.revisions.insert(row.id.to_string(), RevisionCheckpoint {
                    version: version.to_owned(), since: self.since, pending: None,
                });
            }
            replaced |= self.rows.insert(row.id.to_string(), row).is_some();
        }
        if self.next.is_none() { self.since = through; }
        Ok(replaced)
    }

    // Real withdrawals clear the checkpoint in withdraw_records. If the
    // authoritative feed reached this notice without withdrawing that ID,
    // replay only the affected history range on a direct authorized pull.
    fn recheck_revisions(&mut self, through: u64) -> bool {
        let mut replay = false;
        self.revisions.retain(|_, rev| {
            if !rev.pending.is_some_and(|seq| seq <= through) { return true; }
            self.since = self.since.min(rev.since);
            self.next = None;
            replay = true;
            false
        });
        replay
    }

    fn read<'a>(&self, op: &str, params: &Value, pending: Vec<Value>, synced: impl IntoIterator<Item = &'a Value>) -> Option<Value> {
        let instant = |v: &Value| DateTime::parse_from_rfc3339(v.as_str()?).ok().map(|t| t.timestamp_millis());
        let mut rows = HashMap::new();
        for row in pending.iter().filter_map(Self::visible) {
            if !self.withdrawn.contains(row.id.as_ref()) { rows.insert(row.id.to_string(), row); }
        }
        drop(pending);
        let synced: HashMap<_, _> = synced.into_iter().filter_map(|row| {
            let id = row["id"].as_str()?;
            (!self.withdrawn.contains(id) && !self.rows.contains_key(id) && !rows.contains_key(id))
                .then_some((id, row))
        }).collect();
        let get = |id: &str| match self.rows.get(id).or_else(|| rows.get(id)) {
            Some(row) => serde_json::to_value(row).ok(),
            None => synced.get(id).copied().cloned(),
        };
        if op == "records.get" { return get(params["id"].as_str()?); }
        let q = params["q"].as_str().unwrap_or("").to_lowercase();
        let (literal, folded) = offline_terms(&q);
        let probe = folded.iter().flat_map(|word| word.bytes()).find(|&b| ascii_probe(b));
        let (from, to) = (instant(&params["from"]), instant(&params["to"]));
        let sources_only = op == "records.sources";
        let mut sources = std::collections::BTreeSet::new();
        let mut matches = Vec::new();
        let after = match params["cursor"].as_str() {
            Some(token) => Some(token.strip_prefix("offline.")?),
            None => None,
        };
        let mut boundary = None;
        let local = self.rows.iter().chain(rows.iter().filter(|(id, _)| !self.rows.contains_key(*id)));
        let local = local.map(|(id, r)| (id.as_str(), r.t_start.millis, r.device.as_deref(), Some(r.source.as_ref()),
            r.title.as_deref(), r.body.as_deref()));
        let copies = synced.iter().map(|(&id, r)| (id, instant(&r["t_start"]), r["device"].as_str(), r["source"].as_str(),
            r["title"].as_str(), r["body"].as_str()));
        let filter = |key: &str| if params[key].is_null() { Some(None) } else { params[key].as_str().map(Some) };
        let device_filter = filter("device")?;
        let source_filter = filter("source")?;
        for (id, date, device, source, title, body) in local.chain(copies) {
            let Some(t) = date else { continue };
            if device_filter.is_some() && device_filter != device || source_filter.is_some() && source_filter != source
                || from.is_some_and(|start| t < start) || to.is_some_and(|end| t > end) { continue; }
            let (title, body) = (title.unwrap_or(""), body.unwrap_or(""));
            if !literal.iter().all(|&word| title.contains(word) || body.contains(word)) { continue; }
            if !folded.is_empty() {
                // A missing letter rejects a row cheaply. Candidates still use
                // the original Unicode lowercase match, including across fields.
                if let Some(b) = probe {
                    let absent = |s: &str| !s.as_bytes().contains(&b) && !s.as_bytes().contains(&b.to_ascii_uppercase());
                    if absent(title) && absent(body) { continue; }
                }
                let title = title.to_lowercase();
                let text = std::cell::OnceCell::new();
                if !folded.iter().all(|&term| title.contains(term) ||
                    text.get_or_init(|| body.to_lowercase()).contains(term)) {
                    continue;
                }
            }
            if sources_only {
                if let Some(source) = source { sources.insert(source); }
                continue;
            }
            if after == Some(id) { boundary = Some((t, id)); }
            matches.push((t, id));
        }
        if sources_only { return Some(json!({ "sources": sources })); }
        if after.is_some() {
            let last = boundary?;
            matches.retain(|&hit| hit < last);
        }
        // Keep the next page only. Identical timestamps are ordered by ID across pages.
        let limit = params["limit"].as_u64().unwrap_or(200).clamp(1, 500) as usize;
        let order = |a: &(i64, &str), b: &(i64, &str)| b.cmp(a);
        let more = matches.len() > limit;
        if more {
            matches.select_nth_unstable_by(limit, order);
            matches.truncate(limit);
        }
        matches.sort_unstable_by(order);
        let next = more.then(|| format!("offline.{}", matches[limit - 1].1));
        let records = matches.into_iter().map(|(_, id)| get(id)).collect::<Option<Vec<_>>>()?;
        let mut page = json!({ "next_cursor": next, "offline": true });
        page["records"] = Value::Array(records);
        Some(page)
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Withdrawal {
    generation: u64,
    reset: bool,
}

struct MemoryRecord {
    bytes: Vec<u8>,
    correction_ids: Vec<String>,
    complete_public_family: bool,
    last_used: Instant,
}

#[derive(Debug, Clone, Copy)]
enum PendingAck {
    NeedsSave,
    Saved,
}

pub struct ProjectionCache {
    cache_path: PathBuf,
    cipher: Arc<dyn OutboxCipher>,
    state: RwLock<CacheSnapshot>,
    records_lru: Mutex<HashMap<String, MemoryRecord>>,
    synced_once: AtomicBool,
    /// The file on disk is older than memory and may still hold something that was withdrawn.
    unsaved: AtomicBool,
    sync_lock: Mutex<()>,
    wake: Notify,
}

impl ProjectionCache {
    pub fn open(data_dir: &Path, hub_id: &str) -> Self {
        let cache_path = remote_dir(data_dir, hub_id).join(CACHE_FILE);
        let cipher: Arc<dyn OutboxCipher> = Arc::from(default_cipher());
        let mut state = load_snapshot(&cache_path, cipher.as_ref()).unwrap_or_else(|| CacheSnapshot {
            version: 1,
            ..Default::default()
        });
        prune(&mut state);
        if state.epoch > 0 {
            state.pending_ack = Some(PendingAck::Saved);
        }
        let has_data = state.epoch > 0 || state.cursor > 0 || !state.days.is_empty();
        Self {
            cache_path,
            cipher,
            state: RwLock::new(state),
            records_lru: Mutex::new(HashMap::new()),
            synced_once: AtomicBool::new(has_data),
            unsaved: AtomicBool::new(false),
            sync_lock: Mutex::new(()),
            wake: Notify::new(),
        }
    }

    pub(crate) async fn bind_history(&self, owner: &str) {
        let mut state = self.state.write().await;
        if state.history.owner != owner {
            if !state.history.owner.is_empty() { self.reset_locked(&mut state).await; }
            state.history.owner = owner.to_owned();
        }
    }

    pub(crate) async fn offline_read(&self, owner: &str, op: &str, params: &Value, pending: Vec<Value>) -> Option<Value> {
        let state = self.state.read().await;
        if state.retired || state.history.owner != owner { return None; }
        // Only Search sends this local flag. True can short-circuit a live
        // lookup; false asks the hub first. Both need copies once offline.
        let include_sync = params["sync_search"].is_boolean();
        state.history.read(op, params, pending,
            state.sync_text.rows(chrono::Utc::now().timestamp_millis()).filter(|_| include_sync))
    }

    pub(crate) async fn sync_search_matches(&self, owner: &str, params: &Value) -> bool {
        let state = self.state.read().await;
        if state.retired || state.history.owner != owner { return false; }
        let mut rows = state.sync_text.rows(chrono::Utc::now().timestamp_millis()).peekable();
        if rows.peek().is_none() { return false; }
        let mut params = params.clone();
        params["limit"] = json!(1);
        OfflineHistory::default().read("records.list", &params, Vec::new(),
            rows.filter(|row| row["id"].as_str().is_some_and(|id|
                !state.history.withdrawn.contains(id) && !state.history.rows.contains_key(id))))
            .is_some_and(|result| result["records"].as_array().is_some_and(|rows| !rows.is_empty()))
    }

    pub(crate) async fn has_sync_record(&self, id: &str) -> bool {
        let state = self.state.read().await;
        !state.retired && state.sync_text.rows(chrono::Utc::now().timestamp_millis())
            .any(|row| row["id"] == id || row["version_id"] == id)
    }

    pub(crate) async fn sync_record(&self, owner: &str, id: &str) -> Option<Value> {
        let state = self.state.read().await;
        if state.retired || state.history.owner != owner || state.history.withdrawn.contains(id) { return None; }
        if !state.sync_text.knows(id) { return None; }
        if let Some(row) = state.history.rows.get(id) { return serde_json::to_value(row).ok(); }
        let copy = state.sync_text.rows(chrono::Utc::now().timestamp_millis()).find(|row| row["id"] == id);
        copy.cloned()
    }

    pub(super) async fn configure_sync(&self, scope: Option<[u8; 32]>) {
        let mut state = self.state.write().await;
        if !state.retired && state.sync_text.configure(scope) {
            state.sync_reset = state.sync_reset.wrapping_add(1);
            self.sync_changed(&mut state, true);
            self.persist(&mut state);
        }
    }

    pub(super) async fn next_sync_expiry(&self) -> Option<i64> {
        self.state.read().await.sync_text.next_expiry()
    }

    pub(super) async fn sync_poll(&self, now: i64) -> (u64, Option<String>) {
        let mut state = self.state.write().await;
        if !state.retired && state.sync_text.prune(now) {
            self.sync_changed(&mut state, true);
            self.persist(&mut state);
        }
        (state.sync_reset, state.sync_text.generation(now))
    }

    pub(super) async fn invalidate_sync(&self, reset: u64) {
        let mut state = self.state.write().await;
        if !state.retired && state.sync_reset == reset && state.sync_text.clear() {
            self.sync_changed(&mut state, true);
            self.persist(&mut state);
        }
    }

    pub(super) async fn revoke_sync(&self, reset: u64) {
        let mut state = self.state.write().await;
        if !state.retired && state.sync_reset == reset {
            if state.sync_text.revoke() {
                self.sync_changed(&mut state, true);
                self.persist(&mut state);
            }
        }
    }

    pub(super) async fn accept_sync(&self, reset: u64, page: SyncPage, now: i64) -> Vec<SyncReceipt> {
        let mut state = self.state.write().await;
        if state.retired { return Vec::new(); }
        let lru = self.records_lru.lock().await;
        let state = &mut *state;
        let history = &state.history;
        let (receipts, withdrew, changed, dirty) = state.sync_text.apply(page, now, |id| {
            history.rows.contains_key(id) || history.withdrawn.contains(id) || lru.contains_key(id)
        }, state.sync_reset != reset);
        if withdrew || changed { self.sync_changed(state, withdrew); }
        if (dirty || !receipts.is_empty()) && !self.persist(state) { return Vec::new(); }
        receipts
    }

    fn sync_changed(&self, state: &mut CacheSnapshot, withdrew: bool) {
        state.generation = state.generation.wrapping_add(1);
        if withdrew { state.mark_withdrawal(false); }
        notify_projection_changed();
    }

    pub(crate) async fn accept_formal_records<'a>(&self, rows: impl IntoIterator<Item = &'a Value>) {
        let mut state = self.state.write().await;
        if state.retired { return; }
        let (changed, withdrew) = state.sync_text.observe_formal(rows);
        if withdrew { self.sync_changed(&mut state, true); }
        if changed { self.persist(&mut state); }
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

    pub(crate) fn belongs_to(&self, data_dir: &Path, hub_id: &str) -> bool {
        self.cache_path == remote_dir(data_dir, hub_id).join(CACHE_FILE)
    }

    pub(crate) async fn withdraw_for_cut(&self) -> io::Result<()> {
        let mut state = self.state.write().await;
        self.reset_locked(&mut state).await;
        if self.unsaved.load(Ordering::SeqCst) {
            return Err(io::Error::other("viewer cache withdrawal failed"));
        }
        self.wake_sync();
        Ok(())
    }

    async fn reset_locked(&self, state: &mut CacheSnapshot) {
        state.reset();
        self.records_lru.lock().await.clear();
        self.synced_once.store(false, Ordering::Relaxed);
        self.persist(state);
        notify_projection_changed();
    }

    /// Bring the file in step with memory. When the new snapshot cannot be written, the old one goes instead:
    /// a withdrawn summary must not come back after a restart without a connection. Acknowledging needs a saved file.
    fn persist(&self, state: &mut CacheSnapshot) -> bool {
        let has_data = state.epoch > 0 || state.cursor > 0 || state.sync_text.has_state();
        let saved = has_data && save_snapshot(&self.cache_path, self.cipher.as_ref(), state).is_ok();
        let done = saved || discard(&self.cache_path);
        state.history.pending_checkpoint = false;
        self.unsaved.store(!done, Ordering::SeqCst);
        if state.pending_ack.is_some() {
            state.pending_ack = Some(if saved { PendingAck::Saved } else { PendingAck::NeedsSave });
        }
        saved
    }

    /// Only new rows and their history cursor are pending here. Unlike a
    /// withdrawal, a failed append may safely replay from the old file. Keep
    /// that file: it also hides withdrawn records still in the upload queue.
    fn flush_history_additions(&self, state: &mut CacheSnapshot) {
        if !state.retired && state.history.pending_checkpoint
            && save_snapshot(&self.cache_path, self.cipher.as_ref(), state).is_ok()
        {
            state.history.pending_checkpoint = false;
        }
    }

    /// On normal shutdown the sync task can be cancelled while awaiting the
    /// next page. A binding change, in contrast, may already have a new owner.
    pub(super) async fn retire(&self, shutting_down: bool) {
        let mut state = self.state.write().await;
        if shutting_down { self.flush_history_additions(&mut state); }
        state.retired = true;
    }

    pub async fn file_space(&self, reclaim: bool) -> io::Result<(u64, u64)> {
        let mut state = self.state.write().await;
        let (remaining, freed) = file_space(&self.cache_path, reclaim)?;
        if !reclaim { return Ok((remaining, freed)); }
        state.reset();
        self.records_lru.lock().await.clear();
        self.synced_once.store(false, Ordering::Relaxed);
        let failed = state.sync_text.has_state() && !self.persist(&mut state);
        notify_projection_changed();
        drop(state);
        self.wake_sync();
        if failed { return Err(io::Error::other("viewer cache replay markers could not be saved")); }
        let retained = file_space(&self.cache_path, false)?.0;
        Ok((retained, freed.saturating_sub(retained)))
    }

    pub fn inactive_file_space(data_dir: &Path, hub_id: &str, reclaim: bool) -> io::Result<(u64, u64)> {
        file_space(&remote_dir(data_dir, hub_id).join(CACHE_FILE), reclaim)
    }

    pub async fn generation(&self) -> u64 {
        self.state.read().await.generation
    }

    pub(super) async fn relay_pull_revision(&self) -> u64 {
        self.state.read().await.relay_pull_revision
    }

    pub(super) async fn reader_revision(&self) -> (u64, Option<Withdrawal>) {
        let state = self.state.read().await;
        (state.generation, state.withdrawal)
    }

    /// Reject responses started before a cache clear or route change, including private reads.
    pub async fn remember_record(&self, generation: u64, id: String, value: &Value) -> bool {
        let state = self.state.read().await;
        if state.retired || state.generation != generation { return false; }
        let mut lru = self.records_lru.lock().await;
        lru.remove(&id);
        let corrections = value["corrections"].as_array().into_iter().flatten();
        // An otherwise public original may have a private correction.
        if value["sensitivity"] == "private" || corrections.clone()
            .any(|entry| entry["sensitivity"] == "private" || entry["redacted_private"] == true)
        {
            return true;
        }
        let Ok(bytes) = serde_json::to_vec(value) else { return true };
        if bytes.len() > RECORD_LRU_BYTES { return true; }

        let now = Instant::now();
        lru.retain(|_, entry| now.duration_since(entry.last_used) < RECORD_LRU_TTL);
        let mut total: usize = lru.values().map(|entry| entry.bytes.len()).sum();
        while lru.len() >= RECORD_LRU_LIMIT || total + bytes.len() > RECORD_LRU_BYTES {
            let oldest = lru.iter().min_by_key(|(_, entry)| entry.last_used).unwrap().0.clone();
            total -= lru.remove(&oldest).unwrap().bytes.len();
        }
        lru.insert(
            id,
            MemoryRecord {
                bytes,
                correction_ids: corrections.filter_map(|entry| entry["id"].as_str().map(str::to_owned)).collect(),
                complete_public_family: value["cacheable"] == true,
                last_used: now,
            },
        );
        true
    }

    pub async fn get_cached_record(&self, id: &str, include_private: bool) -> Option<Value> {
        let state = self.state.read().await;
        if state.retired { return None; }
        let mut lru = self.records_lru.lock().await;
        lru.retain(|_, entry| entry.last_used.elapsed() < RECORD_LRU_TTL);
        if let Some(entry) = lru.get_mut(id) {
            // Older replies can omit versions. Only a certified public family can satisfy an admin read.
            if !include_private || entry.complete_public_family {
                entry.last_used = Instant::now();
                return serde_json::from_slice(&entry.bytes).ok();
            }
        }
        None
    }

    pub async fn get_day(&self, date: &str) -> Option<Value> {
        self.state.read().await.days.get(date).cloned()
    }

    pub(crate) async fn cached_timeline(
        &self, field: &str, id: &str, before: Option<&str>, limit: usize,
    ) -> (String, Vec<Value>, bool) {
        let state = self.state.read().await;
        let cutoff = retention_cutoff(&state);
        let mut days = Vec::new();
        for (date, day) in state.days.range(cutoff.clone()..).rev() {
            if before.is_some_and(|before| date.as_str() >= before) { continue; }
            let Some(items) = day["detail"]["items"].as_array() else { continue };
            let mut items: Vec<_> = items.iter()
                .filter(|item| item["record_ids"].is_array() && item[field] == id).collect();
            if items.is_empty() { continue; }
            if days.len() == limit { return (cutoff, days, true); }
            let start = |item: &Value| item["t_start"].as_str()
                .and_then(|stamp| DateTime::parse_from_rfc3339(stamp).ok()).map_or(0, |date| date.timestamp_millis());
            items.sort_by(|a, b| start(b).cmp(&start(a)).then_with(|| a["id"].as_str().cmp(&b["id"].as_str())));
            days.push(json!({ "date": date, "items": items }));
        }
        (cutoff, days, false)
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

    /// The HTTP task list uses a descending (last_ms, id) cursor.
    pub(crate) async fn list_threads(&self, project: Option<&str>, status: Option<&str>, cursor: Option<&str>, limit: Option<&str>)
        -> Result<Value, &'static str>
    {
        let limit = limit.unwrap_or("50").parse::<usize>().ok().filter(|n| (1..=500).contains(n))
            .ok_or("limit 必须是 1–500 的整数")?;
        let cursor: Option<(i64, String)> = cursor.map(|cursor| {
            URL_SAFE_NO_PAD.decode(cursor).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).ok_or("cursor 无效")
        }).transpose()?;
        let state = self.state.read().await;
        let mut rows: Vec<_> = state.threads.iter().filter_map(|(id, value)| {
            let key = (value["last_ms"].as_i64().unwrap_or_default(), id.as_str());
            (project.is_none_or(|p| value["project_id"] == p)
                && status.is_none_or(|s| value["status"] == s)
                && cursor.as_ref().is_none_or(|(ms, id)| key < (*ms, id.as_str()))).then_some((key, value))
        }).collect();
        rows.sort_unstable_by(|(a, _), (b, _)| b.cmp(a));
        let more = rows.len() > limit;
        rows.truncate(limit);
        let next = rows.last().filter(|_| more)
            .map(|(key, _)| URL_SAFE_NO_PAD.encode(json!(key).to_string()));
        let threads: Vec<_> = rows.into_iter().map(|(_, row)| {
            let mut brief = row.clone();
            if let Some(fields) = brief.as_object_mut() {
                fields.remove("detail");
                fields.remove("facts");
            }
            brief
        }).collect();
        Ok(json!({ "threads": threads, "next_cursor": next }))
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
                    let through = payload["to_seq"].as_u64().filter(|&seq| seq > 0
                        && state.epoch > 0 && payload["epoch"].as_u64() == Some(state.epoch));
                    let already_pulled = through.is_some_and(|seq| seq <= state.cursor);
                    let mut gone = HashSet::new();
                    for item in items {
                        let kind = item.get("kind").and_then(Value::as_str).unwrap_or("");
                        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
                        if kind == "record_gone" {
                            gone.insert(id);
                        } else if !already_pulled {
                            remove_entity(&mut state, kind, id);
                        }
                    }
                    if !already_pulled || !gone.is_empty() {
                        state.invalidate_relay_pull();
                        state.bump_generation();
                        let changed = withdraw_records(&mut state, &mut lru, gone, through);
                        if !already_pulled || changed || self.unsaved.load(Ordering::SeqCst) {
                            self.persist(&mut state);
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
                        prune(&mut state);
                        state.pending_ack = Some(PendingAck::NeedsSave);
                        self.persist(&mut state);
                        self.synced_once.store(true, Ordering::Relaxed);
                        self.wake_sync();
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
            self.clear_if_owned().await;
            return Err(DeviceError::Revoked);
        }
        if !session.is_direct().await && session.relay_retry_after().await > 0 {
            return Err(DeviceError::RelayRateLimited);
        }
        self.sync_with(|op, body, timeout| session.send(op, body, timeout)).await
    }

    async fn clear_if_owned(&self) {
        let mut state = self.state.write().await;
        if state.retired { return; }
        if self.has_synced() || state.epoch > 0 || !self.records_lru.lock().await.is_empty() {
            self.reset_locked(&mut state).await;
        } else {
            // Even a cold cache can have a reply from before access was denied.
            state.invalidate_relay_pull();
        }
    }

    pub(crate) async fn write_guard(&self) -> Option<bool> {
        let state = self.state.read().await;
        if state.retired { None } else { state.write_guard }
    }

    async fn flush_ack<F>(&self, send: &impl Fn(&'static str, Value, Duration) -> F) -> Result<(), DeviceError>
    where
        F: std::future::Future<Output = Result<DeviceReply, DeviceError>>,
    {
        let (epoch, cursor) = {
            let mut state = self.state.write().await;
            if state.retired || state.pending_ack.is_none() || state.epoch == 0 {
                return Ok(());
            }
            if matches!(state.pending_ack, Some(PendingAck::NeedsSave)) {
                self.persist(&mut state);
            }
            if !matches!(state.pending_ack, Some(PendingAck::Saved)) {
                return Ok(());
            }
            (state.epoch, state.cursor)
        };
        let result = send("projection.ack", json!({ "epoch": epoch, "cursor": cursor }), Duration::from_secs(15)).await;
        let mut state = self.state.write().await;
        if state.retired || (state.epoch, state.cursor) != (epoch, cursor) { return Ok(()); }
        match result {
            Ok(reply) if reply.status == 403 => {
                self.reset_locked(&mut state).await;
                Err(DeviceError::PermissionDenied)
            }
            Ok(reply) if (200..300).contains(&reply.status) => {
                state.pending_ack = None;
                Ok(())
            }
            Err(DeviceError::Revoked) => Err(DeviceError::Revoked),
            _ => Ok(()),
        }
    }

    pub(crate) async fn sync_with<F>(
        &self,
        send: impl Fn(&'static str, Value, Duration) -> F,
    ) -> Result<(), DeviceError>
    where
        F: std::future::Future<Output = Result<DeviceReply, DeviceError>>,
    {
        let _guard = self.sync_lock.lock().await;
        let result = match self.flush_ack(&send).await {
            Ok(()) => self.pull_pages(send).await,
            Err(error) => Err(error),
        };
        if matches!(result, Err(DeviceError::Revoked | DeviceError::PermissionDenied)) {
            self.clear_if_owned().await;
            return result;
        }
        // Include a partial backfill on disconnect. A push may have saved it or
        // discarded it in the meantime. Never write a retired binding's state.
        let mut state = self.state.write().await;
        self.flush_history_additions(&mut state);
        result
    }

    async fn pull_pages<F>(
        &self,
        send: impl Fn(&'static str, Value, Duration) -> F,
    ) -> Result<(), DeviceError>
    where
        F: std::future::Future<Output = Result<DeviceReply, DeviceError>>,
    {
        let mut generation = {
            let mut state = self.state.write().await;
            if self.unsaved.load(Ordering::SeqCst) && !state.retired {
                self.persist(&mut state);
            }
            state.generation
        };
        for _page in 0..40 {
            let (cursor, epoch, history) = {
                let s = self.state.read().await;
                if s.retired || s.generation != generation {
                    return Ok(());
                }
                (s.cursor, s.epoch, s.history.request())
            };
            let mut body = json!({
                "cursor": cursor,
                "limit": 50,
                "desktop_history": history,
            });
            if epoch > 0 { body["epoch"] = json!(epoch); }
            if cursor == 0 {
                body["window_days"] = json!(DAY_RETENTION_DAYS);
            }

            let reply = send("projection.pull", body, Duration::from_secs(25)).await?;
            let mut state = self.state.write().await;
            if state.retired { return Ok(()); }
            // A newer page, denial or withdrawal supersedes an older mailbox
            // read even at the same cursor. A change during the read returns 409.
            if !reply.via_relay && matches!(reply.status, 200 | 403 | 409) {
                state.invalidate_relay_pull();
            }
            if state.generation != generation { return Ok(()); }
            if (state.cursor, state.epoch) != (cursor, epoch) {
                self.wake_sync();
                return Ok(());
            }
            if reply.status == 403 {
                // Demoted to `collect`: clear cached summaries, once.
                if self.has_synced() || state.epoch > 0 || state.sync_text.generation(chrono::Utc::now().timestamp_millis()).is_some()
                    || !self.records_lru.lock().await.is_empty() {
                    state.sync_text.revoke();
                    self.reset_locked(&mut state).await;
                }
                return Err(DeviceError::PermissionDenied);
            }
            if reply.status != 200 {
                return Err(DeviceError::Protocol);
            }

            let write_guard = reply.body["write_guard"] == true;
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

            if reset || (epoch > 0 && resp_epoch != epoch) {
                self.reset_locked(&mut state).await;
                generation = state.generation;
                if reply.body.get("kind").and_then(Value::as_str) == Some("projection.reset") {
                    // Former viewer demoted to collect: withdrawal control message requires no ack.
                    state.sync_text.revoke();
                    self.persist(&mut state);
                    return Ok(());
                }
                state.write_guard = Some(write_guard);
                if more {
                    continue;
                }
                return Ok(());
            }
            state.write_guard = Some(write_guard);

            let changes = reply.body["changes"].as_array().map(Vec::as_slice).unwrap_or_default();

            let history = reply.body.get("desktop_history").filter(|_| !reply.via_relay);
            let mut history_more = false;
            let ack_ready = {
                let mut lru = self.records_lru.lock().await;
                apply_changes_locked(&mut state, &mut lru, changes);
                let changed = resp_epoch != state.epoch
                    || resp_cursor != state.cursor
                    || !changes.is_empty();
                state.epoch = resp_epoch;
                state.cursor = resp_cursor;
                let mut dirty = prune(&mut state);
                let mut defer_additions = false;
                if !write_guard {
                    dirty |= !state.history.rows.is_empty() || state.history.since > 0 || state.history.next.is_some();
                    state.history = OfflineHistory { owner: std::mem::take(&mut state.history.owner), ..Default::default() };
                } else if let Some(page) = history {
                    let progress = page["through"] != state.history.since || state.history.next.is_some();
                    let replaced = match state.history.apply(page) {
                        Ok(replaced) => replaced,
                        Err(error) => {
                            drop(lru);
                            self.reset_locked(&mut state).await;
                            return Err(error);
                        }
                    };
                    let (observed, withdrew) = state.sync_text.observe_formal(page["records"].as_array().into_iter().flatten());
                    if withdrew { self.sync_changed(&mut state, true); }
                    history_more = state.history.next.is_some();
                    // At most four direct history pages per turn. Never defer a
                    // withdrawal, an overwrite, a projection ack or a sync receipt.
                    defer_additions = !more && !changed && !dirty && !replaced && !observed
                        && state.pending_ack.is_none() && !self.unsaved.load(Ordering::SeqCst);
                    dirty |= progress || history_more || replaced || observed;
                }
                if write_guard && state.history.recheck_revisions(resp_cursor) {
                    dirty = true;
                    history_more = true;
                    defer_additions = false;
                }
                if dirty && changes.is_empty() {
                    state.bump_generation();
                }
                generation = state.generation;
                self.synced_once.store(true, Ordering::Relaxed);
                if changed && resp_epoch > 0 {
                    // A previous history page might still be pending. Save
                    // withdrawals before releasing the lock to shutdown.
                    state.pending_ack = Some(PendingAck::NeedsSave);
                    self.persist(&mut state)
                } else {
                    if defer_additions && dirty {
                        state.history.pending_checkpoint = true;
                    } else if dirty {
                        self.persist(&mut state);
                    }
                    false
                }
            };
            drop(state);

            if ack_ready {
                self.flush_ack(&send).await?;
            }

            if !more && (!history_more || _page >= 3) {
                if history_more { self.wake_sync(); }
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
        tokio::select! {
            _ = shutdown.wait_for(|stopped| *stopped) => {}
            _ = self.sync_until_shutdown(&session, &foreground) => {}
        }
    }

    async fn sync_until_shutdown(&self, session: &DeviceSession, foreground: &AtomicBool) {
        loop {
            let _ = self.sync_once(session).await;
            if let Some(origin) = session.event_origin().await {
                if let Ok(stream) = session.subscribe_events(&origin).await {
                    self.read_events(session, &origin, stream).await;
                    // A closing stream may be the Hub's only warning before revocation.
                    let _ = self.sync_once(session).await;
                    if session.event_origin().await.is_some_and(|next| next != origin) { continue; }
                }
            }
            let interval = Duration::from_secs(if foreground.load(Ordering::Relaxed) { 30 } else { 300 });
            tokio::select! {
                _ = tokio::time::sleep(interval) => {}
                _ = self.wake.notified() => {}
                _ = session.event_route_changed.notified() => {}
            }
        }
    }

    pub(crate) async fn read_events(&self, session: &DeviceSession, origin: &str, mut stream: EventStream) {
        while session.event_origin().await.as_deref() == Some(origin) {
            tokio::select! {
                _ = session.event_route_changed.notified() => {}
                _ = self.wake.notified() => { if self.sync_once(session).await.is_err() { return; } }
                _ = tokio::time::sleep(Duration::from_secs(60)) => { if self.sync_once(session).await.is_err() { return; } }
                message = stream.next() => {
                    let Some(Ok(message)) = message else { return };
                    let event = match message {
                        Message::Text(text) => serde_json::from_str::<ProjectionEvent>(&text),
                        Message::Binary(bytes) => serde_json::from_slice::<ProjectionEvent>(&bytes),
                        Message::Close(_) => return,
                        _ => continue,
                    };
                    if let Ok(event) = event {
                        let state = self.state.read().await;
                        let needs_pull = event.urgent || state.epoch != event.epoch || state.cursor < event.seq;
                        drop(state);
                        if needs_pull && self.sync_once(session).await.is_err() { return; }
                    }
                }
            }
        }
    }
}

#[derive(Deserialize)]
struct ProjectionEvent {
    epoch: u64,
    seq: u64,
    #[serde(default)]
    urgent: bool,
}

impl CacheSnapshot {
    fn invalidate_relay_pull(&mut self) {
        self.relay_pull_revision = self.relay_pull_revision.wrapping_add(1);
    }

    fn mark_withdrawal(&mut self, reset: bool) {
        self.withdrawal = Some(Withdrawal { generation: self.generation, reset });
    }

    fn bump_generation(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        notify_projection_changed();
    }

    fn reset(&mut self) {
        let mut sync_text = std::mem::take(&mut self.sync_text);
        sync_text.clear();
        *self = Self {
            sync_text,
            sync_reset: self.sync_reset.wrapping_add(1),
            relay_pull_revision: self.relay_pull_revision.wrapping_add(1),
            version: 1,
            generation: self.generation.wrapping_add(1),
            retired: self.retired,
            history: OfflineHistory { owner: std::mem::take(&mut self.history.owner), ..Default::default() },
            ..Default::default()
        };
        self.mark_withdrawal(true);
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
    if !changes.is_empty() {
        state.bump_generation();
    }
    let mut gone = HashSet::new();
    for change in changes {
        let op = change.get("op").and_then(Value::as_str).unwrap_or("");
        let kind = change.get("kind").and_then(Value::as_str).unwrap_or("");
        let id = change.get("id").and_then(Value::as_str).unwrap_or("");
        if kind == "record_gone" {
            gone.insert(id);
            continue;
        }
        if op == "delete" {
            remove_entity(state, kind, id);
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
    withdraw_records(state, lru, gone, None);
}

// A page may withdraw hundreds of roots and corrections. Check the version
// of each cached row once, before any reader or acknowledgement can see it.
fn withdraw_records(
    state: &mut CacheSnapshot,
    lru: &mut HashMap<String, MemoryRecord>,
    mut gone: HashSet<&str>,
    notice_through: Option<u64>,
) -> bool {
    if gone.is_empty() { return false; }
    state.mark_withdrawal(false);
    lru.retain(|key, entry| !gone.contains(key.as_str()) &&
        !entry.correction_ids.iter().any(|version| gone.contains(version.as_str())));
    // A pull can withdraw old versions and supply their replacements in the same
    // checkpoint. A delayed notice still expires in-flight reads and memory rows,
    // but only unseen withdrawals can change that checkpoint.
    if notice_through.is_some_and(|seq| seq <= state.cursor) {
        gone.retain(|id| !state.history.withdrawn.contains(*id));
        if gone.is_empty() { return false; }
    }
    state.sync_text.suppress(&gone);
    let history = &mut state.history;
    let uncertain = notice_through.filter(|&seq| seq > state.cursor);
    if uncertain.is_none() {
        history.revisions.retain(|id, rev| !gone.contains(id.as_str()) && !gone.contains(rev.version.as_str()));
    }
    history.rows.retain(|root, row| {
        let version = row.version_id.as_deref().unwrap_or(root);
        if !gone.contains(root.as_str()) && !gone.contains(version) { return true; }
        // Cumulative notices can mix an old correction with a new deletion.
        // Erase text now. A legacy checkpoint may have no history lower bound.
        if let Some(seq) = uncertain {
            if [root.as_str(), version].iter().any(|id| gone.contains(id) && history.withdrawn.contains(*id)) {
                history.revisions.entry(root.clone()).or_insert_with(|| RevisionCheckpoint {
                    version: version.to_owned(), since: 0, pending: None,
                }).pending = Some(seq);
            }
        }
        history.withdrawn.insert(root.clone());
        false
    });
    // Remember missing receipts too, so offline pending rows cannot resurrect a withdrawal.
    history.withdrawn.extend(gone.iter().map(|id| (*id).to_owned()));
    true
}

fn remove_entity(state: &mut CacheSnapshot, kind: &str, id: &str) {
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
        _ => {}
    }
}

fn retention_cutoff(state: &CacheSnapshot) -> String {
    let now = Utc::now();
    let day = state.days.iter().rev().filter(|(_, day)| {
        let stamp = |field: &str| day[field].as_str().and_then(|value| DateTime::parse_from_rfc3339(value).ok());
        stamp("day_start").is_some_and(|start| start <= now) && stamp("day_end").is_some_and(|end| end > now)
    }).max_by(|(a, day_a), (b, day_b)| (!day_a["drafts"].is_null(), a).cmp(&(!day_b["drafts"].is_null(), b)))
        .and_then(|(key, _)| chrono::NaiveDate::parse_from_str(key, "%Y-%m-%d").ok())
        .unwrap_or_else(|| now.with_timezone(&Local).date_naive());
    (day - ChronoDuration::days(DAY_RETENTION_DAYS - 1))
        .format("%Y-%m-%d")
        .to_string()
}

fn prune(state: &mut CacheSnapshot) -> bool {
    let before = (state.days.len(), state.threads.len());
    let cutoff = retention_cutoff(state);
    state.days.retain(|date, _| date.as_str() >= cutoff.as_str());
    let archived_cutoff = (Utc::now() - ChronoDuration::days(ARCHIVED_THREAD_RETENTION_DAYS)).timestamp_millis();
    state.threads.retain(|_, thread| {
        thread["status"] != "archived" || thread["updated_at"].as_str()
            .and_then(|ts| DateTime::parse_from_rfc3339(ts).ok()).map(|date| date.timestamp_millis())
            .or_else(|| thread["last_ms"].as_i64()).is_none_or(|updated| updated >= archived_cutoff)
    });
    before != (state.days.len(), state.threads.len())
}

/// A scanner or backup tool can hold the file without sharing deletes. Emptying it withdraws the content just as well.
fn discard(path: &Path) -> bool {
    for attempt in 1..=5 {
        match fs::remove_file(path) {
            Ok(()) => return true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return true,
            Err(_) if fs::OpenOptions::new().write(true).truncate(true).open(path).is_ok() => return true,
            Err(_) => std::thread::sleep(Duration::from_millis(40 * attempt)),
        }
    }
    false
}

fn load_snapshot(path: &Path, cipher: &dyn OutboxCipher) -> Option<CacheSnapshot> {
    let encrypted = fs::read(path).ok()?;
    let plain = cipher.decrypt(&encrypted).ok()?;
    drop(encrypted);
    serde_json::from_slice(&plain).ok()
}

// The caller holds the exclusive state lock. Serialize the live snapshot once
// instead of cloning the whole text history on every checkpoint. If necessary,
// omit older day views from the file only, just as in the previous disk format.
fn encode_snapshot(state: &mut CacheSnapshot, budget: usize) -> Result<Vec<u8>, ()> {
    let mut plain = serde_json::to_vec(&*state).map_err(|_| ())?;
    if plain.len() > budget {
        let cutoff = (Local::now().date_naive() - ChronoDuration::days(30))
            .format("%Y-%m-%d")
            .to_string();
        if state.days.first_key_value().is_some_and(|(date, _)| date < &cutoff) {
            let mut all = std::mem::take(&mut state.days);
            state.days = all.split_off(&cutoff);
            plain.clear();
            let written = serde_json::to_writer(&mut plain, &*state);
            state.days.append(&mut all);
            written.map_err(|_| ())?;
        }
    }
    Ok(plain)
}

fn save_snapshot(path: &Path, cipher: &dyn OutboxCipher, state: &mut CacheSnapshot) -> Result<(), ()> {
    let plain = encode_snapshot(state, MAX_CACHE_BYTES)?;
    let encrypted = cipher.encrypt(&plain).map_err(|_| ())?;
    drop(plain);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    atomic_write(path, &encrypted).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::mail::test_support::OtherComputer;
    use crate::outbox::OutboxError;
    use tempfile::tempdir;

    fn reply(body: Value) -> Result<DeviceReply, DeviceError> {
        Ok(DeviceReply { status: 200, body, via_relay: false })
    }

    async fn paired_cache(dir: &Path) -> (OtherComputer, DeviceSession, Arc<ProjectionCache>) {
        let (other, session) = OtherComputer::paired(dir).await;
        let cache = Arc::new(ProjectionCache::open(dir, &session.hub_id().await));
        session.attach_sync_cache(cache.clone()).await;
        (other, session, cache)
    }

    // A zero reply budget expires the waiter after the real mailbox PUT, without a 25s sleep.
    async fn poll_mail(cache: &ProjectionCache, session: &DeviceSession) -> Result<(), DeviceError> {
        cache.sync_with(|op, body, timeout| {
            if op == "projection.pull" { assert_eq!(timeout, Duration::from_secs(25)); }
            session.send(op, body, Duration::ZERO)
        }).await
    }

    #[tokio::test]
    async fn a_timed_out_pull_shares_one_letter_and_its_late_answer_wakes_sync() {
        use futures_util::FutureExt;
        let dir = tempdir().unwrap();
        let (other, session, cache) = paired_cache(dir.path()).await;
        assert_eq!(poll_mail(&cache, &session).await, Err(DeviceError::TimedOut));
        // A new phone copy changes what's visible locally, but not the requested projection.
        cache.sync_changed(&mut *cache.state.write().await, false);
        assert_eq!(poll_mail(&cache, &session).await, Err(DeviceError::TimedOut));
        assert_eq!(other.requests().len(), 1);
        assert!(cache.wake.notified().now_or_never().is_none());
        other.answer(|_| (200, json!({"epoch":3,"cursor":18,"changes":[]})));
        assert!(session.poll_down_once().await);
        assert!(cache.wake.notified().now_or_never().is_some());
        poll_mail(&cache, &session).await.unwrap();
        assert_eq!(cache.state.read().await.cursor, 18);
        let sent = other.requests();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["op"], "projection.ack");
        assert_eq!(sent[0]["body"], json!({"epoch":3,"cursor":18}));
    }

    #[tokio::test]
    async fn a_timed_out_pull_cannot_restore_withdrawn_content_or_wait_for_a_purged_reply() {
        for cached in [true, false] {
            let dir = tempdir().unwrap();
            let (other, session, cache) = paired_cache(dir.path()).await;
            assert_eq!(poll_mail(&cache, &session).await, Err(DeviceError::TimedOut));
            let first = other.requests().pop().unwrap();
            if cached {
                other.answer(|_| (200, json!({"epoch":3,"cursor":18,"write_guard":true,"changes":[
                    {"seq":18,"op":"upsert","kind":"project","id":"garden","data":{"name":"Garden"}}
                ]})));
                assert!(session.poll_down_once().await);
                cache.handle_push(ProjectionPush::Invalidate(json!({"epoch":3,"to_seq":19,
                    "items":[{"kind":"project","id":"garden"}]}))).await;
            } else {
                cache.handle_push(ProjectionPush::Reset(json!({"epoch":4}))).await;
            }
            let result = poll_mail(&cache, &session).await;
            assert!(cache.get_project("garden").await.is_none());
            assert_eq!(cache.write_guard().await, None);
            assert_eq!(result, Err(DeviceError::TimedOut));
            let next = other.requests().pop().unwrap();
            assert_eq!(next["op"], "projection.pull");
            assert_eq!(next["body"], first["body"]);
            assert_ne!(next["nonce"], first["nonce"]);
            if !cached {
                // Only the obsolete letter reports removal. Its authorization failure still counts.
                other.answer(|request| if request["nonce"] == first["nonce"] { (401, json!({})) } else { (200, json!({})) });
                assert!(session.poll_down_once().await);
                assert_eq!(cache.sync_once(&session).await, Err(DeviceError::Revoked));
            }
        }
    }

    #[tokio::test]
    async fn a_newer_direct_access_decision_supersedes_a_late_mailbox_page_at_the_same_cursor() {
        for (status, expected) in [
            (200, Ok(())),
            (403, Err(DeviceError::PermissionDenied)),
            (409, Err(DeviceError::Protocol)),
        ] {
            let dir = tempdir().unwrap();
            let (other, session, cache) = paired_cache(dir.path()).await;
            if status == 200 {
                cache.sync_with(|_, _, _| async {
                    reply(json!({"epoch":3,"cursor":17,"write_guard":true}))
                }).await.unwrap();
            }
            assert_eq!(poll_mail(&cache, &session).await, Err(DeviceError::TimedOut));
            let first = other.requests().pop().unwrap();
            other.answer(|_| (200, json!({"epoch":3,"cursor":18,"write_guard":true})));
            assert!(session.poll_down_once().await);
            let result = cache.sync_with(|_, _, _| async {
                Ok(DeviceReply { status, body: json!({"epoch":3,"cursor":17}), via_relay:false })
            }).await;
            assert_eq!(result, expected, "direct status {status}");
            assert_eq!(poll_mail(&cache, &session).await, Err(DeviceError::TimedOut));
            assert_eq!(cache.write_guard().await, (status == 200).then_some(false));
            let next = other.requests().pop().unwrap();
            assert_eq!(next["body"], first["body"]);
            assert_ne!(next["nonce"], first["nonce"]);
        }
    }

    #[tokio::test]
    async fn pushed_delta_is_acknowledged_from_disk_even_if_the_next_pull_fails() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "relay-hub");
        cache.sync_with(|op, _, _| async move {
            reply(if op == "projection.pull" { json!({ "epoch": 1, "cursor": 5 }) } else { json!({ "ok": true }) })
        }).await.unwrap();
        cache.handle_push(ProjectionPush::Delta(json!({
            "epoch": 1, "from_seq": 5, "to_seq": 6, "changes": [
                { "seq": 6, "kind": "project", "op": "upsert", "id": "garden", "data": { "name": "Garden" } }
            ]
        }))).await;

        let calls = std::cell::RefCell::new(Vec::new());
        assert_eq!(cache.sync_with(|op, body, _| {
            calls.borrow_mut().push(op);
            let dir = dir.path();
            async move {
                if op == "projection.pull" {
                    assert_eq!(body["cursor"], 6);
                    return Err(DeviceError::Offline);
                }
                assert_eq!(body, json!({ "epoch": 1, "cursor": 6 }));
                let reopened = ProjectionCache::open(dir, "relay-hub");
                assert_eq!(reopened.get_project("garden").await.unwrap()["name"], "Garden");
                reply(json!({ "ok": true }))
            }
        }).await, Err(DeviceError::Offline));
        assert_eq!(calls.into_inner(), vec!["projection.ack", "projection.pull"]);
    }

    #[tokio::test]
    async fn reopening_a_saved_push_acknowledges_it_even_without_new_changes() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "relay-hub");
        cache.sync_with(|op, _, _| async move {
            reply(if op == "projection.pull" { json!({ "epoch": 1, "cursor": 5 }) } else { json!({ "ok": true }) })
        }).await.unwrap();
        cache.handle_push(ProjectionPush::Delta(json!({
            "epoch": 1, "from_seq": 5, "to_seq": 6, "changes": [
                { "seq": 6, "kind": "project", "op": "upsert", "id": "garden", "data": { "name": "Garden" } }
            ]
        }))).await;
        drop(cache);

        let reopened = ProjectionCache::open(dir.path(), "relay-hub");
        let calls = std::cell::RefCell::new(Vec::new());
        reopened.sync_with(|op, body, _| {
            calls.borrow_mut().push(op);
            async move {
                assert_eq!(body["cursor"], 6);
                assert_eq!(body["epoch"], 1);
                reply(if op == "projection.pull" { json!({ "epoch": 1, "cursor": 6, "changes": [] }) } else { json!({ "ok": true }) })
            }
        }).await.unwrap();
        assert_eq!(calls.into_inner(), ["projection.ack", "projection.pull"]);
    }

    #[tokio::test]
    async fn read_memory_can_be_cleared_while_an_open_view_retains_its_projection() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "hub");
        cache.sync_with(|op, _, _| async move {
            reply(if op == "projection.pull" { json!({ "epoch": 1, "cursor": 1, "changes": [
                { "seq": 1, "kind": "project", "op": "upsert", "id": "garden", "data": { "name": "Garden" } }
            ] }) } else { json!({ "ok": true }) })
        }).await.unwrap();
        let record = json!({ "id": "seed", "body": "Water the seedlings", "cacheable": true });
        cache.remember_record(cache.generation().await, "seed".into(), &record).await;
        assert_eq!(cache.get_cached_record("seed", true).await, Some(record));
        cache.clear_memory().await;
        assert!(cache.get_cached_record("seed", true).await.is_none());
        assert!(cache.get_project("garden").await.is_some());
    }

    #[tokio::test]
    async fn cached_archived_tasks_expire_but_active_and_recent_tasks_remain() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "archive-hub");
        let fresh = Utc::now().timestamp_millis();
        cache.sync_with(|op, _, _| async move {
            reply(if op == "projection.pull" { json!({ "epoch": 1, "cursor": 4, "changes": [
                { "seq": 1, "kind": "thread", "op": "upsert", "id": "old", "data":
                    { "status": "archived", "updated_at": "2000-01-01T00:00:00Z", "last_ms": fresh } },
                { "seq": 2, "kind": "thread", "op": "upsert", "id": "legacy", "data": { "status": "archived", "last_ms": 1 } },
                { "seq": 3, "kind": "thread", "op": "upsert", "id": "recent", "data": { "status": "archived", "last_ms": fresh } },
                { "seq": 4, "kind": "thread", "op": "upsert", "id": "active", "data": { "status": "active", "last_ms": 1 } }
            ] }) } else { json!({ "ok": true }) })
        }).await.unwrap();
        let reopened = ProjectionCache::open(dir.path(), "archive-hub");
        for cache in [&cache, &reopened] {
            assert!(cache.get_thread("old").await.is_none());
            assert!(cache.get_thread("legacy").await.is_none());
            assert!(cache.get_thread("recent").await.is_some());
            assert!(cache.get_thread("active").await.is_some());
        }
    }

    #[tokio::test]
    async fn record_byte_limit_keeps_the_recently_read_entry_and_omits_private_families() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "record-cache");
        let generation = cache.generation().await;
        let large = json!({ "body": "苔".repeat(6_000_000), "cacheable": true });
        for id in ["keep", "evict"] {
            assert!(cache.remember_record(generation, id.into(), &large).await);
        }
        assert!(cache.get_cached_record("keep", true).await.is_some());
        assert!(cache.remember_record(generation, "new".into(), &large).await);
        assert!(cache.get_cached_record("evict", true).await.is_none());
        assert!(cache.get_cached_record("keep", true).await.is_some());
        assert!(cache.get_cached_record("new", true).await.is_some());

        let private = json!({ "corrections": [{ "sensitivity": "private", "body": "private fixture" }] });
        assert!(cache.remember_record(generation, "private".into(), &private).await);
        assert!(cache.get_cached_record("private", false).await.is_none());
        let legacy = json!({ "body": "old fixture" });
        assert!(cache.remember_record(generation, "legacy".into(), &legacy).await);
        assert!(cache.get_cached_record("legacy", true).await.is_none());
        assert_eq!(cache.get_cached_record("legacy", false).await, Some(legacy));
    }

    #[tokio::test]
    async fn task_list_pages_by_the_server_cursor_and_filters_before_paging() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "task-fixture");
        cache.sync_with(|_, _, _| async {
            reply(json!({ "epoch": 1, "cursor": 4, "changes": [
                { "seq": 1, "op": "upsert", "kind": "thread", "id": "a",
                  "data": { "id": "a", "project_id": "garden", "status": "active", "last_ms": 10, "detail": {} } },
                { "seq": 2, "op": "upsert", "kind": "thread", "id": "b",
                  "data": { "id": "b", "project_id": "garden", "status": "active", "last_ms": 10 } },
                { "seq": 3, "op": "upsert", "kind": "thread", "id": "c",
                  "data": { "id": "c", "project_id": "garden", "status": "done", "last_ms": 20 } },
                { "seq": 4, "op": "upsert", "kind": "thread", "id": "d",
                  "data": { "id": "d", "project_id": "other", "status": "active", "last_ms": 20 } }
            ] }))
        }).await.unwrap();
        let page = cache.list_threads(Some("garden"), Some("active"), None, Some("1")).await.unwrap();
        assert_eq!(page["threads"][0]["id"], "b");
        let page = cache.list_threads(Some("garden"), Some("active"), page["next_cursor"].as_str(), Some("1")).await.unwrap();
        assert_eq!(page["threads"][0]["id"], "a");
        assert!(page["threads"][0].get("detail").is_none());
        assert!(page["next_cursor"].is_null());
        assert_eq!(cache.list_threads(None, None, Some("invalid"), None).await, Err("cursor 无效"));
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
        assert!(reloaded.get_cached_record("rec1", false).await.is_some());
        reloaded
            .handle_push(ProjectionPush::Invalidate(json!({
                "kind": "projection.invalidate",
                "epoch": 1,
                "to_seq": 3,
                "items": [{ "kind": "day", "id": day_key }, { "kind": "record_gone", "id": "rec1" }]
            })))
            .await;
        assert!(reloaded.get_day(&day_key).await.is_none());
        assert!(reloaded.get_cached_record("rec1", false).await.is_none());

        let before_pull = reloaded.generation().await;
        let removed = reloaded.reader_revision().await.1.unwrap();
        assert!(!removed.reset);
        assert_eq!(removed.generation, before_pull);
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
        let (generation, withdrawal) = reloaded.reader_revision().await;
        assert_eq!(withdrawal.unwrap().generation, generation);
        reloaded.clear_all().await;
        let (generation, withdrawal) = reloaded.reader_revision().await;
        assert!(withdrawal.unwrap().reset);
        assert_eq!(withdrawal.unwrap().generation, generation);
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
        assert_eq!(cache.get_cached_record("rec1", false).await.as_ref(), Some(&record));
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
        save_snapshot(&other.cache_path, other.cipher.as_ref(), &mut *cache.state.write().await).unwrap();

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
            assert!(cache.get_cached_record("rec1", false).await.is_none());
            assert!(!cache.remember_record(previous, "rec1".into(), &record).await);
            assert!(cache.get_cached_record("rec1", false).await.is_none());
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

    /// A file that cannot be replaced (full disk, locked by another program) must not bring a withdrawn day back.
    #[tokio::test]
    async fn a_cut_withdraws_the_encrypted_cache_and_rejects_an_in_flight_record() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "hub123");
        cache.sync_with(|_, _, _| async { reply(json!({ "epoch": 1, "cursor": 3 })) }).await.unwrap();
        assert!(cache.cache_path.is_file());
        let generation = cache.generation().await;
        let record = json!({"id":"fixture","body":"旧记录"});
        assert!(cache.remember_record(generation, "fixture".into(), &record).await);
        cache.withdraw_for_cut().await.unwrap();
        assert!(!cache.cache_path.exists());
        assert!(cache.get_cached_record("fixture", false).await.is_none());
        assert!(!cache.remember_record(generation, "fixture".into(), &record).await);
        assert!(!ProjectionCache::open(dir.path(), "hub123").has_synced());
    }

    struct Unwritable(Arc<dyn OutboxCipher>, AtomicBool);
    impl OutboxCipher for Unwritable {
        fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, OutboxError> {
            if self.1.load(Ordering::SeqCst) { return Err(OutboxError::Io(io::Error::other("disk full"))); }
            self.0.encrypt(plain)
        }
        fn decrypt(&self, encrypted: &[u8]) -> Result<Vec<u8>, OutboxError> { self.0.decrypt(encrypted) }
    }

    #[tokio::test]
    async fn a_withdrawn_day_stays_gone_when_the_cache_cannot_be_rewritten() {
        let dir = tempdir().unwrap();
        let mut cache = ProjectionCache::open(dir.path(), "hub123");
        let cipher = Arc::new(Unwritable(cache.cipher.clone(), AtomicBool::new(false)));
        cache.cipher = cipher.clone();
        let day = Local::now().format("%Y-%m-%d").to_string();
        cache.sync_with(|op, _, _| {
            let changes = json!([{ "seq": 1, "kind": "day", "id": day, "op": "upsert", "data": { "date": day, "detail": { "summary": "Fictional day" } } }]);
            async move { reply(if op == "projection.pull" { json!({ "epoch": 1, "cursor": 1, "changes": changes }) } else { json!({ "ok": true }) }) }
        }).await.unwrap();
        assert!(ProjectionCache::open(dir.path(), "hub123").get_day(&day).await.is_some());

        cipher.1.store(true, Ordering::SeqCst);
        cache.handle_push(ProjectionPush::Invalidate(json!({
            "epoch": 1, "to_seq": 2, "items": [{ "kind": "day", "id": day }],
        }))).await;
        assert!(cache.get_day(&day).await.is_none());
        assert!(ProjectionCache::open(dir.path(), "hub123").get_day(&day).await.is_none());
    }
    #[test]
    fn history_checkpoint_preserves_v1_rows_and_only_returns_visible_fields() {
        let at = "2026-12-08T03:02:01.123+08:00";
        let earlier = "2026-12-07T19:02:01.122Z";
        let event = json!({"id":"seed","version_id":"seed2","device":"desk","source":"windows.audio",
            "kind":"event","sensitivity":"normal","t_start":at,"t_end":null,"title":"Garden","body":"Pale sage"});
        let screen = json!({"id":"screen","source":"mac.screen","sensitivity":"normal",
            "t_start":earlier,"title":"Sample","body_expired":true});
        let legacy = json!({"owner":"desk","since":3,"next":null,"rows":{"seed":event,"screen":screen},"withdrawn":[]});
        let mut history: OfflineHistory = serde_json::from_slice(&serde_json::to_vec(&legacy).unwrap()).unwrap();
        assert_eq!(serde_json::to_value(&history).unwrap(), legacy);
        let read = |history: &OfflineHistory, id| history.read("records.get", &json!({"id":id}), vec![], []);
        assert_eq!(read(&history,"seed"), Some(event.clone()));
        let page = history.read("records.list", &json!({"from":"2026-12-07T19:02:01.123Z","to":at}),vec![],[]).unwrap();
        assert_eq!(page["records"], json!([event]));
        let mut shared = screen.clone();
        shared["body"] = json!("not for offline use");
        shared["extra"] = json!("not for offline use");
        let other = |id, source| json!({"id":id,"source":source,"sensitivity":"normal","body":"not for offline use","t_start":at});
        let browser = other("browser", "windows.browser");
        let mut expired = other("expired","windows.audio");
        expired["body_expired"] = json!(true);
        let mut hidden = other("private","windows.audio");
        hidden["sensitivity"] = json!("private");
        let mut redacted = other("masked","windows.audio");
        redacted["redacted_private"] = json!(true);
        history.apply(&json!({"through":4,"records":[shared, browser, expired, hidden, redacted]})).unwrap();
        assert_eq!(read(&history,"screen"), Some(screen));
        assert_eq!(read(&history,"private"), None);
        assert_eq!(read(&history,"masked"), None);
        for id in ["browser","expired"] {
            let row = read(&history,id).unwrap();
            assert_eq!(row["body_expired"], true);
            assert!(row.get("body").is_none());
        }
        assert!(!serde_json::to_string(&history).unwrap().contains("not for offline use"));
    }

    #[test]
    fn offline_search_shortcuts_preserve_unicode_lowercase() {
        // Catch future Unicode additions that would make a fast rejection unsafe.
        for c in char::MIN..=char::MAX {
            for lower in c.to_lowercase() {
                if lower == c { continue; }
                assert!(!literal_character(c) && !literal_character(lower), "{c} -> {lower}");
                if lower.is_ascii() && ascii_probe(lower as u8) {
                    assert_eq!(c, lower.to_ascii_uppercase());
                }
            }
        }
        let texts = [
            ("展厅", "计费 202706 PDF"), ("K", "İstanbul"), ("ΟΔΟΣ", "冬季花园"), ("2027", "𠀀 字形"),
            ("Matériel", "pDf out"), ("", "ＥＸＡＭＰＬＥ"), ("PDF", "配件不足"),
        ];
        let mut history = OfflineHistory::default();
        for (id, (title, body)) in texts.iter().enumerate() {
            let row = json!({"id":id.to_string(), "source":"windows.audio", "t_start":"2026-01-02T08:00:00Z",
                "title":title, "body":body, "sensitivity":"normal"});
            history.rows.insert(id.to_string(), OfflineHistory::visible(&row).unwrap());
        }
        for query in ["", "pdf", "pdf 展厅", "展厅 202706", "字形 𠀀", "k i", "i", "k", "ΟΔΟΣ 冬季", "matÉriel",
                      "Ｅｘａｍｐｌｅ", "pDf 配件", "秋季", "2027", "展厅x"] {
            let q = query.to_lowercase();
            let expected = texts.iter().enumerate().rev().filter(|(_, (title, body))| {
                q.split_whitespace().all(|s| title.to_lowercase().contains(s) || body.to_lowercase().contains(s))
            }).map(|(i, _)| i.to_string()).collect::<Vec<_>>();
            let page = history.read("records.list", &json!({"q":query}), vec![], []).unwrap();
            let ids = page["records"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>();
            assert_eq!(ids, expected, "{query}");
        }
    }

    #[test]
    fn offline_pasted_terms_require_both_fields_and_keep_the_same_cursor() {
        let mut history = OfflineHistory::default();
        for (id, title, body) in [
            ("e", "色卡", "明天核对"), ("d", "pdf", "升级"), ("c", "PDF", "色卡"),
            ("b", "色卡", "pDf"), ("a", "", "色卡 PDF"),
        ] {
            let row = json!({"id":id, "source":"windows.audio", "t_start":"2026-01-02T08:00:00Z",
                "title":title, "body":body, "sensitivity":"normal"});
            history.rows.insert(id.into(), OfflineHistory::visible(&row).unwrap());
        }
        let pasted = format!("PDF {} pDf", "色卡 ".repeat(512));
        assert_eq!(offline_terms(&pasted.to_lowercase()), (vec!["色卡"], vec!["pdf"]));
        for q in ["色卡 PDF", "Pdf 色卡", pasted.as_str()] {
            let mut args = json!({"q":q, "limit":2});
            let first = history.read("records.list", &args, vec![], []).unwrap();
            let ids = |page: &Value| page["records"].as_array().unwrap().iter()
                .map(|row| row["id"].clone()).collect::<Vec<_>>();
            assert_eq!(ids(&first), vec![json!("c"), json!("b")]);
            assert_eq!(first["next_cursor"], "offline.b");
            args["cursor"] = first["next_cursor"].clone();
            let last = history.read("records.list", &args, vec![], []).unwrap();
            assert_eq!(ids(&last), vec![json!("a")]);
            assert!(last["next_cursor"].is_null());
        }
    }

    #[test]
    fn offline_history_pages_keep_order_and_restrict_matches() {
        let mut history = OfflineHistory::default();
        let row = |id: &str, day: u32| json!({
            "id": id, "t_start": format!("2026-01-{day:02}T08:00:00Z"), "title": "Garden",
            "body": "Green aisle", "device": "desk", "source": "windows.audio", "sensitivity": "normal"
        });
        for (id, day) in [("a", 1), ("b", 2), ("c", 2), ("d", 3)] {
            history.rows.insert(id.into(), OfflineHistory::visible(&row(id, day)).unwrap());
        }
        let mut query = json!({"q":"green GARDEN", "from":"2026-01-02T08:00:00Z",
            "to":"2026-01-02T08:00:00Z", "device":"desk", "limit":2});
        let read = |q: &Value| history.read("records.list", q, vec![row("b", 2), row("e", 2)], []).unwrap();
        let page = read(&query);
        assert_eq!(page["records"], json!([row("e", 2), row("c", 2)]));
        query["cursor"] = page["next_cursor"].clone();
        assert_eq!(read(&query), json!({"records":[row("b", 2)], "offline":true, "next_cursor":null}));
        assert_eq!(history.read("records.sources", &json!({}), vec![], []).unwrap()["sources"], json!(["windows.audio"]));
        assert_eq!(read(&json!({"source":"windows.screen"}))["records"], json!([]));
    }

    #[test]
    fn oversize_checkpoint_keeps_the_live_window_and_full_history() {
        let mut state = CacheSnapshot { epoch: 1, version: 1, ..Default::default() };
        let old = "2000-01-01".to_owned();
        let recent = Local::now().date_naive().to_string();
        state.days.insert(old.clone(), json!({"title":"old"}));
        state.days.insert(recent.clone(), json!({"title":"new"}));
        state.history.apply(&json!({"through":1,"records":[{"id":"paper","source":"windows.audio",
            "t_start":"2026-12-01T00:00:00Z","sensitivity":"normal","body":"draft"}]})).unwrap();
        assert_eq!(state.history.rows.len(), 1);
        let original = serde_json::to_vec(&state).unwrap();
        let disk: CacheSnapshot = serde_json::from_slice(&encode_snapshot(&mut state, 1).unwrap()).unwrap();
        assert!(!disk.days.contains_key(&old));
        assert_eq!(disk.days.get(&recent), state.days.get(&recent));
        assert_eq!(disk.history.rows, state.history.rows);
        assert_eq!(encode_snapshot(&mut state, usize::MAX).unwrap(), original);
    }

    #[test]
    fn one_batch_withdraws_each_root_revision_and_memory_copy() {
        let mut state = CacheSnapshot::default();
        let mut memory = HashMap::new();
        for (root, version) in [("a", "a"), ("b", "b2"), ("c", "c2")] {
            state.history.apply(&json!({"through":1,"records":[{"id":root,"version_id":version,
                "source":"windows.audio","t_start":"2026-12-01T00:00:00Z","sensitivity":"normal"}]})).unwrap();
            memory.insert(root.into(), MemoryRecord { bytes: vec![], correction_ids: vec![version.into()],
                complete_public_family: true, last_used: Instant::now() });
        }
        let deletes: Vec<_> = ["a","b2","b2","pending"].map(|id| json!({"kind":"record_gone","id":id})).into();
        apply_changes_locked(&mut state, &mut memory, &deletes);
        assert!(state.withdrawal.is_some());
        assert_eq!(state.history.withdrawn, HashSet::from(["a".into(),"b".into(),"b2".into(),"pending".into()]));
        assert_eq!(state.history.rows.keys().collect::<Vec<_>>(), ["c"]);
        assert_eq!(memory.keys().collect::<Vec<_>>(), ["c"]);
    }

    use std::sync::atomic::AtomicUsize;
    struct Counted(Arc<dyn OutboxCipher>, AtomicUsize);
    impl OutboxCipher for Counted {
        fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, OutboxError> {
            self.1.fetch_add(1, Ordering::SeqCst);
            self.0.encrypt(plain)
        }
        fn decrypt(&self, bytes: &[u8]) -> Result<Vec<u8>, OutboxError> { self.0.decrypt(bytes) }
    }

    #[tokio::test]
    #[ignore = "manual encrypted viewer-cache timing and peak working set"]
    async fn large_viewer_cache_checkpoint() {
        use crate::transcribe::worker::peak_memory_bytes;
        let dir = tempdir().unwrap();
        let path = dir.path().join(CACHE_FILE);
        let cipher = default_cipher();
        let mut state = CacheSnapshot { epoch: 1, version: 1, cursor: 100, ..Default::default() };
        let id = |n: usize| format!("{n:026}");
        let text = "Synthetic garden notes. ".repeat(32);
        for i in 0..500 {
            let rows: Vec<_> = (i*200..(i+1)*200).map(|j| json!({
                "id": id(j), "version_id": id(j+1_000_000), "device": "desk", "source": "windows.audio",
                "kind": "event", "t_start": "2026-01-02T08:00:00Z", "t_end": null,
                "title": "Catalog", "body": text, "sensitivity": "normal",
            })).collect();
            state.history.apply(&json!({"records":rows, "through":i+1})).unwrap();
        }
        let loaded = peak_memory_bytes();
        let deletes: Vec<_> = (0..100).map(|n| json!({"kind":"record_gone","id":id(n+1_000_000)})).collect();
        let start = Instant::now();
        apply_changes_locked(&mut state, &mut HashMap::new(), &deletes);
        let withdraw = start.elapsed();
        let start = Instant::now();
        save_snapshot(&path, &cipher, &mut state).unwrap();
        eprintln!("cache bytes={} loaded_peak={} withdraw={withdraw:?} save={:?} saved_peak={}",
            fs::metadata(&path).unwrap().len(), loaded, start.elapsed(), peak_memory_bytes());
        drop(state);
        let reload = load_snapshot(&path, &cipher).unwrap();
        assert_eq!(reload.history.rows.len(), 99_900);
        assert!(!reload.history.rows.contains_key(&id(99)));
        assert!(reload.history.rows.contains_key(&id(100)));
        assert!(reload.history.revisions.is_empty());
        let mut cache = ProjectionCache::open(dir.path(), "desk");
        *cache.state.write().await = reload;
        let counter = Arc::new(Counted(cache.cipher.clone(), AtomicUsize::new(0)));
        cache.cipher = counter.clone();
        let notice = ProjectionPush::Invalidate(json!({"epoch":1,"to_seq":100,"items":deletes}));
        let start = Instant::now();
        cache.handle_push(notice).await;
        eprintln!("100 repeated withdrawals: {:?}, saves={}", start.elapsed(), counter.1.load(Ordering::SeqCst));
        assert_eq!(counter.1.load(Ordering::SeqCst), 0);
        assert_eq!(cache.state.read().await.history.rows.len(), 99_900);
    }

    #[test]
    #[ignore = "manual offline query timing with long Chinese notes"]
    fn offline_chinese_query() {
        let mut history = OfflineHistory::default();
        let sample = "展厅采光方案仍待复核，明天核对最后一组色卡。".repeat(12);
        for n in 0..100_000 {
            let id = n.to_string();
            let mut body = sample.clone();
            if n % 2_500 == 0 { body.push_str("冬季花园，编号 202706，附 PDF。"); }
            history.rows.insert(id.clone(), OfflineHistory::visible(&json!({
                "id": id, "t_start":"2026-01-02T08:00:00Z", "source":"windows.audio",
                "title":"Exhibit 展陈", "body":body, "sensitivity":"normal"
            })).unwrap());
        }
        let pasted = format!("PDF {}", "色卡 ".repeat(512));
        for (label, q, count) in [
            ("han", "冬季花园", 40), ("mixed", "pdf 冬季花园", 40), ("miss", "冬季灯塔", 0),
            ("number", "202706", 40), ("english", "pDf", 40), ("common", "展厅", 200),
            ("pasted", pasted.as_str(), 40),
        ] {
            let args = json!({"q":q});
            let mut timings = Vec::new();
            for run in 0..8 {
                let start = std::time::Instant::now();
                let page = history.read("records.list", &args, vec![], []).unwrap();
                if run > 0 { timings.push(start.elapsed().as_micros()); }
                assert_eq!(page["records"].as_array().unwrap().len(), count);
            }
            eprintln!("offline {label} micros={timings:?}");
        }
    }

    #[tokio::test]
    #[ignore = "manual offline search with encrypted pending records and recording directories"]
    async fn offline_search_with_pending_records() {
        use crate::audio::{logic::{iso, AudioMetadata, AudioSegment, AudioStatus, Track}, store::AudioStore};
        use crate::config::AppPaths;
        use crate::device::{binding::{write_hub_binding, HubBinding}, envelope, switch::RemoteCoordinator};
        use crate::record::{Capture, Record};
        use crate::uploader::Uploader;
        let dir = tempfile::tempdir().unwrap();
        let key = envelope::DeviceKeyPair::generate();
        let hub = envelope::derive_hub_id(&key.public_key_bytes());
        let owner = "win-abcdefgh";
        write_hub_binding(dir.path(), &HubBinding::remote_committed(1, hub.clone(), key.public_key_base64url())).unwrap();
        let paths = AppPaths { data_dir: dir.path().into(), runtime_dir: dir.path().into(), bun_exe: "unused".into() };
        let (_port, ready) = tokio::sync::watch::channel(None);
        let uploader = Uploader::new(dir.path().into(), ready).with_remote(Arc::new(RemoteCoordinator::new(paths)));
        let store = AudioStore::open(dir.path()).unwrap();
        let cache = ProjectionCache::open(dir.path(), &hub);
        cache.bind_history(owner).await;
        {
            let mut state = cache.state.write().await;
            let body = "展陈灯光和预算，下周再复核。".repeat(18);
            for n in 0..100_000 {
                let id = format!("history-{n:06}");
                let title = if n % 1000 == 0 { "温室 PDF" } else { "温室计划" };
                let row = json!({"id":id, "t_start":"2026-01-01T08:00:00Z", "source":"windows.audio",
                    "title":title, "body":body, "sensitivity":"normal"});
                state.history.rows.insert(id, OfflineHistory::visible(&row).unwrap());
            }
        }
        let record = |n: i64| Record::new(owner.into(), "windows.audio".into(), "event".into(),
            1_794_000_000_000 + n * 1000, None, None, "待发".into(), "对照".repeat(32),
            Capture { method: "api".into(), confidence: None });
        for i in 0..16 {
            uploader.enqueue((0..64).map(|n| record(64 * i + n)).collect()).await;
        }
        assert_eq!(uploader.outbox_for(Some(&hub)).waiting_batches().unwrap().iter()
            .map(|batch| batch.records.len()).sum::<usize>(), 1024);
        for n in 0..640 {
            let start = 1_794_000_000.0 + 60.0 * n as f64;
            let mut meta = AudioMetadata::new(start);
            meta.segments.push(AudioSegment::new("mic-0001.enc".into(), Track::Mic, start, start + 10.0, -20.0));
            meta.t_end = Some(iso(start + 10.0));
            meta.transition(AudioStatus::Closed, start + 10.0, None).unwrap();
            store.write_metadata(&meta).unwrap();
            if n % 20 == 0 {
                let mut row = record(1024 + n);
                row.id = meta.id.clone();
                row.t_start = meta.t_start.clone();
                store.save_preview(&meta, &row).unwrap();
            }
        }
        for run in 0..5 {
            let mut args = json!({"q":"PDF 温室", "limit":25});
            let mut previous = Value::Null;
            for label in ["first", "retry", "next"] {
                let start = std::time::Instant::now();
                let pending = uploader.pending_records(owner).await;
                let pending_us = start.elapsed().as_micros();
                assert_eq!(pending.len(), 1024 + 32);
                let result = cache.offline_read(owner, "records.list", &args, pending).await.unwrap();
                let total_us = start.elapsed().as_micros();
                assert_eq!(result["records"].as_array().unwrap().len(), 25);
                if label == "retry" {
                    assert_eq!(result, previous);
                    args["cursor"] = result["next_cursor"].clone();
                }
                assert_eq!(result["records"][0]["id"], if label == "next" { "history-074000" } else { "history-099000" });
                previous = result;
                eprintln!("pending_search run={run} op={label} pending_us={pending_us} total_us={total_us}");
            }
        }
    }

    #[test]
    #[ignore = "manual large-history timing comparison"]
    fn offline_history_large_query() {
        let mut history = OfflineHistory::default();
        for n in 0..100_000 {
            let id = n.to_string();
            let body = if n == 12 { "winter garden" } else { "sample recording" };
            history.rows.insert(id.clone(), OfflineHistory::visible(&json!({"id":id, "t_start":"2026-01-02T08:00:00Z",
                "source":"windows.audio", "title":"Recording", "body":body,"sensitivity":"normal"})).unwrap());
        }
        for (op, args, expected) in [
            ("records.list", json!({"q":"winter"}), 1),
            ("records.list", json!({"limit":50}), 50),
            ("records.sources", json!({}), 1),
        ] {
            let start = std::time::Instant::now();
            let result = history.read(op, &args, vec![], []).unwrap();
            eprintln!("{op} {args}: {:?}", start.elapsed());
            let field = if op == "records.list" { "records" } else { "sources" };
            assert_eq!(result[field].as_array().unwrap().len(), expected);
        }
    }

    #[tokio::test]
    async fn history_only_pages_share_one_checkpoint_and_keep_progress_after_disconnect() {
        for disconnect in [false, true] {
            let dir = tempdir().unwrap();
            let mut cache = ProjectionCache::open(dir.path(), "desk");
            cache.sync_with(|_,_,_| async { reply(json!({"epoch":1,"cursor":5,"write_guard":true})) }).await.unwrap();
            let counter = Arc::new(Counted(cache.cipher.clone(), AtomicUsize::new(0)));
            cache.cipher = counter.clone();
            let result = cache.sync_with(|op, body, _| async move {
                assert_eq!(op, "projection.pull");
                let page = body["desktop_history"]["cursor"].as_str().unwrap_or("0").parse::<usize>().unwrap();
                if disconnect && page == 2 { return Err(DeviceError::Offline); }
                assert!(page < 4);
                let row = json!({"id":format!("row{page}"),"source":"windows.audio","sensitivity":"normal",
                    "t_start":"2026-01-01T12:00:00Z","body":"Autumn garden"});
                reply(json!({"epoch":1,"cursor":5,"write_guard":true,"desktop_history":{
                    "through":10,"records":[row],"next_cursor":(page < 3).then(|| (page+1).to_string())}}))
            }).await;
            assert_eq!(result.is_err(), disconnect);
            let saved = load_snapshot(&cache.cache_path, cache.cipher.as_ref()).unwrap();
            assert_eq!(saved.history.rows.len(), if disconnect {2} else {4});
            assert_eq!(saved.history.next, disconnect.then(|| "2".to_owned()));
            assert_eq!(saved.history.since, if disconnect {0} else {10});
            assert_eq!(counter.1.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn shutdown_keeps_fetched_pages_when_the_next_request_is_cancelled() {
        let dir = tempdir().unwrap();
        let cache = ProjectionCache::open(dir.path(), "desk");
        cache.sync_with(|_,_,_| async { reply(json!({"epoch":1,"cursor":5,"write_guard":true})) }).await.unwrap();
        let waiting = tokio::sync::Notify::new();
        let gate = &waiting;
        let sync = cache.sync_with(|_, body, _| async move {
            if body["desktop_history"]["cursor"] == "more" {
                gate.notify_one();
                return std::future::pending().await;
            }
            reply(json!({"epoch":1,"cursor":5,"write_guard":true,"desktop_history":{"through":10,
                "records":[{"id":"entry","source":"windows.audio","sensitivity":"normal",
                    "t_start":"2026-01-01T12:00:00Z","body":"Autumn garden"}],"next_cursor":"more"}}))
        });
        tokio::select! {
            _ = waiting.notified() => {},
            result = sync => panic!("sync finished before shutdown: {result:?}"),
        }
        assert!(cache.state.read().await.history.pending_checkpoint);
        cache.retire(true).await;
        let saved = load_snapshot(&cache.cache_path, cache.cipher.as_ref()).unwrap();
        assert_eq!(saved.history.rows.len(), 1);
        assert_eq!(saved.history.next.as_deref(), Some("more"));
    }

    #[tokio::test]
    async fn failed_history_append_keeps_previously_saved_withdrawals() {
        for stop in ["shutdown", "offline", "complete"] {
            let dir = tempdir().unwrap();
            let mut cache = ProjectionCache::open(dir.path(), "desk");
            cache.bind_history("fixture").await;
            cache.sync_with(|op, _, _| async move {
                reply(if op == "projection.pull" {
                    json!({"epoch":1,"cursor":5,"write_guard":true,"changes":[
                        {"seq":5,"op":"delete","kind":"record_gone","id":"withdrawn"}]})
                } else { json!({"ok":true}) })
            }).await.unwrap();
            let pending = json!({"id":"withdrawn","source":"windows.audio","sensitivity":"normal",
                "t_start":"2026-01-01T12:00:00Z","body":"Forgotten garden"});
            let filter = json!({"q":"Forgotten"});
            let before = cache.offline_read("fixture","records.list",&filter,vec![pending.clone()]).await.unwrap();
            assert_eq!(before["records"],json!([]));
            let saved = fs::read(&cache.cache_path).unwrap();
            cache.cipher = Arc::new(Unwritable(cache.cipher.clone(), AtomicBool::new(true)));
            let waiting = tokio::sync::Notify::new();
            let gate = &waiting;
            let sync = cache.sync_with(|_, body, _| async move {
                if body["desktop_history"]["cursor"] == "more" {
                    if stop == "offline" { return Err(DeviceError::Offline); }
                    gate.notify_one();
                    return std::future::pending().await;
                }
                reply(json!({"epoch":1,"cursor":5,"write_guard":true,"desktop_history":{"through":10,
                    "records":[{"id":"new","source":"windows.audio","sensitivity":"normal",
                        "t_start":"2026-01-01T13:00:00Z","body":"Autumn"}],
                    "next_cursor":(stop != "complete").then_some("more")}}))
            });
            tokio::select! {
                _ = waiting.notified() => assert_eq!(stop, "shutdown"),
                result = sync => assert_eq!(result.is_ok(), stop == "complete"),
            }
            cache.retire(true).await;
            let reopened = ProjectionCache::open(dir.path(),"desk");
            reopened.bind_history("fixture").await;
            let rows = reopened.offline_read("fixture","records.list",&filter,vec![pending]).await.unwrap();
            assert_eq!(rows["records"],json!([]),"{stop}");
            assert_eq!(fs::read(&cache.cache_path).unwrap(), saved);
        }
    }

    #[tokio::test]
    async fn a_withdrawal_while_appending_history_cannot_keep_an_unsafe_snapshot() {
        let dir = tempdir().unwrap();
        let mut cache = ProjectionCache::open(dir.path(), "desk");
        let day = Local::now().format("%Y-%m-%d").to_string();
        cache.sync_with(|op, _, _| {
            let data = json!({"epoch":1,"cursor":1,"write_guard":true,"changes":[
                {"seq":1,"kind":"day","id":day,"op":"upsert","data":{"date":day,"detail":{"summary":"Fictional"}}}
            ]});
            async move { reply(if op == "projection.pull" { data } else { json!({"ok":true}) }) }
        }).await.unwrap();
        assert!(ProjectionCache::open(dir.path(),"desk").get_day(&day).await.is_some());
        cache.cipher = Arc::new(Unwritable(cache.cipher.clone(), AtomicBool::new(true)));
        cache.sync_with(|op, body, _| {
            assert_eq!(op, "projection.pull", "an unsaved withdrawal cannot be acknowledged");
            let data = if body["desktop_history"]["cursor"] == "more" {
                json!({"epoch":1,"cursor":2,"write_guard":true,"changes":[
                    {"seq":2,"kind":"day","id":day,"op":"delete"}]})
            } else {
                json!({"epoch":1,"cursor":1,"write_guard":true,"desktop_history":{
                    "through":10,"records":[],"next_cursor":"more"}})
            };
            async move { reply(data) }
        }).await.unwrap();
        assert!(!cache.state.read().await.history.pending_checkpoint);
        cache.retire(true).await;
        assert!(ProjectionCache::open(dir.path(),"desk").get_day(&day).await.is_none());
    }

    #[tokio::test]
    async fn shutdown_never_overwrites_a_cache_after_handover() {
        let dir = tempdir().unwrap();
        let old = ProjectionCache::open(dir.path(), "desk");
        old.sync_with(|_,_,_| async { reply(json!({"epoch":1,"cursor":5,"write_guard":true})) }).await.unwrap();
        old.state.write().await.history.pending_checkpoint = true;
        old.retire(false).await;
        let new_owner = ProjectionCache::open(dir.path(), "desk");
        new_owner.clear_all().await;
        old.retire(true).await;
        assert!(!old.cache_path.exists());
    }

    #[tokio::test]
    async fn a_withdrawal_or_demotion_during_history_backfill_cannot_be_undone_by_a_late_page() {
        for denied in [None, Some(DeviceError::PermissionDenied), Some(DeviceError::Revoked)] {
            let dir = tempdir().unwrap();
            let cache = ProjectionCache::open(dir.path(), "desk");
            cache.sync_with(|_,_,_| async { reply(json!({"epoch":1,"cursor":5,"write_guard":true})) }).await.unwrap();
            let receiver = &cache;
            let expected = denied.as_ref();
            let result = cache.sync_with(|op, body, _| async move {
                assert_eq!(op, "projection.pull");
                if body["desktop_history"]["cursor"] == "more" {
                    if expected == Some(&DeviceError::Revoked) { return Err(DeviceError::Revoked); }
                    if expected.is_some() { return Ok(DeviceReply { status:403, via_relay:false, body:json!({}) }); }
                    receiver.handle_push(ProjectionPush::Invalidate(json!({"epoch":1,"to_seq":6,
                        "items":[{"kind":"record_gone","id":"entry"}]}))).await;
                    let saved = load_snapshot(&receiver.cache_path, receiver.cipher.as_ref()).unwrap();
                    assert!(saved.history.rows.is_empty());
                    assert!(saved.history.withdrawn.contains("entry"));
                }
                reply(json!({"epoch":1,"cursor":5,"write_guard":true,"desktop_history":{"through":10,
                    "records":[{"id":"entry","source":"windows.audio","sensitivity":"normal",
                        "t_start":"2026-01-01T12:00:00Z","body":"Autumn garden"}],"next_cursor":"more"}}))
            }).await;
            assert_eq!(result.err(), denied);
            let restart = ProjectionCache::open(dir.path(), "desk");
            assert!(restart.state.read().await.history.rows.is_empty());
        }
    }

    #[tokio::test]
    async fn late_invalidation_preserves_a_pulled_revision_but_a_new_deletion_removes_it() {
        let f: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/desktop-history-replay.json")).unwrap();
        let tmp = tempdir().unwrap();
        let open = || ProjectionCache::open(tmp.path(), "desk");
        let cache = open();
        cache.bind_history("viewer").await;
        let old = &f["initial"]["desktop_history"]["records"][0];
        let fixed = &f["corrected"]["desktop_history"]["records"][0];
        let id = old["id"].as_str().unwrap();
        let params = json!({"id":id});
        // A legacy cache may have a high cursor but no receipt for this row.
        let legacy = ProjectionCache::open(tmp.path(), "legacy");
        legacy.bind_history("viewer").await;
        legacy.sync_with(|op, _, _| std::future::ready(reply(if op == "projection.pull" {
            f["initial"].clone()
        } else { json!({"ok":true}) }))).await.unwrap();
        legacy.handle_push(ProjectionPush::Invalidate(json!({
            "epoch":f["initial"]["epoch"],"to_seq":f["initial"]["cursor"],
            "items":[{"kind":"record_gone","id":id}],
        }))).await;
        assert!(legacy.offline_read("viewer", "records.get", &params, vec![old.clone()]).await.is_none());
        for page in ["initial", "corrected"] {
            cache.sync_with(|op, _, _| std::future::ready(reply(if op == "projection.pull" {
                f[page].clone()
            } else { json!({"ok":true}) }))).await.unwrap();
        }
        assert_eq!(cache.offline_read("viewer", "records.get", &params, vec![]).await.as_ref(), Some(fixed));
        let disk = fs::read(&cache.cache_path).unwrap();
        let generation = cache.generation().await;
        assert!(cache.remember_record(generation, id.to_owned(), old).await);
        cache.handle_push(ProjectionPush::Invalidate(f["late"].clone())).await;
        assert!(cache.get_cached_record(id, false).await.is_none());
        assert!(!cache.remember_record(generation, id.to_owned(), old).await);
        assert_eq!(cache.offline_read("viewer", "records.get", &params, vec![old.clone()]).await.as_ref(), Some(fixed));
        assert!(fs::read(&cache.cache_path).unwrap() == disk, "a duplicate invalidation must not rewrite history");
        drop(cache);
        let cache = open();
        let calls = std::cell::RefCell::new(Vec::new());
        cache.sync_with(|op, body, _| {
            calls.borrow_mut().push(op.to_owned());
            if op == "projection.ack" {
                assert_eq!(body["cursor"], f["corrected"]["cursor"]);
                return std::future::ready(reply(json!({"ok":true})));
            }
            assert_eq!(op, "projection.pull");
            assert_eq!(body["desktop_history"]["since"], f["corrected"]["desktop_history"]["through"]);
            std::future::ready(reply(f["after"].clone()))
        }).await.unwrap();
        assert_eq!(calls.into_inner(), ["projection.ack", "projection.pull"]);
        assert_eq!(cache.offline_read("viewer", "records.get", &params, vec![]).await.as_ref(), Some(fixed));
        // The notice includes a new deletion of a different record. Until the
        // authoritative pull, the two older IDs cannot safely be distinguished.
        cache.handle_push(ProjectionPush::Invalidate(f["mixed"].clone())).await;
        assert!(cache.offline_read("viewer", "records.get", &params, vec![old.clone()]).await.is_none());
        drop(cache);
        let cache = open();
        let pulls = std::cell::RefCell::new(Vec::new());
        cache.sync_with(|op, body, _| {
            if op == "projection.ack" { return std::future::ready(reply(json!({"ok":true}))); }
            assert_eq!(op, "projection.pull");
            assert!(body["desktop_history"]["cursor"].is_null());
            let mut p = pulls.borrow_mut();
            p.push((body["cursor"].as_u64().unwrap(), body["desktop_history"]["since"].as_u64().unwrap()));
            std::future::ready(reply(f[if p.len() == 1 { "next" } else { "recheck" }].clone()))
        }).await.unwrap();
        assert_eq!(pulls.into_inner(), [(6, 2), (9, 1)]);
        assert_eq!(cache.offline_read("viewer", "records.get", &params, vec![old.clone()]).await.as_ref(), Some(fixed));
        cache.handle_push(ProjectionPush::Invalidate(f["gone"].clone())).await;
        assert!(cache.offline_read("viewer", "records.get", &params, vec![old.clone()]).await.is_none());
        drop(cache);
        let reopened = open();
        assert!(reopened.offline_read("viewer", "records.get", &params, vec![old.clone()]).await.is_none());
        assert_eq!(reopened.state.read().await.cursor, f["next"]["cursor"].as_u64().unwrap());
        reopened.sync_with(|op, body, _| {
            if op == "projection.ack" { return std::future::ready(reply(json!({"ok":true}))); }
            assert_eq!(body["desktop_history"]["since"], 3);
            std::future::ready(reply(f["end"].clone()))
        }).await.unwrap();
        assert_eq!(reopened.state.read().await.history.since, 3);
        assert!(reopened.offline_read("viewer", "records.get", &params, vec![old.clone()]).await.is_none());
        assert_eq!(reopened.state.read().await.cursor, f["end"]["cursor"].as_u64().unwrap());
    }

    #[tokio::test]
    async fn desktop_history_survives_restart_then_retracts_before_ack() {
        let f: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/desktop-sync.json")).unwrap();
        let tmp = tempdir().unwrap();
        for page in ["first", "last", "withdrawn"] {
            let cache = ProjectionCache::open(tmp.path(), "test");
            cache.bind_history("fixture").await;
            let result = cache.sync_with(|op, body, _| {
                if op == "projection.ack" {
                    let disk = load_snapshot(&cache.cache_path, cache.cipher.as_ref()).unwrap();
                    if body["cursor"] == f["withdrawn"]["cursor"] { assert!(!disk.history.rows.contains_key(f["original"]["id"].as_str().unwrap())); }
                    return std::future::ready(reply(json!({})));
                }
                assert_eq!(body["desktop_history"]["limit"], f["pageLimit"]);
                if page == "first" && body["desktop_history"]["cursor"] == "pending" {
                    return std::future::ready(Err(DeviceError::Offline));
                }
                if page == "last" { assert_eq!(body["desktop_history"]["cursor"], "pending"); }
                if page == "withdrawn" { assert_eq!(body["desktop_history"]["since"], 2); }
                std::future::ready(reply(f[page].clone()))
            }).await;
            assert_eq!(result.is_ok(), page != "first");
            let mut pending = vec![f["pending"].clone(), f["private"].clone()];
            if page == "withdrawn" { pending.push(f["last"]["desktop_history"]["records"][0].clone()); }
            let rows = cache.offline_read("fixture", "records.list", &json!({ "q": "标牌" }), pending).await.unwrap();
            assert_eq!(rows["offline"], true);
            assert_eq!(rows["records"].as_array().unwrap().len(), if page == "last" { 2 } else { 1 });
        }
        let cache = ProjectionCache::open(tmp.path(), "test");
        cache.bind_history("other").await;
        assert!(cache.state.read().await.history.rows.is_empty());
    }

    #[tokio::test]
    async fn server_upgrade_enables_protected_writes_without_trusting_disk_cache() {
        let fixture: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/desktop-sync.json")).unwrap();
        let tmp = tempdir().unwrap();
        let cache = ProjectionCache::open(tmp.path(), "test");
        for (page, expected) in [("legacy", false), ("protected", true)] {
            cache.sync_with(|op, _, _| std::future::ready(reply(if op == "projection.pull" {
                fixture[page].clone()
            } else { json!({ "ok": true }) }))).await.unwrap();
            assert_eq!(cache.write_guard().await, Some(expected));
        }
        assert!(ProjectionCache::open(tmp.path(), "test").write_guard().await.is_none());
    }

}
