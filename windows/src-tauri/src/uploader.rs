use crate::config::{read_device_id, read_token};
use crate::device::mail::PostedBatch;
use crate::device::session::{DeviceError, DeviceReply, DeviceSession, Mail, RELAY_MAX_BYTES};
use crate::diagnostic_log::{self, Event};
use crate::hub_supervisor::wait_for_shutdown;
use crate::locale::Lang;
use crate::operation_trace::{
    Attrs, Context, ErrorCode, Journal, Outcome, RequestError, Scope, Status, Trace, CONTEXT_BYTES,
};
use crate::outbox::{
    default_cipher, DiskOutbox, OutboxBatchFile, OutboxCipher, OutboxError, PlatformCipher, DEFAULT_OUTBOX_MAX_BYTES,
};
use crate::record::Record;
use crate::redaction::redact_record;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::sync::{mpsc, watch, Mutex, Notify};

pub const BATCH_RECORD_LIMIT: usize = 200;
pub const BATCH_BYTE_LIMIT: usize = 4 * 1024 * 1024; // 4 MiB
/// Room for the headers of a device request.
const ENVELOPE_RESERVE: usize = 32 * 1024;
/// Records saved together always fit into one mailbox message.
const SAVED_BYTES: usize = RELAY_MAX_BYTES - 2 * ENVELOPE_RESERVE;
const MEMORY_FALLBACK_CAPACITY: usize = 5000;
/// Batches that may lie in the mailbox at the same time.
const MAILED_LIMIT: usize = 8;
/// A batch the other computer has not answered by then is sent once more.
const MAILED_PATIENCE: Duration = Duration::from_secs(24 * 3600);
const ROUTED_OUTBOX: &str = ".routed-outbox";
const LEGACY_OUTBOX_OWNER: &str = ".legacy-outbox-owner";
const HANDOVER: &str = "outbox-handover.json";
const CORRECTION: &str = "manual.correction";

/// Waiting records that go with a backend switch, written before the binding changes. Backends are named by their
/// remote computer's ID, empty for this computer.
#[derive(Serialize, Deserialize)]
struct Handover {
    from: String,
    to: String,
    /// Batches the mailbox may already hold. They stay for the remote computer.
    #[serde(default)]
    mailed: Vec<String>,
}

fn valid_hub(hub: &str) -> bool {
    hub.len() == 26 && hub.bytes().all(|byte| matches!(byte, b'a'..=b'z' | b'2'..=b'7'))
}

/// A record that may go to this computer's backend on a return. A correction may name a record only the remote
/// computer has, so it stays for that computer (the Mac's OutboxStore.switchableRecord).
fn returns_home(record: &Record) -> bool {
    record.source != CORRECTION
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Rejection {
    pub index: usize,
    pub errors: Vec<String>,
}

/// Complete Hub delivery receipt matching `collector/Sources/CollectorCore/DeliveryReceipt.swift`.
/// Records are only deleted when accepted + duplicates + rejected.len() == batch_count.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct DeliveryReceipt {
    pub accepted: usize,
    pub duplicates: usize,
    pub rejected: Vec<Rejection>,
}

impl DeliveryReceipt {
    pub fn parse(data: &[u8], batch_count: usize) -> Option<Self> {
        let receipt: Self = serde_json::from_slice(data).ok()?;
        let total = receipt
            .accepted
            .checked_add(receipt.duplicates)?
            .checked_add(receipt.rejected.len())?;
        if total != batch_count {
            return None;
        }
        let mut seen = HashSet::with_capacity(receipt.rejected.len());
        for rej in &receipt.rejected {
            if rej.index >= batch_count || rej.errors.is_empty() || !seen.insert(rej.index) {
                return None;
            }
        }
        Some(receipt)
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum BatchError {
    #[error("empty input")]
    Empty,
    #[error("single record exceeds batch byte limit")]
    RecordTooLarge,
}

/// Why the last delivery did not go through. The menu and the diagnostics name it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    NoCredentials,
    Unreachable,
    RemoteCredentials,
    RemoteUnreachable,
    Refused(u16),
    BindingCorrupt,
    TooLarge,
    Receipt,
    NeedsDirect,
}

impl Problem {
    /// A busy backend (503) clears on its own and is not reported.
    fn status(status: u16) -> Option<Self> {
        match status {
            503 => None,
            413 => Some(Self::TooLarge),
            _ => Some(Self::Refused(status)),
        }
    }

    fn device(error: &DeviceError) -> Self {
        match error {
            DeviceError::Revoked | DeviceError::PermissionDenied => Self::RemoteCredentials,
            DeviceError::PayloadTooLarge => Self::TooLarge,
            _ => Self::RemoteUnreachable,
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::NoCredentials => "access_token_missing",
            Self::Unreachable => "network",
            Self::RemoteCredentials => "remote_credentials",
            Self::RemoteUnreachable => "remote_network",
            Self::Refused(_) => "upload_rejected",
            Self::BindingCorrupt => "binding_corrupt",
            Self::TooLarge => "upload_too_large",
            Self::Receipt => "incomplete_receipt",
            Self::NeedsDirect => "needs_direct",
        }
    }
}

/// What the window and the tray say about records that are not with the backend yet (`CaptureSaveIssue` on the Mac).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SaveIssue {
    EncryptedOnDisk,
    /// The backend refused them, so waiting alone may not help.
    RefusedOnDisk,
    RetryingInMemory,
    SaveFailed,
    Unavailable,
}

#[derive(Debug)]
enum UploadError {
    Cancelled,
    Failed(Option<Problem>, RequestError),
}

impl UploadError {
    fn receipt() -> Self {
        Self::Failed(Some(Problem::Receipt), RequestError { error_code: ErrorCode::Unknown, status: None })
    }

    fn device(error: DeviceError) -> Self {
        Self::Failed(Some(Problem::device(&error)), RequestError::remote(error))
    }

    fn status(status: u16) -> Self {
        Self::Failed(Problem::status(status), RequestError::http(status))
    }
}

fn observe_upload(trace: Option<&Trace>, result: &Result<DeliveryReceipt, UploadError>) {
    let Some(trace) = trace else { return };
    match result {
        Ok(receipt) => trace.finish(
            Outcome::Succeeded,
            Attrs {
                status: Some(Status::Acknowledged),
                accepted: Some(receipt.accepted as u64),
                duplicates: Some(receipt.duplicates as u64),
                rejected: Some(receipt.rejected.len() as u64),
                ..Attrs::default()
            },
        ),
        Err(UploadError::Failed(_, error)) => {
            let mut attrs = error.attrs();
            // The business queue keeps an unconfirmed batch even after an unexpected reply.
            attrs.retryable = Some(true);
            trace.error(attrs);
        }
        Err(UploadError::Cancelled) => trace.state(Attrs {
            status: Some(Status::Interrupted),
            retryable: Some(true),
            ..Attrs::default()
        }),
    }
}

#[derive(Serialize)]
struct IngestBody<'a> {
    device: &'a str,
    records: &'a [Record],
}

#[derive(Debug)]
pub struct PreparedBatch {
    first_id: String,
    pub count: usize,
    pub body: Vec<u8>,
}

/// Build one ingest batch respecting both `max_count` (200) and `max_bytes` (4 MiB).
pub fn build_batch(
    device: &str,
    pending: &[Record],
    max_count: usize,
    max_bytes: usize,
) -> Result<PreparedBatch, BatchError> {
    if pending.is_empty() {
        return Err(BatchError::Empty);
    }
    let base_bytes = serde_json::to_vec(&IngestBody {
        device,
        records: &[],
    })
    .map_err(|_| BatchError::RecordTooLarge)?
    .len();

    let mut total_bytes = base_bytes;
    let mut take = 0usize;

    for record in pending.iter().take(max_count) {
        let rec_bytes = serde_json::to_vec(record)
            .map_err(|_| BatchError::RecordTooLarge)?
            .len();
        let sep = if take == 0 { 0 } else { 1 };
        if total_bytes + sep + rec_bytes > max_bytes {
            break;
        }
        total_bytes += sep + rec_bytes;
        take += 1;
    }

    if take == 0 {
        return Err(BatchError::RecordTooLarge);
    }

    let body = serde_json::to_vec(&IngestBody {
        device,
        records: &pending[..take],
    })
    .map_err(|_| BatchError::RecordTooLarge)?;

    Ok(PreparedBatch {
        first_id: pending[0].id.clone(),
        count: take,
        body,
    })
}

/// Groups records into files. Each group fits one mailbox message; a record too large for that gets a file of its own,
/// so it can wait for a direct connection without holding up the others. Returns how many no backend could ever take.
fn saved_groups(records: Vec<Record>) -> (Vec<Vec<Record>>, usize) {
    let mut groups: Vec<Vec<Record>> = Vec::new();
    let (mut bytes, mut refused) = (0, 0);
    for record in records {
        let size = serde_json::to_vec(&record).map_or(usize::MAX, |json| json.len());
        if size > BATCH_BYTE_LIMIT - 2 * ENVELOPE_RESERVE {
            refused += 1;
            continue;
        }
        match groups.last_mut() {
            Some(group) if group.len() < BATCH_RECORD_LIMIT && bytes + size <= SAVED_BYTES => {
                group.push(record);
                bytes += size;
            }
            _ => {
                groups.push(vec![record]);
                bytes = size;
            }
        }
    }
    (groups, refused)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UploadStatus {
    pub last_run_at: Option<String>,
    pub last_screen_at: Option<String>,
    pub last_ocr_at: Option<String>,
    pub accepted_total: u64,
    pub duplicates_total: u64,
    pub rejected_total: u64,
    /// Records the disk did not take. Everything else waits encrypted on disk.
    pub pending_memory: usize,
    pub dropped_memory: u64,
    pub outbox_files: usize,
    pub outbox_bytes: u64,
    /// Oldest waiting records given up because the queue was full.
    pub outbox_dropped: u64,
    pub outbox_degraded: bool,
    pub outbox_quarantined: u64,
    pub(crate) unknown_outcomes: usize,
    /// Records no backend confirmed yet.
    pub waiting: usize,
    /// How often a backend answered 503 since the start.
    pub hub_busy: u64,
    /// Most records held in memory at once since the start.
    pub queue_peak: usize,
    pub problem: Option<Problem>,
    /// The last batch was taken, but single records in it were refused.
    pub(crate) batch_rejected: bool,
    /// Records were given up since the last delivery that went through.
    pub(crate) dropped_since_delivery: bool,
}

impl UploadStatus {
    /// `preparing`: this computer's own backend is still starting, which is not a problem yet.
    pub fn issue(&self, preparing: bool) -> Option<SaveIssue> {
        let problem = self.problem.filter(|problem| !(preparing && *problem == Problem::Unreachable));
        if self.outbox_quarantined > 0 || self.batch_rejected {
            return Some(SaveIssue::SaveFailed);
        }
        if self.pending_memory > 0 {
            return Some(SaveIssue::RetryingInMemory);
        }
        match problem {
            Some(_) if self.waiting > 0 && self.dropped_since_delivery => Some(SaveIssue::SaveFailed),
            Some(Problem::Refused(_) | Problem::TooLarge) if self.waiting > 0 => Some(SaveIssue::RefusedOnDisk),
            Some(_) if self.waiting > 0 => Some(SaveIssue::EncryptedOnDisk),
            None if !self.outbox_degraded => None,
            _ => Some(SaveIssue::Unavailable),
        }
    }

    /// Fixed category for the menu and the diagnostics. Trouble with the disk comes first.
    pub fn problem_code(&self, preparing: bool) -> Option<&'static str> {
        if self.outbox_degraded {
            Some("outbox_degraded")
        } else if self.outbox_quarantined > 0 {
            Some("outbox_quarantined")
        } else {
            self.problem.filter(|problem| !(preparing && *problem == Problem::Unreachable)).map(Problem::code)
        }
    }

    pub(crate) fn problem_text(&self, preparing: bool, lang: Lang) -> Option<String> {
        let code = self.problem_code(preparing);
        match (code, self.problem, self.unknown_outcomes) {
            (Some("upload_rejected"), Some(Problem::Refused(status)), _) => Some(match status {
                401 | 403 => lang.pick("访问权限不足或身份已失效，请检查连接设置。", "Access was denied or has expired. Check your connection settings."),
                404 => lang.pick("这个版本的后台服务暂不支持此功能。", "This feature is unavailable in this version of the background service."),
                409 => lang.pick("操作正在进行，请稍后再试。", "An operation is in progress. Try again shortly."),
                500..=599 => lang.pick("后台服务出错了，请稍后重试。", "The background service encountered an error. Try again shortly."),
                _ => lang.pick("记录未写入，请重试", "Couldn't save the record. Try again."),
            }.into()),
            (None | Some("needs_direct"), _, count) if count > 0 => Some(match lang {
                Lang::Zh => format!("有 {count} 条已移出待发队列的记录发送结局未知。"),
                Lang::En => "Delivery couldn't be confirmed for some records from the pending queue.".into(),
            }),
            (code, _, _) => code.and_then(|code| crate::settings_cmds::delivery_problem_text(code, self.outbox_quarantined, lang)),
        }
    }

    pub fn discarded(&self) -> u64 {
        self.dropped_memory + self.outbox_dropped
    }
}

#[derive(Default)]
struct Mailbox {
    /// Messages belong to one pairing.
    generation: u64,
    traces: HashMap<String, Trace>,
    /// Smaller batches after the other side called one too large.
    count_limit: Option<usize>,
    /// Batches that only fit through a direct connection.
    needs_direct: HashSet<String>,
    /// The other computer refused a batch: when to send again, how long that wait was, and what to say meanwhile.
    retry: Option<(Instant, Duration, Option<Problem>)>,
}

pub struct UploaderState {
    pub memory: VecDeque<Record>,
    pub status: UploadStatus,
    pub acked_pending_delete: HashMap<String, PathBuf>,
    mailbox: Mailbox,
}

/// Progress of the requests made with [`Uploader::flush_receipt`], in the order they were queued.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct FlushReceipts {
    /// How many of those requests the upload loop has finished handling.
    handled: u64,
    /// Whether the most recent one left nothing waiting (in memory or in the outbox).
    delivered: bool,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum FlushError {
    #[error("the upload loop is not running")]
    Unavailable,
    #[error("records are still waiting to be delivered")]
    NotDelivered,
    #[error("the upload loop did not answer in time")]
    TimedOut,
}

/// The backend records go to right now.
enum Route {
    Local { url: String, token: String, device: String },
    Remote { session: Arc<DeviceSession>, device: String, scope: Option<Scope>, direct: bool },
}

impl Route {
    fn max_bytes(&self) -> usize {
        match self {
            Self::Local { .. } => BATCH_BYTE_LIMIT,
            Self::Remote { direct: true, .. } => BATCH_BYTE_LIMIT - ENVELOPE_RESERVE,
            Self::Remote { .. } => RELAY_MAX_BYTES - ENVELOPE_RESERVE,
        }
    }

    /// The stored copy keeps its own device; only the copy sent elsewhere carries the paired one.
    fn stamp(&self, record: &mut Record) {
        match self {
            Self::Local { device, .. } if record.device.is_empty() => record.device.clone_from(device),
            Self::Local { .. } => {}
            Self::Remote { device, .. } => record.device.clone_from(device),
        }
    }

    fn fits(&self, record: &Record) -> bool {
        serde_json::to_vec(record).is_ok_and(|json| json.len() < self.max_bytes() - 1024)
    }
}

type Counts = (u64, u64, u64);

pub struct Uploader {
    data_dir: PathBuf,
    client: reqwest::Client,
    outbox: Arc<DiskOutbox<PlatformCipher>>,
    legacy_outbox_blocked: bool,
    remote_outboxes: std::sync::Mutex<HashMap<String, Arc<DiskOutbox<PlatformCipher>>>>,
    max_bytes: u64,
    routing: tokio::sync::RwLock<()>,
    capture_queue: Option<mpsc::WeakUnboundedSender<Vec<Record>>>,
    saved_changed: Notify,
    pub(crate) journal: Arc<Journal>,
    ready_port: watch::Receiver<Option<u16>>,
    remote: Option<Arc<crate::device::switch::RemoteCoordinator>>,
    state: Arc<Mutex<UploaderState>>,
    /// Number of requests queued so far; held while one is sent so numbering follows the queue.
    receipts_queued: std::sync::Mutex<u64>,
    /// Requests whose earlier records are all saved, and the newest batch at that moment.
    receipts_saved: std::sync::Mutex<(u64, Option<String>)>,
    receipts: watch::Sender<FlushReceipts>,
    delivery: Mutex<()>,
    /// Callers waiting for `delivery` (a switch, a deletion). A send round stops after its request in flight
    /// when someone waits, as the Mac pauses its write gate before it drains.
    delivery_waiters: std::sync::atomic::AtomicUsize,
}

pub(crate) struct UploadHandoff<'a> {
    _delivery: tokio::sync::MutexGuard<'a, ()>,
    _routing: tokio::sync::RwLockWriteGuard<'a, ()>,
}

impl Uploader {
    pub fn new(data_dir: PathBuf, ready_port: watch::Receiver<Option<u16>>) -> Self {
        Self::with_outbox_max_bytes(data_dir, ready_port, DEFAULT_OUTBOX_MAX_BYTES)
    }

    pub fn with_remote(mut self, remote: Arc<crate::device::switch::RemoteCoordinator>) -> Self {
        self.remote = Some(remote);
        self
    }

    pub fn with_outbox_max_bytes(
        data_dir: PathBuf,
        ready_port: watch::Receiver<Option<u16>>,
        max_bytes: u64,
    ) -> Self {
        let outbox = DiskOutbox::new(
            data_dir.join(if Self::legacy_outbox_owner(&data_dir).is_ok_and(|hub| !hub.is_empty()) {
                "outbox-windows-local"
            } else {
                "outbox-windows"
            }),
            max_bytes,
            default_cipher(),
        );
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .no_proxy()
            .build()
            .expect("reqwest client build");
        Self {
            journal: Journal::new(data_dir.clone()),
            data_dir,
            client,
            outbox: Arc::new(outbox),
            legacy_outbox_blocked: false,
            remote_outboxes: std::sync::Mutex::default(),
            max_bytes,
            routing: tokio::sync::RwLock::new(()),
            capture_queue: None,
            saved_changed: Notify::new(),
            ready_port,
            remote: None,
            receipts_queued: std::sync::Mutex::new(0),
            receipts_saved: std::sync::Mutex::default(),
            delivery: Mutex::new(()),
            delivery_waiters: std::sync::atomic::AtomicUsize::new(0),
            receipts: watch::channel(FlushReceipts::default()).0,
            state: Arc::new(Mutex::new(UploaderState {
                memory: VecDeque::new(),
                status: UploadStatus::default(),
                acked_pending_delete: HashMap::new(),
                mailbox: Mailbox::default(),
            })),
        }
    }

    pub(crate) fn with_capture_queue(mut self, queue: &mpsc::UnboundedSender<Vec<Record>>) -> Self {
        self.capture_queue = Some(queue.downgrade());
        self
    }

    pub(crate) fn assign_legacy_outbox(data: &std::path::Path) -> std::io::Result<()> {
        let complete = data.join(ROUTED_OUTBOX);
        if complete.is_file() {
            return Self::legacy_outbox_owner(data).map(|_| ());
        }
        let legacy = data.join("outbox-windows");
        let owner = match Self::legacy_outbox_owner(data) {
            Ok(owner) => owner,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let binding = crate::device::binding::read_hub_binding(data).map_err(std::io::Error::other)?;
                let has_legacy = match std::fs::symlink_metadata(&legacy) {
                    Ok(meta) if meta.is_dir() && !crate::config::is_redirected(&meta) => true,
                    Ok(_) => return Err(std::io::ErrorKind::InvalidData.into()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                    Err(error) => return Err(error),
                };
                let owner = binding.active_remote().filter(|_| has_legacy)
                    .map_or_else(String::new, |route| route.hub_id.clone());
                crate::config::atomic_write(&data.join(LEGACY_OUTBOX_OWNER), owner.as_bytes())?;
                owner
            }
            Err(error) => return Err(error),
        };
        if !owner.is_empty() {
            let entries = match std::fs::read_dir(&legacy) {
                Ok(entries) => Some(entries),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(error),
            };
            let remote = crate::device::binding::remote_dir(data, &owner).join("outbox-windows");
            std::fs::create_dir_all(&remote)?;
            let mut failed = None;
            for entry in entries.into_iter().flatten() {
                let entry = entry?;
                let name = entry.file_name();
                if !entry.file_type()?.is_file() || !name.to_str().is_some_and(|name| {
                    if name.starts_with('.') { name.ends_with(".bin.wechat-pending") } else { name.ends_with(".bin") }
                }) {
                    continue;
                }
                let target = remote.join(name);
                let moved = match std::fs::symlink_metadata(&target) {
                    Ok(_) => Err(std::io::ErrorKind::AlreadyExists.into()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => std::fs::rename(entry.path(), target),
                    Err(error) => Err(error),
                };
                if let Err(error) = moved {
                    failed.get_or_insert(error);
                }
            }
            if let Some(error) = failed {
                return Err(error);
            }
        }
        // Recovery of older WeChat imports needs the destination even after the binding changes.
        crate::config::atomic_write(&complete, owner.as_bytes())
    }

    // Older installations may already have completed the move without a separate owner file.
    fn legacy_outbox_owner(data: &std::path::Path) -> std::io::Result<String> {
        let owner = match std::fs::read_to_string(data.join(LEGACY_OUTBOX_OWNER)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if data.join(ROUTED_OUTBOX).is_file() {
                    std::fs::read_to_string(data.join(ROUTED_OUTBOX))?;
                    // The old migration already reused outbox-windows for subsequent local records.
                    return Ok(String::new());
                }
                return Err(error);
            }
            result => result?,
        };
        if !owner.is_empty() && !valid_hub(&owner) {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        Ok(owner)
    }

    pub(crate) fn legacy_outbox_owned(data: &std::path::Path) -> bool {
        Self::legacy_outbox_owner(data).is_ok()
    }

    pub(crate) fn block_unassigned_outbox(mut self, blocked: bool) -> Self {
        self.legacy_outbox_blocked = blocked;
        self
    }

    pub(crate) fn legacy_outbox_hub(&self) -> std::io::Result<Option<String>> {
        let hub = std::fs::read_to_string(self.data_dir.join(ROUTED_OUTBOX))?;
        Ok((!hub.is_empty()).then_some(hub))
    }

    pub(crate) fn outbox_for(&self, hub_id: Option<&str>) -> Arc<DiskOutbox<PlatformCipher>> {
        let Some(hub_id) = hub_id.filter(|_| self.remote.is_some()) else { return self.outbox.clone() };
        self.remote_outboxes.lock().expect("outbox routes").entry(hub_id.into())
            .or_insert_with(|| Arc::new(DiskOutbox::new(
                crate::device::binding::remote_dir(&self.data_dir, hub_id).join("outbox-windows"),
                self.max_bytes, default_cipher(),
            ))).clone()
    }

    pub(crate) fn active_outbox_hub(&self) -> Result<Option<String>, OutboxError> {
        if self.legacy_outbox_blocked {
            return Err(std::io::Error::other("legacy outbox has no durable owner").into());
        }
        let binding = crate::device::binding::read_hub_binding(&self.data_dir).map_err(std::io::Error::other)?;
        Ok(binding.active_remote().map(|remote| remote.hub_id.clone()))
    }

    fn active_outbox(&self) -> Result<Arc<DiskOutbox<PlatformCipher>>, OutboxError> {
        Ok(self.outbox_for(self.active_outbox_hub()?.as_deref()))
    }

    /// How many waiting records a return to this computer brings back: those the mailbox does not hold yet, without
    /// corrections (the Mac's switchBackPendingCount). `mailed` is None while the mailbox journal cannot be read: then
    /// every record stays for the remote computer.
    pub(crate) async fn return_count(&self, mailed: Option<HashSet<String>>) -> Result<usize, OutboxError> {
        let Some(hub) = self.active_outbox_hub()? else { return Ok(0) };
        let Some(mailed) = mailed else { return Ok(0) };
        let st = self.state.lock().await;
        let saved: usize = self.outbox_for(Some(&hub)).waiting_batches()?.iter()
            .filter(|batch| !mailed.contains(&batch.id) && !st.acked_pending_delete.contains_key(&batch.id))
            .map(|batch| batch.records.iter().filter(|record| returns_home(record)).count())
            .sum();
        Ok(saved + st.memory.iter().filter(|record| returns_home(record)).count())
    }

    /// Before the binding names another backend: plan to move what waits here to it, as the Mac copies its queue in
    /// Hub.publishSwitch. Leaving this computer takes every record. A return leaves corrections and what the mailbox
    /// may hold; None leaves everything. Runs while the switch holds the delivery.
    pub(crate) fn prepare_handover(&self, from: Option<&str>, to: Option<&str>, mailed: Option<HashSet<String>>) -> Result<(), OutboxError> {
        self.finish_handover()?;
        let Some(mailed) = mailed.filter(|_| from != to) else { return Ok(()) };
        let mut mailed: Vec<String> = mailed.into_iter().collect();
        mailed.sort();
        let plan = Handover { from: from.unwrap_or_default().into(), to: to.unwrap_or_default().into(), mailed };
        if [&plan.from, &plan.to].iter().any(|hub| !hub.is_empty() && !valid_hub(hub)) {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput).into());
        }
        crate::config::atomic_write(&self.data_dir.join(HANDOVER), &serde_json::to_vec(&plan)?)?;
        Ok(())
    }

    /// Moves the planned records once the binding names their new backend, and drops a plan whose switch never
    /// changed the binding. Repeating it after an interruption adds nothing.
    pub(crate) fn finish_handover(&self) -> Result<(), OutboxError> {
        let path = self.data_dir.join(HANDOVER);
        let plan = match std::fs::read(&path) {
            Ok(raw) => serde_json::from_slice::<Handover>(&raw).ok()
                .filter(|plan| [&plan.from, &plan.to].iter().all(|hub| hub.is_empty() || valid_hub(hub))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        // A plan nobody can read moves nothing: the records stay where they are.
        let Some(plan) = plan else {
            std::fs::remove_file(&path)?;
            return Ok(());
        };
        if self.legacy_outbox_blocked {
            return Err(std::io::Error::other("legacy outbox has no durable owner").into());
        }
        let current = self.active_outbox_hub()?.unwrap_or_default();
        if current == plan.to {
            let queue = |hub: &str| self.outbox_for(Some(hub).filter(|hub| !hub.is_empty()));
            let (source, target) = (queue(&plan.from), queue(&plan.to));
            let mailed: HashSet<&String> = plan.mailed.iter().collect();
            for batch in source.waiting_batches()? {
                if mailed.contains(&batch.id) {
                    continue;
                }
                target.adopt(&source, &batch, |record| !plan.to.is_empty() || returns_home(record))?;
            }
        }
        std::fs::remove_file(&path)?;
        Ok(())
    }

    pub(crate) async fn settle_for_maintenance(&self) -> Result<UploadHandoff<'_>, &'static str> {
        if self.legacy_outbox_blocked {
            return Err("outbox_not_persisted");
        }
        let wait = Duration::from_secs(30);
        let delivery = tokio::time::timeout(wait, self.lock_delivery()).await.map_err(|_| "requests_still_pending")?;
        if let Some(queue) = self.capture_queue.as_ref().and_then(mpsc::WeakUnboundedSender::upgrade) {
            let ticket = self.request_save(&queue).map_err(|_| "requests_still_pending")?;
            tokio::time::timeout(wait, async {
                loop {
                    let changed = self.saved_changed.notified();
                    tokio::pin!(changed);
                    changed.as_mut().enable();
                    if self.receipts_saved.lock().is_ok_and(|saved| saved.0 >= ticket) {
                        break;
                    }
                    changed.await;
                }
            }).await.map_err(|_| "requests_still_pending")?;
        }
        let routing = tokio::time::timeout(wait, self.routing.write()).await.map_err(|_| "requests_still_pending")?;
        let mut state = self.state.lock().await;
        self.save_memory(&mut state);
        if !state.memory.is_empty() {
            return Err("outbox_not_persisted");
        }
        Ok(UploadHandoff { _delivery: delivery, _routing: routing })
    }

    /// Ask the upload loop to send everything it holds, and wait until it has done so.
    ///
    /// The request goes through the same queue as captured records (as an empty batch), so it is
    /// handled after every record captured before it, and by the loop itself, never in parallel
    /// with its timer. Returns `Ok` only when nothing is left waiting afterwards.
    pub async fn flush_receipt(
        &self,
        queue: &mpsc::UnboundedSender<Vec<Record>>,
        timeout: Duration,
    ) -> Result<(), FlushError> {
        let mut progress = self.receipts.subscribe();
        let ticket = self.request_save(queue)?;
        let reached = tokio::time::timeout(timeout, progress.wait_for(|p| p.handled >= ticket))
            .await
            .map_err(|_| FlushError::TimedOut)?
            .map_err(|_| FlushError::Unavailable)?;
        if reached.delivered {
            Ok(())
        } else {
            Err(FlushError::NotDelivered)
        }
    }

    fn request_save(&self, queue: &mpsc::UnboundedSender<Vec<Record>>) -> Result<u64, FlushError> {
        let mut queued = self.receipts_queued.lock().map_err(|_| FlushError::Unavailable)?;
        queue.send(Vec::new()).map_err(|_| FlushError::Unavailable)?;
        *queued += 1;
        Ok(*queued)
    }

    /// Called once everything queued before the request is saved.
    async fn note_request(&self) {
        // Holding the state keeps a later save from slipping in before the newest batch is read.
        let _state = self.state.lock().await;
        if let Ok(mut saved) = self.receipts_saved.lock() {
            *saved = (saved.0 + 1, self.active_outbox().ok().and_then(|outbox| outbox.newest_id()));
        }
        self.saved_changed.notify_waiters();
    }

    /// Called by the upload loop after a round that began once these requests were saved.
    async fn finish_requests(&self, (handled, newest): (u64, Option<String>)) {
        if self.receipts.borrow().handled >= handled {
            return;
        }
        let delivered = {
            let st = self.state.lock().await;
            let acked = st.acked_pending_delete.keys().cloned().collect();
            st.memory.is_empty() && newest.is_none_or(|last| self.active_outbox().is_ok_and(|outbox| !outbox.holds_until(&last, &acked)))
        };
        self.receipts.send_replace(FlushReceipts { handled, delivered });
    }

    pub fn ready_port_rx(&self) -> watch::Receiver<Option<u16>> {
        self.ready_port.clone()
    }

    pub async fn status(&self) -> UploadStatus {
        let mut st = self.state.lock().await;
        self.refresh_disk_stats(&mut st);
        st.status.clone()
    }

    fn refresh_disk_stats(&self, st: &mut UploaderState) {
        let disk = self.active_outbox().ok().map(|outbox| outbox.stats(&st.acked_pending_delete.keys().cloned().collect())).unwrap_or_default();
        st.status.outbox_degraded |= self.legacy_outbox_blocked;
        st.status.pending_memory = st.memory.len();
        st.status.outbox_files = disk.files;
        st.status.outbox_bytes = disk.bytes;
        st.status.outbox_dropped = disk.dropped_records;
        st.status.outbox_quarantined = disk.quarantined_files;
        st.status.waiting = st.memory.len() + disk.records.unwrap_or(disk.files);
    }

    pub(crate) async fn pending_records(&self, device: &str) -> Vec<serde_json::Value> {
        let _routing = self.routing.read().await;
        let st = self.state.lock().await;
        let Ok(Some(hub)) = self.active_outbox_hub() else { return Vec::new() };
        let disk = self.outbox_for(Some(&hub));
        let mut rows = disk.waiting_batches().unwrap_or_default().into_iter()
            .filter(|b| !st.acked_pending_delete.contains_key(&b.id))
            .flat_map(|b| b.records).collect::<Vec<_>>();
        rows.extend(st.memory.iter().cloned());
        drop(st);
        let mut result: Vec<_> = rows.into_iter().filter_map(|mut row| {
            row.device = device.to_owned();
            serde_json::to_value(row).ok()
        }).collect();
        if let Ok(Some(audio)) = crate::audio::store::AudioStore::open_existing(&self.data_dir) {
            if let Ok(scan) = audio.conversations() {
                result.extend(scan.conversations.iter().filter_map(|meta| audio.preview(meta, device)));
            }
        }
        result
    }

    /// Keeps records before anything is sent: encrypted on disk, or in memory while the disk refuses them.
    pub async fn enqueue(&self, records: Vec<Record>) {
        if records.is_empty() {
            return;
        }
        let _routing = self.routing.read().await;
        let mut st = self.state.lock().await;
        for rec in records {
            if rec.source == "windows.screen" {
                let last = rec.t_end.as_ref().unwrap_or(&rec.t_start);
                st.status.last_screen_at = Some(last.clone());
                if rec.capture.method == "ocr" {
                    st.status.last_ocr_at = Some(last.clone());
                }
            }
            st.memory.push_back(redact_record(&rec));
        }
        st.status.queue_peak = st.status.queue_peak.max(st.memory.len());
        self.save_memory(&mut st);
        while st.memory.len() > MEMORY_FALLBACK_CAPACITY {
            st.memory.pop_front();
            st.status.dropped_memory += 1;
            st.status.dropped_since_delivery = true;
        }
    }

    fn save_memory(&self, st: &mut UploaderState) {
        if st.memory.is_empty() {
            return;
        }
        let Ok(outbox) = self.active_outbox() else {
            st.status.outbox_degraded = true;
            return;
        };
        let dropped = outbox.dropped_records();
        let (groups, refused) = saved_groups(st.memory.drain(..).collect());
        st.status.rejected_total += refused as u64;
        let mut failed = false;
        for group in groups {
            if !failed {
                match outbox.save_routed(&group, !Arc::ptr_eq(&outbox, &self.outbox)) {
                    Ok(_) => continue,
                    Err(error) => {
                        eprintln!("[warn] waiting records could not be saved: {}", match error {
                            OutboxError::Full => "full",
                            OutboxError::Crypto(_) => "encryption",
                            _ => "storage",
                        });
                        failed = true;
                    }
                }
            }
            st.memory.extend(group);
        }
        st.status.outbox_degraded = failed;
        if failed {
            diagnostic_log::record(&self.data_dir, Event::OutboxDegraded);
        }
        let total = outbox.dropped_records();
        if total > dropped {
            st.status.dropped_since_delivery = true;
            diagnostic_log::record(&self.data_dir, Event::OutboxDropped { total });
        }
    }

    async fn note_reply(&self, status: u16) {
        if status == 503 {
            self.state.lock().await.status.hub_busy += 1;
        }
    }

    pub(crate) async fn lock_delivery(&self) -> tokio::sync::MutexGuard<'_, ()> {
        /// Counts the wait until the lock is held, or until a timeout drops the wait.
        struct Waiting<'a>(&'a std::sync::atomic::AtomicUsize);
        impl Drop for Waiting<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
        self.delivery_waiters.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let _waiting = Waiting(&self.delivery_waiters);
        self.delivery.lock().await
    }

    fn cut_fenced(&self, records: &[Record]) -> bool {
        records.iter().filter(|record| record.source == "windows.audio").any(|record| {
            let Some(reference) = record.source_ref.as_deref() else { return false };
            let store = match crate::audio::AudioStore::open_existing(&self.data_dir) {
                Ok(Some(store)) => store,
                Ok(None) => return false,
                Err(_) => return true,
            };
            if crate::segment_cut::valid_reference(reference) {
                return crate::segment_cut::fragment(&store, reference).is_err();
            }
            let Some(start) = crate::audio::logic::parse_time(&record.t_start) else { return false };
            let mut locator = crate::audio::logic::AudioMetadata::with_id(reference.into(), start);
            locator.t_start = record.t_start.clone();
            crate::audio::logic::valid_id(reference) && store.cut_fenced(&locator)
        })
    }

    pub(crate) async fn withdraw_versions(&self, ids: &[String]) -> Result<(), OutboxError> {
        let _delivery = self.lock_delivery().await;
        let mut state = self.state.lock().await;
        let versions: HashSet<_> = ids.iter().map(String::as_str).collect();
        state.memory.retain(|record| !versions.contains(record.id.as_str()));
        self.active_outbox()?.withdraw_versions(&versions)?;
        Ok(())
    }

    /// Retry deleting any outbox batch files that were already acknowledged by Hub
    /// but failed to delete on an earlier attempt.
    pub async fn retry_delete_acked(&self) {
        let pending: Vec<(String, PathBuf)> = {
            let st = self.state.lock().await;
            st.acked_pending_delete
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };
        if pending.is_empty() {
            return;
        }
        let mut deleted = Vec::new();
        for (id, path) in pending {
            if self.active_outbox().is_ok_and(|outbox| outbox.acknowledge(&path).is_ok()) {
                deleted.push(id);
            }
        }
        if !deleted.is_empty() {
            let mut st = self.state.lock().await;
            for id in deleted {
                st.acked_pending_delete.remove(&id);
            }
        }
    }

    /// Sends what is waiting (non-cancellable convenience wrapper).
    pub async fn flush(&self) {
        let (_tx, mut rx) = watch::channel(false);
        self.flush_cancellable(&mut rx).await;
    }

    async fn route(&self) -> Result<Route, Problem> {
        crate::device::binding::read_hub_binding(&self.data_dir).map_err(|_| Problem::BindingCorrupt)?;
        if let Some(remote) = &self.remote {
            if remote.is_remote().await {
                let session = remote.session().await.ok_or(Problem::RemoteUnreachable)?;
                if session.is_frozen().await {
                    return Err(Problem::RemoteCredentials);
                }
                return Ok(Route::Remote {
                    device: session.device_id().await,
                    scope: Scope::remote(&self.data_dir, &session).await,
                    direct: session.find_direct(Duration::from_secs(30)).await,
                    session,
                });
            }
        }
        let port = (*self.ready_port.borrow()).ok_or(Problem::Unreachable)?;
        Ok(Route::Local {
            url: format!("http://127.0.0.1:{port}/v1/ingest"),
            token: read_token(&self.data_dir).ok_or(Problem::NoCredentials)?,
            device: read_device_id(&self.data_dir).ok_or(Problem::NoCredentials)?,
        })
    }

    /// Sends what is waiting, oldest first, and stops at once on shutdown. A batch leaves the disk only after a complete
    /// receipt. Nothing, not even the token, is sent before the managed backend was verified on a port.
    pub async fn flush_cancellable(&self, shutdown: &mut watch::Receiver<bool>) {
        let _delivery = self.delivery.lock().await;
        // A switch interrupted after its binding changed, or whose move failed, finishes moving its records here.
        if let Err(error) = self.finish_handover() {
            eprintln!("[warn] waiting records could not move to the new backend: {error}");
        }
        self.retry_delete_acked().await;
        self.save_memory(&mut *self.state.lock().await);
        if *shutdown.borrow() || self.legacy_outbox_blocked {
            return;
        }
        match self.route().await {
            Ok(route) => self.deliver(route, shutdown).await,
            Err(problem) => self.note_problem(Some(problem)).await,
        }
    }

    async fn deliver(&self, mut route: Route, shutdown: &mut watch::Receiver<bool>) {
        let outbox = match &route {
            Route::Local { .. } => self.outbox.clone(),
            Route::Remote { session, .. } => self.outbox_for(Some(&session.hub_id().await)),
        };
        let refused = self.read_mail(&route, &outbox, chrono::Utc::now()).await;
        // Batches a running deletion holds back, and those too large for the mailbox.
        let mut held = HashSet::new();
        let mut needs_direct = false;
        loop {
            // A switch or a deletion waits for this round: stop after the request in flight.
            if *shutdown.borrow() || self.delivery_waiters.load(std::sync::atomic::Ordering::SeqCst) > 0 {
                return;
            }
            let dropped = outbox.dropped_records();
            let (batches, records) = self.next(&route, &outbox, &mut held, &mut needs_direct).await;
            if records.is_empty() {
                break;
            }
            let files: Vec<_> = batches.into_iter().map(|batch| (batch.id, batch.path)).collect();
            let sent = match &route {
                Route::Remote { session, scope, direct: false, .. } => {
                    self.mail(session, &outbox, scope.clone(), &files, &records, shutdown).await.map(|()| None)
                }
                _ => self.send(&route, &records, shutdown).await.map(Some),
            };
            match sent {
                Ok(Some(counts)) => self.confirm(&outbox, files, &records, counts, dropped).await,
                Ok(None) => {}
                Err(UploadError::Cancelled) => return,
                Err(UploadError::Failed(problem, _)) => {
                    // The address stopped answering: the mailbox takes over within the same round.
                    if let Route::Remote { session, direct: direct @ true, .. } = &mut route {
                        if problem == Some(Problem::RemoteUnreachable) && !session.is_direct().await {
                            *direct = false;
                            continue;
                        }
                    }
                    return self.note_problem(problem).await;
                }
            }
        }
        self.note_problem(refused.or(needs_direct.then_some(Problem::NeedsDirect))).await;
    }

    /// The next records for one request and the files they come from. Records the disk refused go last and have no file.
    async fn next(
        &self, route: &Route, outbox: &DiskOutbox<PlatformCipher>, held: &mut HashSet<String>, needs_direct: &mut bool,
    ) -> (Vec<OutboxBatchFile>, Vec<Record>) {
        let relay = matches!(route, Route::Remote { direct: false, .. });
        let posted = match route {
            Route::Remote { session, .. } => session.posted_batches(),
            Route::Local { .. } => Vec::new(),
        };
        loop {
            let (skip, limit) = {
                let st = self.state.lock().await;
                let mailed = posted.iter().flat_map(|mail| &mail.files);
                let skip: HashSet<String> = st.acked_pending_delete.keys().chain(mailed).chain(held.iter()).cloned().collect();
                let paused = st.mailbox.retry.is_some_and(|(until, ..)| Instant::now() < until);
                if relay && (paused || posted.len() >= MAILED_LIMIT) {
                    return Default::default();
                }
                (skip, st.mailbox.count_limit.filter(|_| relay).unwrap_or(BATCH_RECORD_LIMIT))
            };
            let Ok(found) = outbox.oldest(&skip, limit, route.max_bytes() as u64) else {
                return Default::default();
            };
            if found.is_empty() {
                break;
            }
            // A letter is one request, and the backend takes at most `limit` records in one. A file saved bigger, such as a
            // long imported chat, is cut in halves until it fits; a direct connection splits the request instead.
            if let [batch] = found.as_slice() {
                if relay && batch.records.len() > limit {
                    if outbox.split(&batch.path).is_err() {
                        held.insert(batch.id.clone());
                    }
                    continue;
                }
            }
            let (mut batches, mut records) = (Vec::new(), Vec::new());
            for mut batch in found {
                if self.cut_fenced(&batch.records) {
                    held.insert(batch.id);
                    continue;
                }
                batch.records.iter_mut().for_each(|record| route.stamp(record));
                let waits = matches!(route, Route::Remote { .. })
                    && (!batch.records.iter().all(|record| route.fits(record))
                        || matches!(route, Route::Remote { direct: false, .. })
                            && self.state.lock().await.mailbox.needs_direct.contains(&batch.id));
                if waits {
                    *needs_direct = true;
                    held.insert(batch.id);
                    continue;
                }
                records.append(&mut batch.records);
                batches.push(batch);
            }
            if !records.is_empty() {
                return (batches, records);
            }
        }
        // Only records the disk refused are left. The mailbox takes none of them: an answer may arrive after a restart.
        if matches!(route, Route::Remote { direct: false, .. }) {
            return Default::default();
        }
        let mut records: Vec<Record> = self.state.lock().await.memory.iter().take(BATCH_RECORD_LIMIT).cloned().collect();
        if self.cut_fenced(&records) {
            return Default::default();
        }
        records.iter_mut().for_each(|record| route.stamp(record));
        records.retain(|record| route.fits(record));
        (Vec::new(), records)
    }

    /// A complete receipt: these records no longer wait here.
    async fn confirm(&self, outbox: &DiskOutbox<PlatformCipher>, files: Vec<(String, PathBuf)>, records: &[Record], counts: Counts, dropped: u64) {
        let failed: Vec<_> = files.into_iter().filter(|(_, path)| outbox.acknowledge(path).is_err()).collect();
        let (accepted, duplicates, rejected) = counts;
        let mut st = self.state.lock().await;
        st.acked_pending_delete.extend(failed);
        if !st.memory.is_empty() {
            let ids: HashSet<&str> = records.iter().map(|record| record.id.as_str()).collect();
            st.memory.retain(|record| !ids.contains(record.id.as_str()));
            st.status.outbox_degraded &= !st.memory.is_empty();
        }
        st.status.accepted_total += accepted;
        st.status.duplicates_total += duplicates;
        st.status.rejected_total += rejected;
        st.status.batch_rejected = rejected > 0;
        st.status.dropped_since_delivery &= outbox.dropped_records() > dropped;
        st.status.last_run_at = Some(crate::record::format_local_iso(chrono::Utc::now().timestamp_millis()));
        st.status.problem = None;
    }

    async fn note_problem(&self, problem: Option<Problem>) {
        self.state.lock().await.status.problem = problem;
    }

    /// Puts records still in memory on disk. Called before the app ends and before the backend changes.
    pub async fn save_all(&self) {
        let _delivery = self.delivery.lock().await;
        self.save_memory(&mut *self.state.lock().await);
    }

    /// Leaves one batch in the mailbox. Its files stay here until the other computer confirms them.
    async fn mail(
        &self, session: &DeviceSession, outbox: &DiskOutbox<PlatformCipher>, scope: Option<Scope>,
        files: &[(String, PathBuf)], records: &[Record], shutdown: &mut watch::Receiver<bool>,
    ) -> Result<(), UploadError> {
        let (body, trace) = self.remote_body(scope, records);
        let ids = files.iter().map(|(id, _)| id.clone()).collect();
        let posted = tokio::select! {
            biased;
            _ = wait_for_shutdown(shutdown) => return Err(UploadError::Cancelled),
            posted = session.post_ingest(body, ids, records.len()) => posted,
        };
        match posted {
            Ok(nonce) => {
                if let Some(trace) = trace {
                    self.state.lock().await.mailbox.traces.insert(nonce, trace);
                }
                Ok(())
            }
            Err(DeviceError::PayloadTooLarge) => {
                self.shrink(outbox, files, records.len()).await;
                Ok(())
            }
            Err(error) => {
                let failed = Err(UploadError::device(error));
                observe_upload(trace.as_ref(), &failed);
                failed.map(|_| ())
            }
        }
    }

    /// A batch was too large for the mailbox. Smaller ones may fit; a single record waits for a direct connection.
    async fn shrink(&self, outbox: &DiskOutbox<PlatformCipher>, files: &[(String, PathBuf)], count: usize) {
        let mut st = self.state.lock().await;
        match files {
            [(id, path)] if count < 2 || outbox.split(path).is_err() => {
                st.mailbox.needs_direct.insert(id.clone());
            }
            [_] => {}
            _ => st.mailbox.count_limit = Some((count / 2).max(1)),
        }
    }

    /// Consume a stored receipt only after the corresponding files are acknowledged.
    async fn read_mail(&self, route: &Route, outbox: &DiskOutbox<PlatformCipher>, now: chrono::DateTime<chrono::Utc>) -> Option<Problem> {
        let Route::Remote { session, direct, .. } = route else {
            let mut st = self.state.lock().await;
            st.mailbox = Mailbox::default();
            st.status.unknown_outcomes = 0;
            return None;
        };
        {
            let mut st = self.state.lock().await;
            if st.mailbox.generation != session.generation() {
                st.mailbox = Mailbox { generation: session.generation(), ..Mailbox::default() };
            }
        }
        let (mut accepted, mut refusal) = (false, None);
        let dropped = outbox.dropped_records();
        let batches = session.posted_batches();
        let status_path = outbox.dir().with_file_name(format!("relay-unknown-{}.json", session.generation()));
        let mut unknown = UnknownDeliveries::read(&status_path);
        let active: HashSet<_> = batches.iter().map(|batch| delivery_fingerprint(&batch.nonce)).collect();
        unknown.counted.retain(|key, _| active.contains(key));
        let mut missing_pending = 0usize;
        for mail in batches {
            let key = delivery_fingerprint(&mail.nonce);
            let reply = match session.posted_reply(&mail.nonce) {
                Mail::Answered(reply) => reply,
                // The mailbox never confirmed it, so a direct connection takes these records now.
                Mail::Waiting if *direct && !mail.delivered => {
                    if session.finish_post(&mail.nonce).is_ok() {
                        self.state.lock().await.mailbox.traces.remove(&mail.nonce);
                    }
                    continue;
                }
                Mail::Waiting if now.signed_duration_since(mail.attempted_at)
                    .to_std().unwrap_or_default() < MAILED_PATIENCE => {
                    if !unknown.counted.contains_key(&key) {
                        missing_pending = missing_pending.saturating_add(missing_records(outbox, &mail));
                    }
                    continue;
                }
                Mail::Waiting | Mail::Gone => {
                    let missing = missing_records(outbox, &mail);
                    if unknown.record_expired(&status_path, &key, missing).is_err() {
                        missing_pending = missing_pending.saturating_add(missing);
                        continue;
                    }
                    let _ = session.finish_post(&mail.nonce);
                    self.state.lock().await.mailbox.traces.remove(&mail.nonce);
                    continue;
                }
            };
            let files: Vec<_> = mail.files.into_iter().filter_map(|id| Some((id.clone(), outbox.batch_path(&id)?))).collect();
            self.note_reply(reply.status).await;
            let receipt = settled(&reply, mail.count);
            let trace = self.state.lock().await.mailbox.traces.remove(&mail.nonce);
            observe_upload(trace.as_ref(), &receipt);
            match receipt {
                Ok(receipt) => {
                    if unknown.record_resolved(&status_path, &key).is_err() {
                        continue;
                    }
                    self.confirm(outbox, files.clone(), &[], counts(&receipt), dropped).await;
                    // If storage failed, the reply still fences this batch after a restart.
                    if files.iter().any(|(_, path)| path.exists() && !DiskOutbox::<PlatformCipher>::receipt_marker(path).is_file()) {
                        continue;
                    }
                    accepted = true;
                }
                Err(UploadError::Failed(problem, _)) => {
                    if reply.status == 413 {
                        self.shrink(outbox, &files, mail.count).await;
                    }
                    refusal = Some(problem);
                }
                Err(UploadError::Cancelled) => {}
            }
            let _ = session.finish_post(&mail.nonce);
        }
        let mut st = self.state.lock().await;
        st.status.unknown_outcomes = unknown.total.saturating_add(missing_pending);
        if let Some(problem) = refusal {
            let wait = st.mailbox.retry.map_or(Duration::from_secs(30), |(_, wait, _)| (wait * 2).min(Duration::from_secs(3600)));
            st.mailbox.retry = Some((Instant::now() + wait, wait, problem));
        } else if accepted {
            st.mailbox.retry = None;
        }
        st.mailbox.retry.filter(|(until, ..)| !direct && Instant::now() < *until).and_then(|(.., refused)| refused)
    }

    async fn send(&self, route: &Route, records: &[Record], shutdown: &mut watch::Receiver<bool>) -> Result<Counts, UploadError> {
        let mut total = (0, 0, 0);
        let mut rest = records;
        while !rest.is_empty() {
            let count = match route {
                Route::Local { url, token, device } => match build_batch(device, rest, BATCH_RECORD_LIMIT, BATCH_BYTE_LIMIT) {
                    Ok(batch) => {
                        let receipt = self.post_batch_cancellable(url, token, device, &batch, shutdown).await?;
                        for rejected in &receipt.rejected {
                            let r = &rest[rejected.index];
                            if r.source == "windows.screen" && r.kind == "event"
                                && r.context.as_ref().and_then(|c| c.extra.as_ref()).and_then(|e| e.get("visual_frame")).and_then(|v|v.as_u64()) == Some(1) {
                                let _ = crate::visual::discard(&self.data_dir, &r.id);
                            }
                        }
                        add(&mut total, counts(&receipt));
                        batch.count
                    }
                    Err(_) => {
                        // No backend takes a record of this size.
                        total.2 += 1;
                        1
                    }
                },
                Route::Remote { session, scope, .. } => {
                    let count = fitting(rest, route.max_bytes());
                    let receipt = self.send_remote_batch(session, &rest[..count], shutdown, scope.clone()).await?;
                    add(&mut total, counts(&receipt));
                    count
                }
            };
            rest = &rest[count..];
            if !rest.is_empty() && self.delivery_waiters.load(std::sync::atomic::Ordering::SeqCst) > 0 {
                // A receipt covers this request only. Keep the file so the unsent tail survives a restart.
                return Err(UploadError::Cancelled);
            }
        }
        Ok(total)
    }

    fn remote_body(&self, scope: Option<Scope>, records: &[Record]) -> (serde_json::Value, Option<Trace>) {
        let mut body = serde_json::json!({ "records": records });
        let trace = self.journal.upload(scope, &records[0].id, records.len());
        Context::attach(trace.as_ref().and_then(|trace| trace.sending(Some(records.len()))), &mut body);
        (body, trace)
    }

    async fn send_remote_batch(
        &self,
        session: &DeviceSession,
        records: &[Record],
        shutdown: &mut watch::Receiver<bool>,
        scope: Option<Scope>,
    ) -> Result<DeliveryReceipt, UploadError> {
        let (body, trace) = self.remote_body(scope, records);
        let request = async {
            let reply = session.send_direct_only("ingest", body, Duration::from_secs(30)).await.map_err(UploadError::device)?;
            self.note_reply(reply.status).await;
            settled(&reply, records.len())
        };
        let result = tokio::select! {
            res = request => res,
            _ = wait_for_shutdown(shutdown) => Err(UploadError::Cancelled),
        };
        observe_upload(trace.as_ref(), &result);
        result
    }

    async fn post_batch_cancellable(
        &self,
        url: &str,
        token: &str,
        device: &str,
        prepared: &PreparedBatch,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Result<DeliveryReceipt, UploadError> {
        if *shutdown.borrow() {
            return Err(UploadError::Cancelled);
        }

        let scope = Scope::local(&self.data_dir, device);
        let trace = self
            .journal
            .upload(scope, &prepared.first_id, prepared.count);
        let context = trace
            .as_ref()
            .and_then(|trace| trace.sending(Some(prepared.count)));
        let mut request_body = prepared.body.clone();
        if request_body.len() <= BATCH_BYTE_LIMIT - CONTEXT_BYTES {
            if let Some(context) = context.and_then(|context| serde_json::to_vec(&context).ok()) {
                request_body.pop();
                request_body.extend_from_slice(b",\"operation_context\":");
                request_body.extend_from_slice(&context);
                request_body.push(b'}');
            }
        }
        let request_fut = async {
            let resp = self
                .client
                .post(url)
                .header("Authorization", format!("Bearer {token}"))
                .header("Content-Type", "application/json")
                .body(request_body)
                .send()
                .await
                .map_err(|e| UploadError::Failed(Some(Problem::Unreachable), RequestError::network(&e)))?;

            let status = resp.status();
            self.note_reply(status.as_u16()).await;
            let body = resp
                .bytes()
                .await
                .map_err(|e| UploadError::Failed(Some(Problem::Unreachable), RequestError::network(&e)))?;
            if !status.is_success() {
                return Err(UploadError::status(status.as_u16()));
            }
            DeliveryReceipt::parse(&body, prepared.count).ok_or_else(UploadError::receipt)
        };

        let result = tokio::select! {
            biased;
            _ = wait_for_shutdown(shutdown) => Err(UploadError::Cancelled),
            res = request_fut => res,
        };
        observe_upload(trace.as_ref(), &result);
        result
    }

}

/// Counts from expired letters remain visible after those letters leave the transport journal.
#[derive(Default, Serialize, Deserialize)]
struct UnknownDeliveries {
    total: usize,
    counted: HashMap<String, usize>,
}

impl UnknownDeliveries {
    fn read(path: &Path) -> Self {
        let meta = std::fs::symlink_metadata(path).ok();
        meta.filter(|meta| meta.is_file() && !crate::config::is_redirected(meta) && meta.len() <= 16 * 1024)
            .and_then(|_| serde_json::from_slice(&std::fs::read(path).ok()?).ok()).unwrap_or_default()
    }

    fn save(&self, path: &Path) -> std::io::Result<()> {
        crate::config::atomic_write(path, &serde_json::to_vec(self)?)
    }

    fn record_expired(&mut self, path: &Path, key: &str, missing: usize) -> std::io::Result<()> {
        if missing == 0 || self.counted.contains_key(key) {
            return Ok(());
        }
        let previous = self.total;
        self.counted.insert(key.into(), missing);
        self.total = self.total.saturating_add(missing);
        let result = self.save(path);
        if result.is_err() {
            self.total = previous;
            self.counted.remove(key);
        }
        result
    }

    fn record_resolved(&mut self, path: &Path, key: &str) -> std::io::Result<()> {
        let Some(missing) = self.counted.remove(key) else { return Ok(()) };
        let previous = self.total;
        self.total = self.total.saturating_sub(missing);
        let result = self.save(path);
        if result.is_err() {
            self.total = previous;
            self.counted.insert(key.into(), missing);
        }
        result
    }
}

fn delivery_fingerprint(nonce: &str) -> String {
    crate::device::envelope::encode_base64url(&Sha256::digest(nonce.as_bytes()))
}

fn missing_records(outbox: &DiskOutbox<PlatformCipher>, batch: &PostedBatch) -> usize {
    let cipher = default_cipher();
    let present = batch.files.iter().filter_map(|id| outbox.batch_path(id)).map(|path| {
        let remaining = || {
            let meta = std::fs::symlink_metadata(&path).ok()?;
            if !meta.is_file() || crate::config::is_redirected(&meta) || meta.len() > RELAY_MAX_BYTES as u64 {
                return None;
            }
            let bytes = cipher.decrypt(&std::fs::read(&path).ok()?).ok()?;
            Some(serde_json::from_slice::<Vec<Record>>(&bytes).ok()?.len())
        };
        // A queued file can be rewritten when a captured version is withdrawn.
        remaining().unwrap_or(0)
    }).fold(0usize, usize::saturating_add);
    batch.count.saturating_sub(present)
}

fn settled(reply: &DeviceReply, count: usize) -> Result<DeliveryReceipt, UploadError> {
    if reply.status != 200 {
        return Err(UploadError::status(reply.status));
    }
    serde_json::to_vec(&reply.body)
        .ok()
        .and_then(|bytes| DeliveryReceipt::parse(&bytes, count))
        .ok_or_else(UploadError::receipt)
}

fn counts(receipt: &DeliveryReceipt) -> Counts {
    (receipt.accepted as u64, receipt.duplicates as u64, receipt.rejected.len() as u64)
}

fn add(total: &mut Counts, (accepted, duplicates, rejected): Counts) {
    *total = (total.0 + accepted, total.1 + duplicates, total.2 + rejected);
}

/// How many of these records fit into one request, at least one.
fn fitting(records: &[Record], max_bytes: usize) -> usize {
    let mut bytes = 0;
    let fit = records.iter().take(BATCH_RECORD_LIMIT).take_while(|record| {
        bytes += serde_json::to_vec(record).map_or(max_bytes, |json| json.len() + 1);
        bytes <= max_bytes
    });
    fit.count().max(1)
}

/// Saves what the capture thread hands over, and sends it in a second task: a slow or unreachable backend never keeps
/// new records in memory. Sending starts again every 15 seconds, when records arrive, when the backend becomes ready
/// and when an answer reaches the mailbox. On shutdown the running request is dropped; its records are still on disk.
pub fn spawn_uploader_loop(
    uploader: Arc<Uploader>,
    rx: mpsc::UnboundedReceiver<Vec<Record>>,
    shutdown: watch::Receiver<bool>,
    on_change: Arc<dyn Fn() + Send + Sync>,
) -> tauri::async_runtime::JoinHandle<()> {
    let arrived = Arc::new(Notify::new());
    let saving = tauri::async_runtime::spawn(save_loop(Arc::clone(&uploader), rx, shutdown.clone(), Arc::clone(&arrived)));
    tauri::async_runtime::spawn(async move {
        send_loop(&uploader, shutdown, &arrived, on_change).await;
        let _ = saving.await;
    })
}

async fn save_loop(
    uploader: Arc<Uploader>,
    mut rx: mpsc::UnboundedReceiver<Vec<Record>>,
    mut shutdown: watch::Receiver<bool>,
    arrived: Arc<Notify>,
) {
    loop {
        let records = tokio::select! {
            biased;
            _ = wait_for_shutdown(&mut shutdown) => break,
            records = rx.recv() => records,
        };
        let Some(records) = records else { break };
        // An empty batch is a request to send everything now (see `flush_receipt`).
        if records.is_empty() {
            uploader.note_request().await;
        }
        uploader.enqueue(records).await;
        arrived.notify_one();
    }
    // The capture thread hands over its last segment while the app ends.
    while let Ok(records) = rx.try_recv() {
        uploader.enqueue(records).await;
    }
}

async fn send_loop(
    uploader: &Uploader,
    mut shutdown: watch::Receiver<bool>,
    arrived: &Notify,
    on_change: Arc<dyn Fn() + Send + Sync>,
) {
    let mut ready_port = uploader.ready_port_rx();
    let mut ticker = tokio::time::interval(Duration::from_secs(15));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // What the window, the tray and its menu say about saving. Plain progress is read when they ask.
    let shown = |status: &UploadStatus| (
        status.issue(false), status.problem, status.outbox_degraded, status.discarded(), status.outbox_quarantined, status.unknown_outcomes,
    );
    let mut last = shown(&uploader.status().await);
    let mut port_open = true;
    loop {
        let requests = uploader.receipts_saved.lock().map(|saved| saved.clone()).unwrap_or_default();
        uploader.flush_cancellable(&mut shutdown).await;
        if *shutdown.borrow() {
            break;
        }
        uploader.finish_requests(requests).await;
        let next = shown(&uploader.status().await);
        if next != last {
            last = next;
            on_change();
        }
        let mailbox = async {
            match &uploader.remote {
                Some(remote) => match remote.session().await {
                    Some(session) => session.mail_arrived().await,
                    None => std::future::pending().await,
                },
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            _ = wait_for_shutdown(&mut shutdown) => break,
            _ = arrived.notified() => {}
            _ = ticker.tick() => {}
            changed = ready_port.changed(), if port_open => port_open = changed.is_ok(),
            _ = mailbox => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::{Capture, RecordContext};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn mk_record(idx: usize, body_len: usize) -> Record {
        Record::new(
            "win-batch001".to_string(),
            "windows.screen".to_string(),
            "span".to_string(),
            1_794_000_000_000 + (idx as i64) * 1000,
            Some(1_794_000_020_000 + (idx as i64) * 1000),
            Some(RecordContext {
                app: Some("notepad.exe".to_string()),
                window: Some(format!("doc-{idx}.txt")),
                url: None,
                repo: None,
                cwd: None,
                chat: None,
                place: None,
                extra: None,
            }),
            format!("Notepad · doc-{idx}.txt"),
            "a".repeat(body_len),
            Capture {
                method: "api".to_string(),
                confidence: None,
            },
        )
    }

    #[test]
    fn receipt_validation_matches_fixture_and_rejects_malformed() {
        let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../schema/fixtures/ingest-receipt.json");
        let raw = std::fs::read(&fixture_path).unwrap();
        let receipt = DeliveryReceipt::parse(&raw, 3).expect("valid fixture receipt");
        assert_eq!(receipt.accepted, 1);
        assert_eq!(receipt.duplicates, 1);
        assert_eq!(receipt.rejected.len(), 1);
        assert_eq!(receipt.rejected[0].index, 2);

        assert!(DeliveryReceipt::parse(
            br#"{"accepted":0,"duplicates":2,"rejected":[]}"#,
            2
        )
        .is_some());

        for bad in [
            b"{}".as_slice(),
            br#"{"accepted":1,"duplicates":0,"rejected":[]}"#,
            br#"{"accepted":true,"duplicates":1,"rejected":[]}"#,
            br#"{"accepted":0,"duplicates":0,"rejected":[{"index":1,"errors":["x"]},{"index":1,"errors":["x"]}]}"#,
            br#"{"accepted":1,"duplicates":0,"rejected":[{"index":2,"errors":["x"]}]}"#,
            br#"{"accepted":1,"duplicates":0,"rejected":[{"index":1,"errors":[]}]}"#,
        ] {
            assert!(
                DeliveryReceipt::parse(bad, 2).is_none(),
                "expected invalid receipt: {}",
                String::from_utf8_lossy(bad)
            );
        }
    }

    #[test]
    fn records_saved_together_fit_one_mailbox_message() {
        let (groups, refused) = saved_groups((0..450).map(|index| mk_record(index, 10)).collect());
        assert_eq!((groups.iter().map(Vec::len).collect::<Vec<_>>(), refused), (vec![200, 200, 50], 0));

        // One that only a direct connection takes gets a file of its own, and one nobody takes is refused at once.
        let sizes = [100, 700 * 1024, 100, 100, BATCH_BYTE_LIMIT, 300 * 1024, 300 * 1024];
        let (groups, refused) = saved_groups(sizes.into_iter().enumerate().map(|(index, size)| mk_record(index, size)).collect());
        let titles: Vec<Vec<_>> = groups.iter().map(|group| group.iter().map(|record| record.title.as_str()).collect()).collect();
        assert_eq!(titles.iter().map(Vec::len).collect::<Vec<_>>(), [1, 1, 3, 1]);
        assert_eq!((titles[1][0], refused), ("Notepad · doc-1.txt", 1));
        for group in groups.iter().filter(|group| group.len() > 1) {
            assert!(serde_json::to_vec(group).unwrap().len() < SAVED_BYTES);
        }
    }

    #[test]
    fn what_is_said_about_waiting_records_matches_the_mac() {
        let status = |problem, waiting| UploadStatus { problem, waiting, ..Default::default() };
        assert_eq!(status(None, 3).issue(false), None);
        assert_eq!(status(Some(Problem::Unreachable), 3).issue(false), Some(SaveIssue::EncryptedOnDisk));
        assert_eq!(status(Some(Problem::Unreachable), 3).issue(true), None);
        assert_eq!(status(Some(Problem::Refused(400)), 3).issue(true), Some(SaveIssue::RefusedOnDisk));
        assert_eq!(status(Some(Problem::Unreachable), 0).issue(false), Some(SaveIssue::Unavailable));
        // Once the full queue gave up its oldest records, waiting is no longer the whole story.
        assert_eq!(UploadStatus { dropped_since_delivery: true, ..status(Some(Problem::Unreachable), 3) }.issue(false), Some(SaveIssue::SaveFailed));
        assert_eq!(UploadStatus { pending_memory: 1, outbox_degraded: true, ..status(None, 1) }.issue(false), Some(SaveIssue::RetryingInMemory));
        assert_eq!(UploadStatus { batch_rejected: true, ..status(None, 0) }.issue(false), Some(SaveIssue::SaveFailed));
        assert_eq!(UploadStatus { outbox_quarantined: 1, pending_memory: 1, ..status(None, 1) }.issue(false), Some(SaveIssue::SaveFailed));
    }

    #[tokio::test]
    async fn small_batches_saved_while_the_backend_was_away_go_out_together() {
        use crate::operation_trace::test_support::{local_files, serve};
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let (port_tx, port) = watch::channel(None);
        let uploader = Uploader::new(dir.path().into(), port);
        for index in 0..3 {
            uploader.enqueue(vec![mk_record(index, 0)]).await;
            uploader.flush().await;
        }
        let status = uploader.status().await;
        assert_eq!((status.outbox_files, status.waiting, status.pending_memory), (3, 3, 0));
        let (port, server) = serve(1, |_, body| {
            let titles: Vec<_> = body["records"].as_array().unwrap().iter().map(|record| record["title"].as_str().unwrap().to_owned()).collect();
            assert_eq!(titles, ["Notepad · doc-0.txt", "Notepad · doc-1.txt", "Notepad · doc-2.txt"]);
            (200, serde_json::json!({ "accepted": 2, "duplicates": 1, "rejected": [] }))
        })
        .await;
        port_tx.send(Some(port)).unwrap();
        uploader.flush().await;
        server.await.unwrap();
        let status = uploader.status().await;
        assert_eq!((status.outbox_files, status.waiting, status.accepted_total, status.duplicates_total), (0, 0, 2, 1));
        assert_eq!(status.issue(false), None);
    }

    #[tokio::test]
    async fn a_refusal_is_reported_and_a_busy_backend_is_not() {
        use crate::operation_trace::test_support::{local_files, serve};
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let mut replies = vec![
            (200, serde_json::json!({ "accepted": 0, "duplicates": 0, "rejected": [{ "index": 0, "errors": ["title"] }] })),
            (503, serde_json::json!({})),
            (400, serde_json::json!({})),
        ];
        let (port, server) = serve(3, move |_, _| replies.pop().unwrap()).await;
        let (_port_tx, port) = watch::channel(Some(port));
        let uploader = Uploader::new(dir.path().into(), port);
        uploader.enqueue(vec![mk_record(0, 0)]).await;
        uploader.flush().await;
        assert_eq!(uploader.status().await.issue(false), Some(SaveIssue::RefusedOnDisk));
        uploader.flush().await;
        let status = uploader.status().await;
        assert_eq!((status.issue(false), status.hub_busy, status.waiting), (None, 1, 1));
        // The batch got through, but this record will never be stored.
        uploader.flush().await;
        let status = uploader.status().await;
        assert_eq!((status.issue(false), status.rejected_total, status.waiting), (Some(SaveIssue::SaveFailed), 1, 0));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn upload_failure_names_the_rejection_and_preserves_the_outbox_for_a_corrupt_binding() {
        use crate::operation_trace::test_support::{local_files, serve};
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let mut statuses = [403, 409, 500, 413].into_iter();
        let (port, server) = serve(4, move |_, _| (statuses.next().unwrap(), serde_json::json!({}))).await;
        let (_port_tx, port) = watch::channel(Some(port));
        let uploader = Uploader::new(dir.path().into(), port);
        let binding = dir.path().join("hub-binding.json");
        for (index, text) in [
            "访问权限不足或身份已失效，请检查连接设置。", "操作正在进行，请稍后再试。",
            "后台服务出错了，请稍后重试。", "待发送记录超过上传大小限制。",
        ].into_iter().enumerate() {
            let record = mk_record(index, 0);
            uploader.enqueue(vec![record.clone()]).await;
            if index == 0 {
                std::fs::write(&binding, "{").unwrap();
                uploader.flush().await;
                assert_eq!(uploader.status().await.problem_text(false, Lang::Zh).as_deref(), Some("后台连接配置无法读取，待发送记录已保留。"));
                std::fs::remove_file(&binding).unwrap();
                assert_eq!(uploader.status().await.waiting, 1);
            }
            uploader.flush().await;
            assert_eq!(uploader.status().await.problem_text(false, Lang::Zh).as_deref(), Some(text));
            uploader.withdraw_versions(&[record.id]).await.unwrap();
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn removed_records_with_unanswered_mail_are_counted_after_restart_and_expiry() {
        use crate::device::mail::test_support::OtherComputer;
        let dir = tempfile::tempdir().unwrap();
        let (other, session) = OtherComputer::paired(dir.path()).await;
        let (_port_tx, port) = watch::channel(None);
        let uploader = Uploader::new(dir.path().into(), port.clone());
        let records = [mk_record(0, 0), mk_record(1, 0)];
        let batch = uploader.outbox.save_batch(&records).unwrap();
        let session = Arc::new(session);
        let route = |session| Route::Remote { session, device: "win-fixture2".into(), scope: None, direct: false };
        let (_tx, mut shutdown) = watch::channel(false);
        uploader.deliver(route(Arc::clone(&session)), &mut shutdown).await;
        uploader.withdraw_versions(&[records[0].id.clone()]).await.unwrap();
        assert!(batch.exists());
        drop(uploader);

        let session = Arc::new(other.restart(dir.path(), &session, 1).await);
        let route = route(session.clone());
        let uploader = Uploader::new(dir.path().into(), port.clone());
        let message = |status: UploadStatus| status.problem_text(false, Lang::Zh).unwrap();
        uploader.read_mail(&route, &uploader.outbox, chrono::Utc::now()).await;
        assert_eq!(message(uploader.status().await), "有 1 条已移出待发队列的记录发送结局未知。");
        std::fs::remove_file(batch).unwrap();
        uploader.read_mail(&route, &uploader.outbox, chrono::Utc::now() + chrono::Duration::hours(25)).await;
        assert!(session.posted_batches().is_empty());
        drop(uploader);

        let uploader = Uploader::new(dir.path().into(), port);
        uploader.read_mail(&route, &uploader.outbox, chrono::Utc::now()).await;
        assert_eq!(message(uploader.status().await), "有 2 条已移出待发队列的记录发送结局未知。");
    }

    #[tokio::test]
    async fn a_batch_the_mailbox_never_took_goes_direct_once_the_address_answers() {
        use crate::device::mail::test_support::OtherComputer;
        let dir = tempfile::tempdir().unwrap();
        let (other, session) = OtherComputer::paired(dir.path()).await;
        let session = Arc::new(session);
        let (_port_tx, port) = watch::channel(None);
        let uploader = Uploader::new(dir.path().into(), port);
        let batch = uploader.outbox.save_batch(&[mk_record(0, 0)]).unwrap();
        let route = |direct| Route::Remote { session: Arc::clone(&session), device: "win-fixture2".into(), scope: None, direct };
        other.fill(true);
        let (_tx, mut shutdown) = watch::channel(false);
        uploader.deliver(route(false), &mut shutdown).await;
        assert_eq!(session.posted_batches().len(), 1);
        uploader.read_mail(&route(false), &uploader.outbox, chrono::Utc::now()).await;
        assert_eq!(session.posted_batches().len(), 1, "the mailbox gets it once there is room");

        uploader.read_mail(&route(true), &uploader.outbox, chrono::Utc::now()).await;
        assert!(session.posted_batches().is_empty());
        assert!(batch.exists());
        let mut held = HashSet::new();
        let (files, _) = uploader.next(&route(true), &uploader.outbox, &mut held, &mut false).await;
        assert_eq!(files.len(), 1);
    }

    #[tokio::test]
    async fn a_computer_behind_the_mailbox_finds_each_batch_once_however_long_it_was_off() {
        use crate::device::mail::test_support::OtherComputer;
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        let (other, session) = OtherComputer::paired(dir.path()).await;
        let session = Arc::new(session);
        let (_port_tx, port) = watch::channel(None);
        let uploader = Uploader::new(dir.path().into(), port);
        let round = async || {
            let (_tx, mut shutdown) = watch::channel(false);
            let route = Route::Remote { session: Arc::clone(&session), device: "win-fixture2".into(), scope: None, direct: false };
            uploader.deliver(route, &mut shutdown).await;
        };
        let titles = |request: &serde_json::Value| request["body"]["records"].as_array().unwrap().iter()
            .map(|record| record["title"].as_str().unwrap().replace("Notepad · ", "")).collect::<Vec<_>>();

        uploader.enqueue(vec![mk_record(0, 0), mk_record(1, 0)]).await;
        uploader.enqueue(vec![mk_record(2, 0)]).await;
        uploader.outbox.save_batch(&[Record { body: "a".repeat(700 * 1024), ..mk_record(3, 0) }]).unwrap();
        for _ in 0..3 {
            round().await;
        }
        uploader.enqueue(vec![mk_record(4, 0)]).await;
        round().await;
        let requests = other.requests();
        assert_eq!(requests.iter().map(titles).collect::<Vec<_>>(), [vec!["doc-0.txt", "doc-1.txt", "doc-2.txt"], vec!["doc-4.txt"]]);
        assert_eq!(requests[0]["body"]["records"][0]["device"], "win-fixture2");
        let status = uploader.status().await;
        // The large one waits for a direct connection without holding up the others.
        assert_eq!((status.waiting, status.outbox_files, status.problem), (5, 4, Some(Problem::NeedsDirect)));

        // It refuses the first batch, then takes both.
        let mut refused = false;
        other.answer(|request| if std::mem::replace(&mut refused, true) {
            (200, json!({ "accepted": titles(request).len(), "duplicates": 0, "rejected": [] }))
        } else {
            (500, json!({}))
        });
        assert!(session.poll_down_once().await);
        tokio::time::timeout(Duration::from_secs(1), session.mail_arrived()).await.unwrap();
        round().await;
        assert_eq!(uploader.status().await.waiting, 4);
        assert!(other.requests().is_empty(), "a refused batch waits before it goes out again");
        uploader.state.lock().await.mailbox.retry = Some((Instant::now(), Duration::from_secs(30), None));
        round().await;
        assert_eq!(other.requests().iter().map(titles).collect::<Vec<_>>(), [["doc-0.txt", "doc-1.txt", "doc-2.txt"]]);
        other.answer(|_| (200, json!({ "accepted": 3, "duplicates": 0, "rejected": [] })));
        session.poll_down_once().await;
        round().await;
        let status = uploader.status().await;
        assert_eq!((status.waiting, status.accepted_total), (1, 4));
    }

    #[tokio::test]
    async fn switching_and_restarting_preserves_the_destination_and_mail_receipt() {
        use crate::config::AppPaths;
        use crate::device::binding::{write_hub_binding, HubBinding};
        use crate::device::mail::test_support::OtherComputer;
        use crate::device::switch::RemoteCoordinator;
        use serde_json::json;

        let dir = tempfile::tempdir().unwrap();
        let (other, original) = OtherComputer::paired(dir.path()).await;
        let link = original.link_snapshot().await;
        let remote_binding = |generation| HubBinding::remote_committed(generation, link.hub_id.clone(), link.hub_pk.clone());
        let paths = AppPaths { data_dir: dir.path().into(), runtime_dir: dir.path().into(), bun_exe: "unused".into() };
        let (_port, ready) = watch::channel(None);
        let make_uploader = || Uploader::new(dir.path().into(), ready.clone())
            .with_remote(Arc::new(RemoteCoordinator::new(paths.clone())));
        write_hub_binding(dir.path(), &HubBinding::local(0)).unwrap();
        Uploader::assign_legacy_outbox(dir.path()).unwrap();
        let uploader = make_uploader();
        let local = mk_record(0, 0);
        let expected_local = local.id.clone();
        uploader.enqueue(vec![local]).await;
        write_hub_binding(dir.path(), &remote_binding(1)).unwrap();
        let correction = Record { source: "manual.correction".into(), ..mk_record(2, 0) };
        let remote = mk_record(1, 0);
        let expected_remote = vec![remote.id.clone(), correction.id.clone()];
        uploader.enqueue(vec![remote, correction]).await;
        let (_stop, mut shutdown) = watch::channel(false);
        let route = |session| Route::Remote { session, device: "win-fixture2".into(), scope: None, direct: false };
        let original = Arc::new(original);
        uploader.deliver(route(original.clone()), &mut shutdown).await;
        let ids = |request: &serde_json::Value| request["body"]["records"].as_array().unwrap().iter()
            .map(|record| record["id"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(other.requests().iter().map(ids).collect::<Vec<_>>(), [expected_remote]);

        write_hub_binding(dir.path(), &HubBinding::local(2)).unwrap();
        drop(uploader);
        let restarted = make_uploader();
        let (port, served) = crate::operation_trace::test_support::serve(1, move |_, body| {
            assert_eq!(body["records"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>(), [expected_local.as_str()]);
            (200, json!({ "accepted": 1, "duplicates": 0, "rejected": [] }))
        }).await;
        restarted.deliver(Route::Local {
            url: format!("http://127.0.0.1:{port}/v1/ingest"), token: "fixture".into(), device: "fixture-local".into(),
        }, &mut shutdown).await;
        served.await.unwrap();
        assert_eq!(restarted.status().await.waiting, 0);

        write_hub_binding(dir.path(), &remote_binding(3)).unwrap();
        let resumed = Arc::new(other.restart(dir.path(), &original, 3).await);
        restarted.deliver(route(resumed.clone()), &mut shutdown).await;
        assert_eq!(other.requests().len(), 1, "the original letter is still waiting");
        other.answer(|_| (200, json!({ "accepted": 2, "duplicates": 0, "rejected": [] })));
        assert!(resumed.poll_down_once().await);
        drop(restarted);
        let resumed_again = Arc::new(other.restart(dir.path(), &resumed, 3).await);
        let restarted = make_uploader();
        restarted.deliver(route(resumed_again), &mut shutdown).await;
        assert!(other.requests().is_empty(), "the receipt survived after the mailbox deleted its copy");
        assert_eq!((restarted.status().await.waiting, restarted.status().await.accepted_total), (0, 2));
    }

    #[tokio::test]
    async fn waiting_records_move_only_once_the_binding_names_their_new_backend() {
        use crate::config::AppPaths;
        use crate::device::binding::{write_hub_binding, HubBinding};
        use crate::device::switch::RemoteCoordinator;

        let dir = tempfile::tempdir().unwrap();
        let key = crate::device::envelope::DeviceKeyPair::generate();
        let hub = &crate::device::envelope::derive_hub_id(&key.public_key_bytes());
        let paths = AppPaths { data_dir: dir.path().into(), runtime_dir: dir.path().into(), bun_exe: "unused".into() };
        let (_port, ready) = watch::channel(None);
        write_hub_binding(dir.path(), &HubBinding::local(0)).unwrap();
        Uploader::assign_legacy_outbox(dir.path()).unwrap();
        let uploader = Uploader::new(dir.path().into(), ready).with_remote(Arc::new(RemoteCoordinator::new(paths)));
        let ids = |hub: Option<&str>| uploader.outbox_for(hub).waiting_batches().unwrap().into_iter()
            .flat_map(|batch| batch.records).map(|record| record.id).collect::<Vec<_>>();
        let earlier = mk_record(0, 0);
        uploader.enqueue(vec![earlier.clone()]).await;

        // A switch that never changed the binding moves nothing.
        uploader.prepare_handover(None, Some(hub), Some(HashSet::new())).unwrap();
        uploader.finish_handover().unwrap();
        assert_eq!(ids(None), [earlier.id.clone()]);
        uploader.prepare_handover(None, Some(hub), Some(HashSet::new())).unwrap();
        write_hub_binding(dir.path(), &HubBinding::remote_committed(1, hub.clone(), key.public_key_base64url())).unwrap();
        uploader.finish_handover().unwrap();
        assert_eq!((ids(None), ids(Some(hub))), (vec![], vec![earlier.id.clone()]));

        let correction = Record { source: "manual.correction".into(), ..mk_record(2, 0) };
        let (unsent, mailed) = (mk_record(1, 0), mk_record(3, 0));
        uploader.enqueue(vec![unsent.clone(), correction.clone()]).await;
        uploader.enqueue(vec![mailed.clone()]).await;
        let in_mailbox: HashSet<String> = uploader.outbox_for(Some(hub)).waiting_batches().unwrap().into_iter()
            .filter(|batch| batch.records[0].id == mailed.id).map(|batch| batch.id).collect();
        assert_eq!(uploader.return_count(Some(in_mailbox.clone())).await.unwrap(), 2);
        assert_eq!(uploader.return_count(None).await.unwrap(), 0, "without the mailbox journal everything stays");
        for _ in 0..2 {
            uploader.prepare_handover(Some(hub), None, Some(in_mailbox.clone())).unwrap();
            write_hub_binding(dir.path(), &HubBinding::local(2)).unwrap();
            uploader.finish_handover().unwrap();
            assert_eq!(ids(None), [earlier.id.clone(), unsent.id.clone()]);
            assert_eq!(ids(Some(hub)), [correction.id.clone(), mailed.id.clone()]);
        }
        assert!(!dir.path().join(HANDOVER).exists());
    }

    #[tokio::test]
    async fn maintenance_waits_for_the_delivery_and_saves_records_already_in_the_capture_queue() {
        let dir = tempfile::tempdir().unwrap();
        let (_port, port) = watch::channel(None);
        let (queue, receiver) = mpsc::unbounded_channel();
        let uploader = Arc::new(Uploader::new(dir.path().into(), port).with_capture_queue(&queue));
        let (shutdown, stopped) = watch::channel(false);
        let saving = tokio::spawn(save_loop(uploader.clone(), receiver, stopped, Arc::new(Notify::new())));
        let in_flight = uploader.lock_delivery().await;
        let queued = mk_record(0, 0);
        let expected_id = queued.id.clone();
        queue.send(vec![queued]).unwrap();
        let handoff = uploader.settle_for_maintenance();
        tokio::pin!(handoff);
        assert!(tokio::time::timeout(Duration::from_millis(20), &mut handoff).await.is_err());
        drop(in_flight);
        let lease = handoff.await.unwrap();
        assert_eq!(uploader.outbox.peek_oldest().unwrap().unwrap().records[0].id, expected_id);
        assert!(uploader.delivery.try_lock().is_err());
        drop(lease);
        shutdown.send_replace(true);
        saving.await.unwrap();
    }

    // Review finding R-02 (2026-12-18): a long backlog held the queue for the whole round, so a switch gave up after 30 s.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_waiting_switch_stops_a_long_round_after_the_request_in_flight() {
        waiting_switch_during_upload(150).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_waiting_switch_stops_between_requests_for_one_large_file() {
        waiting_switch_during_upload(450).await;
    }

    async fn waiting_switch_during_upload(records_per_file: usize) {
        use crate::operation_trace::test_support::{local_files, serve};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        // Three requests wait to be sent. The first one is answered only once a switch waits for the round.
        let requests = Arc::new(AtomicUsize::new(0));
        let (reached, first_request) = std::sync::mpsc::channel();
        let (answer, answered) = std::sync::mpsc::channel::<()>();
        let (port, server) = serve(if records_per_file == 450 { 4 } else { 3 }, {
            let requests = Arc::clone(&requests);
            move |_, body| {
                if requests.fetch_add(1, Ordering::SeqCst) == 0 {
                    reached.send(()).unwrap();
                    answered.recv().unwrap();
                }
                let accepted = body["records"].as_array().unwrap().len();
                (200, serde_json::json!({ "accepted": accepted, "duplicates": 0, "rejected": [] }))
            }
        }).await;
        let (_port_tx, port) = watch::channel(Some(port));
        let uploader = Arc::new(Uploader::new(dir.path().into(), port));
        for start in (0..450).step_by(records_per_file) {
            uploader.outbox.save_batch(&(start..start + records_per_file).map(|index| mk_record(index, 0)).collect::<Vec<_>>()).unwrap();
        }
        let round = tokio::spawn({
            let uploader = Arc::clone(&uploader);
            async move {
                let (_stop, mut shutdown) = watch::channel(false);
                uploader.flush_cancellable(&mut shutdown).await;
            }
        });
        tokio::task::spawn_blocking(move || first_request.recv().unwrap()).await.unwrap();
        let switch = tokio::spawn({
            let uploader = Arc::clone(&uploader);
            async move { drop(uploader.settle_for_maintenance().await.unwrap()) }
        });
        while uploader.delivery_waiters.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        answer.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(10), switch).await.unwrap().unwrap();
        round.await.unwrap();
        assert_eq!(requests.load(Ordering::SeqCst), 1, "the round stopped after the request in flight");
        assert_eq!(uploader.status().await.waiting, if records_per_file == 450 { 450 } else { 300 });
        assert_eq!(uploader.delivery_waiters.load(Ordering::SeqCst), 0);
        // A wait that gives up must not keep stopping later rounds.
        let held = uploader.lock_delivery().await;
        assert!(tokio::time::timeout(Duration::from_millis(20), uploader.lock_delivery()).await.is_err());
        assert_eq!(uploader.delivery_waiters.load(Ordering::SeqCst), 0);
        drop(held);
        uploader.flush().await;
        assert_eq!(uploader.status().await.waiting, 0);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn interrupted_legacy_outbox_migration_keeps_its_first_owner() {
        use crate::device::binding::{remote_dir, write_hub_binding, HubBinding};
        use crate::device::envelope::{derive_hub_id, DeviceKeyPair};
        use std::fs;

        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let (_send, ready) = watch::channel(None);
        let old = Uploader::new(data.into(), ready.clone());
        let first = old.outbox.save_batch(&[mk_record(1, 0)]).unwrap();
        let held = old.outbox.save_batch(&[mk_record(2, 0)]).unwrap();
        let a = DeviceKeyPair::generate();
        let a_id = derive_hub_id(&a.public_key_bytes());
        let a_queue = remote_dir(data, &a_id).join("outbox-windows");
        let blocked = a_queue.join(held.file_name().unwrap());
        fs::create_dir_all(&blocked).unwrap();
        write_hub_binding(data, &HubBinding::remote_committed(1, a_id.clone(), a.public_key_base64url())).unwrap();
        assert!(Uploader::assign_legacy_outbox(data).is_err());
        assert!(a_queue.join(first.file_name().unwrap()).is_file());
        assert!(held.is_file());

        write_hub_binding(data, &HubBinding::local(2)).unwrap();
        let local = Uploader::new(data.into(), ready.clone());
        let record = mk_record(3, 0);
        local.enqueue(vec![record.clone()]).await;
        let local_batches = local.active_outbox().unwrap().oldest(&HashSet::new(), 450, u64::MAX).unwrap();
        assert_eq!(local_batches.len(), 1);
        assert_eq!(local_batches[0].records[0].id, record.id);
        assert!(held.is_file());

        fs::remove_dir(&blocked).unwrap();
        fs::create_dir(data.join(ROUTED_OUTBOX)).unwrap();
        assert!(Uploader::assign_legacy_outbox(data).is_err());
        assert!(blocked.is_file());
        assert!(!held.exists());

        let b = DeviceKeyPair::generate();
        let b_id = derive_hub_id(&b.public_key_bytes());
        write_hub_binding(data, &HubBinding::remote_committed(3, b_id.clone(), b.public_key_base64url())).unwrap();
        fs::remove_dir(data.join(ROUTED_OUTBOX)).unwrap();
        Uploader::assign_legacy_outbox(data).unwrap();
        let restarted = Uploader::new(data.into(), ready);
        assert_eq!(restarted.legacy_outbox_hub().unwrap(), Some(a_id));
        assert!(!remote_dir(data, &b_id).join("outbox-windows").exists());
        assert_eq!(restarted.outbox.oldest(&HashSet::new(), 450, u64::MAX).unwrap()[0].records[0].id, record.id);
    }

    #[tokio::test]
    async fn a_long_imported_chat_goes_through_the_mailbox_in_letters_the_backend_accepts() {
        use crate::device::mail::test_support::OtherComputer;
        let dir = tempfile::tempdir().unwrap();
        let (other, session) = OtherComputer::paired(dir.path()).await;
        let session = Arc::new(session);
        let (_port_tx, port) = watch::channel(None);
        let uploader = Uploader::new(dir.path().into(), port);
        // An import saves the whole chat as one file: more records than the backend takes in one request.
        uploader.outbox.save_batch(&(0..450).map(|index| mk_record(index, 0)).collect::<Vec<_>>()).unwrap();
        for _ in 0..3 {
            let (_tx, mut shutdown) = watch::channel(false);
            let route = Route::Remote { session: Arc::clone(&session), device: "win-fixture2".into(), scope: None, direct: false };
            uploader.deliver(route, &mut shutdown).await;
        }
        let sizes: Vec<usize> = other.requests().iter().map(|request| request["body"]["records"].as_array().unwrap().len()).collect();
        assert!(sizes.iter().all(|size| *size <= BATCH_RECORD_LIMIT), "{sizes:?}");
        assert_eq!(sizes.iter().sum::<usize>(), 450);
    }

    #[tokio::test]
    async fn records_leave_the_disk_only_on_a_valid_receipt() {
        use crate::operation_trace::test_support::{assert_local, events, local_files, serve};
        use serde_json::json;

        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let mut previous_key = None;
        let (port, server) = serve(2, move |headers, body| {
            assert_local(headers, "POST /v1/ingest ");
            assert_eq!(body["device"], "win-fixture2");
            let context = &body["operation_context"];
            assert_eq!(context["operation"], "sync.upload");
            let key = context["trace_key"].as_str().unwrap();
            assert_eq!(key.len(), 32);
            if let Some(first_key) = &previous_key {
                assert_eq!(key, first_key);
                assert_eq!(context["seq"], 5);
                (200, json!({"accepted":1,"duplicates":0,"rejected":[]}))
            } else {
                assert_eq!(context["seq"], 3);
                previous_key = Some(key.to_owned());
                (200, json!({"accepted":0,"duplicates":0,"rejected":[]}))
            }
        })
        .await;
        let (_ptx, prx) = watch::channel(Some(port));

        let uploader = Uploader::new(dir.path().to_path_buf(), prx.clone());
        let record = mk_record(0, 0);
        let record_id = record.id.clone();
        uploader.enqueue(vec![record]).await;
        uploader.flush().await;
        let st = uploader.status().await;
        assert_eq!(st.outbox_files, 1);
        assert_eq!(st.accepted_total, 0);
        drop(uploader);

        let restarted = Uploader::new(dir.path().to_path_buf(), prx);
        restarted.flush().await;
        let st = restarted.status().await;
        assert_eq!(st.outbox_files, 0);
        assert_eq!(st.accepted_total, 1);
        let events = events(&restarted.journal, dir.path());
        assert_eq!(events[3]["phase"], "error");
        assert_eq!(events[5]["phase"], "result");
        assert_eq!(events[5]["outcome"], "succeeded");
        assert_eq!(events[5]["attrs"]["accepted"], 1);
        assert!(!events.to_string().contains(&record_id));
        assert!(!events.to_string().contains("doc-0.txt"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn unavailable_diagnostic_storage_does_not_block_business_delivery() {
        use crate::operation_trace::test_support::{assert_local, local_files, serve};
        use serde_json::json;

        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        std::fs::create_dir(dir.path().join("windows-operation-traces.dpapi")).unwrap();
        let (port, server) = serve(1, |headers, body| {
            assert_local(headers, "POST /v1/ingest ");
            assert!(body.get("operation_context").is_none());
            assert_eq!(body["records"].as_array().unwrap().len(), 1);
            (200, json!({"accepted":1,"duplicates":0,"rejected":[]}))
        })
        .await;
        let (_ptx, prx) = watch::channel(Some(port));
        let uploader = Uploader::new(dir.path().into(), prx);
        uploader.enqueue(vec![mk_record(0, 0)]).await;
        uploader.flush().await;
        assert_eq!(uploader.status().await.accepted_total, 1);
        assert_eq!(uploader.status().await.pending_memory, 0);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn uploader_does_not_send_when_hub_not_ready() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-unready1"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "secret-never-send\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(dir.path().join("hub.json"), format!(r#"{{"port":{port}}}"#)).unwrap();

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);
        let server = tokio::spawn(async move {
            if let Ok(Ok((_sock, _))) =
                tokio::time::timeout(Duration::from_millis(300), listener.accept()).await
            {
                hits_srv.fetch_add(1, Ordering::SeqCst);
            }
        });

        let (_ptx, prx) = watch::channel(None);
        let uploader = Uploader::new(dir.path().to_path_buf(), prx);
        uploader.enqueue(vec![mk_record(0, 0)]).await;
        uploader.flush().await;

        server.await.unwrap();
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "uploader must not contact port before Hub is verified ready"
        );
        assert_eq!(uploader.status().await.outbox_files, 1);
    }

    #[tokio::test]
    async fn records_are_on_disk_while_a_request_hangs_and_after_a_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-slow0001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "slow-test-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel::<()>();

        // Mock server accepts the POST and intentionally hangs for 30s without responding.
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let _ = accepted_tx.send(());
            tokio::time::sleep(Duration::from_secs(30)).await;
        });

        let (_ptx, prx) = watch::channel(Some(port));
        let uploader = Arc::new(Uploader::new(dir.path().to_path_buf(), prx));
        let (rec_tx, rec_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let loop_handle =
            spawn_uploader_loop(Arc::clone(&uploader), rec_rx, shutdown_rx, Arc::new(|| {}));

        rec_tx.send(vec![mk_record(1, 0)]).unwrap();
        // Wait until the slow HTTP request is actually in flight on the server.
        tokio::time::timeout(Duration::from_secs(3), accepted_rx)
            .await
            .unwrap()
            .unwrap();

        // Whatever happens to the request, its record is on disk already. A crash right now loses nothing.
        assert_eq!(uploader.outbox.stats(&HashSet::new()).records, Some(1));
        // Records captured meanwhile do not wait for the answer either.
        rec_tx.send(vec![mk_record(2, 0)]).unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while uploader.outbox.stats(&HashSet::new()).records != Some(2) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("a hanging request must not keep new records in memory");
        // The capture thread hands over its last segment right before the shutdown.
        rec_tx.send(vec![mk_record(3, 0)]).unwrap();
        let start = Instant::now();
        let _ = shutdown_tx.send(true);

        tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("uploader loop must cancel in-flight request quickly on shutdown")
            .unwrap();

        assert!(
            start.elapsed() < Duration::from_secs(2),
            "shutdown stalled on slow upload: {:?}",
            start.elapsed()
        );
        let st = uploader.status().await;
        assert_eq!((st.pending_memory, st.outbox_files, st.waiting), (0, 3, 3));
        server.abort();
    }

    #[tokio::test]
    async fn a_confirmed_batch_that_cannot_be_deleted_is_not_sent_again() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-ack00001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "ack-token\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (_ptx, prx) = watch::channel(Some(port));
        let uploader = Uploader::new(dir.path().to_path_buf(), prx);

        let batch1_path = uploader.outbox.save_batch(&[mk_record(1, 0)]).unwrap();
        // Simulate OS lock preventing deletion of batch 1.
        uploader.outbox.block_removal(&batch1_path);

        let received_titles = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let titles_srv = Arc::clone(&received_titles);
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 16384];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                if let Some(body) = req.split("\r\n\r\n").nth(1) {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(body) {
                        for record in val["records"].as_array().unwrap() {
                            titles_srv.lock().unwrap().push(record["title"].as_str().unwrap().to_owned());
                        }
                    }
                }
                let resp_body = r#"{"accepted":1,"duplicates":0,"rejected":[]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        uploader.flush().await;
        let batch2_path = uploader.outbox.save_batch(&[mk_record(2, 0)]).unwrap();
        uploader.flush().await;
        server.await.unwrap();

        let titles = received_titles.lock().unwrap().clone();
        assert_eq!(titles, vec!["Notepad · doc-1.txt", "Notepad · doc-2.txt"]);
        assert!(batch1_path.exists(), "batch 1 still locked on disk");
        assert!(!batch2_path.exists(), "batch 2 must have been deleted");

        uploader.flush().await;
        assert_eq!(uploader.status().await.accepted_total, 2);

        // Once unlocked, periodic delete retry removes batch 1.
        uploader.outbox.unblock_removal(&batch1_path);
        uploader.flush().await;
        assert!(!batch1_path.exists(), "batch 1 must be deleted once unlocked");
        assert_eq!(uploader.status().await.outbox_files, 0);
    }

    #[tokio::test]
    async fn the_status_counts_single_records_across_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let (_ptx, prx) = watch::channel(None);
        let uploader = Uploader::new(dir.path().to_path_buf(), prx.clone());
        assert_eq!(uploader.status().await.waiting, 0);
        uploader.enqueue(vec![mk_record(1, 0), mk_record(2, 0)]).await;
        uploader.enqueue(vec![mk_record(3, 0)]).await;
        let status = uploader.status().await;
        assert_eq!((status.waiting, status.outbox_files), (3, 2));
        // Batches of version 0.4.0 have no count in their names.
        let newest = uploader.outbox.dir().join(uploader.outbox.newest_id().unwrap());
        std::fs::rename(&newest, uploader.outbox.dir().join("0009999999999999-00000000.bin")).unwrap();

        let restarted = Uploader::new(dir.path().to_path_buf(), prx);
        assert_eq!(restarted.status().await.waiting, 3);
        // A confirmed batch whose file could not be deleted yet no longer waits, and neither does a removed one.
        let first = restarted.outbox.peek_oldest().unwrap().unwrap();
        restarted.state.lock().await.acked_pending_delete.insert(first.id.clone(), first.path.clone());
        assert_eq!(restarted.status().await.waiting, 1);
        restarted.retry_delete_acked().await;
        assert_eq!(restarted.status().await.waiting, 1);
        std::fs::write(restarted.outbox.dir().join("9999999999999999-00000000.bin"), "unreadable").unwrap();
        assert_eq!(restarted.status().await.waiting, 1);
    }

    #[tokio::test]
    async fn full_outbox_with_undeletable_file_reports_status_error() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-full0001"}"#,
        )
        .unwrap();
        let (_ptx, prx) = watch::channel(None);
        // Save first batch to measure platform-encrypted size (DPAPI on Windows adds overhead),
        // then create an Uploader capped just above 1 batch so a 2nd batch cannot fit.
        let seed = Uploader::new(dir.path().to_path_buf(), prx.clone());
        let first = seed.outbox.save_batch(&[mk_record(1, 0)]).unwrap();
        let first_len = std::fs::metadata(&first).unwrap().len();
        let cap = first_len + 16;

        let uploader =
            Uploader::with_outbox_max_bytes(dir.path().to_path_buf(), prx, cap);
        uploader.outbox.block_removal(&first);

        uploader.enqueue(vec![mk_record(2, 0)]).await;
        uploader.flush().await;

        let st = uploader.status().await;
        assert_eq!(st.outbox_files, 1);
        assert!(st.outbox_bytes <= cap);
        assert_eq!(st.pending_memory, 1, "unsaved record stays in memory");
        assert_eq!((st.problem_code(true), st.issue(true)), (Some("outbox_degraded"), Some(SaveIssue::RetryingInMemory)));

        // Space again: the record moves to the disk, and the oldest one had to go.
        uploader.outbox.unblock_removal(&first);
        uploader.flush().await;
        let st = uploader.status().await;
        assert_eq!((st.pending_memory, st.outbox_files, st.outbox_dropped, st.outbox_degraded), (0, 1, 1, false));
        assert_eq!(st.issue(false), Some(SaveIssue::SaveFailed));
        let log = std::fs::read_to_string(dir.path().join("logs/collector.log")).unwrap();
        assert!(log.contains("\"code\":\"outbox_degraded\"") && log.contains("\"code\":\"outbox_dropped\""), "{log}");
    }

    async fn receipt_fixture(
        responses: Vec<(&'static str, &'static str)>,
        ready: bool,
    ) -> (
        tempfile::TempDir,
        Arc<Uploader>,
        mpsc::UnboundedSender<Vec<Record>>,
        watch::Sender<bool>,
        tauri::async_runtime::JoinHandle<()>,
        tokio::task::JoinHandle<()>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("windows-device.json"),
            r#"{"device":"win-recpt001"}"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("token"), "receipt-test-token\n").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for (status, body) in responses {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 16384];
                let _ = sock.read(&mut buf).await;
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let (ptx, prx) = watch::channel(ready.then_some(port));
        // Keep the sender alive for the whole test.
        std::mem::forget(ptx);
        let uploader = Arc::new(Uploader::new(dir.path().to_path_buf(), prx));
        let (rec_tx, rec_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = spawn_uploader_loop(Arc::clone(&uploader), rec_rx, shutdown_rx, Arc::new(|| {}));
        (dir, uploader, rec_tx, shutdown_tx, handle, server)
    }

    #[tokio::test]
    async fn a_flush_request_is_answered_only_after_records_queued_before_it_were_delivered() {
        let (_dir, uploader, queue, shutdown, handle, server) = receipt_fixture(
            vec![("200 OK", r#"{"accepted":1,"duplicates":0,"rejected":[]}"#)],
            true,
        )
        .await;
        queue.send(vec![mk_record(1, 0)]).unwrap();
        uploader.flush_receipt(&queue, Duration::from_secs(5)).await.unwrap();
        let status = uploader.status().await;
        assert_eq!(status.accepted_total, 1, "the record was sent before the request returned");
        assert_eq!((status.pending_memory, status.outbox_files), (0, 0));
        let _ = shutdown.send(true);
        handle.await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_flush_request_with_nothing_delivered_is_an_error_not_a_success() {
        // The backend is not ready: the record stays queued, so the request must not report success.
        let (_dir, uploader, queue, shutdown, handle, server) = receipt_fixture(vec![], false).await;
        queue.send(vec![mk_record(1, 0)]).unwrap();
        assert_eq!(
            uploader.flush_receipt(&queue, Duration::from_secs(5)).await,
            Err(FlushError::NotDelivered)
        );
        let _ = shutdown.send(true);
        handle.await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn a_failed_delivery_is_reported_to_the_flush_request() {
        // The backend answers with an error, so the record is spilled to the outbox and not delivered.
        let (_dir, uploader, queue, shutdown, handle, server) = receipt_fixture(
            vec![("500 Internal Server Error", "{}")],
            true,
        )
        .await;
        queue.send(vec![mk_record(1, 0)]).unwrap();
        let first = uploader.flush_receipt(&queue, Duration::from_secs(5)).await;
        assert_eq!(first, Err(FlushError::NotDelivered), "a failed delivery is reported");
        let _ = shutdown.send(true);
        handle.await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_flush_request_fails_when_the_loop_is_gone() {
        let (_dir, uploader, queue, shutdown, handle, server) = receipt_fixture(vec![], true).await;
        let _ = shutdown.send(true);
        handle.await.unwrap();
        drop(queue);
        let (closed_tx, closed_rx) = mpsc::unbounded_channel::<Vec<Record>>();
        drop(closed_rx);
        assert_eq!(
            uploader.flush_receipt(&closed_tx, Duration::from_millis(200)).await,
            Err(FlushError::Unavailable)
        );
        server.abort();
    }
}
