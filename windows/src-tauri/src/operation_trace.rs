//! Best-effort diagnostics owned by the Windows collector process. Business data and receipts do
//! not depend on this file or on publishing a diagnostic batch.

use crate::capture_state::{CaptureAttrs, Observation};
use crate::config::{atomic_write, read_device_id, read_token};
use crate::device::{
    binding::{read_hub_binding, read_remote_link, BindingPhase},
    session::{DeviceError, DeviceSession},
    switch::RemoteCoordinator,
};
use crate::outbox::{default_cipher, OutboxCipher};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

const BUTTON_RETENTION_MS: i64 = 7 * 86_400_000;
const MAX_BUTTONS: usize = 512;
const BUTTON_FILE: &str = "windows-diagnostic-buttons.dpapi";
const BUTTON_REGISTRY: &str = include_str!("../../../packages/diagnostics/button-ids.json");
static BUTTON_LOCK: Mutex<()> = Mutex::new(());
static BUTTON_IDS: std::sync::LazyLock<Value> =
    std::sync::LazyLock::new(|| serde_json::from_str(BUTTON_REGISTRY).expect("diagnostic button registry"));

fn known_button(button: &str) -> bool {
    BUTTON_IDS["oneOf"].as_array().is_some_and(|entries| entries.iter().any(|entry| entry["const"] == button))
}

#[derive(Serialize, Deserialize)]
struct ButtonPress {
    at_ms: i64,
    button: String,
}

#[derive(Default, Serialize, Deserialize)]
struct ButtonHistory {
    presses: Vec<ButtonPress>,
    gap: Option<(i64, i64)>,
}

impl ButtonHistory {
    fn prune(&mut self, at: i64) -> bool {
        let cutoff = at - BUTTON_RETENTION_MS;
        let before = self.presses.len();
        self.presses.retain(|press| press.at_ms > cutoff && known_button(&press.button));
        let previous_gap = self.gap;
        self.gap = self.gap.and_then(|(from, to)| (to > cutoff).then_some((from.max(cutoff + 1), to)));
        before != self.presses.len() || previous_gap != self.gap
    }

    fn push(&mut self, button: &str, at_ms: i64) {
        self.presses.push(ButtonPress { at_ms, button: button.into() });
        self.presses.sort_by_key(|press| press.at_ms);
        if self.presses.len() > MAX_BUTTONS {
            let at = self.presses.remove(0).at_ms;
            self.gap = Some(self.gap.map_or((at, at), |(from, to)| (from.min(at), to.max(at))));
        }
    }

    fn recent(&self, from: i64, to: i64, at: i64) -> (Vec<String>, bool) {
        let mut presses = self.presses.iter().rev().filter(|press| (from..=to).contains(&press.at_ms));
        let buttons = presses.by_ref().take(8).map(|press| press.button.clone()).collect();
        let gap = self.gap.is_some_and(|(start, end)| start <= to && end >= from);
        (buttons, gap || presses.next().is_some() || from < at - BUTTON_RETENTION_MS)
    }
}

// Separate from the publishing journal: a Hub receipt or a backend switch cannot erase the local report.
fn with_buttons<T>(
    dir: &Path, at: i64, change: impl FnOnce(&mut ButtonHistory) -> (T, bool),
) -> Option<T> {
    let _lock = BUTTON_LOCK.lock().ok()?;
    let path = dir.join(BUTTON_FILE);
    let cipher = default_cipher();
    let (mut history, unreadable) = match std::fs::metadata(&path) {
        Ok(meta) if meta.is_file() && meta.len() <= MAX_FILE_BYTES => {
            let decoded = std::fs::read(&path).ok()
                .and_then(|bytes| cipher.decrypt(&bytes).ok())
                .and_then(|bytes| serde_json::from_slice::<ButtonHistory>(&bytes).ok());
            let unreadable = decoded.is_none();
            (decoded.unwrap_or_default(), unreadable)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (ButtonHistory::default(), false),
        _ => return None,
    };
    if unreadable {
        history.gap = Some((at - BUTTON_RETENTION_MS + 1, at));
    }
    let expired = history.prune(at);
    let (value, changed) = change(&mut history);
    if unreadable || expired || changed {
        let bytes = serde_json::to_vec(&history).ok()?;
        atomic_write(&path, &cipher.encrypt(&bytes).ok()?).ok()?;
    }
    Some(value)
}

pub(crate) fn recent_buttons(dir: &Path, from: i64, to: i64) -> (Vec<String>, bool) {
    let at = now();
    with_buttons(dir, at, |history| (history.recent(from, to, at), false)).unwrap_or((Vec::new(), true))
}

const MAX_PENDING: usize = 1024;
const MAX_ACTIVE: usize = 128;
const MAX_FILE_BYTES: u64 = 1024 * 1024;
const BATCH_SIZE: usize = 64;
const RETENTION_MS: i64 = 30 * 86_400_000;
const CAPTURE_SAMPLE_INTERVAL_MS: u64 = 86_400_000;
const STORAGE_FILE: &str = "windows-operation-traces.dpapi";
pub(crate) const CONTEXT_BYTES: usize = 128;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Scope {
    generation: u64,
    hub: Option<String>,
    device: String,
}

impl Scope {
    pub(crate) fn current(dir: &Path) -> Option<Self> {
        let binding = read_hub_binding(dir).ok()?;
        let (hub, device) = match binding.phase {
            BindingPhase::Local => (None, read_device_id(dir)?),
            BindingPhase::Committed => {
                let remote = binding.active_remote()?;
                let link = read_remote_link(dir, &remote.hub_id).ok()?;
                if link.hub_pk != remote.hub_pk || link.frozen {
                    return None;
                }
                (Some(remote.hub_id.clone()), link.device_id)
            }
            _ => return None,
        };
        (device.starts_with("win-") && crate::device::envelope::is_valid_device_id(&device))
            .then_some(Self {
                generation: binding.generation,
                hub,
                device,
            })
    }

    pub(crate) fn local(dir: &Path, device: &str) -> Option<Self> {
        Self::current(dir).filter(|scope| scope.hub.is_none() && scope.device == device)
    }

    pub(crate) async fn remote(dir: &Path, session: &DeviceSession) -> Option<Self> {
        if session.is_frozen().await {
            return None;
        }
        let hub = session.hub_id().await;
        let device = session.device_id().await;
        Self::current(dir).filter(|scope| {
            scope.generation == session.generation()
                && scope.hub.as_deref() == Some(&hub)
                && scope.device == device
        })
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) enum Operation {
    #[serde(rename = "capture.state")]
    CaptureState,
    #[serde(rename = "sync.upload")]
    Upload,
    #[serde(rename = "audio.transcribe")]
    Transcribe,
    #[serde(rename = "plugin.run")]
    Plugin,
    /// Only a backend that says so takes these, see `supports_buttons`.
    #[serde(rename = "ui.button")]
    Button,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    Queued,
    Requeued,
    Processing,
    Sending,
    Acknowledged,
    Interrupted,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ErrorCode {
    Network,
    Timeout,
    Storage,
    StorageBusy,
    InvalidInput,
    Permission,
    Unknown,
    Interrupted,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Outcome {
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Abandoned,
    Unknown,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Intent,
    Accepted,
    Attempt,
    State,
    Error,
    Result,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(crate) struct Attrs {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicates: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejected: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Context {
    trace_key: String,
    operation: Operation,
    seq: u64,
}

impl Context {
    pub(crate) fn attach(context: Option<Self>, body: &mut Value) {
        if let (Some(context), Some(body)) = (context, body.as_object_mut()) {
            body.insert("operation_context".into(), serde_json::json!(context));
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Event {
    #[serde(flatten)]
    context: Context,
    at_ms: i64,
    phase: Phase,
    outcome: Outcome,
    attrs: EventAttrs,
}

impl Event {
    fn is_button(&self) -> bool {
        self.context.operation == Operation::Button
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
enum EventAttrs {
    Capture(CaptureAttrs),
    Button { button_id: String },
    Trace(Attrs),
}

#[derive(Clone, Deserialize, Serialize)]
struct OpenTrace {
    operation: Operation,
    seq: u64,
    attempts: u64,
    at_ms: i64,
    /// Local lookup only. Neither the record ID nor this digest goes into an event.
    upload: Option<[u8; 32]>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Gap {
    id: String,
    from_ms: i64,
    to_ms: i64,
    dropped: u64,
}

#[derive(Clone, Serialize)]
struct Batch {
    events: Vec<Event>,
    gaps: Vec<Gap>,
}

impl Batch {
    fn has_buttons(&self) -> bool {
        self.events.iter().any(Event::is_button)
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct CaptureSample {
    at_ms: i64,
    attrs: CaptureAttrs,
}

#[derive(Clone, Deserialize, Serialize)]
struct Ledger {
    scope: Scope,
    events: VecDeque<Event>,
    active: BTreeMap<String, OpenTrace>,
    pending_gap: Option<Gap>,
    /// Once exposed to the network this ID and its counts must stay immutable until acknowledged.
    sent_gap: Option<Gap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_ref_salt: Option<[u8; 32]>,
    // Keep recent samples after receipts and restarts so unchanged values remain deduplicated.
    #[serde(default, skip_serializing_if = "VecDeque::is_empty")]
    capture_states: VecDeque<CaptureSample>,
}

fn key() -> String {
    format!("{:032x}", rand::random::<u128>())
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Ledger {
    fn expire(&mut self, at: i64) -> bool {
        let cutoff = at - RETENTION_MS;
        let counts = (self.events.len(), self.active.len(), self.capture_states.len());
        let button_cutoff = at - BUTTON_RETENTION_MS;
        self.events.retain(|e| e.at_ms > if e.is_button() { button_cutoff } else { cutoff });
        self.active.retain(|_, trace| trace.at_ms > cutoff);
        self.capture_states.retain(|sample| at.abs_diff(sample.at_ms) < CAPTURE_SAMPLE_INTERVAL_MS);
        let mut changed = counts != (self.events.len(), self.active.len(), self.capture_states.len());
        for slot in [&mut self.pending_gap, &mut self.sent_gap] {
            if slot.as_ref().is_some_and(|g| g.from_ms <= cutoff) {
                *slot = None;
                changed = true;
            }
        }
        changed
    }

    fn new(scope: Scope) -> Self {
        Self {
            scope,
            events: VecDeque::new(),
            active: BTreeMap::new(),
            pending_gap: None,
            sent_gap: None,
            source_ref_salt: None,
            capture_states: VecDeque::new(),
        }
    }

    fn event(
        &mut self,
        key: &str,
        phase: Phase,
        outcome: Outcome,
        mut attrs: Attrs,
    ) -> Option<Context> {
        let trace = self.active.get_mut(key)?;
        trace.seq += 1;
        trace.at_ms = trace.at_ms.max(now());
        if phase == Phase::Attempt {
            trace.attempts += 1;
            attrs.attempt = Some(trace.attempts);
        }
        let context = Context {
            trace_key: key.into(),
            operation: trace.operation,
            seq: trace.seq,
        };
        self.events.push_back(Event {
            context: context.clone(),
            at_ms: trace.at_ms,
            phase,
            outcome,
            attrs: EventAttrs::Trace(attrs),
        });
        if phase == Phase::Result {
            self.active.remove(key);
        }
        Some(context)
    }

    fn observe_capture(&mut self, at_ms: i64, observation: Observation<'_>) -> bool {
        let attrs = observation.attrs(&mut self.source_ref_salt);
        if self.capture_states.iter().any(|sample| {
            sample.attrs.same_control(&attrs)
                && sample.attrs.value == attrs.value
                && at_ms.abs_diff(sample.at_ms) < CAPTURE_SAMPLE_INTERVAL_MS
        }) {
            return false;
        }
        self.capture_states
            .retain(|sample| !sample.attrs.same_control(&attrs));
        if self.capture_states.len() >= MAX_PENDING {
            self.capture_states.pop_front();
        }
        self.capture_states.push_back(CaptureSample { at_ms, attrs: attrs.clone() });
        self.observation(Operation::CaptureState, at_ms, EventAttrs::Capture(attrs));
        true
    }

    /// One finished event that belongs to no running work.
    fn observation(&mut self, operation: Operation, at_ms: i64, attrs: EventAttrs) {
        let trace_key = key();
        self.events.push_back(Event {
            context: Context { trace_key: trace_key.clone(), operation, seq: 1 },
            at_ms,
            phase: Phase::Result,
            outcome: Outcome::Succeeded,
            attrs,
        });
        self.bound(&trace_key);
    }

    fn bound(&mut self, keep: &str) {
        while self.events.len() > MAX_PENDING || self.active.len() > MAX_ACTIVE {
            let evicted = if self.active.len() > MAX_ACTIVE {
                self.active
                    .iter()
                    .filter(|(key, _)| key.as_str() != keep)
                    .min_by_key(|(_, trace)| trace.at_ms)
                    .map(|(key, _)| key.clone())
            } else {
                self.events
                    .front()
                    .map(|event| event.context.trace_key.clone())
            };
            let Some(key) = evicted else { break };
            if let Some(trace) = self.active.remove(&key) {
                if !self.events.iter().any(|e| e.context.trace_key == key) {
                    self.note_gap(trace.at_ms);
                }
            }
            // Evict a whole pending trace so the remainder never starts after a lost prefix.
            let mut remaining = VecDeque::new();
            while let Some(event) = self.events.pop_front() {
                if event.context.trace_key == key {
                    self.note_gap(event.at_ms);
                } else {
                    remaining.push_back(event);
                }
            }
            self.events = remaining;
        }
    }

    fn note_gap(&mut self, at_ms: i64) {
        let gap = self.pending_gap.get_or_insert_with(|| Gap {
            id: key(),
            from_ms: at_ms,
            to_ms: at_ms,
            dropped: 0,
        });
        gap.from_ms = gap.from_ms.min(at_ms);
        gap.to_ms = gap.to_ms.max(at_ms);
        gap.dropped = gap.dropped.saturating_add(1).min(i32::MAX as u64);
    }
}

pub(crate) struct Journal {
    dir: PathBuf,
    // Some(None) means the spool was read and did not contain any usable data.
    ledger: Mutex<Option<Option<Ledger>>>,
}

impl Journal {
    pub(crate) fn new(dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            dir,
            ledger: Mutex::new(None),
        })
    }

    fn read(&self) -> Option<(Ledger, bool)> {
        let path = self.dir.join(STORAGE_FILE);
        let metadata = std::fs::symlink_metadata(&path).ok()?;
        if !metadata.is_file()
            || crate::config::is_redirected(&metadata)
            || metadata.len() > MAX_FILE_BYTES
        {
            return None;
        }
        let cipher = default_cipher();
        let bytes = cipher.decrypt(&std::fs::read(path).ok()?).ok()?;
        let mut ledger: Ledger = serde_json::from_slice(&bytes).ok()?;
        let expired = ledger.expire(now());
        // The old process lost these worker results. Upload traces can resume from their saved batch.
        let open: Vec<_> = ledger
            .active
            .iter()
            .filter(|(_, trace)| trace.operation != Operation::Upload)
            .map(|(key, _)| key.clone())
            .collect();
        let recovered = expired || !open.is_empty();
        for key in open {
            ledger.event(
                &key,
                Phase::Result,
                Outcome::Abandoned,
                Attrs {
                    status: Some(Status::Interrupted),
                    error_code: Some(ErrorCode::Interrupted),
                    ..Attrs::default()
                },
            );
        }
        ledger.bound("");
        Some((ledger, recovered))
    }

    fn save(&self, ledger: &Ledger) -> Option<()> {
        let encoded = serde_json::to_vec(ledger).ok()?;
        let encrypted = default_cipher().encrypt(&encoded).ok()?;
        if encrypted.len() as u64 > MAX_FILE_BYTES {
            return None;
        }
        atomic_write(&self.dir.join(STORAGE_FILE), &encrypted).ok()
    }

    fn update<T>(
        &self,
        scope: &Scope,
        mutate: impl FnOnce(&mut Ledger) -> Option<(T, bool)>,
    ) -> Option<T> {
        let mut saved = self.ledger.lock().ok()?;
        if Scope::current(&self.dir).as_ref() != Some(scope) {
            return None;
        }
        if saved.is_none() {
            let existing = if let Some((ledger, recovered)) = self.read() {
                if recovered && &ledger.scope == scope {
                    self.save(&ledger)?;
                }
                Some(ledger)
            } else {
                None
            };
            *saved = Some(existing);
        }
        let existing = saved.as_mut()?;
        let mut candidate = existing
            .as_ref()
            .filter(|ledger| &ledger.scope == scope)
            .cloned()
            .unwrap_or_else(|| Ledger::new(scope.clone()));
        let expired = candidate.expire(now());
        let mutation = mutate(&mut candidate);
        if expired || mutation.as_ref().is_some_and(|(_, dirty)| *dirty) ||
            existing.as_ref().is_some_and(|stored| stored.scope != *scope) {
            self.save(&candidate)?;
            *existing = Some(candidate);
        }
        mutation.map(|(value, _)| value)
    }

    pub(crate) fn start(
        self: &Arc<Self>,
        scope: Option<Scope>,
        operation: Operation,
    ) -> Option<Trace> {
        self.start_inner(scope?, operation, None, None)
    }

    pub(crate) fn observe_capture<'a>(
        &self,
        scope: &Scope,
        observations: impl IntoIterator<Item = (i64, Observation<'a>)>,
    ) {
        self.update(scope, |ledger| {
            let mut dirty = false;
            for (at_ms, observation) in observations {
                dirty |= ledger.observe_capture(at_ms, observation);
            }
            Some(((), dirty))
        });
    }

    pub(crate) fn observe_current_capture(&self, observation: Observation<'_>) {
        let at_ms = now();
        if let Some(scope) = Scope::current(&self.dir) {
            self.observe_capture(&scope, [(at_ms, observation)]);
        }
    }

    /// Writes two files: call it away from the window's thread.
    pub(crate) fn note_button(&self, button: &str) {
        if !known_button(button) {
            return;
        }
        let at = now();
        // The button may be about to leave or change the backend it belongs to.
        let scope = Scope::current(&self.dir);
        let _ = with_buttons(&self.dir, at, |history| (history.push(button, at), true));
        if let Some(scope) = scope {
            self.update(&scope, |ledger| {
                ledger.observation(Operation::Button, at, EventAttrs::Button { button_id: button.into() });
                Some(((), true))
            });
        }
    }

    pub(crate) fn upload(
        self: &Arc<Self>,
        scope: Option<Scope>,
        first_id: &str,
        count: usize,
    ) -> Option<Trace> {
        self.start_inner(
            scope?,
            Operation::Upload,
            Some(Sha256::digest(first_id.as_bytes()).into()),
            Some(count as u64),
        )
    }

    fn start_inner(
        self: &Arc<Self>,
        scope: Scope,
        operation: Operation,
        upload: Option<[u8; 32]>,
        count: Option<u64>,
    ) -> Option<Trace> {
        let trace_key = self.update(&scope, |ledger| {
            if upload.is_some() {
                if let Some((key, _)) = ledger
                    .active
                    .iter()
                    .find(|(_, trace)| trace.upload == upload)
                {
                    return Some((key.clone(), false));
                }
            }
            let key = key();
            ledger.active.insert(
                key.clone(),
                OpenTrace {
                    operation,
                    seq: 0,
                    attempts: 0,
                    at_ms: now(),
                    upload,
                },
            );
            ledger.event(
                &key,
                Phase::Intent,
                Outcome::Running,
                Attrs {
                    record_count: count,
                    ..Attrs::default()
                },
            );
            ledger.event(
                &key,
                Phase::Accepted,
                Outcome::Running,
                Attrs {
                    status: Some(Status::Queued),
                    record_count: count,
                    ..Attrs::default()
                },
            );
            ledger.bound(&key);
            Some((key, true))
        })?;
        Some(Trace {
            journal: Arc::clone(self),
            scope,
            key: trace_key,
        })
    }

    /// Without `buttons` they stay queued for a newer backend and never hold up the rest.
    fn batch(&self, scope: &Scope, buttons: bool) -> Option<Batch> {
        self.update(scope, |ledger| {
            let dirty = ledger.sent_gap.is_none() && ledger.pending_gap.is_some();
            if dirty {
                ledger.sent_gap = ledger.pending_gap.take();
            }
            let batch = Batch {
                events: ledger
                    .events
                    .iter()
                    .filter(|event| buttons || !event.is_button())
                    .take(BATCH_SIZE)
                    .cloned()
                    .collect(),
                gaps: ledger.sent_gap.iter().cloned().collect(),
            };
            (!batch.events.is_empty() || !batch.gaps.is_empty()).then_some((batch, dirty))
        })
    }

    fn acknowledge(&self, scope: &Scope, batch: &Batch, receipt: &Value) -> bool {
        if receipt.get("accepted").and_then(Value::as_u64) != Some(batch.events.len() as u64)
            || receipt.get("gaps").and_then(Value::as_u64) != Some(batch.gaps.len() as u64)
        {
            return false;
        }
        self.update(scope, |ledger| {
            ledger.events.retain(|event| {
                !batch.events.iter().any(|sent| {
                    sent.context.trace_key == event.context.trace_key
                        && sent.context.seq == event.context.seq
                })
            });
            if ledger
                .sent_gap
                .as_ref()
                .zip(batch.gaps.first())
                .is_some_and(|(saved, sent)| saved.id == sent.id)
            {
                ledger.sent_gap = None;
            }
            Some(((), true))
        })
        .is_some()
    }
}

#[derive(Clone)]
pub(crate) struct Trace {
    journal: Arc<Journal>,
    scope: Scope,
    key: String,
}

impl Trace {
    fn event(&self, phase: Phase, outcome: Outcome, attrs: Attrs) -> Option<Context> {
        self.journal
            .update(&self.scope, |ledger| {
                let context = ledger.event(&self.key, phase, outcome, attrs)?;
                ledger.bound(&self.key);
                let retained = phase == Phase::Result || ledger.active.contains_key(&self.key);
                Some((retained.then_some(context), true))
            })
            .flatten()
    }

    pub(crate) fn sending(&self, count: Option<usize>) -> Option<Context> {
        self.event(
            Phase::Attempt,
            Outcome::Running,
            Attrs {
                status: Some(Status::Sending),
                record_count: count.map(|n| n as u64),
                ..Attrs::default()
            },
        )
    }

    pub(crate) fn processing(&self) {
        self.event(
            Phase::Attempt,
            Outcome::Running,
            Attrs {
                status: Some(Status::Processing),
                ..Attrs::default()
            },
        );
    }

    pub(crate) fn state(&self, attrs: Attrs) {
        self.event(Phase::State, Outcome::Running, attrs);
    }

    pub(crate) fn error(&self, attrs: Attrs) {
        self.event(Phase::Error, Outcome::Failed, attrs);
    }

    pub(crate) fn finish(&self, outcome: Outcome, attrs: Attrs) {
        self.event(Phase::Result, outcome, attrs);
    }
}

#[derive(Clone)]
pub(crate) enum Destination {
    Local {
        device: String,
        port: u16,
        token: String,
        client: reqwest::Client,
    },
    Remote(Arc<DeviceSession>),
}

#[derive(Debug)]
pub(crate) struct RequestError {
    pub error_code: ErrorCode,
    pub status: Option<u16>,
}

impl RequestError {
    pub(crate) fn http(status: u16) -> Self {
        let error_code = match status {
            401 | 403 => ErrorCode::Permission,
            408 | 504 => ErrorCode::Timeout,
            429 | 503 => ErrorCode::StorageBusy,
            400..=499 => ErrorCode::InvalidInput,
            500..=599 => ErrorCode::Storage,
            _ => ErrorCode::Unknown,
        };
        Self {
            error_code,
            status: Some(status),
        }
    }

    pub(crate) fn network(error: &reqwest::Error) -> Self {
        Self {
            error_code: if error.is_timeout() {
                ErrorCode::Timeout
            } else {
                ErrorCode::Network
            },
            status: None,
        }
    }

    pub(crate) fn remote(error: DeviceError) -> Self {
        Self {
            error_code: match error {
                DeviceError::Revoked | DeviceError::PermissionDenied => ErrorCode::Permission,
                DeviceError::TimedOut => ErrorCode::Timeout,
                DeviceError::PayloadTooLarge => ErrorCode::InvalidInput,
                DeviceError::Offline | DeviceError::RelayRateLimited => ErrorCode::Network,
                DeviceError::Protocol => ErrorCode::Unknown,
            },
            status: None,
        }
    }

    pub(crate) fn attrs(&self) -> Attrs {
        Attrs {
            error_code: Some(self.error_code),
            status_code: self.status,
            retryable: Some(matches!(
                self.error_code,
                ErrorCode::Network
                    | ErrorCode::Timeout
                    | ErrorCode::Storage
                    | ErrorCode::StorageBusy
            )),
            ..Attrs::default()
        }
    }
}

impl Destination {
    pub(crate) fn local(dir: &Path, port: u16) -> Option<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        Some(Self::Local {
            device: read_device_id(dir)?,
            port,
            token: read_token(dir)?,
            client,
        })
    }

    pub(crate) async fn device(&self) -> String {
        match self {
            Self::Local { device, .. } => device.clone(),
            Self::Remote(session) => session.device_id().await,
        }
    }

    pub(crate) async fn scope(&self, dir: &Path) -> Option<Scope> {
        match self {
            Self::Local { device, .. } => Scope::local(dir, device),
            Self::Remote(session) => Scope::remote(dir, session).await,
        }
    }

    /// Only callers with fixed local routes and allowlisted paired operations may use this transport.
    pub(crate) async fn send(
        &self,
        op: &str,
        path: &str,
        mut body: Value,
        timeout: Duration,
    ) -> Result<(u16, Value), RequestError> {
        match self {
            Self::Remote(session) => session
                .send(op, body, timeout)
                .await
                .map(|reply| (reply.status, reply.body))
                .map_err(RequestError::remote),
            Self::Local {
                device,
                port,
                token,
                client,
            } => {
                let url = format!("http://127.0.0.1:{port}{path}");
                let request = if op == "audio.sync" {
                    client.get(url).query(&[("device", device)])
                } else if op == "operations.capabilities" {
                    client.get(url)
                } else {
                    if matches!(op, "ingest" | "operations.publish") || op.starts_with("audio.") {
                        body["device"] = serde_json::json!(device);
                    }
                    client.post(url).json(&body)
                };
                let response = request
                    .bearer_auth(token)
                    .timeout(timeout)
                    .send()
                    .await
                    .map_err(|e| RequestError::network(&e))?;
                let status = response.status().as_u16();
                if !(200..300).contains(&status) {
                    return Ok((status, Value::Null));
                }
                let bytes = response
                    .bytes()
                    .await
                    .map_err(|e| RequestError::network(&e))?;
                let value = if bytes.is_empty() {
                    Value::Null
                } else {
                    serde_json::from_slice(&bytes).map_err(|_| RequestError {
                        error_code: ErrorCode::Unknown,
                        status: Some(status),
                    })?
                };
                Ok((status, value))
            }
        }
    }
}

pub(crate) async fn publish_loop(
    journal: Arc<Journal>,
    mut ready: watch::Receiver<Option<u16>>,
    remote: Arc<RemoteCoordinator>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut next_button_prune = Instant::now();
    loop {
        if *shutdown.borrow() {
            return;
        }
        if Instant::now() >= next_button_prune {
            let _ = with_buttons(&journal.dir, now(), |_| ((), false));
            next_button_prune = Instant::now() + Duration::from_secs(60);
        }
        let port = *ready.borrow();
        let destination = if remote.is_remote().await {
            remote.session().await.map(Destination::Remote)
        } else {
            port.and_then(|port| Destination::local(&journal.dir, port))
        };
        let mut sent = false;
        if let Some(destination) = destination {
            tokio::select! {
                _ = crate::hub_supervisor::wait_for_shutdown(&mut shutdown) => return,
                result = publish_once(&journal, &destination) => sent = result,
            }
        }
        if sent {
            continue;
        }
        tokio::select! {
            _ = crate::hub_supervisor::wait_for_shutdown(&mut shutdown) => return,
            _ = tokio::time::sleep(Duration::from_secs(15)) => {},
            changed = ready.changed() => if changed.is_err() { return; },
        }
    }
}

async fn publish_once(journal: &Journal, destination: &Destination) -> bool {
    let Some(scope) = destination.scope(&journal.dir).await else {
        return false;
    };
    let Some(mut batch) = journal.batch(&scope, true) else {
        return false;
    };
    if batch.has_buttons() && !supports_buttons(destination).await {
        let Some(older) = journal.batch(&scope, false) else {
            return false;
        };
        batch = older;
    }
    if Scope::current(&journal.dir).as_ref() != Some(&scope) {
        return false;
    }
    let Ok((200, receipt)) = destination
        .send(
            "operations.publish",
            "/v1/operations/publish",
            serde_json::json!(batch),
            Duration::from_secs(15),
        )
        .await
    else {
        return false;
    };
    journal.acknowledge(&scope, &batch, &receipt)
}

async fn supports_buttons(destination: &Destination) -> bool {
    let answer = destination
        .send(
            "operations.capabilities",
            "/v1/operations/capabilities",
            serde_json::json!({}),
            Duration::from_secs(2),
        )
        .await;
    matches!(answer, Ok((200, body)) if body["recent_events"] == 1)
}

pub(crate) fn elapsed(start: Instant) -> u64 {
    start.elapsed().as_millis().try_into().unwrap_or(u64::MAX)
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    pub(crate) fn local_files(dir: &Path) {
        std::fs::write(
            dir.join("windows-device.json"),
            r#"{"device":"win-fixture2"}"#,
        )
        .unwrap();
        std::fs::write(dir.join("token"), "synthetic-fixture-token").unwrap();
    }

    pub(crate) async fn serve(
        count: usize,
        mut respond: impl FnMut(&str, Value) -> (u16, Value) + Send + 'static,
    ) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for _ in 0..count {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let (body_start, body_length) = loop {
                    let mut bytes = [0; 4096];
                    let n = socket.read(&mut bytes).await.unwrap();
                    assert!(n > 0, "missing request");
                    request.extend_from_slice(&bytes[..n]);
                    if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")?
                                    .trim()
                                    .parse::<usize>()
                                    .ok()
                            })
                            .unwrap_or_default();
                        break (end + 4, length);
                    }
                };
                while request.len() < body_start + body_length {
                    let mut bytes = [0; 4096];
                    let n = socket.read(&mut bytes).await.unwrap();
                    assert!(n > 0, "incomplete request");
                    request.extend_from_slice(&bytes[..n]);
                }
                let headers = String::from_utf8_lossy(&request[..body_start]);
                let body = if body_length > 0 {
                    serde_json::from_slice(&request[body_start..]).unwrap()
                } else {
                    Value::Null
                };
                let (status, response) = respond(&headers, body);
                let response = response.to_string();
                let reply = format!("HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len());
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        (port, server)
    }

    pub(crate) fn events(journal: &Journal, dir: &Path) -> Value {
        serde_json::json!(journal.batch(&Scope::current(dir).unwrap(), true).unwrap().events)
    }

    pub(crate) fn assert_local(headers: &str, prefix: &str) {
        assert!(headers.starts_with(prefix), "{headers}");
        assert!(headers
            .to_ascii_lowercase()
            .contains("authorization: bearer synthetic-fixture-token\r\n"));
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;
    use crate::device::binding::{
        write_hub_binding, write_remote_link, HubBinding, RemoteDeviceLink,
    };
    use crate::device::envelope::{
        open_request_bytes, seal_response_bytes, DeviceKeyPair, RequestEnvelope, RequestPlaintext,
    };
    use crate::capture_state::{StateValue, Target};
    use serde_json::json;

    #[test]
    fn capture_state_is_one_result_per_change_or_daily_sample() {
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let journal = Journal::new(dir.path().into());
        let scope = Scope::current(dir.path()).unwrap();
        let at = now() - 2 * 86_400_000;
        let denied = Observation::Permission(Target::Audio, StateValue::Denied);
        let unknown = Observation::Permission(Target::Audio, StateValue::Unknown);
        journal.observe_capture(&scope, [
            (at, denied),
            (at + 10, denied),
            (at + 20, unknown),
            (at + 86_400_020, unknown),
        ]);

        let records = events(&journal, dir.path());
        let records = records.as_array().unwrap();
        assert_eq!(records.len(), 3);
        let mut keys = std::collections::BTreeSet::new();
        for (event, (at_ms, value)) in records.iter().zip([
            (at, "denied"),
            (at + 20, "unknown"),
            (at + 86_400_020, "unknown"),
        ]) {
            let key = event["trace_key"].as_str().unwrap();
            assert_eq!(key.len(), 32);
            assert!(keys.insert(key));
            assert_eq!(*event, json!({
                "operation": "capture.state",
                "trace_key": key,
                "seq": 1,
                "at_ms": at_ms,
                "phase": "result",
                "outcome": "succeeded",
                "attrs": {"control":"permission","target":"audio","value":value},
            }));
        }
    }

    #[test]
    fn extension_reference_survives_restart_but_changes_with_binding_generation() {
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let journal = Journal::new(dir.path().into());
        let scope = Scope::current(dir.path()).unwrap();
        let id = "ext-paper-kite";
        journal.observe_capture(&scope, [
            (now(), Observation::ExtensionSource(id, false)),
            (now(), Observation::ExtensionPermission(id)),
            (now(), Observation::ExtensionSource("ext-moon-cake", false)),
        ]);
        let first = events(&journal, dir.path());
        let old_ref = first[0]["attrs"]["source_ref"].as_str().unwrap();
        assert_eq!(old_ref.len(), 32);
        assert!(old_ref.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        assert_eq!(first[1]["attrs"], json!({
            "control": "permission", "target": "extension", "value": "unknown", "source_ref": old_ref,
        }));
        assert_ne!(first[2]["attrs"]["source_ref"], old_ref);
        assert!(!first.to_string().contains(id));

        let reopened = Journal::new(dir.path().into());
        reopened.observe_capture(&scope, [(now(), Observation::ExtensionSource(id, false))]);
        assert_eq!(events(&reopened, dir.path()), first);
        reopened.observe_capture(&scope, [(now(), Observation::ExtensionSource(id, true))]);
        let after_restart = events(&reopened, dir.path());
        assert_eq!(after_restart[3]["attrs"]["source_ref"], old_ref);

        write_hub_binding(dir.path(), &HubBinding::local(scope.generation + 1)).unwrap();
        assert!(reopened.batch(&scope, true).is_none());
        // A late observation from the previous binding cannot write to the new one.
        reopened.observe_capture(&scope, [(now(), Observation::ExtensionSource(id, false))]);
        reopened.observe_current_capture(Observation::ExtensionSource(id, true));
        let rebound = events(&reopened, dir.path());
        assert_eq!(rebound.as_array().unwrap().len(), 1);
        assert_eq!(rebound[0]["attrs"]["value"], "enabled");
        assert_ne!(rebound[0]["attrs"]["source_ref"], old_ref);
    }

    #[tokio::test]
    async fn local_publish_retries_identical_events_after_lost_receipt_and_restart() {
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let journal = Journal::new(dir.path().into());
        let trace = journal
            .start(Scope::current(dir.path()), Operation::Plugin)
            .unwrap();
        trace.processing();
        trace.finish(Outcome::Succeeded, Attrs::default());
        journal.observe_current_capture(Observation::Source(Target::Screen, false));
        let mut saved = None;
        let (port, server) = serve(2, move |headers, body| {
            assert_local(headers, "POST /v1/operations/publish ");
            assert_eq!(body["device"], "win-fixture2");
            if let Some(previous) = &saved {
                assert_eq!(previous, &body);
                (200, json!({"accepted": 5, "gaps": 0}))
            } else {
                assert_eq!(body["events"].as_array().unwrap().len(), 5);
                assert_eq!(body["events"][4]["operation"], "capture.state");
                saved = Some(body);
                (200, json!({"accepted": 0, "gaps": 0}))
            }
        })
        .await;
        let destination = Destination::local(dir.path(), port).unwrap();
        assert!(!publish_once(&journal, &destination).await);
        drop(trace);
        drop(journal);
        let restarted = Journal::new(dir.path().into());
        assert!(publish_once(&restarted, &destination).await);
        assert!(!publish_once(&Journal::new(dir.path().into()), &destination).await);
        server.await.unwrap();
    }

    #[test]
    fn overflow_reports_bounded_gaps_and_restart_persists_an_abandoned_worker() {
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let scope = Scope::current(dir.path()).unwrap();
        let journal = Journal::new(dir.path().into());
        journal
            .update(&scope, |ledger| {
                for seq in 0..=MAX_PENDING {
                    let key = format!("{seq:032x}");
                    ledger.active.insert(
                        key.clone(),
                        OpenTrace {
                            operation: Operation::Plugin,
                            seq: 0,
                            attempts: 0,
                            at_ms: now(),
                            upload: None,
                        },
                    );
                    ledger.event(&key, Phase::Intent, Outcome::Running, Attrs::default());
                    ledger.event(&key, Phase::Accepted, Outcome::Running, Attrs::default());
                    ledger.event(&key, Phase::Result, Outcome::Succeeded, Attrs::default());
                }
                ledger.bound("");
                Some(((), true))
            })
            .unwrap();
        let batch = journal.batch(&scope, true).unwrap();
        assert_eq!(batch.events.len(), BATCH_SIZE);
        assert_eq!(batch.gaps.len(), 1);
        assert!(batch.gaps[0].dropped > 0);
        drop(
            journal
                .start(Some(scope.clone()), Operation::Transcribe)
                .unwrap(),
        );
        let restarted = Journal::new(dir.path().into());
        let gap = restarted.batch(&scope, true).unwrap().gaps.pop().unwrap();
        assert_eq!(gap.id, batch.gaps[0].id);
        assert_eq!(gap.dropped, batch.gaps[0].dropped);
        let (saved, already_recovered) = restarted.read().unwrap();
        assert!(!already_recovered);
        let worker: Vec<_> = saved
            .events
            .iter()
            .filter(|event| event.context.operation == Operation::Transcribe)
            .collect();
        assert_eq!(worker.len(), 3);
        assert!(matches!(worker[2].outcome, Outcome::Abandoned));
        assert_eq!(worker[2].context.seq, 3);
        assert!(saved.events.len() <= MAX_PENDING);
        #[cfg(windows)]
        assert!(serde_json::from_slice::<Value>(
            &std::fs::read(dir.path().join(STORAGE_FILE)).unwrap()
        )
        .is_err());
    }

    #[test]
    fn expiry_removes_pending_events_and_gap_receipts_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let journal = Journal::new(dir.path().into());
        let scope = Scope::current(dir.path()).unwrap();
        let trace = journal.start(Some(scope.clone()), Operation::Plugin).unwrap();
        let expired = now() - RETENTION_MS - 1;
        journal.update(&scope, |ledger| {
            for e in &mut ledger.events { e.at_ms = expired; }
            for t in ledger.active.values_mut() { t.at_ms = expired; }
            ledger.note_gap(expired);
            Some(((), true))
        }).unwrap();
        drop(trace);
        let reopened = Journal::new(dir.path().into());
        assert!(reopened.batch(&scope, true).is_none());
    }

    #[tokio::test]
    async fn paired_publish_is_encrypted_and_never_reuses_events_after_repair() {
        let dir = tempfile::tempdir().unwrap();
        let hub = DeviceKeyPair::generate();
        let client_keys = DeviceKeyPair::generate();
        let hub_keys = hub.clone();
        let client_public = client_keys.public_key_bytes();
        let first_trace = Arc::new(Mutex::new(None));
        let trace_seen = first_trace.clone();
        let (port, server) = serve(2, move |headers, body| {
            assert!(headers.starts_with("POST /v1/device "));
            assert!(body.get("events").is_none());
            let envelope: RequestEnvelope = serde_json::from_value(body).unwrap();
            assert_eq!(envelope.device.as_deref(), Some("win-paired2a"));
            let request: RequestPlaintext = serde_json::from_slice(
                &open_request_bytes(&envelope, &hub_keys, Some(&client_public)).unwrap(),
            )
            .unwrap();
            // DeviceSession also refreshes relay info after the first successful direct connection.
            let body = if request.op == "operations.publish" {
                assert!(request.body.get("device").is_none());
                assert_eq!(request.body["events"].as_array().unwrap().len(), 3);
                assert_eq!(request.body["events"][2]["operation"], "capture.state");
                assert_eq!(request.body["events"][2]["attrs"], json!({
                    "control": "pause", "target": "collector", "value": "paused",
                }));
                *trace_seen.lock().unwrap() = request.body["events"][0]["trace_key"]
                    .as_str()
                    .map(str::to_owned);
                json!({"accepted":3, "gaps":0})
            } else {
                assert_eq!(request.op, "relay");
                json!({})
            };
            let response = json!({"status":200,"body":body});
            (
                200,
                serde_json::to_value(
                    seal_response_bytes(
                        &hub_keys,
                        &client_public,
                        &request.nonce,
                        response.to_string().as_bytes(),
                        None,
                    )
                    .unwrap(),
                )
                .unwrap(),
            )
        })
        .await;
        let origin = format!("http://127.0.0.1:{port}");
        let mut link = RemoteDeviceLink {
            hub_id: hub.hub_id(),
            hub_pk: hub.public_key_base64url(),
            device_id: "win-paired2a".into(),
            hub_name: None,
            role: "collect".into(),
            addrs: vec![origin.clone()],
            manual_addr: None,
            last_direct_addr: Some(origin),
            relay: None,
            frozen: false,
        };
        write_remote_link(dir.path(), &link).unwrap();
        write_hub_binding(
            dir.path(),
            &HubBinding::remote_committed(1, link.hub_id.clone(), link.hub_pk.clone()),
        )
        .unwrap();
        let session = Arc::new(
            DeviceSession::new(dir.path().into(), 1, link.clone(), client_keys, None).unwrap(),
        );
        let journal = Journal::new(dir.path().into());
        let old_trace = journal
            .start(Scope::current(dir.path()), Operation::Transcribe)
            .unwrap();
        journal.observe_current_capture(Observation::Pause(true));
        let old = Destination::Remote(session);
        assert!(publish_once(&journal, &old).await);
        assert!(first_trace.lock().unwrap().is_some());
        old_trace.finish(Outcome::Failed, Attrs::default());
        link.device_id = "win-paired2b".into();
        write_remote_link(dir.path(), &link).unwrap();
        write_hub_binding(
            dir.path(),
            &HubBinding::remote_committed(2, link.hub_id.clone(), link.hub_pk.clone()),
        )
        .unwrap();
        let restarted = Journal::new(dir.path().into());
        let replacement = Destination::Remote(Arc::new(
            DeviceSession::new(dir.path().into(), 2, link, DeviceKeyPair::generate(), None)
                .unwrap(),
        ));
        assert!(!publish_once(&restarted, &old).await);
        assert!(!publish_once(&restarted, &replacement).await);
        assert!(journal.batch(&old_trace.scope, true).is_none());
        server.await.unwrap();
    }
    #[tokio::test]
    async fn relay_mailbox_put_does_not_acknowledge_without_the_encrypted_hub_receipt() {
        use crate::device::binding::RelayMetadata;
        let dir = tempfile::tempdir().unwrap();
        let hub = DeviceKeyPair::generate();
        let client = DeviceKeyPair::generate();
        let hub_keys = hub.clone();
        let device_pk = client.public_key_bytes();
        let (put_signal, put) = tokio::sync::oneshot::channel();
        let mut put_signal = Some(put_signal);
        let mut item = None;
        let (port, server) = serve(4, move |headers, body| {
            assert!(headers
                .to_ascii_lowercase()
                .contains("authorization: bearer test-mailbox-token"));
            let path = headers.lines().next().unwrap();
            if path.starts_with("PUT /v1/spaces/space/boxes/up/messages/") {
                let envelope: RequestEnvelope = serde_json::from_value(body).unwrap();
                let request: RequestPlaintext = serde_json::from_slice(
                    &open_request_bytes(&envelope, &hub_keys, Some(&device_pk)).unwrap(),
                )
                .unwrap();
                assert_eq!(request.op, "operations.publish");
                let receipt = json!({"status":200,"body":{"accepted":2,"gaps":0}});
                let response = seal_response_bytes(
                    &hub_keys,
                    &device_pk,
                    &request.nonce,
                    receipt.to_string().as_bytes(),
                    None,
                )
                .unwrap();
                item = Some((request.nonce, serde_json::to_value(response).unwrap()));
                put_signal.take().unwrap().send(()).unwrap();
                (201, json!({}))
            } else if path.starts_with("GET /v1/spaces/space/boxes/down/messages?limit=50") {
                (200, json!({"messages":[{"id":item.as_ref().unwrap().0}]}))
            } else if path.starts_with("GET /v1/spaces/space/boxes/down/messages/") {
                (200, item.as_ref().unwrap().1.clone())
            } else {
                assert!(path.starts_with("DELETE /v1/spaces/space/boxes/down/messages/"));
                (200, json!({}))
            }
        })
        .await;
        let link = RemoteDeviceLink {
            hub_id: hub.hub_id(),
            hub_pk: hub.public_key_base64url(),
            device_id: "win-mailbox2".into(),
            hub_name: None,
            role: "collect".into(),
            addrs: vec![],
            manual_addr: None,
            last_direct_addr: None,
            frozen: false,
            relay: Some(RelayMetadata {
                sync: false,
                url: format!("http://127.0.0.1:{port}"),
                space: "space".into(),
                up: "up".into(),
                down: "down".into(),
            }),
        };
        write_remote_link(dir.path(), &link).unwrap();
        write_hub_binding(
            dir.path(),
            &HubBinding::remote_committed(1, link.hub_id.clone(), link.hub_pk.clone()),
        )
        .unwrap();
        let session = Arc::new(
            DeviceSession::new(
                dir.path().into(),
                1,
                link,
                client,
                Some("test-mailbox-token".into()),
            )
            .unwrap(),
        );
        let journal = Journal::new(dir.path().into());
        let scope = Scope::current(dir.path()).unwrap();
        let _worker = journal
            .start(Some(scope.clone()), Operation::Plugin)
            .unwrap();
        let destination = Destination::Remote(session.clone());
        let outbox = journal.clone();
        let publish = tokio::spawn(async move { publish_once(&outbox, &destination).await });
        tokio::time::timeout(Duration::from_secs(3), put)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(journal.batch(&scope, true).unwrap().events.len(), 2);
        assert!(!publish.is_finished());
        assert!(session.poll_down_once().await);
        assert!(publish.await.unwrap());
        assert!(journal.batch(&scope, true).is_none());
        server.await.unwrap();
    }
}

#[cfg(test)]
mod diagnostic_button_tests {
    use super::*;

    #[test]
    fn diagnostic_button_fixture_checks_the_windows_button_vocabulary_and_cutoff() {
        let fixture: Value = serde_json::from_str(include_str!("../../../schema/fixtures/diagnostic-recent-events.json")).unwrap();
        // Windows keeps and sends buttons only, like the Mac. Recording and sync results come from phones.
        let events = |group: &str| fixture[group].as_array().unwrap().iter()
            .filter(|event| event["operation"] == "ui.button");
        for entry in events("valid") {
            assert!(known_button(entry["attrs"]["button_id"].as_str().unwrap()));
        }
        for entry in events("invalid") {
            if entry["attrs"].as_object().is_some_and(|attrs| attrs.len() == 1) {
                let button = entry["attrs"]["button_id"].as_str();
                if button != Some("retry") {
                    assert!(!known_button(button.unwrap_or_default()));
                }
            }
        }
        let at = 1_800_000_000_000;
        for case in fixture["time_cases"].as_array().unwrap() {
            let from = at + case["offset_ms"].as_i64().unwrap();
            let mut history = ButtonHistory::default();
            history.push("retry", from);
            history.prune(at);
            assert_eq!(!history.recent(from, from, at).0.is_empty(), case["stored"].as_bool().unwrap());
        }
    }

    #[test]
    fn diagnostic_button_memory_survives_a_new_read_and_rejects_arbitrary_labels() {
        let dir = tempfile::tempdir().unwrap();
        let at = now();
        let journal = Journal::new(dir.path().into());
        journal.note_button("retry");
        journal.note_button("fixture-token-do-not-keep");
        journal.note_button("summary.run");
        assert_eq!(
            recent_buttons(dir.path(), at, now()),
            (vec!["summary.run".into(), "retry".into()], false)
        );
    }

    #[tokio::test]
    async fn diagnostic_buttons_wait_for_a_backend_that_takes_them_and_never_hold_up_the_rest() {
        use super::test_support::{assert_local, local_files, serve};
        use crate::capture_state::Target;
        let fixture: Value = serde_json::from_str(include_str!("../../../schema/fixtures/diagnostic-recent-events.json")).unwrap();
        let mixed = fixture["mixed_batches"].clone();
        let button = fixture["valid"].as_array().unwrap().iter()
            .find(|event| event["operation"] == "ui.button").unwrap().clone();
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let journal = Journal::new(dir.path().into());
        for operation in mixed["queued"].as_array().unwrap() {
            match operation.as_str().unwrap() {
                "ui.button" => journal.note_button(button["attrs"]["button_id"].as_str().unwrap()),
                _ => journal.observe_current_capture(Observation::Source(Target::Screen, false)),
            }
        }
        // In turn: a backend that lacks the question, two that answer it differently, the current one.
        let questions = [
            (404, Value::Null),
            (200, mixed["old_capabilities"].clone()),
            (200, mixed["unsupported_capabilities"].clone()),
            (200, mixed["new_capabilities"].clone()),
        ];
        let expected = mixed.clone();
        let mut asked = questions.into_iter();
        let mut published = Vec::new();
        let (port, server) = serve(6, move |headers, body| {
            if headers.starts_with("GET ") {
                assert_local(headers, "GET /v1/operations/capabilities ");
                return asked.next().unwrap();
            }
            assert_local(headers, "POST /v1/operations/publish ");
            let events = body["events"].as_array().unwrap();
            let names: Vec<_> = events.iter().map(|event| event["operation"].clone()).collect();
            let group = if published.is_empty() { "old_hub" } else { "new_hub" };
            assert_eq!(Value::from(names.clone()), expected[group]);
            if group == "new_hub" {
                for event in events {
                    let mut event = event.clone();
                    event.as_object_mut().unwrap().remove("at_ms");
                    event["trace_key"] = button["trace_key"].clone();
                    assert_eq!(event, button);
                }
            }
            published.extend(names.clone());
            (200, serde_json::json!({"accepted": names.len(), "gaps": 0}))
        }).await;
        let destination = Destination::local(dir.path(), port).unwrap();
        assert!(publish_once(&journal, &destination).await);
        assert!(!publish_once(&journal, &destination).await);
        assert!(!publish_once(&Journal::new(dir.path().into()), &destination).await);
        assert!(publish_once(&journal, &destination).await);
        assert!(!publish_once(&journal, &destination).await);
        // What the backend took stays in the report that can be copied on this computer.
        assert_eq!(recent_buttons(dir.path(), 0, now()).0.len(), 2);
        server.await.unwrap();
    }

    #[test]
    fn diagnostic_buttons_leave_the_queue_after_seven_days_and_other_events_after_thirty() {
        use super::test_support::{events, local_files};
        use crate::capture_state::Target;
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let journal = Journal::new(dir.path().into());
        journal.note_button("retry");
        journal.observe_current_capture(Observation::Source(Target::Screen, false));
        let scope = Scope::current(dir.path()).unwrap();
        journal.update(&scope, |ledger| {
            for event in &mut ledger.events { event.at_ms = now() - BUTTON_RETENTION_MS - 1; }
            Some(((), true))
        }).unwrap();
        let left = events(&Journal::new(dir.path().into()), dir.path());
        assert_eq!(left.as_array().unwrap().len(), 1);
        assert_eq!(left[0]["operation"], "capture.state");
    }

    #[test]
    fn diagnostic_button_memory_limits_storage_and_marks_the_missing_part() {
        let dir = tempfile::tempdir().unwrap();
        let at = 1_800_000_000_000;
        with_buttons(dir.path(), at, |history| {
            for i in 0..MAX_BUTTONS as i64 + 2 {
                history.push("retry", at - 1000 + i);
            }
            ((), true)
        }).unwrap();
        with_buttons(dir.path(), at, |history| {
            assert_eq!(history.presses.len(), MAX_BUTTONS);
            assert_eq!(history.recent(at - 1000, at - 999, at), (Vec::new(), true));
            assert_eq!(history.recent(at - 1000, at, at).0.len(), 8);
            assert!(history.recent(at - 1000, at, at).1);
            assert!(!history.recent(at - 500, at - 499, at).1);
            ((), false)
        }).unwrap();
        with_buttons(dir.path(), at + BUTTON_RETENTION_MS, |history| {
            assert!(history.presses.is_empty());
            assert!(history.gap.is_none());
            ((), false)
        }).unwrap();
        with_buttons(dir.path(), at + BUTTON_RETENTION_MS, |history| {
            assert!(!history.prune(at + BUTTON_RETENTION_MS));
            ((), false)
        }).unwrap();
    }
}
