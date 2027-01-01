use super::{
    files::{sharing_violation, Error},
    state::{self, Row, State, Task},
};
use crate::{
    audio::{logic::{valid_id, AudioMetadata}, store::{AudioStore, StoreError}},
    config::{atomic_write, read_device_id, read_token},
    device::{projection::ProjectionCache, session::DeviceSession},
    transcribe::launcher::WorkerLock,
    uploader::Uploader,
    AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashSet}, fs, future::Future, path::Path, sync::Arc, time::Duration};
use tauri::{AppHandle, Emitter, EventTarget, Listener, Manager};
use tokio::sync::{oneshot, watch};

const SYNC_FILE: &str = "segment-cut-sync.json";
const TIMEOUT: Duration = Duration::from_secs(15);

enum Channel {
    Local { client: reqwest::Client, base: String, token: String },
    Remote(Arc<DeviceSession>),
}

struct Link {
    channel: Channel,
    hub: String,
    device: String,
}

impl Link {
    async fn send(&self, operation: &str, path: &str, role: &str, mut body: Value) -> Option<Value> {
        body["v"] = json!(1);
        body["capability"] = json!("audio_cut_v1");
        body["role"] = json!(role);
        match &self.channel {
            Channel::Local { client, base, token } => {
                let reply = client.post(format!("{base}{path}")).bearer_auth(token).json(&body).send().await.ok()?;
                if reply.status().as_u16() != 200 { return None; }
                reply.json().await.ok()
            }
            Channel::Remote(session) => {
                let reply = session.send(operation, body, TIMEOUT).await.ok()?;
                (reply.status == 200).then_some(reply.body)
            }
        }
    }

    async fn pull(&self, role: &str, after: u64, pending: Option<&str>) -> Option<Page> {
        let mut body = json!({"after":after});
        if let Some(op) = pending { body["pending"] = json!(op); }
        serde_json::from_value(self.send("audio.cut.pull", "/v1/audio/cut/pull", role, body).await?).ok()
    }
}

#[derive(Deserialize)]
struct Page {
    head: u64,
    decision: Option<Decision>,
    entry: Option<Entry>,
}

#[derive(Deserialize)]
struct Decision {
    op: String,
    state: String,
    prepare: Vec<Task>,
}

#[derive(Deserialize)]
struct Entry {
    op: String,
    target: String,
    role: String,
    seq: u64,
    receipt: String,
    phase: Phase,
    reset: Option<bool>,
    roots: Option<Vec<Row>>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase { Pending, Blocked, Switched, Cleaned }

impl Entry {
    async fn report(&mut self, link: &Link, next: Phase) -> Option<()> {
        let reply = link.send("audio.cut.progress", "/v1/audio/cut/progress", &self.role, json!({
            "op":self.op,"seq":self.seq,"receipt":self.receipt,"phase":next,
        })).await?;
        if reply["op"] != self.op || reply["seq"] != self.seq { return None; }
        self.phase = serde_json::from_value(reply["phase"].clone()).ok()?;
        Some(())
    }

    async fn error(&self, link: &Link, code: &str) {
        if self.phase != Phase::Cleaned {
            let _ = link.send("audio.cut.progress", "/v1/audio/cut/progress", &self.role, json!({
                "op":self.op,"seq":self.seq,"receipt":self.receipt,"phase":self.phase,"error_code":code,
            })).await;
        }
    }

    fn matches(&self, link: &Link, role: &str, cursor: u64) -> bool {
        self.target == link.device && self.role == role && Some(self.seq) == cursor.checked_add(1)
            && valid_id(&self.op) && !self.receipt.is_empty()
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Cursor { recorder: u64, viewer: u64 }
type Cursors = BTreeMap<String, Cursor>;

fn error_code(error: &Error) -> &'static str {
    match error {
        Error::Store(StoreError::Busy) => "busy",
        Error::Store(StoreError::Io(error)) if sharing_violation(error) => "busy",
        Error::Store(StoreError::Io(_)) => "storage",
        Error::Store(StoreError::Crypto) => "key_unavailable",
        _ => "needs_review",
    }
}

/// Takes the replaced version off the screen. Without a recording, everything from the old projection goes.
fn withdraw(app: &AppHandle, roots: &[String], origin: Option<&str>) {
    crate::panel::invalidate(app);
    let _ = app.emit("segment-cut-withdraw", json!({
        "all":origin.is_none(),"roots":roots,"origins":origin.into_iter().collect::<Vec<_>>(),
    }));
}

async fn withdraw_window(app: &AppHandle, label: &str, event: &str, mut body: Value) -> bool {
    let closed = || app.get_window(label).is_none();
    if closed() { return true; }

    let ticket = format!("{:032x}", rand::random::<u128>());
    body["ticket"] = json!(ticket);
    let expected = json!(ticket).to_string();
    let (ack, mut confirmed) = oneshot::channel();
    let ack = std::sync::Mutex::new(Some(ack));
    let listener = app.listen("segment-cut-withdrawn", move |event| {
        if event.payload() == expected {
            if let Some(ack) = ack.lock().unwrap().take() { let _ = ack.send(()); }
        }
    });
    let done = if app.emit_to(EventTarget::window(label), event, body).is_ok() {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                tokio::select! {
                    result = &mut confirmed => return result.is_ok(),
                    _ = tokio::time::sleep(Duration::from_millis(100)) => if closed() { return true; },
                }
            }
        }).await.unwrap_or_else(|_| closed())
    } else {
        closed()
    };
    app.unlisten(listener);
    done
}

pub(crate) async fn withdraw_viewer_windows(app: &AppHandle) -> bool {
    crate::panel::clear_cached_reads();
    let (reader, panel) = tokio::join!(
        withdraw_window(app, crate::window::WINDOW_LABEL, "segment-cut-withdraw",
            json!({ "all":true, "roots":[], "origins":[] })),
        withdraw_window(app, crate::panel::LABEL, "panel-cache-invalidated", json!({})),
    );
    reader && panel
}

/// While a deletion is only being prepared the sound has to stop, but open drafts and share previews stay.
fn stop_playback(app: &AppHandle, root: &str, origin: &str) {
    let _ = app.emit("segment-cut-withdraw", json!({
        "all":false,"roots":[root],"origins":[origin],"playback_only":true,
    }));
}

fn recordings(store: &AudioStore) -> Vec<(AudioMetadata, State)> {
    store.cut_conversations().map(|scan| scan.conversations.into_iter().filter_map(|meta| {
        let state = state::load(store, &meta).ok()?;
        Some((meta, state))
    }).collect()).unwrap_or_default()
}

pub(crate) fn recover_at_launch(app: &AppHandle, dir: &Path) {
    let Ok(Some(store)) = AudioStore::open_existing(dir) else { return };
    let Ok(Some(_lock)) = WorkerLock::try_acquire(dir) else { return };
    for (meta, mut state) in recordings(&store) {
        if store.cut_fenced(&meta) {
            let roots = state.pending.as_ref().map_or_else(Vec::new, |p| vec![p.root.clone()]);
            if state::recover(&store, &meta, &mut state, &mut || {}).unwrap_or(false) {
                withdraw(app, &roots, Some(&meta.id));
            }
        }
    }
}

async fn decide(
    link: &Link, decision: Decision, store: &AudioStore, data_dir: &Path, app: &AppHandle, uploader: &Uploader, reported: &mut HashSet<String>,
) {
    if !valid_id(&decision.op) { return; }
    if decision.state == "cancelled" || decision.state == "expired" {
        let Ok(Some(_lock)) = WorkerLock::try_acquire(data_dir) else { return };
        for (meta, mut saved) in recordings(store) {
            let _ = state::abort(store, &meta, &mut saved, &link.hub, &link.device, &decision.op);
        }
        reported.remove(&decision.op);
        return;
    }
    let [task] = decision.prepare.as_slice() else { return };
    if decision.state != "preview" || reported.contains(&decision.op) { return; }
    let delivery = uploader.lock_delivery().await;
    // Reads and rewrites whole recordings.
    let proof = tokio::task::block_in_place(|| {
        let _lock = WorkerLock::try_acquire(data_dir)?.ok_or(StoreError::Busy)?;
        let meta = store.cut_origin(&task.origin)?.ok_or(Error::NeedsReview)?;
        let mut saved = state::load(store, &meta)?;
        state::prepare(store, &meta, &mut saved, &link.hub, &link.device, &decision.op, task,
            || stop_playback(app, &task.root, &meta.id), &mut || {})
    });
    drop(delivery);
    match proof {
        Ok(proof) => {
            let reply = link.send("audio.cut.progress", "/v1/audio/cut/progress", "recorder", json!({
                "op":decision.op,"phase":"prepared","ticket":task.ticket,
                "proofs":[{"root":task.root,"manifest":task.manifest,"generation":task.generation,"proof":proof}],
            })).await;
            if reply.is_some_and(|r| r["op"] == decision.op && r["phase"] == "prepared") {
                reported.insert(decision.op);
            }
        }
        Err(error) => eprintln!("segment cut preparation {}", error_code(&error)),
    }
}

async fn apply(
    data_dir: &Path, uploader: &Uploader, link: &Link, store: &AudioStore, entry: &mut Entry,
    installed: impl Fn(&[String], &str),
) -> Option<()> {
    let Some([row]) = entry.roots.as_deref() else {
        entry.error(link, "needs_review").await;
        return None;
    };
    let found = store.cut_origin(&row.origin);
    // Reported cleaned before, and the recording has gone since, for example when its retention period ended.
    // Nothing is left to do here, and a replay must not hold up the cuts after it.
    if entry.phase == Phase::Cleaned && matches!(found, Ok(None)) { return Some(()); }
    let loaded = found.ok().flatten().and_then(|meta| {
        let saved = state::load(store, &meta).ok()?;
        Some((meta, saved))
    });
    let Some((meta, saved)) = loaded else {
        entry.error(link, "needs_review").await;
        return None;
    };
    let finished = saved.receipt.as_ref().is_some_and(|(op, seq, _)| *op == entry.op && *seq == entry.seq);
    let commit = if finished {
        None
    } else {
        match state::validate_commit(&saved, &meta, &link.hub, &link.device, &entry.op, row, entry.seq) {
            Ok(commit) => Some(commit),
            Err(error) => {
                entry.error(link, error_code(&error)).await;
                return None;
            }
        }
    };
    let roots = row.versions.clone();
    if entry.phase == Phase::Pending { entry.report(link, Phase::Blocked).await?; }
    if let Some(commit) = commit {
        if uploader.withdraw_versions(&roots).await.is_err() {
            entry.error(link, "storage").await;
            return None;
        }
        let applied = tokio::task::block_in_place(|| {
            let _lock = WorkerLock::try_acquire(data_dir)?.ok_or(StoreError::Busy)?;
            let mut saved = state::load(store, &meta)?;
            saved.pending.as_mut().ok_or(Error::NeedsReview)?.commit = Some(commit);
            state::save(store, &meta, &saved)?;
            state::install(store, &meta, &mut saved, &mut || {})
        });
        if let Err(error) = applied {
            entry.error(link, error_code(&error)).await;
            return None;
        }
        installed(&roots, &meta.id);
    } else {
        // A crash can occur after publishing the index but before removing the file journal.
        let recovered = tokio::task::block_in_place(|| {
            let _lock = WorkerLock::try_acquire(data_dir)?.ok_or(StoreError::Busy)?;
            state::recover(store, &meta, &mut state::load(store, &meta)?, &mut || {})
        });
        if let Err(error) = recovered {
            entry.error(link, error_code(&error)).await;
            return None;
        }
    }
    if entry.phase == Phase::Blocked { entry.report(link, Phase::Switched).await?; }
    if entry.phase == Phase::Switched { entry.report(link, Phase::Cleaned).await?; }
    if entry.phase != Phase::Cleaned { return None; }
    let _lock = WorkerLock::try_acquire(data_dir).ok()??;
    let mut saved = state::load(store, &meta).ok()?;
    saved.receipt = Some((entry.op.clone(), entry.seq, true));
    state::save(store, &meta, &saved).ok()
}

async fn viewer<F: Future<Output = bool>>(link: &Link, entry: &mut Entry, withdraw: impl FnOnce() -> F) -> Option<()> {
    if entry.reset != Some(true) || entry.roots.is_some() { return None; }
    if entry.phase == Phase::Pending { entry.report(link, Phase::Blocked).await?; }
    if entry.phase == Phase::Blocked {
        if !withdraw().await {
            entry.error(link, "storage").await;
            return None;
        }
        entry.report(link, Phase::Switched).await?;
    }
    if entry.phase == Phase::Switched { entry.report(link, Phase::Cleaned).await?; }
    (entry.phase == Phase::Cleaned).then_some(())
}

async fn tick(app: &AppHandle, app_state: &AppState, link: &Link, cursors: &mut Cursors, reported: &mut HashSet<String>) {
    let dir = &app_state.paths.data_dir;
    let key = format!("{}|{}", link.hub, link.device);
    if let Ok(Some(store)) = AudioStore::open_existing(dir) {
        let mut pending: Vec<_> = tokio::task::block_in_place(|| {
            recover_at_launch(app, dir);
            recordings(&store)
        }).into_iter().filter_map(|(_, state)| {
            let p = state.pending?;
            (p.hub == link.hub && p.device == link.device && p.commit.is_none()).then_some(p.op)
        }).collect();
        pending.sort_unstable();
        pending.dedup();
        for op in pending {
            let cursor = cursors.entry(key.clone()).or_default().recorder;
            if let Some(page) = link.pull("recorder", cursor, Some(&op)).await {
                if let Some(decision) = page.decision { decide(link, decision, &store, dir, app, &app_state.uploader, reported).await; }
            }
        }
        for _ in 0..20 {
            let cursor = cursors.entry(key.clone()).or_default().recorder;
            let Some(page) = link.pull("recorder", cursor, None).await else { break };
            if let Some(decision) = page.decision { decide(link, decision, &store, dir, app, &app_state.uploader, reported).await; }
            let Some(mut entry) = page.entry else { break };
            if !entry.matches(link, "recorder", cursor) || apply(dir, &app_state.uploader, link, &store, &mut entry, |roots, origin| {
                withdraw(app, roots, Some(origin));
            }).await.is_none() { break; }
            reported.remove(&entry.op);
            if !advance(dir, cursors, &key, |cursor| cursor.recorder = entry.seq) { break; }
            if page.head <= entry.seq { break; }
        }
    }
    sync_viewer(dir, link, cursors, &key, || async {
        if !withdraw_viewer_windows(app).await { return false; }
        if matches!(link.channel, Channel::Local { .. }) { return true; }
        let cache = app_state.remote.projection().await.filter(|cache| cache.belongs_to(dir, &link.hub));
        if let Some(cache) = cache {
            cache.withdraw_for_cut().await.is_ok()
        } else {
            ProjectionCache::inactive_file_space(dir, &link.hub, true).is_ok()
        }
    }).await;
}

async fn sync_viewer<F: Future<Output = bool>>(dir: &Path, link: &Link, cursors: &mut Cursors, key: &str, mut withdraw: impl FnMut() -> F) {
    for _ in 0..20 {
        let cursor = cursors.entry(key.to_owned()).or_default().viewer;
        let Some(page) = link.pull("viewer", cursor, None).await else { break };
        let Some(mut entry) = page.entry else { break };
        if !entry.matches(link, "viewer", cursor) || viewer(link, &mut entry, &mut withdraw).await.is_none() { break; }
        if !advance(dir, cursors, key, |cursor| cursor.viewer = entry.seq) { break; }
        if page.head <= entry.seq { break; }
    }
}

/// Moves past an entry only once that is on disk. A recording keeps only its latest receipt, so after a restart an
/// older entry whose progress was lost could no longer be recognised as done and would hold up every later cut.
fn advance(dir: &Path, cursors: &mut Cursors, key: &str, step: impl FnOnce(&mut Cursor)) -> bool {
    let mut next = cursors.clone();
    step(next.entry(key.to_owned()).or_default());
    let saved = serde_json::to_vec(&next).is_ok_and(|bytes| atomic_write(&dir.join(SYNC_FILE), &bytes).is_ok());
    if saved { *cursors = next; }
    saved
}

async fn link(state: &AppState, client: &reqwest::Client) -> Option<Link> {
    if state.remote.is_remote().await {
        let session = state.remote.session().await?;
        if session.is_frozen().await { return None; }
        return Some(Link { hub: session.hub_id().await, device: session.device_id().await, channel: Channel::Remote(session) });
    }
    let dir = &state.paths.data_dir;
    let device = read_device_id(dir)?;
    let token = read_token(dir)?;
    let base = format!("http://127.0.0.1:{}", state.hub.ready_port()?);
    let hello: Value = client.get(format!("{base}/v1/device/hello")).send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
    let hub = hello["hub_id"].as_str()?.to_owned();
    Some(Link { hub, device, channel: Channel::Local { client: client.clone(), base, token } })
}

pub(crate) fn viewer_visible(app: &AppHandle) -> bool {
    app.windows().values().any(|window| window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false))
}

pub(crate) async fn run(app: AppHandle, state: Arc<AppState>, mut shutdown: watch::Receiver<bool>) {
    let Ok(client) = reqwest::Client::builder().no_proxy().timeout(TIMEOUT).build() else { return };
    let mut cursors = fs::read(state.paths.data_dir.join(SYNC_FILE)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    let mut reported = HashSet::new();
    while !*shutdown.borrow() {
        let remote = state.remote.is_remote().await;
        if let Some(_audio_job) = state.remote.try_audio_job() {
            if let Some(link) = link(&state, &client).await {
                tick(&app, &state, &link, &mut cursors, &mut reported).await;
            }
        }
        let visible = viewer_visible(&app);
        let seconds = match (remote, visible) { (true, true) | (false, false) => 15, (true, false) => 60, (false, true) => 1 };
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(seconds)) => {},
            result = shutdown.changed() => if result.is_err() { break; },
        }
    }
}

#[cfg(test)]
mod tests;
