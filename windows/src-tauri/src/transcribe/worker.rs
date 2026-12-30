//! The transcription run (port of `collector/Sources/AudioWorker/Worker.swift`): one pass over the
//! conversations in `closed`, `failed` (under 3 attempts) and, once "me" is known, `waiting_me`; then the meetings
//! saved before "me" was known, and the listening-sample requests. Runs in its own process (`Tacit.exe audio-worker`),
//! started by the collector in batches and gone when done.
//!
//! Left out on purpose: the Mac's second look at records written under older rules. Windows has none.

use super::music;
use super::playback;
use super::logic::{self, Decision, LocalSpeaker, TranscriptLine, VoiceWindow, EMBEDDING_DIM};
use crate::audio::logic::{parse_time, AudioMetadata, AudioSegment, AudioStatus, Track};
use crate::audio::store::{AudioStore, StoreError};
use crate::redaction::redact_record;
use crate::uploader::DeliveryReceipt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub const CACHE_FILE: &str = "speakers.json";
/// The clustering rules version: a cache written by other rules is rebuilt.
pub const CACHE_VERSION: u32 = 4;
pub const FAILURE_TEXT: &str = "transcription_failed";

#[derive(Debug, thiserror::Error, PartialEq, Eq, Clone, Copy)]
pub enum InferenceError {
    #[error("speech library missing")]
    Library,
    #[error("speech models missing")]
    Models,
    #[error("voiceprint failed")]
    Embedding,
    #[error("transcription failed")]
    Transcription,
}

#[derive(Debug, thiserror::Error)]
pub enum WorkerError {
    #[error("bad arguments")]
    Arguments,
    #[error("inference: {0}")]
    Inference(#[from] InferenceError),
    /// 0: the request never got an answer; otherwise the HTTP status.
    #[error("background service request failed")]
    Http(u16),
    #[error("remote delivery paused")]
    DeliveryPaused,
    #[error("remote delivery pending")]
    DeliveryPending,
    #[error("unexpected reply")]
    Response,
    #[error("speaker cache does not match the conversation")]
    Cache,
    #[error("record too large")]
    RecordTooLarge,
    /// The conversation's files disappeared while it was processed (retention cleanup or a deletion).
    #[error("conversation is gone")]
    Gone,
    #[error("recording expired or changed")]
    RecoveryExpired,
    #[error("no speech in the selected clips")]
    RecoveryNoSpeech,
    #[error("the saved selection could not be confirmed")]
    RecoveryUnconfirmedSelection,
    #[error("only some recordings could be transcribed again")]
    RefinementPartial,
    #[error("store: {0}")]
    Store(StoreError),
}

impl WorkerError {
    /// A fixed word for the log: what kind of thing went wrong, never its content.
    pub fn category(&self) -> String {
        match self {
            WorkerError::Arguments => "arguments".to_string(),
            WorkerError::Inference(InferenceError::Library) => "library".to_string(),
            WorkerError::Inference(InferenceError::Models) => "models".to_string(),
            WorkerError::Inference(InferenceError::Embedding) => "embedding".to_string(),
            WorkerError::Inference(InferenceError::Transcription) => "transcription".to_string(),
            WorkerError::Http(status) => format!("service_request:{status}"),
            WorkerError::DeliveryPaused => "remote_delivery_paused".to_string(),
            WorkerError::DeliveryPending => "remote_delivery_pending".to_string(),
            WorkerError::Response => "service_reply".to_string(),
            WorkerError::Cache => "cache".to_string(),
            WorkerError::RecordTooLarge => "record_too_large".to_string(),
            WorkerError::Gone => "gone".to_string(),
            WorkerError::RecoveryExpired => "recovery_expired".to_string(),
            WorkerError::RecoveryNoSpeech => "recovery_no_speech".to_string(),
            WorkerError::RecoveryUnconfirmedSelection => "recovery_unconfirmed_selection".to_string(),
            WorkerError::RefinementPartial => "refinement_partial".to_string(),
            WorkerError::Store(_) => "store".to_string(),
        }
    }
}

impl From<StoreError> for WorkerError {
    fn from(e: StoreError) -> Self {
        match &e {
            StoreError::Io(io) if io.kind() == std::io::ErrorKind::NotFound => WorkerError::Gone,
            _ => WorkerError::Store(e),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Recognition {
    pub text: String,
    pub confidence: Option<f64>,
    pub language: Option<String>,
}

#[allow(async_fn_in_trait)]
pub trait Inference {
    /// L2-normalised 512-dimensional voiceprint.
    fn embedding(&mut self, samples: &[f32]) -> Result<Vec<f32>, InferenceError>;
    fn transcribe(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError>;
    async fn recognize_clip(&mut self, samples: &[f32], _allow_cloud: bool) -> Result<Recognition, InferenceError> {
        self.transcribe(samples)
    }
    fn recognize_echo_reference(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError> {
        self.transcribe(samples)
    }
    fn relisten(&mut self, _samples: &[f32], _language: &str) -> Result<Recognition, InferenceError> { Err(InferenceError::Models) }
    fn end_relisten(&mut self) {}
    fn fast_local(&self) -> bool { false }
    fn wants_terms(&self) -> bool { false }
    fn set_terms(&mut self, _terms: &[String]) {}
    fn music_available(&mut self) -> bool { false }
    fn music_scores(&mut self, _samples: &[f32]) -> Option<music::Scores> { None }

}

pub(crate) type RecognizeClip<'a> = dyn FnMut(&[f32]) -> Result<Recognition, InferenceError> + 'a;

struct SpeechClip {
    source: usize,
    segment: AudioSegment,
    frames: std::ops::Range<usize>,
    period: Option<usize>,
}

impl SpeechClip {
    fn samples<'a>(&self, samples: &'a [f32]) -> &'a [f32] {
        let end = self.frames.end.min(samples.len());
        &samples[self.frames.start.min(end)..end]
    }
}

struct SelectedSpeech<'a> {
    clips: &'a HashMap<String, crate::audio::recovery::Clip>,
    recognize: &'a mut RecognizeClip<'a>,
}

/// The local background service (admin token), as far as the worker uses it.
#[allow(async_fn_in_trait)]
pub trait Hub {
    async fn get(&self, path: &str) -> Result<Value, WorkerError>;
    async fn post(&self, path: &str, body: Value) -> Result<Value, WorkerError>;
}

pub struct HttpHub {
    client: reqwest::Client,
    base: String,
    token: String,
}

impl HttpHub {
    pub fn new(base: &str, token: String) -> Result<Self, WorkerError> {
        let url = reqwest::Url::parse(base).map_err(|_| WorkerError::Arguments)?;
        // Only the local service ever gets the token or listening samples; no redirects, no proxy.
        if url.scheme() != "http" || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) || !url.username().is_empty() {
            return Err(WorkerError::Arguments);
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            // Inference blocks this worker's single-threaded runtime. The local Hub can
            // close an idle connection before the worker gets to observe that closure.
            .pool_max_idle_per_host(0)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(120))
            .build()
            .map_err(|_| WorkerError::Http(0))?;
        Ok(Self { client, base: base.trim_end_matches('/').to_string(), token })
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<Value, WorkerError> {
        let response = request.bearer_auth(&self.token).send().await.map_err(|_| WorkerError::Http(0))?;
        if !response.status().is_success() {
            return Err(WorkerError::Http(response.status().as_u16()));
        }
        let bytes = response.bytes().await.map_err(|_| WorkerError::Http(0))?;
        if bytes.is_empty() { Ok(Value::Null) } else { serde_json::from_slice(&bytes).map_err(|_| WorkerError::Response) }
    }
}

impl Hub for HttpHub {
    async fn get(&self, path: &str) -> Result<Value, WorkerError> {
        self.send(self.client.get(format!("{}{path}", self.base))).await
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value, WorkerError> {
        self.send(self.client.post(format!("{}{path}", self.base)).json(&body)).await
    }
}

/// Stdio JSONL proxy Hub for remote mode (`--transport stdio`).
/// Sends `{"id":n,"op":...,"body":...}\n` to stdout and reads `{"id":n,"ok":true,"status":200,"body":...}\n`
/// from stdin so the worker subprocess never touches device private keys or relay tokens.
pub struct StdioHub {
    seq: std::sync::atomic::AtomicU64,
    io: std::sync::Mutex<()>,
}

impl StdioHub {
    pub fn new() -> Self {
        Self {
            seq: std::sync::atomic::AtomicU64::new(1),
            io: std::sync::Mutex::new(()),
        }
    }

    fn call(&self, op: &str, body: Value) -> Result<Value, WorkerError> {
        use std::io::{BufRead, Write};
        let _guard = self.io.lock().map_err(|_| WorkerError::Http(0))?;
        let id = self.seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let req = json!({ "id": id, "op": op, "body": body });
        {
            let mut stdout = std::io::stdout().lock();
            writeln!(stdout, "{req}").map_err(|_| WorkerError::Http(0))?;
            stdout.flush().map_err(|_| WorkerError::Http(0))?;
        }
        let mut line = String::new();
        let read = std::io::stdin()
            .lock()
            .read_line(&mut line)
            .map_err(|_| WorkerError::Http(0))?;
        if read == 0 {
            return Err(WorkerError::Http(0));
        }
        Self::reply(id, serde_json::from_str(line.trim()).map_err(|_| WorkerError::Response)?)
    }

    fn reply(id: u64, resp: Value) -> Result<Value, WorkerError> {
        if resp.get("id").and_then(Value::as_u64) != Some(id) {
            return Err(WorkerError::Response);
        }
        let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0) as u16;
        if resp.get("ok").and_then(Value::as_bool) != Some(true) || !(200..300).contains(&status) {
            return Err(match resp["body"]["error"].as_str() {
                Some("remote_delivery_paused") if status == 503 => WorkerError::DeliveryPaused,
                Some("remote_delivery_pending") if status == 503 => WorkerError::DeliveryPending,
                _ => WorkerError::Http(status),
            });
        }
        Ok(resp.get("body").cloned().unwrap_or(Value::Null))
    }
}

impl Default for StdioHub {
    fn default() -> Self {
        Self::new()
    }
}

fn skipped_ref(path: &str) -> Option<&str> {
    path.strip_prefix("/v1/audio/conversations/")?.strip_suffix("/skipped")
        .filter(|id| crate::audio::logic::valid_id(id))
}

impl Hub for StdioHub {
    async fn get(&self, path: &str) -> Result<Value, WorkerError> {
        let Some((base, query)) = path.split_once('?') else { return Err(WorkerError::Arguments) };
        if base != "/v1/audio/sync" { return Err(WorkerError::Arguments); }
        let mut body = json!({});
        for flag in ["local_terms", "conversation_relisten"] {
            if query.split('&').any(|param| param.split_once('=') == Some((flag, "1"))) {
                body[flag] = json!(1);
            }
        }
        self.call("audio.sync", body)
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value, WorkerError> {
        if let Some(reference) = skipped_ref(path) {
            return self.call("audio.skipped", json!({ "conversation_ref": reference }));
        }
        let op = match path {
            super::registration::PATH => "audio.cut.register",
            "/v1/audio/embeddings" => "audio.embeddings",
            "/v1/audio/samples" => "audio.samples",
            "/v1/audio/lines" => "audio.lines",
            "/v1/audio/conversation-relisten/members" => "conversation.relisten.members",
            "/v1/audio/conversation-relisten" => "conversation.relisten.set",
            "/v1/ingest" => "ingest",
            _ => return Err(WorkerError::Arguments),
        };
        self.call(op, body)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HubSpeaker {
    pub local: String,
    pub speaker_id: String,
    pub label: String,
    pub is_me: bool,
}

/// Window positions, voiceprints and the hub's speaker ids; no text and no audio. Written (sealed) before the
/// first upload so a re-run and the sample requests reuse exactly the same `S<n>` numbering.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpeakerCache {
    pub segments: Vec<AudioSegment>,
    pub windows: Vec<VoiceWindow>,
    pub speakers: Vec<LocalSpeaker>,
    pub hub: Vec<HubSpeaker>,
    pub version: u32,
    #[serde(default)]
    music: Option<MusicCache>,
    /// The microphone lines of a meeting written before the user's voice was confirmed. The saved text stays; once the
    /// voice is known the service is told which of them were the user's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    undecided: Option<Vec<MicrophoneLine>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct MicrophoneLine {
    /// Position in the record's text.
    index: usize,
    at: String,
    local: String,
    /// Shown as the user until the voice is confirmed.
    likely_me: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct MusicCache {
    rejected: BTreeSet<usize>,
    matched: BTreeSet<usize>,
    voiceprint: Option<[u8; 32]>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Voiceprint {
    pub vector: Vec<f32>,
    pub threshold: f64,
}

impl Voiceprint {
    fn matches(&self, vector: &[f32]) -> bool {
        logic::cosine(vector, &self.vector) >= self.threshold
    }

    fn is_self(&self, speaker: &LocalSpeaker) -> bool {
        logic::is_self(speaker, &self.vector, self.threshold)
    }

    fn fingerprint(&self) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        hash.update(self.threshold.to_le_bytes());
        for value in &self.vector { hash.update(value.to_le_bytes()); }
        hash.finalize().into()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SampleRequest {
    pub id: String,
    pub speaker_id: String,
    pub conversation_ref: String,
    pub local: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Sync {
    pub retention_days: u32,
    pub voiceprint: Option<Voiceprint>,
    pub sample_requests: Vec<SampleRequest>,
    pub purge_before: Option<f64>,
    pub delete_conversations: Vec<String>,
    pub relisten: bool,
}

/// Validates the reply like the Mac worker: anything unexpected is rejected as a whole.
pub fn parse_sync(value: &Value) -> Result<Sync, WorkerError> {
    let retention_days = value.get("retention_days").and_then(Value::as_u64).filter(|d| *d <= 365).ok_or(WorkerError::Response)? as u32;
    let voiceprint = match value.get("voiceprint") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let vector: Vec<f32> = v
                .get("vector")
                .and_then(Value::as_array)
                .ok_or(WorkerError::Response)?
                .iter()
                .map(|x| x.as_f64().map(|f| f as f32))
                .collect::<Option<_>>()
                .ok_or(WorkerError::Response)?;
            let threshold = v.get("threshold").and_then(Value::as_f64).filter(|t| t.is_finite() && (0.0..=1.0).contains(t)).ok_or(WorkerError::Response)?;
            if vector.len() != EMBEDDING_DIM || !vector.iter().all(|x| x.is_finite()) || logic::unit(&vector).len() != EMBEDDING_DIM {
                return Err(WorkerError::Response);
            }
            Some(Voiceprint { vector, threshold })
        }
    };
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(str::to_string).ok_or(WorkerError::Response);
    let sample_requests = value
        .get("sample_requests")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|r| {
                    Ok(SampleRequest { id: text(r, "id")?, speaker_id: text(r, "speaker_id")?, conversation_ref: text(r, "conversation_ref")?, local: text(r, "local")? })
                })
                .collect::<Result<Vec<_>, WorkerError>>()
        })
        .transpose()?
        .unwrap_or_default();
    let purge_before = match value.get("purge_before") {
        None | Some(Value::Null) => None,
        Some(Value::String(t)) => Some(parse_time(t).ok_or(WorkerError::Response)?),
        Some(_) => return Err(WorkerError::Response),
    };
    let delete_conversations = value
        .get("delete_conversations")
        .and_then(Value::as_array)
        .ok_or(WorkerError::Response)?
        .iter()
        .map(|v| v.as_str().map(str::to_string))
        .collect::<Option<Vec<_>>>()
        .ok_or(WorkerError::Response)?;
    Ok(Sync { retention_days, voiceprint, sample_requests, purge_before, delete_conversations, relisten: value["conversation_relisten"].as_i64() == Some(1) })
}

// Never cache role labels or echo decisions. They depend on the entire closed recording.
#[derive(Default, Serialize, Deserialize)]
struct MeetingProgress {
    clips: HashMap<String, ([u8; 32], Recognition)>,
    #[serde(skip)]
    dirty: usize,
}

impl MeetingProgress {
    fn load(store: &AudioStore, meta: &AudioMetadata) -> Self {
        store.read_private(meta, crate::audio::store::MEETING_PROGRESS).ok().flatten()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    fn key(clip: &SpeechClip) -> String {
        format!("{}/{}/{}", clip.segment.file, clip.frames.start, clip.frames.end)
    }

    fn recognize(&mut self, clip: &SpeechClip, samples: &[f32], inference: &mut impl Inference)
        -> Result<Recognition, InferenceError> {
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        for sample in samples { hash.update(sample.to_le_bytes()); }
        let digest: [u8; 32] = hash.finalize().into();
        let key = Self::key(clip);
        if let Some((prior, result)) = self.clips.get(&key) {
            if *prior == digest { return Ok(result.clone()); }
        }
        // This entry point is strictly local even if settings change mid-run.
        let result = inference.recognize_echo_reference(samples)?;
        if crate::redaction::redact_string(&result.text).1 == 0 {
            self.clips.insert(key, (digest, result.clone()));
            self.dirty += 1;
        }
        Ok(result)
    }

    fn flush(&mut self, store: &AudioStore, meta: &AudioMetadata) {
        if self.dirty == 0 { return; }
        if let Ok(bytes) = serde_json::to_vec(self) {
            if store.write_private(meta, crate::audio::store::MEETING_PROGRESS, &bytes).is_ok() { self.dirty = 0; }
        }
    }
}

#[derive(Default)]
struct Backlog {
    meetings: Vec<AudioMetadata>,
    daily: Vec<AudioMetadata>,
    attempted: BTreeSet<String>,
    streak: usize,
}

impl Backlog {
    // Inventory is chronological. Keep retries in separate worker runs, including offline previews.
    fn refresh(&mut self, inventory: &[AudioMetadata], confirmed: bool) {
        self.daily.clear();
        self.meetings.clear();
        for meta in inventory.iter().rev() {
            let due = match meta.status {
                AudioStatus::Closed => true,
                AudioStatus::Failed => meta.attempts.unwrap_or(0) < 3,
                AudioStatus::WaitingMe => confirmed || meta.has_meeting_context(),
                _ => false,
            };
            if !due || self.attempted.contains(&meta.id) { continue; }
            if meta.has_meeting_context() { self.meetings.push(meta.clone()); }
            else { self.daily.push(meta.clone()); }
        }
    }

    fn next(&mut self) -> Option<AudioMetadata> {
        let meta = if !self.meetings.is_empty() && (self.streak < 3 || self.daily.is_empty()) {
            self.streak += 1;
            self.meetings.pop()?
        } else {
            self.streak = 0;
            self.daily.pop()?
        };
        self.attempted.insert(meta.id.clone());
        Some(meta)
    }
}

#[test]
fn transcription_backlog_refreshes_without_starving_daily_audio() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/transcription-queue.json")).unwrap();
    let build = |id: &Value, meeting: bool| {
        let mut meta = AudioMetadata::with_id(id.as_str().unwrap().into(), 1800000000.0);
        meta.status = AudioStatus::Closed;
        if meeting { meta.meeting_apps.push("test.room".into()); }
        meta
    };
    let mut inventory: Vec<_> = fixture["initial"].as_array().unwrap().iter().map(|id| build(id, false)).collect();
    let mut backlog = Backlog::default();
    for (i, expected) in fixture["expected"].as_array().unwrap().iter().enumerate() {
        if i == 1 { inventory.extend(fixture["arrivals"].as_array().unwrap().iter().map(|id| build(id, true))); }
        backlog.refresh(&inventory, true);
        assert_eq!(backlog.next().unwrap().id, expected.as_str().unwrap());
    }
    backlog.refresh(&inventory, true);
    assert!(backlog.next().is_none());
}

pub struct Worker<H: Hub, I: Inference> {
    pub store: AudioStore,
    pub hub: H,
    pub inference: I,
    pub device: String,
    /// Per-conversation report lines (id, status, segments, seconds, peak memory) for the log.
    pub report: Box<dyn FnMut(String)>,
    pub peak_memory: fn() -> u64,
    /// Set when this run uploaded voiceprints: the service may have queued listening-sample requests for them.
    pub uploaded: bool,
    /// The records go to a backend on another device. It can be out of reach for days, so recordings it has not got yet
    /// outlive the retention period.
    pub remote: bool,
    /// Nobody waits for what comes after the new recordings.
    pub new_recordings_done: fn(),
}

/// How a meeting reads before the user's voice is confirmed, by the position of the lines. Per meeting: the only voice
/// the microphone held, for at least 20 seconds, while the other side spoke too, is most likely the user. With several
/// voices at the microphone everybody gets a number.
#[derive(Default)]
struct Unconfirmed {
    labels: BTreeMap<usize, String>,
    likely_me: BTreeSet<usize>,
}

impl Unconfirmed {
    fn new(meta: &AudioMetadata, cache: &SpeakerCache, speech: &[TranscriptLine]) -> Self {
        let mut found = Self::default();
        if meta.meeting_periods.is_none() {
            return found;
        }
        let mut by_file: HashMap<&str, Vec<&VoiceWindow>> = HashMap::new();
        for window in &cache.windows {
            if let Some(segment) = meta.segments.get(window.segment) {
                by_file.entry(&segment.file).or_default().push(window);
            }
        }
        for (start, end) in meta.meeting_intervals(f64::MIN, f64::MAX) {
            let within = |line: &TranscriptLine| line.segment.sample_start().is_some_and(|at| start - 0.5 / 16_000.0 <= at && at < end);
            let lines: Vec<_> = speech.iter().enumerate().filter(|(_, line)| within(line)).collect();
            let microphone: Vec<_> = lines.iter().filter(|(_, line)| line.segment.track == Track::Mic).collect();
            // Everybody heard in those stretches, not only the one each line is named after.
            let mut voices = BTreeSet::new();
            for (_, line) in &microphone {
                let last = line.first_frame + (line.clip_seconds.unwrap_or(0.0) * 16_000.0).round() as usize;
                voices.extend(by_file.get(line.segment.file.as_str()).into_iter().flatten().filter(|window| {
                    window.offset < last && line.first_frame < window.offset + window.count
                }).map(|window| window.local.as_str()));
            }
            let seconds: f64 = microphone.iter().filter_map(|(_, line)| line.clip_seconds).sum();
            if voices.len() == 1 && microphone.iter().all(|(_, line)| voices.contains(line.local.as_str()))
                && seconds >= 20.0 && lines.len() > microphone.len() {
                found.likely_me.extend(microphone.iter().map(|(index, _)| *index));
            } else if voices.len() > 1 {
                let mut order: Vec<&str> = Vec::new();
                for (index, line) in &lines {
                    let known = order.iter().position(|local| *local == line.local).unwrap_or_else(|| {
                        order.push(&line.local);
                        order.len() - 1
                    });
                    found.labels.insert(*index, format!("{} {}", logic::OTHERS, known + 1));
                }
            }
        }
        found
    }
}

fn sort_segments(meta: &mut AudioMetadata) {
    meta.segments.sort_by(|a, b| {
        let (x, y) = (parse_time(&a.t_start).unwrap_or(0.0), parse_time(&b.t_start).unwrap_or(0.0));
        x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.file.cmp(&b.file))
    });
}

pub(super) fn now_seconds() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

impl<H: Hub, I: Inference> Worker<H, I> {
    fn audio(&self, meta: &AudioMetadata, segment: &AudioSegment) -> Result<Vec<f32>, WorkerError> {
        // Segments are FLAC: no encoder padding to trim (the Mac's AAC needs 2112 samples cut).
        Ok(self.store.read_segment(meta, &segment.file)?)
    }

    fn cached(&self, meta: &AudioMetadata) -> Result<Option<SpeakerCache>, WorkerError> {
        let Some(bytes) = self.store.read_private(meta, CACHE_FILE)? else { return Ok(None) };
        let cache: SpeakerCache = serde_json::from_slice(&bytes).map_err(|_| WorkerError::Cache)?;
        if cache.segments != meta.segments {
            return Err(WorkerError::Cache);
        }
        Ok(Some(cache))
    }

    fn save(&self, meta: &AudioMetadata, cache: &SpeakerCache) -> Result<(), WorkerError> {
        Ok(self.store.write_private(meta, CACHE_FILE, &serde_json::to_vec(cache).map_err(|_| WorkerError::Cache)?)?)
    }

    fn clustered(&mut self, meta: &AudioMetadata, voiceprint: Option<&Voiceprint>) -> Result<SpeakerCache, WorkerError> {
        let available = meta.segments.iter().any(|s| s.track == Track::Mic && !meta.segment_in_meeting(s))
            && self.inference.music_available();
        let mut known = None;
        let fingerprint = voiceprint.map(Voiceprint::fingerprint);
        if let Some(cache) = self.cached(meta)?.filter(|c| c.version == CACHE_VERSION) {
            // The remembered lines name speakers of exactly this grouping, also when the upload has to be repeated.
            if cache.undecided.is_some() {
                return Ok(cache);
            }
            match &cache.music {
                // A missing model cannot veto a clip based on an earlier run.
                Some(music) if !available && !music.rejected.is_empty() => {}
                Some(music) if music.voiceprint != fingerprint && (!music.rejected.is_empty() || !music.matched.is_empty()) => {
                    known = Some(music.rejected.union(&music.matched).copied().collect());
                }
                None if available => {}
                _ => return Ok(cache),
            }
        }
        let cache = self.compute_clusters(meta, available, known.as_ref(), voiceprint, meta.has_timed_meeting())?;
        self.save(meta, &cache)?;
        Ok(cache)
    }

    /// Voiceprint of every 3 s window, grouped per track, consolidated; short segments get the nearest speaker.
    fn compute_clusters(&mut self, meta: &AudioMetadata, filter_music: bool,
        known_music: Option<&BTreeSet<usize>>, voiceprint: Option<&Voiceprint>, meeting_only: bool) -> Result<SpeakerCache, WorkerError> {
        let mut music = filter_music.then(|| MusicCache {
            rejected: BTreeSet::new(), matched: BTreeSet::new(), voiceprint: voiceprint.map(Voiceprint::fingerprint),
        });
        let mut windows: Vec<VoiceWindow> = Vec::new();
        let mut speakers: Vec<LocalSpeaker> = Vec::new();
        let mut short: Vec<(usize, usize, usize, Vec<f32>)> = Vec::new();
        for (index, segment) in meta.segments.iter().enumerate() {
            // Outside a meeting the system sound belongs to nobody in the record: it only serves to remove echo.
            if meta.meeting_periods.is_some() && segment.track == Track::Sys && !meta.segment_in_meeting(segment) {
                continue;
            }
            let samples = self.audio(meta, segment)?;
            let ranges = Self::speech_ranges(meta, segment, samples.len(), meeting_only)?;
            let mut found = Vec::new();
            let mut short_ranges = Vec::new();
            for range in ranges {
                let mut range_windows = logic::windows(range.len(), index);
                if range_windows.is_empty() && range.len() >= logic::SHORT_SEGMENT_SAMPLES {
                    short_ranges.push(range.clone());
                }
                for window in &mut range_windows {
                    window.offset += range.start;
                }
                found.extend(range_windows);
            }
            let mut matched_vectors = None;
            if let Some(music) = music.as_mut().filter(|_| segment.track == Track::Mic && !meta.segment_in_meeting(segment)
                && known_music.is_none_or(|known| known.contains(&index))) {
                if let Some(scores) = self.inference.music_scores(music::center(&samples)).filter(music::is_music) {
                    if let Some(voiceprint) = voiceprint.filter(|_| music::speech_over_music(&scores)) {
                        let vectors: Vec<_> = found.iter().map(|w| self.inference.embedding(&samples[w.offset..w.offset + w.count]))
                            .collect::<Result<Vec<_>, _>>()?;
                        if vectors.iter().any(|v| voiceprint.matches(v)) {
                            music.matched.insert(index);
                            matched_vectors = Some(vectors.into_iter());
                        }
                    }
                    if matched_vectors.is_none() {
                        music.rejected.insert(index);
                        continue;
                    }
                }
            }
            for mut window in found.iter().cloned() {
                let vector = match matched_vectors.as_mut().and_then(Iterator::next) {
                    Some(vector) => vector,
                    None => self.inference.embedding(&samples[window.offset..window.offset + window.count])?,
                };
                window.local = logic::assign(&vector, segment.track, window.count as f64 / 16_000.0, &mut speakers);
                windows.push(window);
            }
            // Under 1.5 s there is no stable voiceprint: identify the clip after consolidation.
            for range in short_ranges {
                short.push((index, range.start, range.len(), self.inference.embedding(&samples[range])?));
            }
        }
        logic::apply(&logic::consolidate_default(&speakers), &mut windows, &mut speakers);
        for (index, offset, count, vector) in short {
            let track = meta.segments[index].track;
            let local = logic::nearest(&vector, track, &speakers, 0.3).or_else(|| {
                // The edge of a meeting can leave nothing but a short reply. Only a direct match makes it the user's.
                let own = meeting_only && track == Track::Mic && voiceprint.is_some_and(|voiceprint| voiceprint.matches(&vector));
                own.then(|| logic::assign(&vector, track, count as f64 / 16_000.0, &mut speakers))
            });
            if let Some(local) = local {
                windows.push(VoiceWindow { segment: index, offset, count, local });
            }
        }
        Ok(SpeakerCache { segments: meta.segments.clone(), windows, speakers, hub: Vec::new(), version: CACHE_VERSION, music, undecided: None })
    }

    /// Mic segments that are really loudspeaker sound (the same voice as the system sound playing at that time).
    fn speech_clips(meta: &AudioMetadata, meeting_only: bool) -> Vec<SpeechClip> {
        let periods = meta.meeting_intervals(f64::MIN, f64::MAX);
        let mut clips = Vec::new();
        for (source, segment) in meta.segments.iter().enumerate() {
            let (Some(start), Some(end)) = (segment.sample_start(), segment.coverage_end()) else { continue };
            let frame = |at: f64| ((at - start) * 16_000.0).round() as usize;
            let mut add = |from: f64, to: f64, period: Option<usize>| {
                if from >= to || (period.is_none() && meeting_only) { return; }
                let frames = frame(from)..if to == end { usize::MAX } else { frame(to) };
                let segment = if from == start && to == end { segment.clone() } else {
                    AudioSegment::new(segment.file.clone(), segment.track, from, to, segment.dbfs)
                };
                clips.push(SpeechClip { source, segment, frames, period });
            };
            let mut cursor = start;
            for (i, &(from, to)) in periods.iter().enumerate().filter(|(_, (from, to))| *from < end && start < *to) {
                add(cursor, from.max(start), None);
                add(from.max(start), to.min(end), Some(i));
                cursor = to.min(end);
            }
            add(cursor, end, None);
        }
        clips
    }

    fn bleed_segments(
        &mut self, meta: &AudioMetadata, clips: &[SpeechClip], windows: &logic::VoiceWindows<'_>, skipping: &BTreeSet<usize>,
    ) -> Result<BTreeSet<usize>, WorkerError> {
        let system = logic::OverlapIndex::new(clips.iter().map(|clip| &clip.segment), Track::Sys);
        let mut sys_voice = HashMap::new();
        let mut candidates = BTreeSet::new();
        for (i, clip) in clips.iter().enumerate().filter(|(_, clip)| clip.segment.track == Track::Mic && !skipping.contains(&clip.source)) {
            let mut overlapping = system.overlapping(&clip.segment, 0.0);
            overlapping.retain(|&j| clip.period.is_none() || clip.period == clips[j].period);
            if overlapping.is_empty() { continue; }
            let audio = self.audio(meta, &meta.segments[clip.source])?;
            let mic = clip.samples(&audio);
            if mic.len() < logic::SHORT_SEGMENT_SAMPLES { continue; }
            let mic = self.inference.embedding(mic)?;
            let mut sys = Vec::new();
            for j in overlapping {
                let clip = &clips[j];
                if let std::collections::hash_map::Entry::Vacant(slot) = sys_voice.entry(j) {
                    let audio = self.audio(meta, &meta.segments[clip.source])?;
                    let samples = clip.samples(&audio);
                    slot.insert(if samples.len() >= logic::SHORT_SEGMENT_SAMPLES { Some(self.inference.embedding(samples)?) } else { None });
                }
                if let Some(Some(v)) = sys_voice.get(&j) { sys.push(v.clone()); }
            }
            if logic::is_bleed(&mic, &sys) { candidates.insert(i); }
        }
        let outside: BTreeSet<_> = candidates.iter().copied().filter(|&i| clips[i].period.is_none()).collect();
        if outside.len() < logic::MINIMUM_BLEED_HITS { return Ok(candidates); }
        let segments = clips.iter().map(|clip| clip.segment.clone()).collect::<Vec<_>>();
        let windows = clips.iter().enumerate().filter(|(_, clip)| clip.period.is_none()).flat_map(|(i, clip)| {
            windows.get(clip.source).iter().filter_map(move |window| {
                let start = window.offset.max(clip.frames.start);
                let end = (window.offset + window.count).min(clip.frames.end);
                (start < end).then(|| VoiceWindow { segment: i, offset: start, count: end - start, local: window.local.clone() })
            })
        }).collect::<Vec<_>>();
        candidates.extend(logic::expand_bleed_default(&outside, &windows, &segments));
        Ok(candidates)
    }

    fn speech_ranges(meta: &AudioMetadata, segment: &AudioSegment, frames: usize, meeting_only: bool)
        -> Result<Vec<std::ops::Range<usize>>, WorkerError> {
        if !meeting_only {
            return Ok(std::iter::once(0..frames).collect());
        }
        let begin = segment.sample_start().ok_or(WorkerError::Response)?;
        let finish = begin + frames as f64 / 16_000.0;
        let offset = |at: f64| (((at - begin) * 16_000.0).round() as usize).min(frames);
        Ok(meta.meeting_intervals(begin, finish).into_iter()
            .map(|(start, end)| offset(start)..offset(end)).filter(|range| !range.is_empty()).collect())
    }

    fn prepare_meeting(&mut self, meta: &AudioMetadata, deadline: std::time::Instant) {
        if meta.status != AudioStatus::Open || !meta.has_timed_meeting() || !self.inference.fast_local() { return; }
        let mut progress = MeetingProgress::load(&self.store, meta);
        for clip in Self::speech_clips(meta, true) {
            if std::time::Instant::now() >= deadline { break; }
            if clip.period.is_none() || progress.clips.contains_key(&MeetingProgress::key(&clip)) { continue; }
            let Ok(audio) = self.audio(meta, &meta.segments[clip.source]) else { continue; };
            let samples = clip.samples(&audio);
            if samples.is_empty() { continue; }
            if progress.recognize(&clip, samples, &mut self.inference).is_err() { break; }
            if progress.dirty >= 8 { progress.flush(&self.store, meta); }
        }
        progress.flush(&self.store, meta);
    }

    // Only fast, local meetings have a progress cache. Reuse the first
    // transcription for admission and never modify playback or the cache.
    fn refine_meeting(&mut self, meta: &AudioMetadata, clips: &[SpeechClip], lines: &mut [(usize, TranscriptLine)], keep: &[bool]) {
        let by_clip: HashMap<usize, usize> = lines.iter().enumerate()
            .filter(|(_, (_, line))| line.segment.track == Track::Sys && line.clip_seconds.unwrap_or(0.0) >= 3.0)
            .map(|(j, (i, _))| (*i, j)).collect();
        if by_clip.is_empty() { return; }
        let system = logic::OverlapIndex::new(clips.iter().map(|c| &c.segment), Track::Sys);
        for j in 0..lines.len() {
            let (source, line) = &lines[j];
            if !keep[j] || line.segment.track != Track::Mic || line.clip_seconds.unwrap_or(0.0) < 3.0
                || !matches!(line.language.as_deref(), Some("zh" | "yue" | "en")) { continue; }
            let mic = &clips[*source];
            let Some(period) = mic.period else { continue };
            let hits = system.overlapping(&line.segment, 0.0);
            let &[other] = hits.as_slice() else { continue };
            let far = &clips[other];
            if far.period != Some(period) { continue; }
            let Some(&r) = by_clip.get(&other) else { continue };
            let reference = &lines[r].1.text;
            if !playback::can_check(&line.text, reference) { continue; }
            let (Some(a), Some(b)) = (mic.segment.sample_start(), far.segment.sample_start()) else { continue };
            let offset = ((b - a) * 16_000.0).round() as isize;
            // A second reading is optional. Re-read only the approved portions.
            let Ok(near) = self.audio(meta, &meta.segments[mic.source]) else { continue };
            let Ok(remote) = self.audio(meta, &meta.segments[far.source]) else { continue };
            let Some(clean) = playback::subtract(mic.samples(&near), far.samples(&remote), offset) else { continue };
            let Ok(second) = self.inference.recognize_echo_reference(&clean) else { continue };
            if second.language == line.language && playback::accepts(&second.text, &line.text, reference) {
                lines[j].1.text = second.text;
                lines[j].1.confidence = second.confidence;
            }
        }
    }

    async fn speech(&mut self, meta: &AudioMetadata, cache: &SpeakerCache,
        allow_cloud: bool, mut selected: Option<SelectedSpeech<'_>>) -> Result<Vec<TranscriptLine>, WorkerError> {
        let mut progress = (selected.is_none() && meta.has_timed_meeting() && self.inference.fast_local())
            .then(|| MeetingProgress::load(&self.store, meta));
        let clips = Self::speech_clips(meta, selected.is_none() && meta.has_timed_meeting());
        let nothing = BTreeSet::new();
        let rejected = cache.music.as_ref().map_or(&nothing, |music| &music.rejected);
        let windows = logic::VoiceWindows::new(&cache.windows);
        let candidates = self.bleed_segments(meta, &clips, &windows, rejected)?;
        let microphone = logic::OverlapIndex::new(clips.iter().map(|clip| &clip.segment), Track::Mic);
        let mut lines = Vec::new();
        let mut audio = Vec::new();
        let mut loaded = None;
        for (i, clip) in clips.iter().enumerate() {
            let segment = &meta.segments[clip.source];
            let echo_reference = segment.track == Track::Sys && clip.period.is_none();
            if rejected.contains(&clip.source) || (clip.period.is_none() && candidates.contains(&i)) {
                continue;
            }
            if echo_reference && !microphone.overlapping(&clip.segment, 0.0).into_iter().any(|j| {
                selected.as_ref().is_none_or(|selected| selected.clips.contains_key(&clips[j].segment.file))
            }) {
                continue;
            }
            let requested = selected.as_ref().and_then(|selected| selected.clips.get(&segment.file));
            // As on the Mac, a manual transcription reads only the clips the user chose: an unchosen system clip
            // never removes a chosen sentence by its text. The acoustic check above still covers every clip.
            if selected.is_some() && requested.is_none() { continue; }
            if loaded != Some(clip.source) {
                audio = if let Some(requested) = requested {
                    crate::audio::recovery::read_exact(&self.store, meta, requested).map_err(|_| WorkerError::RecoveryExpired)?
                } else {
                    self.audio(meta, segment)?
                };
                loaded = Some(clip.source);
            }
            let samples = clip.samples(&audio);
            if samples.is_empty() { continue; }
            let recognition = if echo_reference {
                self.inference.recognize_echo_reference(samples)?
            } else if let Some(selected) = selected.as_mut() {
                (selected.recognize)(samples)?
            } else if let Some(cache) = progress.as_mut().filter(|_| clip.period.is_some()) {
                let result = cache.recognize(clip, samples, &mut self.inference);
                if cache.dirty >= 8 || result.is_err() { cache.flush(&self.store, meta); }
                result?
            } else {
                self.inference.recognize_clip(samples, allow_cloud).await?
            };
            let text = recognition.text.split(['\r', '\n', '\x0b', '\x0c', '\u{85}', '\u{2028}', '\u{2029}'])
                .map(str::trim).filter(|line| !line.is_empty()).collect::<Vec<_>>().join(" ");
            if !text.is_empty() {
                let first_frame = clip.frames.start;
                let end_frame = first_frame + samples.len();
                let local = logic::majority(&windows.get(clip.source).iter().copied()
                    .filter(|w| w.offset < end_frame && first_frame < w.offset + w.count).collect::<Vec<_>>());
                lines.push((i, TranscriptLine {
                    segment: clip.segment.clone(), local, text, confidence: recognition.confidence,
                    language: recognition.language, clip_seconds: Some(samples.len() as f64 / 16_000.0), first_frame,
                }));
            }
        }
        if let Some(cache) = &mut progress { cache.flush(&self.store, meta); }
        let system = logic::OverlapIndex::new(lines.iter().map(|(_, line)| &line.segment), Track::Sys);
        let keep = lines.iter().map(|(i, line)| {
            let Some(period) = clips[*i].period else { return true };
            if line.segment.track != Track::Mic || !candidates.contains(i) { return true; }
            let mut nearby = system.overlapping(&line.segment, 3.0).into_iter()
                .filter(|&j| clips[lines[j].0].period == Some(period));
            if !logic::confirmed_bleed_line(line, nearby.clone().map(|j| &lines[j].1)) { return true; }
            if progress.is_none() || line.language.as_deref() != Some("en") { return false; }
            let (Some(j), None) = (nearby.next(), nearby.next()) else { return false; };
            lines[j].1.language.as_deref() == Some("en") && system.overlapping(&line.segment, 0.0).contains(&j)
                && playback::distinct_english(&line.text, &lines[j].1.text)
        }).collect::<Vec<_>>();
        if progress.is_some() {
            self.refine_meeting(meta, &clips, &mut lines, &keep);
        }
        let kept = lines.into_iter().zip(keep).filter_map(|((_, line), keep)| keep.then_some(line)).collect();
        // One file can straddle several meeting periods. Test the exact clip.
        let mut meetings: HashMap<&str, Vec<&AudioSegment>> = HashMap::new();
        for clip in clips.iter().filter(|c| c.period.is_some()) {
            meetings.entry(&clip.segment.file).or_default().push(&clip.segment);
        }
        let in_meeting = |segment: &AudioSegment| meetings.get(segment.file.as_str()).is_some_and(|v| v.contains(&segment));
        let mut lines = logic::remove_echo_excluding(kept, in_meeting);
        lines.retain(|line| line.segment.track == Track::Mic || in_meeting(&line.segment));
        lines.sort_by(|a, b| a.segment.sample_start().partial_cmp(&b.segment.sample_start())
            .unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.segment.file.cmp(&b.segment.file)));
        Ok(lines)
    }

    async fn upload_embeddings(&mut self, meta: &AudioMetadata, cache: &mut SpeakerCache) -> Result<(), WorkerError> {
        let meeting = meta.has_meeting_context();
        let uploaded: Vec<&LocalSpeaker> = cache.speakers.iter().filter(|s| meeting || s.track == Track::Mic).collect();
        if uploaded.is_empty() {
            cache.hub = Vec::new();
            return Ok(());
        }
        let body = json!({
            "device": self.device, "conversation_ref": meta.id, "t_start": meta.t_start, "t_end": meta.t_end,
            "speakers": uploaded.iter().map(|s| json!({ "local": s.local, "track": s.track.prefix(), "seconds": s.seconds, "centroid": s.centroid })).collect::<Vec<_>>(),
        });
        let reply = self.hub.post("/v1/audio/embeddings", body).await?;
        self.uploaded = true;
        cache.hub = serde_json::from_value(reply.get("speakers").cloned().ok_or(WorkerError::Response)?).map_err(|_| WorkerError::Response)?;
        let wanted: BTreeSet<&str> = uploaded.iter().map(|s| s.local.as_str()).collect();
        let got: BTreeSet<&str> = cache.hub.iter().map(|s| s.local.as_str()).collect();
        if wanted != got || got.len() != cache.hub.len() {
            return Err(WorkerError::Response);
        }
        Ok(())
    }

    async fn process(&mut self, meta: &mut AudioMetadata, sync: &Sync, offline: bool) -> Result<(), WorkerError> {
        if offline && self.store.preview(meta, &self.device).is_some() { return Ok(()); }
        if self.remote && !offline { self.store.remove_preview(meta)?; }
        sort_segments(meta);
        if super::registration::has_accepted_proof(&self.store, meta, &self.device) {
            if offline { return Ok(()); }
            // The worker can stop after the accepted receipt is sealed but before completion is saved.
            let mut completed = meta.clone();
            completed.transition(AudioStatus::Done, now_seconds(), None).map_err(|_| WorkerError::Response)?;
            completed.transcript_device = Some(self.device.clone());
            completed.cut_registration_pending = Some(true);
            completed.owner_pending = self.cached(meta)?.is_some_and(|cache| cache.undecided.is_some()).then_some(true);
            self.store.update_metadata(&completed)?;
            *meta = completed;
            super::registration::send(&self.store, &self.hub, meta, &self.device).await;
            if sync.relisten && self.publish_initial(meta).await.is_err() { eprintln!("relisten_initial_publish_deferred"); }
            return Ok(());
        }
        let mut cache = self.clustered(meta, sync.voiceprint.as_ref())?;
        let meeting = meta.has_meeting_context();
        // Until "me" is known the voiceprints go up for the one-time confirmation; afterwards roles are decided here.
        if sync.voiceprint.is_none() && cache.undecided.is_none() {
            self.upload_embeddings(meta, &mut cache).await?;
            self.save(meta, &cache)?;
        }
        let voiceprint = sync.voiceprint.as_ref();
        let mut next = logic::decision(&cache.speakers, voiceprint.map(|v| v.vector.as_slice()), voiceprint.map_or(1.0, |v| v.threshold), meeting);
        if cache.music.as_ref().is_some_and(|music| !music.matched.is_empty()) { next = Decision::Done; }
        let mut transcript_device = None;
        let mut cut_registration_pending = None;
        let mut transient = None;
        if next == Decision::Done {
            let speech = self.speech(meta, &cache, !offline, None).await?;
            // As on the Mac, the first pass keeps every line whenever the backend can fold fragments in the readable
            // version, also while relistening is off (recording turned off or the microphone no longer allowed).
            let (speech, fragments) = if sync.relisten { logic::transcript_fragments(speech) }
                else { (logic::clean_transcript(speech), BTreeSet::new()) };
            let labels = logic::speaker_labels(&cache.speakers, &speech, voiceprint.map(|v| (v.vector.as_slice(), v.threshold)));
            let admitted: Vec<_> = speech.iter().enumerate().filter_map(|(i, line)| (!fragments.contains(&i)).then_some(line)).collect();
            if !meeting && !self.heard_me(meta, &cache, &admitted, voiceprint)? {
                next = Decision::Skipped;
            } else {
                let unconfirmed = if voiceprint.is_none() { Unconfirmed::new(meta, &cache, &speech) } else { Unconfirmed::default() };
                let mut record = logic::record(meta, &self.device, &speech, &labels, &unconfirmed.labels, sync.retention_days);
                if record.body.chars().count() > logic::MAX_BODY_SCALARS {
                    return Err(WorkerError::RecordTooLarge);
                }
                if voiceprint.is_none() {
                    self.remember_undecided(meta, &mut cache, &speech, &unconfirmed.likely_me)?;
                    let shown = cache.undecided.iter().flatten().filter(|line| line.likely_me).map(|line| format!("{}/{}", line.index, line.at)).collect::<Vec<_>>();
                    // The saved text and what is summarised from it keep the neutral name.
                    if let Some(extra) = record.context.as_mut().and_then(|context| context.extra.as_mut()).filter(|_| !shown.is_empty()) {
                        extra.insert("temporary_self_lines".into(), json!(shown));
                    }
                }
                // Secrets never leave the machine in a record: the same rules as every other source.
                let record = redact_record(&record);
                if self.remote {
                    self.store.save_preview(meta, &record)?;
                    if offline { return Ok(()); }
                }
                let has_transcript = !record.body.trim().is_empty();
                let index = super::relisten::Index::new(meta, &speech, fragments, &labels, &record.body, sync.relisten);
                // Without permission to relisten nothing is saved that could reach the audio again; this pass's
                // fragments are still folded once, from memory.
                let index = if self.store.allows_relisten() { index } else {
                    transient = index.filter(|_| sync.relisten);
                    meta.relisten = None;
                    None
                };
                if meta.relisten.is_none() && index.is_some() {
                    meta.relisten = index.clone();
                    self.store.update_metadata(meta)?;
                }
                let accepted_body = record.body.clone();
                let body = json!({ "device": self.device, "records": [record] });
                if !self.store.exists(meta) {
                    return Err(WorkerError::Gone);
                }
                let reply = self.hub.post("/v1/ingest", body).await?;
                let bytes = serde_json::to_vec(&reply).map_err(|_| WorkerError::Response)?;
                match DeliveryReceipt::parse(&bytes, 1) {
                    Some(receipt) if receipt.rejected.is_empty() => {
                        // A duplicate may refer to a tombstone. Only a committed insert
                        // proves that this device's transcript was saved.
                        if has_transcript && receipt.accepted == 1 {
                            transcript_device = Some(self.device.clone());
                            cut_registration_pending = super::registration::save(&self.store, meta, &self.device, &accepted_body, &speech).then_some(true);
                            meta.relisten = index.filter(|_| self.store.allows_relisten());
                        }
                    }
                    _ => return Err(WorkerError::Response),
                }
            }
        }
        if meta.has_timed_meeting() { self.store.clear_progress(meta)?; }
        if offline { return Ok(()); }
        if next == Decision::Skipped {
            self.hub.post(&format!("/v1/audio/conversations/{}/skipped", meta.id), json!({})).await?;
        }
        let mut completed = meta.clone();
        completed.transition(next.status(), now_seconds(), None).map_err(|_| WorkerError::Response)?;
        completed.transcript_device = transcript_device;
        if self.remote { self.store.remove_preview(meta)?; }
        completed.cut_registration_pending = cut_registration_pending;
        completed.owner_pending = (completed.status == AudioStatus::Done && cache.undecided.is_some()).then_some(true);
        self.store.update_metadata(&completed)?;
        *meta = completed;
        super::registration::send(&self.store, &self.hub, meta, &self.device).await;
        if sync.relisten && meta.status == AudioStatus::Done {
            let published = match transient.as_ref().filter(|_| meta.transcript_device.is_some()) {
                Some(index) => self.publish_transient(meta, index).await,
                None => self.publish_initial(meta).await,
            };
            if published.is_err() { eprintln!("relisten_initial_publish_deferred"); }
        }
        Ok(())
    }

    /// The grouping decides what a line is called. For a conversation to be kept at all, one stretch of speech that
    /// survived the echo removal has to match the confirmed voice itself: a group can drift close to it without holding
    /// a single sentence of the user.
    fn heard_me(&mut self, meta: &AudioMetadata, cache: &SpeakerCache, speech: &[&TranscriptLine], voiceprint: Option<&Voiceprint>) -> Result<bool, WorkerError> {
        let Some(voiceprint) = voiceprint else { return Ok(false) };
        // Speech over music was already matched stretch by stretch.
        if cache.music.as_ref().is_some_and(|music| music.matched.iter()
            .any(|index| speech.iter().any(|line| line.segment.file == meta.segments[*index].file))) {
            return Ok(true);
        }
        let own: BTreeSet<&str> = cache.speakers.iter().filter(|speaker| voiceprint.is_self(speaker)).map(|speaker| speaker.local.as_str()).collect();
        let files: BTreeSet<&str> = speech.iter().filter(|line| line.segment.track == Track::Mic && own.contains(line.local.as_str()))
            .map(|line| line.segment.file.as_str()).collect();
        let indexed = logic::VoiceWindows::new(&cache.windows);
        for (index, segment) in meta.segments.iter().enumerate().filter(|(_, segment)| files.contains(segment.file.as_str())) {
            let windows = indexed.get(index);
            if windows.is_empty() {
                continue;
            }
            let samples = self.audio(meta, segment)?;
            for window in windows {
                let spoken = samples.get(window.offset..window.offset + window.count).ok_or(WorkerError::Cache)?;
                if voiceprint.matches(&self.inference.embedding(spoken)?) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Any microphone speaker of a meeting can turn out to be the user, not only the one shown as such for now. Sealed
    /// before the upload: after a lost answer the service may hold these lines already.
    fn remember_undecided(&self, meta: &AudioMetadata, cache: &mut SpeakerCache, speech: &[TranscriptLine], likely_me: &BTreeSet<usize>) -> Result<(), WorkerError> {
        if cache.undecided.is_some() {
            return Ok(());
        }
        let clock = logic::Clock::of(meta);
        let lines: Vec<_> = speech.iter().enumerate().filter(|(_, line)| line.segment.track == Track::Mic).map(|(index, line)| MicrophoneLine {
            index, at: clock.text(&line.segment.t_start, true), local: line.local.clone(), likely_me: likely_me.contains(&index),
        }).collect();
        if !lines.is_empty() {
            cache.undecided = Some(lines);
            self.save(meta, cache)?;
        }
        Ok(())
    }

    /// The user's voice is known now: tells the service which lines of a meeting saved earlier were the user's.
    async fn settle_owner(&self, meta: &AudioMetadata, voiceprint: &Voiceprint) -> Result<(), WorkerError> {
        if let Some(mut cache) = self.cached(meta)? {
            let own: BTreeSet<&str> = cache.speakers.iter().filter(|speaker| voiceprint.is_self(speaker)).map(|speaker| speaker.local.as_str()).collect();
            let lines: Vec<_> = cache.undecided.iter().flatten().filter_map(|line| {
                let me = own.contains(line.local.as_str());
                (me || line.likely_me).then(|| json!({ "at": line.at, "line_index": line.index, "role": if me { "self" } else { "other" } }))
            }).collect();
            if !lines.is_empty() {
                if !self.store.exists(meta) {
                    return Err(WorkerError::Gone);
                }
                let sent = lines.len() as u64;
                let body = json!({ "device": self.device, "conversation_ref": meta.id, "record_id": meta.id, "lines": lines });
                match self.hub.post("/v1/audio/lines", body).await {
                    Ok(reply) if reply["stored"].as_u64() == Some(sent) => {}
                    Ok(_) => return Err(WorkerError::Response),
                    // Deleted, or no longer the text these positions belong to. Asking again changes nothing.
                    Err(WorkerError::Http(400 | 404 | 409)) => {}
                    Err(error) => return Err(error),
                }
            }
            cache.undecided = None;
            self.save(meta, &cache)?;
        }
        let mut settled = meta.clone();
        settled.owner_pending = None;
        self.store.update_metadata(&settled)?;
        Ok(())
    }

    /// One listening sample for a request: the loudest continuous stretch (up to 10 s) of that speaker, taken from
    /// the three loudest segments, normalised so it can be heard. Quiet far-away voices make useless samples.
    async fn sample(&mut self, meta: &AudioMetadata, request: &SampleRequest) -> Result<(), WorkerError> {
        let Some(cache) = self.cached(meta)?.filter(|c| c.version == CACHE_VERSION) else { return Ok(()) };
        if !cache.hub.iter().any(|s| s.local == request.local && s.speaker_id == request.speaker_id) {
            return Ok(());
        }
        let mut candidates: Vec<usize> = cache.windows.iter()
            .filter(|w| w.segment < meta.segments.len() && w.local == request.local && w.count >= 24_000)
            .map(|w| w.segment).collect::<BTreeSet<_>>().into_iter().collect();
        candidates.sort_by(|a, b| meta.segments[*b].dbfs.partial_cmp(&meta.segments[*a].dbfs).unwrap_or(std::cmp::Ordering::Equal));
        let mut best: Option<(usize, std::ops::Range<usize>, f64)> = None;
        for i in candidates.into_iter().take(3) {
            let samples = self.audio(meta, &meta.segments[i])?;
            let own: Vec<&VoiceWindow> = cache.windows.iter().filter(|w| w.segment == i && w.local == request.local && w.count >= 24_000).collect();
            let Some((range, level)) = logic::loudest(&logic::runs(&own), &samples, 96_000) else { continue };
            if level.is_finite() && best.as_ref().is_none_or(|(_, _, b)| level > *b) {
                best = Some((i, range, level));
            }
        }
        let Some((segment, range, _)) = best else { return Ok(()) };
        let samples = self.audio(meta, &meta.segments[segment])?;
        let end = range.end.min(range.start + 160_000);
        if end > samples.len() {
            return Err(WorkerError::Cache);
        }
        let clip = json!({ "mime": "audio/wav", "data": base64_encode(&logic::wav(&logic::normalize_default(&samples[range.start..end]))) });
        self.hub.post("/v1/audio/samples", json!({ "request_id": request.id, "clips": [clip] })).await?;
        Ok(())
    }

    pub(crate) async fn recover(&mut self, locator: &str, recognize: &mut RecognizeClip<'_>) -> Result<(), WorkerError> {
        let request = crate::audio::recovery::Request::take(&self.store, locator).map_err(|_| WorkerError::RecoveryExpired)?;
        self.recover_selection(&request.selection, recognize).await
    }

    pub(crate) async fn recover_selection(&mut self, selection: &crate::audio::recovery::Selection,
        recognize: &mut RecognizeClip<'_>) -> Result<(), WorkerError> {
        use crate::audio::recovery::{allowed_by_policy, resolve, Resolved};
        let sync_path = format!("/v1/audio/sync?device={}", self.device);
        let sync = parse_sync(&self.hub.get(&sync_path).await?)?;
        let Resolved { original, mut context, selected } =
            resolve(&self.store, selection).map_err(|_| WorkerError::RecoveryExpired)?;
        if !allowed_by_policy(&sync, &original) { return Err(WorkerError::RecoveryExpired); }
        sort_segments(&mut context);
        let cache = self.compute_clusters(&context, false, None, None, false)?;
        let speech = logic::clean_transcript(self.speech(&context, &cache, false, Some(SelectedSpeech { clips: &selected, recognize })).await?);
        if speech.is_empty() { return Err(WorkerError::RecoveryNoSpeech); }
        let labels = logic::speaker_labels(&cache.speakers, &speech, sync.voiceprint.as_ref().map(|v| (v.vector.as_slice(), v.threshold)));
        let fresh = parse_sync(&self.hub.get(&sync_path).await?)?;
        if !allowed_by_policy(&fresh, &original) { return Err(WorkerError::RecoveryExpired); }
        resolve(&self.store, selection).map_err(|_| WorkerError::RecoveryExpired)?;
        let mut record_meta = original.clone();
        record_meta.segments.retain(|clip| selected.contains_key(&clip.file));
        let record = logic::record(&record_meta, &self.device, &speech, &labels, &BTreeMap::new(), fresh.retention_days);
        if record.body.chars().count() > logic::MAX_BODY_SCALARS { return Err(WorkerError::RecordTooLarge); }
        let record = redact_record(&record);
        let accepted_body = record.body.clone();
        let reply = self.hub.post("/v1/ingest", json!({ "device": self.device, "records": [record], "verify_audio_duplicate": true })).await?;
        let bytes = serde_json::to_vec(&reply).map_err(|_| WorkerError::Response)?;
        let receipt = DeliveryReceipt::parse(&bytes, 1).filter(|r| r.rejected.is_empty()).ok_or(WorkerError::Response)?;
        if receipt.accepted == 0 && reply["verified_duplicates"].as_u64() != Some(1) {
            return Err(WorkerError::RecoveryUnconfirmedSelection);
        }
        let mut completed = original;
        completed.finish_recovery(now_seconds()).map_err(|_| WorkerError::Response)?;
        if receipt.accepted == 1 {
            completed.transcript_device = Some(self.device.clone());
            completed.cut_registration_pending = super::registration::save(&self.store, &completed, &self.device, &accepted_body, &speech).then_some(true);
        }
        self.store.update_metadata(&completed)?;
        super::registration::send(&self.store, &self.hub, &mut completed, &self.device).await;
        Ok(())
    }

    /// Returns the number of failures (the process exits 1 when there were any).
    pub async fn run(&mut self) -> Result<u32, WorkerError> {
        if !self.store.allows_relisten() { self.store.clear_relisten_indices()?; }
        let local_terms = !self.remote && self.inference.wants_terms();
        let terms = if local_terms { "&local_terms=1" } else { "" };
        let mut offline = false;
        let reply = match self.hub.get(&format!("/v1/audio/sync?device={}&conversation_relisten=1{terms}", self.device)).await {
            Err(WorkerError::DeliveryPending) if self.remote => {
                offline = true;
                let Some(policy) = self.store.offline_voice(&self.device) else { return Ok(0) };
                policy
            }
            Ok(reply) => reply,
            Err(WorkerError::DeliveryPaused | WorkerError::DeliveryPending) => return Ok(0),
            Err(error) => return Err(error),
        };
        let sync = parse_sync(&reply)?;
        if offline && sync.voiceprint.is_none() { return Ok(0); }
        if self.remote && !offline { self.store.save_voice(&self.device, &reply)?; }
        if local_terms {
            self.inference.set_terms(&super::relisten::terms(&reply));
        }
        let mut all = self.store.conversations()?.conversations;
        all.retain(|meta| !self.store.cut_fenced(meta));
        all.sort_by(|a, b| parse_time(&a.t_start).partial_cmp(&parse_time(&b.t_start)).unwrap_or(std::cmp::Ordering::Equal));
        let mut failures = 0;
        let remote = self.remote;
        let unwanted = |meta: &AudioMetadata| {
            sync.delete_conversations.contains(&meta.id)
                || crate::audio::logic::should_delete(meta, now_seconds(), sync.retention_days, sync.purge_before, remote)
        };
        for mut meta in all.iter().filter(|meta| !offline && meta.cut_registration_pending == Some(true) && !unwanted(meta)).take(20).cloned() {
            super::registration::send(&self.store, &self.hub, &mut meta, &self.device).await;
        }
        let mut undecided: Vec<_> = all.iter().filter(|meta| meta.owner_pending == Some(true)).cloned().collect();
        let mut backlog = Backlog::default();
        backlog.refresh(&all, sync.voiceprint.is_some());
        let mut refreshed = std::time::Instant::now();
        loop {
            if refreshed.elapsed().as_secs() >= 5 {
                let mut current = self.store.conversations()?.conversations;
                current.retain(|meta| !self.store.cut_fenced(meta));
                current.sort_by(|a, b| parse_time(&a.t_start).partial_cmp(&parse_time(&b.t_start)).unwrap_or(std::cmp::Ordering::Equal));
                backlog.refresh(&current, sync.voiceprint.is_some());
                refreshed = std::time::Instant::now();
            }
            let Some(mut meta) = backlog.next() else { break; };
            if unwanted(&meta) {
                if remote { self.store.remove_preview(&meta)?; }
                continue;
            }
            let started = std::time::Instant::now();
            let mut failure = String::new();
            match self.process(&mut meta, &sync, offline).await {
                Ok(()) => {}
                // Retention removed it while it was being read: nothing to report, nothing to bring back.
                Err(_) if offline => continue,
                Err(WorkerError::Gone | WorkerError::DeliveryPending) => continue,
                Err(WorkerError::DeliveryPaused) => return Ok(failures),
                // The service is away or failing (restarting, busy): the conversation did nothing wrong. It keeps its
                // status and its attempts, and the run ends; the collector starts another one later.
                Err(error @ WorkerError::Http(0 | 500..)) => return Err(error),
                Err(error) => {
                    failures += 1;
                    failure = error.category();
                    // The underlying error can carry request content or transcript text: only a fixed word is stored.
                    if meta.transition(AudioStatus::Failed, now_seconds(), Some(FAILURE_TEXT.into())).is_ok() {
                        if meta.attempts.unwrap_or(0) >= 3 { let _ = self.store.clear_progress(&meta); }
                        let _ = self.store.update_metadata(&meta);
                    }
                }
            }
            (self.report)(format!(
                "{} {:?} segments={} seconds={:.3} peak_rss_bytes={}{}",
                meta.id,
                meta.status,
                meta.segments.len(),
                started.elapsed().as_secs_f64(),
                (self.peak_memory)(),
                if failure.is_empty() { String::new() } else { format!(" error={failure}") }
            ));
            if meta.owner_pending == Some(true) {
                undecided.push(meta);
            }
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        for meta in all.iter().filter(|m| m.status == AudioStatus::Open && m.has_timed_meeting() && !unwanted(m)) {
            if let Ok(current) = self.store.directory(meta).and_then(|dir| self.store.read_metadata(&dir)) {
                if !self.store.cut_fenced(&current) { self.prepare_meeting(&current, deadline); }
            }
        }
        if offline { return Ok(failures); }
        if let Some(voiceprint) = &sync.voiceprint {
            // The folder is shared by all backends this computer was ever connected to; each is told about its own.
            let here = |meta: &&AudioMetadata| meta.transcript_device.as_ref().is_none_or(|device| *device == self.device);
            for meta in undecided.iter().filter(here).filter(|meta| !unwanted(meta)) {
                match self.settle_owner(meta, voiceprint).await {
                    Ok(()) | Err(WorkerError::Gone | WorkerError::DeliveryPending) => {}
                    Err(WorkerError::DeliveryPaused) => return Ok(failures),
                    Err(error @ WorkerError::Http(0 | 500..)) => return Err(error),
                    Err(_) => {
                        failures += 1;
                        (self.report)(format!("{} owner_failed", meta.id));
                    }
                }
            }
        }
        // The first voiceprints of a new voice make the service ask for listening samples; answering them in this
        // run (not ten minutes later) lets the question to the user come with something to listen to.
        let requests = if self.uploaded {
            match self.hub.get(&format!("/v1/audio/sync?device={}", self.device)).await.and_then(|v| parse_sync(&v)) {
                Ok(fresh) => fresh.sample_requests,
                Err(WorkerError::DeliveryPaused) => return Ok(failures),
                Err(_) => sync.sample_requests.clone(),
            }
        } else {
            sync.sample_requests.clone()
        };
        for request in &requests {
            let Some(mut meta) = all.iter().find(|m| m.id == request.conversation_ref && m.status != AudioStatus::Open
                && m.manually_recovered != Some(true) && m.removing_original_audio != Some(true)).cloned() else { continue };
            if unwanted(&meta) {
                continue;
            }
            sort_segments(&mut meta);
            match self.sample(&meta, request).await {
                Ok(()) | Err(WorkerError::Gone | WorkerError::DeliveryPending) => {}
                Err(WorkerError::DeliveryPaused) => return Ok(failures),
                Err(_) => {
                    failures += 1;
                    (self.report)(format!("{} sample_failed", meta.id));
                }
            }
        }
        (self.new_recordings_done)();
        if sync.relisten && self.store.allows_relisten() {
            self.settle_relisten(&sync, &all.iter().map(|m| m.id.clone()).collect()).await;
        }
        if !self.store.allows_relisten() { self.store.clear_relisten_indices()?; }
        Ok(failures)
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// The rest of the run goes over old recordings again. Nobody waits for that: from here on only spare time, and on the
/// economical cores.
pub fn step_back() {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Threading::*;
        let process = GetCurrentProcess();
        let _ = SetPriorityClass(process, IDLE_PRIORITY_CLASS);
        let economical = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        };
        let _ = SetProcessInformation(process, ProcessPowerThrottling,
            std::ptr::from_ref(&economical).cast(), std::mem::size_of_val(&economical) as u32);
    }
}

/// Peak working set of this process, in bytes (0 where it cannot be read).
pub fn peak_memory_bytes() -> u64 {
    #[cfg(windows)]
    {
        use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
        use windows::Win32::System::Threading::GetCurrentProcess;
        let mut counters = PROCESS_MEMORY_COUNTERS { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32, ..Default::default() };
        let ok = unsafe { GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) }.is_ok();
        if ok { counters.PeakWorkingSetSize as u64 } else { 0 }
    }
    #[cfg(not(windows))]
    {
        0
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn local_worker_reconnects_between_policy_checks() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::time::Duration;

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let hub = HttpHub::new(&format!("http://{}", listener.local_addr().unwrap()), "fixture".into()).unwrap();
        let (closed, observed) = tokio::sync::oneshot::channel();
        let server = std::thread::spawn(move || {
            let respond = || {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let reader = BufReader::new(&socket);
                for line in reader.lines() {
                    if line.unwrap().is_empty() { break; }
                }
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}").unwrap();
                socket
            };
            let mut first = respond();
            let released = matches!(first.read(&mut [0u8]), Ok(0));
            closed.send(released).unwrap();
            if released { respond(); }
        });
        hub.get("/before-inference").await.unwrap();
        assert!(observed.await.unwrap(), "a connection must not stay pooled across blocking inference");
        hub.get("/before-delivery").await.unwrap();
        server.join().unwrap();
    }

    use super::*;
    use crate::audio::codec;
    use crate::audio::logic::iso;
    use std::cell::RefCell;
    use std::rc::Rc;

    const ME: &str = "01J00000000000000000000001";
    const OTHER: &str = "01J00000000000000000000002";

    /// Answers from a script; remembers every request.
    struct FakeHub {
        sync: Value,
        embeddings_reply: Value,
        duplicate_ingest: bool,
        registration_available: bool,
        /// Answers an upload of voices with an id for each of them.
        answer_every_speaker: bool,
        lines_status: u16,
        deferred_ingest: Option<&'static str>,
        log: Rc<RefCell<Vec<(String, Value)>>>,
    }

    impl Hub for FakeHub {
        async fn get(&self, path: &str) -> Result<Value, WorkerError> {
            self.log.borrow_mut().push((path.to_string(), Value::Null));
            if self.sync["fixture_offline"] == true { return Err(WorkerError::DeliveryPending); }
            Ok(self.sync.clone())
        }

        async fn post(&self, path: &str, body: Value) -> Result<Value, WorkerError> {
            self.log.borrow_mut().push((path.to_string(), body.clone()));
            Ok(match path {
                super::super::registration::PATH if self.registration_available => json!({ "registered": true }),
                super::super::registration::PATH => return Err(WorkerError::Http(503)),
                "/v1/audio/embeddings" if self.answer_every_speaker => {
                    let ids = body["speakers"].as_array().unwrap().iter().map(|speaker| json!({
                        "local": speaker["local"], "speaker_id": "fixture", "label": "", "is_me": false,
                    }));
                    json!({ "speakers": ids.collect::<Vec<_>>() })
                }
                "/v1/audio/embeddings" => self.embeddings_reply.clone(),
                "/v1/audio/lines" if self.lines_status != 200 => return Err(WorkerError::Http(self.lines_status)),
                "/v1/audio/lines" => json!({ "stored": body["lines"].as_array().unwrap().len() }),
                "/v1/ingest" if self.deferred_ingest.is_some() => return StdioHub::reply(1, json!({
                    "id":1, "status":503, "ok":false, "body":{"error":self.deferred_ingest}
                })),
                "/v1/ingest" if self.duplicate_ingest => json!({ "accepted": 0, "duplicates": 1, "rejected": [] }),
                "/v1/ingest" => json!({ "accepted": 1, "duplicates": 0, "rejected": [] }),
                "/v1/audio/conversation-relisten" => json!({ "duplicate": false }),
                "/v1/audio/conversation-relisten/members" => {
                    let log = self.log.borrow();
                    let row = log.iter().filter(|(path, _)| path == "/v1/ingest").flat_map(|(_, batch)| batch["records"].as_array().into_iter().flatten())
                        .find(|record| record["id"] == body["record_id"]).ok_or(WorkerError::Http(404))?;
                    json!({
                        "id": row["id"], "revision_id": row["id"], "eligible": true, "body": row["body"],
                        "members": [{ "record_id": row["id"], "revision_id": row["id"], "t_start": row["t_start"], "t_end": row["t_end"] }],
                    })
                }

                _ => json!({}),
            })
        }
    }

    /// Voice A is a constant +0.3 signal, voice B a constant −0.3; the "text" is chosen by the signal.
    struct FakeInference {
        local_progress: bool,
        silence: bool,
        music: Option<fn(&[f32]) -> Option<music::Scores>>,
        music_calls: Vec<f32>,
        mixed_languages: bool,
        relisten_calls: usize,
        cloud_permissions: Vec<bool>,
        remove_after_transcribing: Option<(usize, std::path::PathBuf)>,
        calls: Rc<RefCell<(usize, usize)>>,
        voice: Option<fn(&[f32]) -> Vec<f32>>,
    }

    fn direction(samples: &[f32]) -> Vec<f32> {
        let mut v = vec![0.0f32; EMBEDDING_DIM];
        if samples.iter().sum::<f32>() >= 0.0 { v[0] = 1.0 } else { v[1] = 1.0 }
        v
    }

    impl Inference for FakeInference {
        fn music_available(&mut self) -> bool { self.music.is_some() }

        fn music_scores(&mut self, samples: &[f32]) -> Option<music::Scores> {
            assert_eq!(samples.len(), 48_000);
            self.music_calls.push(samples[0]);
            self.music?(samples)
        }

        fn embedding(&mut self, samples: &[f32]) -> Result<Vec<f32>, InferenceError> {
            self.calls.borrow_mut().0 += 1;
            Ok(self.voice.unwrap_or(direction)(samples))
        }

        async fn recognize_clip(&mut self, samples: &[f32], allow_cloud: bool) -> Result<Recognition, InferenceError> {
            self.cloud_permissions.push(allow_cloud);
            self.transcribe(samples)
        }

        fn fast_local(&self) -> bool { self.local_progress }
        fn wants_terms(&self) -> bool { self.mixed_languages }

        fn relisten(&mut self, samples: &[f32], language: &str) -> Result<Recognition, InferenceError> {
            assert_eq!(language, "zh");
            assert_eq!(samples.len(), 8000);
            self.relisten_calls += 1;
            Ok(Recognition { text: "把灯点亮。".into(), confidence: None, language: Some("zh".into()) })
        }

        fn transcribe(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError> {
            self.calls.borrow_mut().1 += 1;
            if let Some((after, path)) = &self.remove_after_transcribing {
                if self.calls.borrow().1 == *after {
                    std::fs::remove_dir_all(path).unwrap();
                }
            }
            if self.voice.is_some_and(|voice| std::ptr::fn_addr_eq(voice, tones as fn(&[f32]) -> Vec<f32>)) {
                let words = ["甲", "乙", "丙", "丁"][(samples[0] * 10.0).round() as usize - 1];
                return Ok(Recognition { text: words.into(), confidence: None, language: None });
            }
            if self.mixed_languages && samples.len() == 8000 {
                return Ok(Recognition { text: "はい".into(), confidence: None, language: Some("ja".into()) });
            }
            // The loud negative voice says the same words as the positive voice.
            let text = if self.silence { "" }
                else if samples.iter().sum::<f32>() >= 0.0 || samples[0] < -0.5 { "明天下午三点开会" }
                else { "好的我会准时到" };
            Ok(Recognition { text: text.into(), confidence: Some(0.9), language: Some("zh".into()) })
        }
    }

    fn me_vector() -> Vec<f32> {
        direction(&[0.3])
    }

    fn sync_reply(voiceprint: bool) -> Value {
        json!({
            "retention_days": 7, "purge_before": null, "delete_conversations": [], "sample_requests": [],
            "voiceprint": if voiceprint { json!({ "vector": me_vector(), "threshold": 0.49 }) } else { Value::Null },
        })
    }

    fn make_store(dir: &std::path::Path) -> AudioStore {
        AudioStore::with_key(dir, [5; 32]).unwrap()
    }

    /// A conversation with a mic segment of `mic_level` (6 s) answered by a second mic segment of `other_level`.
    fn add_conversation(store: &AudioStore, id: &str, start: f64, mic_level: f32, other_level: f32) -> AudioMetadata {
        let mut meta = AudioMetadata::with_id(id.into(), start);
        for (n, (offset, level)) in [(0.0, mic_level), (8.0, other_level)].into_iter().enumerate() {
            let file = format!("mic-{:04}.enc", n + 1);
            store.write_segment(&meta, &file, &codec::encode(&vec![level; 96_000]).unwrap()).unwrap();
            meta.segments.push(AudioSegment::new(file, Track::Mic, start + offset, start + offset + 6.0, -20.0));
        }
        meta.t_end = Some(iso(start + 14.0));
        meta.transition(AudioStatus::Closed, start + 15.0, None).unwrap();
        store.write_metadata(&meta).unwrap();
        meta
    }

    type Log = Rc<RefCell<Vec<(String, Value)>>>;
    type Calls = Rc<RefCell<(usize, usize)>>;

    fn worker(dir: &std::path::Path, voiceprint: bool, embeddings: Value) -> (Worker<FakeHub, FakeInference>, Log, Calls) {
        let log = Rc::new(RefCell::new(Vec::new()));
        let calls = Rc::new(RefCell::new((0, 0)));
        let w = Worker {
            store: make_store(dir),
            hub: FakeHub { sync: sync_reply(voiceprint), embeddings_reply: embeddings, duplicate_ingest: false, registration_available: false, answer_every_speaker: false, lines_status: 200, deferred_ingest: None, log: Rc::clone(&log) },
            inference: FakeInference { local_progress: false, silence: false, music: None, music_calls: Vec::new(), mixed_languages: false, relisten_calls: 0, cloud_permissions: Vec::new(), remove_after_transcribing: None, calls: Rc::clone(&calls), voice: None },
            device: "win-test0001".into(),
            report: Box::new(|_| {}),
            peak_memory: || 0,
            uploaded: false,
            remote: false,
            new_recordings_done: || {},
        };
        (w, log, calls)
    }

    fn now() -> f64 {
        now_seconds()
    }

    #[tokio::test]
    async fn registration_retries_an_accepted_transcript_without_reuploading_it() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        let at = (now() - 600.0).floor() + 0.125;
        let mut meta = add_conversation(&w.store, ME, at, 0.3, -0.3);
        meta.meeting_periods = Some(Vec::new());
        w.store.update_metadata(&meta).unwrap();
        assert_eq!(w.run().await.unwrap(), 0);
        let stored = w.store.read_metadata(&w.store.directory(&meta).unwrap()).unwrap();
        assert_eq!(stored.status, AudioStatus::Done);
        assert_eq!(stored.cut_registration_pending, Some(true));
        let registration = super::super::registration::PATH;
        let first = log.borrow().iter().find(|(path, _)| path == registration).unwrap().1.clone();

        let mut interrupted = stored;
        interrupted.status = AudioStatus::Closed;
        interrupted.cut_registration_pending = None;
        interrupted.transcript_device = None;
        w.store.update_metadata(&interrupted).unwrap();
        w.hub.registration_available = true;
        assert_eq!(w.run().await.unwrap(), 0);
        let calls = log.borrow();
        assert_eq!(calls.iter().filter(|(path, _)| path == "/v1/ingest").count(), 1);
        let attempts = calls.iter().filter(|(path, _)| path == registration).map(|(_, body)| body).collect::<Vec<_>>();
        assert_eq!(attempts, vec![&first, &first]);
        let stored = w.store.read_metadata(&w.store.directory(&meta).unwrap()).unwrap();
        assert_eq!(stored.cut_registration_pending, None);
    }

    #[tokio::test]
    async fn a_duplicate_receipt_does_not_create_line_proof() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        let mut meta = add_conversation(&w.store, ME, now() - 600.0, 0.3, -0.3);
        meta.meeting_periods = Some(Vec::new());
        w.store.update_metadata(&meta).unwrap();
        w.hub.duplicate_ingest = true;
        assert_eq!(w.run().await.unwrap(), 0);
        assert!(!log.borrow().iter().any(|(path, _)| path == super::super::registration::PATH));
        assert!(w.store.read_private(&meta, super::super::registration::LOCATORS).unwrap().is_none());
    }

    #[tokio::test]
    async fn music_is_cached_until_voice_confirmation_then_only_candidates_are_rechecked() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, calls) = worker(dir.path(), false, json!({ "speakers": [
            { "local": "S1", "speaker_id": "sp1", "label": "对方", "is_me": false }
        ] }));
        let mut recording = add_conversation(&w.store, ME, now() - 600.0, 0.3, -0.3);
        w.inference.music = Some(|samples| Some(if samples[0] > 0.0 { HashMap::from([(137, 0.8), (0, 0.9)]) } else { HashMap::new() }));
        assert_eq!(w.run().await.unwrap(), 0);
        assert_eq!(w.inference.music_calls.len(), 2);
        assert_eq!(calls.borrow().1, 0);
        let first = log.borrow();
        assert_eq!(first[1].1["speakers"].as_array().unwrap().len(), 1);
        drop(first);

        recording.status = AudioStatus::WaitingMe;
        assert_eq!(w.clustered(&recording, None).unwrap().music.unwrap().rejected, BTreeSet::from([0]));
        assert_eq!(w.inference.music_calls.len(), 2);
        log.borrow_mut().clear();
        w.hub.sync = sync_reply(true);
        assert_eq!(w.run().await.unwrap(), 0);
        assert_eq!(w.inference.music_calls.len(), 3);
        assert_eq!(calls.borrow().1, 2);
        assert!(log.borrow().iter().any(|(path, _)| path == "/v1/ingest"));
        assert!(!log.borrow().iter().any(|(path, _)| path == "/v1/audio/embeddings"));
    }

    #[tokio::test]
    async fn singing_is_skipped_but_a_tagging_failure_only_affects_its_clip() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, _, calls) = worker(dir.path(), true, json!({}));
        let recording = add_conversation(&w.store, ME, now() - 600.0, 0.3, -0.3);
        w.inference.music = Some(|samples| (samples[0] < 0.0).then(|| HashMap::from([(27, 0.9), (0, 0.8)])));
        assert_eq!(w.run().await.unwrap(), 0);
        assert_eq!(calls.borrow().1, 1);
        assert_eq!(w.cached(&recording).unwrap().unwrap().music.unwrap().rejected, BTreeSet::from([1]));
    }

    #[tokio::test]
    async fn timed_meetings_only_bypass_tagging_for_their_own_segments() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, calls) = worker(dir.path(), true, json!({}));
        let mut recording = add_conversation(&w.store, ME, now() - 600.0, 0.3, -0.3);
        recording.meeting_apps.push("test.meeting".into());
        recording.meeting_periods = Some(vec![crate::audio::logic::MeetingPeriod {
            app: "test.meeting".into(),
            start: recording.segments[1].sample_start().unwrap() + 0.5, end: recording.segments[1].coverage_end().unwrap(),
        }]);
        w.store.update_metadata(&recording).unwrap();
        w.inference.music = Some(|_| Some(HashMap::from([(137, 0.9)])));
        assert_eq!(w.run().await.unwrap(), 0);
        assert_eq!(w.inference.music_calls.len(), 1);
        assert_eq!(calls.borrow().1, 1);
        let committed = log.borrow().iter().find(|(path, _)| path == super::super::registration::PATH).unwrap().1.clone();
        let offset = committed["lines"][0]["span"][0].as_i64().unwrap() - committed["tracks"][1]["anchors"][0][0].as_i64().unwrap();
        assert_eq!(offset, 500_000);
    }

    /// Clips of one level each: 0.1 is voice 1, 0.2 voice 2 …; the words follow the level.
    fn meeting(store: &AudioStore, clips: &[(Track, f64, f64, f32)], periods: &[(f64, f64)]) -> AudioMetadata {
        let start = (now() - 900.0).floor();
        let mut meta = AudioMetadata::with_id(ME.into(), start);
        for (index, &(track, offset, seconds, level)) in clips.iter().enumerate() {
            let file = format!("{}-{:04}.enc", track.prefix(), index + 1);
            store.write_segment(&meta, &file, &codec::encode(&vec![level; (seconds * 16_000.0) as usize]).unwrap()).unwrap();
            meta.segments.push(AudioSegment::new(file, track, start + offset, start + offset + seconds, -20.0));
        }
        meta.meeting_apps.push("test.meeting".into());
        meta.meeting_periods = Some(periods.iter().map(|&(from, to)| crate::audio::logic::MeetingPeriod {
            app: "test.meeting".into(), start: start + from, end: start + to,
        }).collect());
        meta.t_end = Some(iso(start + clips.iter().map(|clip| clip.1 + clip.2).fold(0.0, f64::max)));
        meta.transition(AudioStatus::Closed, start + 200.0, None).unwrap();
        store.write_metadata(&meta).unwrap();
        meta
    }

    fn tones(samples: &[f32]) -> Vec<f32> {
        let mut vector = vec![0.0f32; EMBEDDING_DIM];
        vector[((samples[0] * 10.0).round() as usize).clamp(1, EMBEDDING_DIM) - 1] = 1.0;
        vector
    }

    /// A meeting worker before (`voice` = 0) or after the user was confirmed as the voice of that number.
    fn meeting_worker(dir: &std::path::Path, voice: usize) -> (Worker<FakeHub, FakeInference>, Log) {
        let (mut worker, log, _) = worker(dir, false, json!({}));
        worker.hub.answer_every_speaker = true;
        worker.inference.voice = Some(tones);
        if voice > 0 {
            worker.hub.sync["voiceprint"] = json!({ "vector": tones(&[voice as f32 / 10.0]), "threshold": 0.49 });
        }
        (worker, log)
    }

    fn posted(log: &Log, path: &str) -> Vec<Value> {
        log.borrow().iter().filter(|(posted, _)| posted == path).map(|(_, body)| body.clone()).collect()
    }

    fn spoken(record: &Value) -> Vec<String> {
        record["body"].as_str().unwrap().lines().map(|line| line[11..].to_owned()).collect()
    }

    #[tokio::test]
    async fn meeting_playback_compares_english_words_only_with_a_single_matching_local_reference() {
        // A short statement and a longer, unrelated one can share enough
        // letters in order to meet the ordinary echo threshold.
        let mic = "We met near the blue gate before noon at the old pier.";
        let playback = "When a winter storm reached our town every shopkeeper hurried inside. Most people went straight home. Roads closed several hours later and all outdoor performances were cancelled for safety.";
        assert!(logic::coverage(mic, playback) >= 0.6);
        for extra in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (mut w, _) = meeting_worker(dir.path(), 0);
            w.inference.local_progress = true;
            let mut sources = vec![(Track::Mic, 0.0, 4.0, 0.1), (Track::Sys, 0.0, 4.0, 0.1)];
            if extra { sources.push((Track::Sys, 5.0, 3.0, 0.1)); }
            let meta = meeting(&w.store, &sources, &[(0.0, 8.0)]);
            let cache = w.compute_clusters(&meta, false, None, None, true).unwrap();
            let clips = Worker::<FakeHub, FakeInference>::speech_clips(&meta, true);
            w.speech(&meta, &cache, false, None).await.unwrap();
            let mut progress = MeetingProgress::load(&w.store, &meta);
            assert_eq!(progress.clips.len(), sources.len());
            let initial = w.inference.calls.borrow().1;
            for (text, lang, keep) in [(playback, None, false), (mic, Some("en"), false), (playback, Some("en"), !extra)] {
                for clip in &clips {
                    let result = &mut progress.clips.get_mut(&MeetingProgress::key(clip)).unwrap().1;
                    let local = clip.segment.track == Track::Mic;
                    result.text = if local { mic } else { text }.to_string();
                    result.language = if local { Some("en") } else { lang }.map(str::to_string);
                }
                progress.dirty = clips.len();
                progress.flush(&w.store, &meta);
                let lines = w.speech(&meta, &cache, true, None).await.unwrap();
                assert_eq!(lines.iter().any(|line| line.segment.track == Track::Mic && line.text == mic), keep);
                assert_eq!(lines.iter().filter(|line| line.segment.track == Track::Sys).count(), sources.len() - 1);
                assert!(w.inference.cloud_permissions.is_empty());
                assert_eq!(w.inference.calls.borrow().1, initial);
            }
        }
    }

    #[tokio::test]
    async fn meeting_playback_only_rechecks_kept_microphone_speech_locally() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, _, _) = worker(dir.path(), false, json!({}));
        let start = now_seconds() - 300.0;
        let mut meta = AudioMetadata::with_id(ME.into(), start);
        meta.meeting_apps.push("test.meeting".into());
        meta.meeting_periods = Some(vec![crate::audio::logic::MeetingPeriod {
            app: "test.meeting".into(), start: start + 1.0, end: start + 5.0,
        }]);
        let mut seed = 71_u32;
        let mut noise = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            ((seed >> 16) as i32 - 32768) as f32 / 131072.0
        };
        let far: Vec<_> = (0..96000).map(|_| noise()).collect();
        let mut mic: Vec<_> = far.iter().map(|&y| noise() - 0.01 + y * 0.3).collect();
        // Both out-of-meeting parts have the opposite sign. The fake recognizer
        // would say something else if it received those samples.
        mic[..16000].fill(0.25);
        mic[80000..].fill(0.25);
        for (track, file, samples) in [(Track::Mic, "mic-0001.enc", mic), (Track::Sys, "sys-0002.enc", far)] {
            w.store.write_segment(&meta, file, &codec::encode(&samples).unwrap()).unwrap();
            meta.segments.push(AudioSegment::new(file.into(), track, start, start + 6.0, -20.0));
        }
        meta.t_end = Some(iso(start + 6.0));
        meta.transition(AudioStatus::Closed, start + 6.0, None).unwrap();
        w.store.write_metadata(&meta).unwrap();
        let clips = Worker::<FakeHub, FakeInference>::speech_clips(&meta, true);
        let mut first = TranscriptLine::new(clips[0].segment.clone(), "A", "好的我会场准时到");
        first.language = Some("zh".into());
        first.clip_seconds = Some(4.0);
        let mut remote = TranscriptLine::new(clips[1].segment.clone(), "B", "会场里面有地图");
        remote.clip_seconds = Some(4.0);
        let mut lines = vec![(0, first), (1, remote)];
        let original = lines.clone();
        for i in 0..2 {
            let mut short = original.clone();
            short[i].1.clip_seconds = Some(2.999);
            w.refine_meeting(&meta, &clips, &mut short, &[true, true]);
        }
        let mut unsupported = original.clone();
        unsupported[0].1.language = Some("ja".into());
        w.refine_meeting(&meta, &clips, &mut unsupported, &[true, true]);
        let mut unrelated = original.clone();
        unrelated[1].1.text = "大厅里面有地图".into();
        w.refine_meeting(&meta, &clips, &mut unrelated, &[true, true]);
        w.refine_meeting(&meta, &clips, &mut lines, &[false, true]);
        assert_eq!(w.inference.calls.borrow().1, 0);
        assert_eq!(lines, original);
        w.refine_meeting(&meta, &clips, &mut lines, &[true, true]);
        assert_eq!(w.inference.calls.borrow().1, 1);
        assert!(w.inference.cloud_permissions.is_empty());
        assert_eq!(lines[0].1.text, "好的我会准时到");
        assert_eq!(lines[0].1.segment, original[0].1.segment);
        assert_eq!(lines[0].1.local, original[0].1.local);
        assert_eq!(lines[1], original[1]);
    }

    #[tokio::test]
    async fn open_meeting_resumes_after_restart_without_publishing_or_reading_outside_periods() {
        let dir = tempfile::tempdir().unwrap();
        let (mut first, log) = meeting_worker(dir.path(), 0);
        let closed = meeting(&first.store, &[(Track::Mic, 0., 4., 0.1), (Track::Sys, 4., 4., 0.2),
            (Track::Mic, 20., 4., 0.3)], &[(0., 8.)]);
        let mut open = closed.clone();
        open.status = AudioStatus::Open;
        open.t_end = None;
        first.store.write_metadata(&open).unwrap();
        first.run().await.unwrap();
        assert_eq!(first.inference.calls.borrow().1, 0);
        first.inference.local_progress = true;
        first.run().await.unwrap();
        assert_eq!(first.inference.calls.borrow().1, 2);
        assert!(posted(&log, "/v1/ingest").is_empty());
        assert!(first.inference.cloud_permissions.is_empty());
        let (mut next, log) = meeting_worker(dir.path(), 0);
        next.inference.local_progress = true;
        let mut final_meta = closed;
        final_meta.meeting_periods.as_mut().unwrap()[0].start += 1.;
        next.store.write_metadata(&final_meta).unwrap();
        assert_eq!(next.run().await.unwrap(), 0);
        assert_eq!(next.inference.calls.borrow().1, 1);
        assert_eq!(posted(&log, "/v1/ingest").len(), 1);
        assert!(next.store.read_private(&final_meta, crate::audio::store::MEETING_PROGRESS).unwrap().is_none());
    }

    /// The Mac's `unconfirmedMeeting…` and `confirmedVoiceprintRelabels…` cases.
    #[tokio::test]
    async fn a_meeting_saved_before_the_voice_is_known_is_told_afterwards_which_lines_were_the_users() {
        let mic = |offset, seconds, voice| (Track::Mic, offset, seconds, voice);
        let sys = |offset, seconds, voice| (Track::Sys, offset, seconds, voice);
        type Case<'a> = (&'a str, Vec<(Track, f64, f64, f32)>, Vec<(f64, f64)>, Vec<&'a str>, Vec<usize>, Vec<(usize, Vec<(usize, &'a str)>)>);
        let cases: Vec<Case> = vec![
            ("one voice at the microphone for 20 s while the others spoke is shown as the user",
                vec![mic(0.0, 11.0, 0.1), sys(11.0, 3.0, 0.3), mic(14.0, 9.0, 0.1)], vec![(0.0, 24.0)],
                vec!["对方 1：甲", "对方：丙", "对方 1：甲"], vec![0, 2],
                vec![(1, vec![(0, "self"), (2, "self")]), (9, vec![(0, "other"), (2, "other")])]),
            ("a second less is not enough to guess, but the confirmed voice still corrects it",
                vec![mic(0.0, 11.0, 0.1), sys(11.0, 3.0, 0.3), mic(14.0, 8.0, 0.1)], vec![(0.0, 24.0)],
                vec!["对方 1：甲", "对方：丙", "对方 1：甲"], vec![],
                vec![(1, vec![(0, "self"), (2, "self")]), (9, vec![])]),
            ("several voices at the microphone are numbered like everybody else",
                vec![mic(0.0, 4.0, 0.2), mic(4.0, 21.0, 0.1), sys(25.0, 3.0, 0.3)], vec![(0.0, 28.0)],
                vec!["对方 1：乙", "对方 2：甲", "对方 3：丙"], vec![],
                vec![(1, vec![(1, "self")]), (9, vec![])]),
            ("the others have to speak in the same call",
                vec![mic(0.0, 21.0, 0.1), sys(35.0, 3.0, 0.3)], vec![(0.0, 24.0), (35.0, 40.0)],
                vec!["对方 1：甲", "对方：丙"], vec![],
                vec![(1, vec![(0, "self")]), (9, vec![])]),
        ];
        for (name, clips, periods, lines, shown, later) in cases {
            for (voice, roles) in later {
                let dir = tempfile::tempdir().unwrap();
                let (mut first, log) = meeting_worker(dir.path(), 0);
                let meta = meeting(&first.store, &clips, &periods);
                assert_eq!(first.run().await.unwrap(), 0, "{name}");
                let record = posted(&log, "/v1/ingest").remove(0)["records"][0].clone();
                assert_eq!(spoken(&record), lines, "{name}");
                let clock = |index: usize| record["body"].as_str().unwrap().lines().nth(index).unwrap()[1..9].to_owned();
                let expected: Vec<_> = shown.iter().map(|&index| format!("{index}/{}", clock(index))).collect();
                let temporary = record["context"]["extra"]["temporary_self_lines"].as_array().cloned().unwrap_or_default();
                assert_eq!(temporary, expected, "{name}");
                assert!(posted(&log, "/v1/audio/lines").is_empty(), "{name}");
                let stored = |worker: &Worker<FakeHub, FakeInference>| worker.store.read_metadata(&worker.store.directory(&meta).unwrap()).unwrap();
                assert_eq!(stored(&first).owner_pending, Some(true), "{name}");
                // Nothing changes while nobody confirmed the voice.
                assert_eq!(first.run().await.unwrap(), 0);
                assert!(posted(&log, "/v1/audio/lines").is_empty());

                let (mut confirmed, log) = meeting_worker(dir.path(), voice);
                assert_eq!(confirmed.run().await.unwrap(), 0, "{name}");
                assert_eq!(confirmed.inference.calls.borrow().0, 0, "the remembered voices are enough");
                let sent = posted(&log, "/v1/audio/lines");
                assert_eq!(sent.len(), usize::from(!roles.is_empty()), "{name}, voice {voice}");
                if let Some(sent) = sent.first() {
                    let expected: Vec<_> = roles.iter().map(|&(index, role)| json!({ "at": clock(index), "line_index": index, "role": role })).collect();
                    assert_eq!(sent["lines"], json!(expected), "{name}");
                    assert_eq!((sent["record_id"].clone(), sent["conversation_ref"].clone()), (json!(ME), json!(ME)));
                }
                assert_eq!(stored(&confirmed).owner_pending, None, "{name}");
                assert_eq!(confirmed.run().await.unwrap(), 0);
                assert_eq!(posted(&log, "/v1/audio/lines").len(), sent.len(), "{name}: told once");
                assert!(posted(&log, "/v1/ingest").is_empty() && posted(&log, "/v1/audio/embeddings").is_empty());
            }
        }
    }

    #[tokio::test]
    async fn owners_are_told_to_the_backend_that_has_the_meeting_until_it_answers() {
        let dir = tempfile::tempdir().unwrap();
        let clips = [(Track::Mic, 0.0, 21.0, 0.1), (Track::Sys, 21.0, 3.0, 0.3)];
        let (mut first, _) = meeting_worker(dir.path(), 0);
        let meta = meeting(&first.store, &clips, &[(0.0, 24.0)]);
        assert_eq!(first.run().await.unwrap(), 0);
        let pending = |worker: &Worker<FakeHub, FakeInference>| worker.store.read_metadata(&worker.store.directory(&meta).unwrap()).unwrap().owner_pending;

        let (mut other, log) = meeting_worker(dir.path(), 1);
        other.device = "win-elsewhere".into();
        assert_eq!(other.run().await.unwrap(), 0);
        assert!(posted(&log, "/v1/audio/lines").is_empty());
        assert_eq!(pending(&other), Some(true));

        let (mut away, _) = meeting_worker(dir.path(), 1);
        away.hub.lines_status = 503;
        assert!(matches!(away.run().await, Err(WorkerError::Http(503))));
        assert_eq!(pending(&away), Some(true));
        // The record was deleted or cut in the meantime: there is nothing left to correct.
        away.hub.lines_status = 400;
        assert_eq!(away.run().await.unwrap(), 0);
        assert_eq!(pending(&away), None);
    }

    /// A group can end up close to the voiceprint without one sentence of the user in it.
    #[tokio::test]
    async fn one_stretch_of_speech_has_to_match_the_voice_itself() {
        // Two stretches of the same neighbour, left and right of the confirmed voice: only their average is close to it.
        fn beside(samples: &[f32]) -> Vec<f32> {
            let mut vector = vec![0.0f32; EMBEDDING_DIM];
            vector[0] = 0.6;
            vector[if samples[0] > 0.0 { 1 } else { 2 }] = 0.8;
            vector
        }
        for (threshold, kept) in [(0.59, true), (0.65, false)] {
            let dir = tempfile::tempdir().unwrap();
            let (mut worker, log, _) = worker(dir.path(), true, json!({}));
            worker.hub.sync["voiceprint"]["threshold"] = json!(threshold);
            let meta = add_conversation(&worker.store, ME, now() - 600.0, 0.3, -0.3);
            worker.inference.voice = Some(beside);
            let mut cache = worker.clustered(&meta, None).unwrap();
            let merged = HashMap::from([("S2".to_string(), "S1".to_string())]);
            logic::apply(&merged, &mut cache.windows, &mut cache.speakers);
            let similarity = logic::cosine(&cache.speakers[0].centroid, &me_vector());
            assert!(similarity > 0.65 && similarity < 0.75, "{similarity}");
            worker.save(&meta, &cache).unwrap();
            assert_eq!(worker.run().await.unwrap(), 0);
            assert_eq!(!posted(&log, "/v1/ingest").is_empty(), kept, "threshold {threshold}");
            let status = if kept { AudioStatus::Done } else { AudioStatus::Skipped };
            assert_eq!(worker.store.conversations().unwrap().conversations[0].status, status);
        }
    }

    #[tokio::test]
    async fn a_short_reply_at_the_edge_of_a_meeting_is_the_users_only_when_the_voice_matches() {
        for (voice, label) in [(1, "我"), (9, "对方")] {
            let dir = tempfile::tempdir().unwrap();
            let (mut worker, log) = meeting_worker(dir.path(), voice);
            // Two people on the other side, and one second from the microphone.
            meeting(&worker.store, &[(Track::Sys, 0.0, 9.0, 0.3), (Track::Sys, 9.0, 9.0, 0.4), (Track::Mic, 18.0, 1.0, 0.1)], &[(0.0, 24.0)]);
            assert_eq!(worker.run().await.unwrap(), 0);
            let record = posted(&log, "/v1/ingest").remove(0)["records"][0].clone();
            assert_eq!(spoken(&record), ["对方 1：丙".to_string(), "对方 2：丁".to_string(), format!("{label}：甲")]);
        }
    }

    /// A backend on another device can be away for weeks. What it has not got yet is still delivered.
    #[tokio::test]
    async fn recordings_older_than_the_retention_period_still_reach_a_backend_elsewhere() {
        for remote in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (mut worker, log, _) = worker(dir.path(), true, json!({}));
            worker.remote = remote;
            add_conversation(&worker.store, ME, now() - 30.0 * 86_400.0, 0.3, -0.3);
            assert_eq!(worker.run().await.unwrap(), 0);
            assert_eq!(!posted(&log, "/v1/ingest").is_empty(), remote);
            // Asking to clear the audio goes first either way.
            let (mut worker, log, _) = self::worker(dir.path(), true, json!({}));
            worker.remote = remote;
            add_conversation(&worker.store, OTHER, now() - 30.0 * 86_400.0, 0.3, -0.3);
            worker.hub.sync["purge_before"] = json!(iso(now()));
            assert_eq!(worker.run().await.unwrap(), 0);
            assert!(posted(&log, "/v1/ingest").is_empty());
        }
    }

    #[tokio::test]
    async fn relisten_keeps_original_fragments_and_publishes_only_the_reading_copy() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        let mut meta = add_conversation(&w.store, ME, now() - 700.0, 0.3, -0.3);
        let short = &mut meta.segments[1];
        *short = AudioSegment::new(short.file.clone(), short.track, short.sample_start().unwrap(), short.sample_start().unwrap() + 0.5, short.dbfs);
        let file = short.file.clone();
        w.store.write_segment(&meta, &file, &codec::encode(&vec![-0.3; 8000]).unwrap()).unwrap();
        w.store.update_metadata(&meta).unwrap();
        w.hub.sync["conversation_relisten"] = json!(1);
        w.inference.mixed_languages = true;
        assert_eq!(w.run().await.unwrap(), 0);
        assert_eq!(w.inference.relisten_calls, 1);
        let log = log.borrow();
        let ingested: Vec<_> = log.iter().filter(|(path, _)| path == "/v1/ingest").collect();
        assert_eq!(ingested.len(), 1);
        assert!(ingested[0].1["records"][0]["body"].as_str().unwrap().contains("はい"));
        let updates: Vec<_> = log.iter().filter(|(path, _)| path == "/v1/audio/conversation-relisten").map(|(_, payload)| payload).collect();
        assert_eq!(updates.len(), 2);
        assert_eq!(updates[0]["lines"], json!([{ "line_index": 1, "original_text": "はい", "collapsed": true }]));
        assert_eq!(updates[1]["lines"], json!([{ "line_index": 1, "original_text": "はい", "replacement": "把灯点亮。" }]));
    }

    #[tokio::test]
    async fn with_relistening_off_the_first_pass_keeps_fragments_and_folds_them_without_saving_an_index() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        let mut meta = add_conversation(&w.store, ME, now() - 700.0, 0.3, -0.3);
        let short = &mut meta.segments[1];
        *short = AudioSegment::new(short.file.clone(), short.track, short.sample_start().unwrap(), short.sample_start().unwrap() + 0.5, short.dbfs);
        let file = short.file.clone();
        w.store.write_segment(&meta, &file, &codec::encode(&vec![-0.3; 8000]).unwrap()).unwrap();
        w.store.update_metadata(&meta).unwrap();
        w.store.set_relisten_allowed(false).unwrap();
        w.hub.sync["conversation_relisten"] = json!(1);
        w.inference.mixed_languages = true;
        assert_eq!(w.run().await.unwrap(), 0);
        assert_eq!(w.inference.relisten_calls, 0);
        let saved = w.store.read_metadata(&w.store.directory(&meta).unwrap()).unwrap();
        assert_eq!(saved.status, AudioStatus::Done);
        assert!(saved.relisten.is_none());
        let log = log.borrow();
        let ingested: Vec<_> = log.iter().filter(|(path, _)| path == "/v1/ingest").collect();
        assert_eq!(ingested.len(), 1);
        assert!(ingested[0].1["records"][0]["body"].as_str().unwrap().contains("はい"), "the original keeps the fragment");
        let updates: Vec<_> = log.iter().filter(|(path, _)| path == "/v1/audio/conversation-relisten").map(|(_, payload)| payload).collect();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["lines"], json!([{ "line_index": 1, "original_text": "はい", "collapsed": true }]));
    }

    #[tokio::test]
    async fn opt_out_clears_old_relisten_indices_and_does_not_create_new_ones() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        w.hub.sync["conversation_relisten"] = json!(1);
        let first = add_conversation(&w.store, ME, now() - 200.0, 0.3, -0.3);
        w.run().await.unwrap();
        let first_dir = w.store.directory(&first).unwrap();
        assert!(w.store.read_metadata(&first_dir).unwrap().relisten.is_some());
        w.store.set_relisten_allowed(false).unwrap();
        let next = add_conversation(&w.store, OTHER, now() - 100.0, 0.3, -0.3);
        log.borrow_mut().clear();
        w.run().await.unwrap();
        assert!(w.store.read_metadata(&first_dir).unwrap().relisten.is_none());
        let next = w.store.read_metadata(&w.store.directory(&next).unwrap()).unwrap();
        assert_eq!(next.status, AudioStatus::Done);
        assert!(next.relisten.is_none());
        assert_eq!(w.inference.relisten_calls, 0);
        assert!(log.borrow().iter().all(|(path, _)| !path.starts_with("/v1/audio/conversation-relisten")));
    }

    #[tokio::test]
    async fn refinement_recovers_authenticated_locators_but_never_reads_redacted_originals() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        let mut meta = add_conversation(&w.store, ME, now() - 100.0, 0.3, -0.3);
        meta.meeting_periods = Some(vec![]);
        w.store.update_metadata(&meta).unwrap();
        w.hub.sync["conversation_relisten"] = json!(1);
        w.run().await.unwrap();
        let path = w.store.directory(&meta).unwrap();
        let mut saved = w.store.read_metadata(&path).unwrap();
        saved.relisten = None;
        w.store.update_metadata(&saved).unwrap();
        let roots = [ME.to_owned()];
        let refined = w.refine(&roots, |_, _| Ok(Recognition { text: "虚构的更正".into(), confidence: None, language: None })).await.unwrap();
        assert_eq!(refined, 1);

        let body = {
            let mut log = log.borrow_mut();
            let (_, ingest) = log.iter_mut().find(|(path, _)| path == "/v1/ingest").unwrap();
            let body = ingest["records"][0]["body"].as_str().unwrap().replace("明天下午三点开会", "[已脱敏:fixture]");
            ingest["records"][0]["body"] = json!(body);
            body
        };
        let lines = saved.segments.iter().map(|segment| {
            let mut line = TranscriptLine::new(segment.clone(), "", "合成录音");
            line.clip_seconds = Some(6.0);
            line
        }).collect::<Vec<_>>();
        assert!(super::super::registration::save(&w.store, &saved, &w.device, &body, &lines));
        assert_eq!(w.refine(&roots, |_, _| panic!("redacted audio reached inference")).await.unwrap(), 0);
        assert_eq!(posted(&log, "/v1/audio/conversation-relisten").len(), 1);
    }

    #[tokio::test]
    async fn remote_delivery_deferrals_preserve_attempts_and_do_not_request_local_terms() {
        for code in ["remote_delivery_pending", "remote_delivery_paused"] {
            let dir = tempfile::tempdir().unwrap();
            let (mut w, log, _) = worker(dir.path(), true, json!({}));
            w.remote = true;
            w.inference.mixed_languages = true;
            w.hub.deferred_ingest = Some(code);
            for (id, offset) in [(ME, 200.0), (OTHER, 100.0)] {
                add_conversation(&w.store, id, now() - offset, 0.3, -0.3);
            }
            assert_eq!(w.run().await.unwrap(), 0);
            assert!(w.store.conversations().unwrap().conversations.iter().all(|meta| meta.status == AudioStatus::Closed && meta.attempts.is_none()));
            assert_eq!(posted(&log, "/v1/ingest").len(), if code.ends_with("paused") { 1 } else { 2 });
            assert!(log.borrow().iter().all(|(path, _)| !path.contains("local_terms")));
        }
    }

    #[tokio::test]
    async fn manual_refinement_uses_only_retained_originals_and_preserves_the_first_pass() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        let meta = add_conversation(&w.store, ME, now() - 100.0, 0.3, -0.3);
        w.hub.sync["conversation_relisten"] = json!(1);
        w.hub.sync["transcription_terms"] = json!(["下午", "蓝沙"]);
        assert_eq!(w.run().await.unwrap(), 0);
        let mut hints = Vec::new();
        let roots = [ME.to_owned()];
        let count = w.refine(&roots, |_, terms| {
            hints.push(terms.to_vec());
            Ok(Recognition { text: "检查码头。".into(), confidence: None, language: None })
        }).await.unwrap();
        assert_eq!(count, 1);
        assert_eq!(hints, [vec!["下午".to_owned()], Vec::new()]);
        {
            let log = log.borrow();
            assert_eq!(log.iter().filter(|(path, _)| path == "/v1/ingest").count(), 1);
            let updates: Vec<_> = log.iter().filter(|(path, _)| path == "/v1/audio/conversation-relisten").map(|(_, payload)| payload).collect();
            assert_eq!(updates.len(), 1);
            assert_eq!(updates[0]["lines"][0]["original_text"], "明天下午三点开会");
            assert_eq!(updates[0]["lines"][0]["replacement"], "检查码头。");
        }
        std::fs::remove_file(w.store.directory(&meta).unwrap().join(&meta.segments[0].file)).unwrap();
        let count = w.refine(&roots, |_, _| panic!("missing original cannot be refined")).await.unwrap();
        assert_eq!(count, 0);
        assert_eq!(log.borrow().iter().filter(|(path, _)| path == "/v1/audio/conversation-relisten").count(), 1);
    }

    #[tokio::test]
    async fn without_a_voiceprint_it_uploads_for_the_one_time_question_and_waits() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        let (mut w, log, calls) = worker(dir.path(), false, json!({ "speakers": [{ "local": "S1", "speaker_id": "sp1", "label": "说话人 A", "is_me": false }, { "local": "S2", "speaker_id": "sp2", "label": "说话人 B", "is_me": false }] }));
        assert_eq!(w.run().await.unwrap(), 0);
        let paths: Vec<String> = log.borrow().iter().map(|(p, _)| p.clone()).collect();
        // The second sync picks up the listening-sample requests the upload just caused.
        assert_eq!(paths, ["/v1/audio/sync?device=win-test0001&conversation_relisten=1", "/v1/audio/embeddings", "/v1/audio/sync?device=win-test0001"]);
        let upload = log.borrow()[1].1.clone();
        assert_eq!(upload["conversation_ref"], ME);
        assert_eq!(upload["speakers"].as_array().unwrap().len(), 2);
        assert_eq!(upload["speakers"][0]["centroid"].as_array().unwrap().len(), 512);
        assert_eq!(calls.borrow().1, 0, "nothing is transcribed before 'me' is known");
        let meta = w.store.conversations().unwrap().conversations.remove(0);
        assert_eq!(meta.status, AudioStatus::WaitingMe);
        // The speaker cache (voiceprints, no text) is on disk, sealed.
        let cache = w.store.read_private(&meta, CACHE_FILE).unwrap().expect("cache");
        assert!(serde_json::from_slice::<SpeakerCache>(&cache).is_ok());
        let raw = std::fs::read(w.store.directory(&meta).unwrap().join(CACHE_FILE)).unwrap();
        assert!(raw.starts_with(b"RAAE1"));
    }

    #[tokio::test]
    async fn once_me_is_known_the_waiting_conversation_is_transcribed_into_a_record() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        let mut legacy = add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        for segment in &mut legacy.segments {
            segment.t_start = iso(parse_time(&segment.t_start).unwrap());
            segment.t_end = iso(parse_time(&segment.t_end).unwrap());
            segment.sample_start_us = None;
        }
        store.update_metadata(&legacy).unwrap();
        // First pass without a voiceprint (waiting_me), second with.
        let (mut first, _, _) = worker(dir.path(), false, json!({ "speakers": [{ "local": "S1", "speaker_id": "sp1", "label": "a", "is_me": false }, { "local": "S2", "speaker_id": "sp2", "label": "b", "is_me": false }] }));
        first.run().await.unwrap();
        let (mut w, log, calls) = worker(dir.path(), true, json!({}));
        assert_eq!(w.run().await.unwrap(), 0);
        assert!(calls.borrow().1 >= 2);
        let ingest = log.borrow().iter().find(|(p, _)| p == "/v1/ingest").cloned().expect("ingest");
        let record = &ingest.1["records"][0];
        assert_eq!(ingest.1["device"], "win-test0001");
        assert_eq!(record["source"], "windows.audio");
        assert_eq!(record["source_ref"], ME);
        assert_eq!(record["kind"], "span");
        let lines: Vec<&str> = record["body"].as_str().unwrap().lines().collect();
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(lines[0].contains("我：明天下午三点开会"), "{lines:?}");
        assert!(lines[1].contains("对方 1：好的我会准时到"), "{lines:?}");
        assert!(record["title"].as_str().unwrap().ends_with("· 我、对方 1"));
        let saved = w.store.conversations().unwrap().conversations.remove(0);
        assert_eq!(saved.status, AudioStatus::Done);
        assert_eq!(saved.transcript_device.as_deref(), Some("win-test0001"));
        // Done conversations are not touched again.
        let (mut again, again_log, _) = worker(dir.path(), true, json!({}));
        again.run().await.unwrap();
        assert!(again_log.borrow().iter().all(|(p, _)| p.starts_with("/v1/audio/sync")));
    }

    #[tokio::test]
    async fn local_space_requires_a_nonempty_inserted_transcript() {
        for (silence, duplicate) in [(true, false), (false, true)] {
            let dir = tempfile::tempdir().unwrap();
            let store = make_store(dir.path());
            let mut meta = add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
            meta.meeting_apps.push("zoom.exe".into());
            store.write_metadata(&meta).unwrap();
            let (mut worker, log, _) = worker(dir.path(), true, json!({}));
            worker.inference.silence = silence;
            worker.hub.duplicate_ingest = duplicate;
            assert_eq!(worker.run().await.unwrap(), 0);
            let meta = store.conversations().unwrap().conversations.remove(0);
            assert_eq!(meta.status, AudioStatus::Done);
            assert!(meta.transcript_device.is_none());
            let log = log.borrow();
            let entry = log.iter().find(|(path, _)| path == "/v1/ingest").unwrap();
            assert_eq!(entry.1["records"][0]["body"].as_str().unwrap().is_empty(), silence);
        }
    }

    #[test]
    fn skipped_worker_http_paths_are_recognized_by_the_remote_transport() {
        assert_eq!(skipped_ref(&format!("/v1/audio/conversations/{OTHER}/skipped")), Some(OTHER));
        assert_eq!(skipped_ref("/v1/audio/skipped"), None);
        assert_eq!(skipped_ref("/v1/audio/conversations/../skipped"), None);
        assert_eq!(skipped_ref(&format!("/v1/audio/conversations/{OTHER}/skipped/extra")), None);
    }

    #[tokio::test]
    async fn a_conversation_without_me_is_skipped_and_nothing_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        add_conversation(&store, OTHER, now() - 600.0, -0.3, -0.3);
        let (mut w, log, calls) = worker(dir.path(), true, json!({}));
        assert_eq!(w.run().await.unwrap(), 0);
        let paths: Vec<String> = log.borrow().iter().map(|(p, _)| p.clone()).collect();
        assert_eq!(paths, ["/v1/audio/sync?device=win-test0001&conversation_relisten=1".to_string(), format!("/v1/audio/conversations/{OTHER}/skipped")]);
        assert_eq!(calls.borrow().1, 0);
        assert_eq!(w.store.conversations().unwrap().conversations[0].status, AudioStatus::Skipped);
    }

    #[tokio::test]
    async fn recovery_skips_acoustic_echo_but_keeps_chosen_lines_an_unchosen_system_clip_repeats() {
        let dir = tempfile::tempdir().unwrap();
        let (mut w, _, _) = worker(dir.path(), true, json!({}));
        let meta = meeting(&w.store, &[
            (Track::Mic, 0.0, 3.0, 0.3), (Track::Sys, 0.0, 3.0, 0.3),
            (Track::Mic, 5.0, 3.0, 0.3), (Track::Sys, 5.0, 3.0, -0.6),
            (Track::Mic, 10.0, 3.0, 0.3),
        ], &[(10.0, 13.0)]);
        let selected = meta.segments.iter().filter(|segment| segment.track == Track::Mic).map(|segment| {
            let (fingerprint, _) = w.store.recovery_segment(&meta, &segment.file).unwrap();
            let clip = serde_json::from_value(json!({ "segment":segment, "fingerprint":fingerprint })).unwrap();
            (segment.file.clone(), clip)
        }).collect();
        let cache = w.compute_clusters(&meta, false, None, None, false).unwrap();
        let mut manual_calls = 0;
        let lines = w.speech(&meta, &cache, false, Some(SelectedSpeech { clips: &selected, recognize: &mut |_| {
            manual_calls += 1;
            Ok(Recognition { text:"明天下午三点开会".into(), confidence:None, language:None })
        }})).await.unwrap();
        assert_eq!(manual_calls, 2, "the acoustic echo was skipped before manual inference");
        assert_eq!(lines.len(), 2, "an unchosen system clip does not remove a chosen sentence by its text");
        assert_eq!(lines[0].segment.file, meta.segments[2].file);
        assert_eq!(lines[1].segment.file, meta.segments[4].file);
        assert!(w.inference.cloud_permissions.is_empty());
    }

    #[tokio::test]
    async fn review_echoed_self_does_not_authorize_ingest_outside_meetings() {
        for (system_level, meeting) in [(0.3, false), (-0.6, false), (0.3, true)] {
            let dir = tempfile::tempdir().unwrap();
            let store = make_store(dir.path());
            let start = now() - 600.0;
            let mut meta = add_conversation(&store, ME, start, 0.3, -0.3);
            let file = "sys-0001.enc";
            store.write_segment(&meta, file, &codec::encode(&vec![system_level; 96_000]).unwrap()).unwrap();
            meta.segments.push(AudioSegment::new(file.into(), Track::Sys, start, start + 6.0, -20.0));
            if meeting {
                meta.meeting_apps.push("zoom.exe".into());
            }
            store.write_metadata(&meta).unwrap();
            let (mut w, log, _) = worker(dir.path(), true, json!({}));

            assert_eq!(w.run().await.unwrap(), 0);
            let permissions = &w.inference.cloud_permissions;
            assert!(permissions.contains(&true), "eligible microphone speech can use the configured provider");
            assert!(permissions.iter().all(|&cloud| cloud), "echo references bypass the configured recognizer");
            let expected_path = if meeting { "/v1/ingest".into() } else { format!("/v1/audio/conversations/{ME}/skipped") };
            let log = log.borrow();
            assert_eq!(log.len(), 2);
            assert_eq!(log[1].0, expected_path, "system level {system_level}, meeting {meeting}");
            let expected_status = if meeting { AudioStatus::Done } else { AudioStatus::Skipped };
            assert_eq!(store.conversations().unwrap().conversations[0].status, expected_status);
        }
    }

    #[tokio::test]
    async fn review_removal_after_the_final_audio_read_prevents_ingest() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        let meta = add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        let path = store.directory(&meta).unwrap();
        let (mut w, log, calls) = worker(dir.path(), true, json!({}));
        w.inference.remove_after_transcribing = Some((2, path.clone()));

        assert_eq!(w.run().await.unwrap(), 0);
        assert_eq!(calls.borrow().1, 2, "the final segment was already read");
        assert!(!path.exists());
        assert_eq!(log.borrow().len(), 1, "only sync, with no ingest for a removed conversation");
    }

    #[tokio::test]
    async fn review_unlimited_audio_retention_sends_explicit_null_expiry() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        w.hub.sync["retention_days"] = json!(0);

        assert_eq!(w.run().await.unwrap(), 0);
        let log = log.borrow();
        let (_, body) = log.iter().find(|(path, _)| path == "/v1/ingest").unwrap();
        assert_eq!(body["records"][0]["media"][0].get("expires"), Some(&Value::Null));
    }

    #[tokio::test]
    async fn a_failure_is_recorded_as_a_fixed_word_and_retried_at_most_three_times() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        // Cluster once so the cache exists, then break the reply so the ingest is refused.
        struct Refusing(FakeHub);
        impl Hub for Refusing {
            async fn get(&self, path: &str) -> Result<Value, WorkerError> {
                self.0.get(path).await
            }
            async fn post(&self, path: &str, body: Value) -> Result<Value, WorkerError> {
                if path == "/v1/ingest" { Ok(json!({ "accepted": 0, "duplicates": 0, "rejected": [{ "index": 0, "errors": ["bad secret text"] }] })) } else { self.0.post(path, body).await }
            }
        }
        let calls = Rc::new(RefCell::new((0, 0)));
        let log = Rc::new(RefCell::new(Vec::new()));
        for round in 1..=4 {
            let mut w = Worker {
                store: make_store(dir.path()),
                hub: Refusing(FakeHub { sync: sync_reply(true), embeddings_reply: json!({}), duplicate_ingest: false, registration_available: false, answer_every_speaker: false, lines_status: 200, deferred_ingest: None, log: Rc::clone(&log) }),
                inference: FakeInference { local_progress: false, silence: false, music: None, music_calls: Vec::new(), mixed_languages: false, relisten_calls: 0, cloud_permissions: Vec::new(), remove_after_transcribing: None, calls: Rc::clone(&calls), voice: None },
                device: "win-test0001".into(),
                report: Box::new(|_| {}),
                peak_memory: || 0,
                uploaded: false,
                remote: false,
                new_recordings_done: || {},
            };
            let failures = w.run().await.unwrap();
            let meta = w.store.conversations().unwrap().conversations.remove(0);
            if round <= 3 {
                assert_eq!(failures, 1, "round {round}");
                assert_eq!(meta.status, AudioStatus::Failed);
                assert_eq!(meta.error.as_deref(), Some(FAILURE_TEXT));
                assert_eq!(meta.attempts, Some(round));
            } else {
                assert_eq!(failures, 0, "no fourth attempt");
            }
        }
    }

    #[tokio::test]
    async fn a_service_that_is_away_does_not_use_up_a_conversations_attempts() {
        struct Away(u16);
        impl Hub for Away {
            async fn get(&self, _: &str) -> Result<Value, WorkerError> {
                Ok(sync_reply(true))
            }
            async fn post(&self, _: &str, _: Value) -> Result<Value, WorkerError> {
                Err(WorkerError::Http(self.0))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        add_conversation(&make_store(dir.path()), ME, now() - 600.0, 0.3, -0.3);
        for status in [0, 502] {
            let mut w = Worker {
                store: make_store(dir.path()),
                hub: Away(status),
                inference: FakeInference { local_progress: false, silence: false, music: None, music_calls: Vec::new(), mixed_languages: false, relisten_calls: 0, cloud_permissions: Vec::new(), remove_after_transcribing: None, calls: Rc::default(), voice: None },
                device: "win-test0001".into(),
                report: Box::new(|_| {}),
                peak_memory: || 0,
                uploaded: false,
                remote: false,
                new_recordings_done: || {},
            };
            assert!(matches!(w.run().await, Err(WorkerError::Http(s)) if s == status));
            let meta = w.store.conversations().unwrap().conversations.remove(0);
            assert_eq!((meta.status, meta.attempts), (AudioStatus::Closed, None));
        }
        // A refusal (4xx) is the conversation's own problem and counts.
        let mut w = Worker {
            store: make_store(dir.path()),
            hub: Away(400),
            inference: FakeInference { local_progress: false, silence: false, music: None, music_calls: Vec::new(), mixed_languages: false, relisten_calls: 0, cloud_permissions: Vec::new(), remove_after_transcribing: None, calls: Rc::default(), voice: None },
            device: "win-test0001".into(),
            report: Box::new(|_| {}),
            peak_memory: || 0,
            uploaded: false,
            remote: false,
            new_recordings_done: || {},
        };
        assert_eq!(w.run().await.unwrap(), 1);
        assert_eq!(w.store.conversations().unwrap().conversations[0].attempts, Some(1));
    }

    #[tokio::test]
    async fn a_conversation_deleted_mid_run_is_neither_failed_nor_brought_back() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        let meta = add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        let (mut w, _, _) = worker(dir.path(), true, json!({}));
        // Retention removes the directory between the inventory and the processing.
        let gone = w.store.directory(&meta).unwrap();
        std::fs::remove_dir_all(&gone).unwrap();
        let mut copy = meta.clone();
        let error = w.process(&mut copy, &parse_sync(&sync_reply(true)).unwrap(), false).await.unwrap_err();
        assert!(matches!(error, WorkerError::Gone), "{error:?}");
        assert!(!gone.exists(), "the directory must not come back");
    }

    #[tokio::test]
    async fn conversations_waiting_to_be_deleted_are_not_uploaded() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        let (mut w, log, _) = worker(dir.path(), true, json!({}));
        w.hub.sync = json!({ "retention_days": 7, "purge_before": null, "voiceprint": { "vector": me_vector(), "threshold": 0.49 }, "sample_requests": [], "delete_conversations": [ME] });
        w.run().await.unwrap();
        assert_eq!(log.borrow().len(), 1, "only the sync call");
    }

    #[tokio::test]
    async fn a_sample_request_uploads_the_loudest_stretch_of_that_speaker_as_wav() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        let (mut first, _, _) = worker(dir.path(), false, json!({ "speakers": [{ "local": "S1", "speaker_id": "sp1", "label": "a", "is_me": false }, { "local": "S2", "speaker_id": "sp2", "label": "b", "is_me": false }] }));
        first.run().await.unwrap();
        let (mut w, log, _) = worker(dir.path(), false, json!({ "speakers": [{ "local": "S1", "speaker_id": "sp1", "label": "a", "is_me": false }, { "local": "S2", "speaker_id": "sp2", "label": "b", "is_me": false }] }));
        w.hub.sync = json!({ "retention_days": 7, "purge_before": null, "delete_conversations": [], "voiceprint": null,
            "sample_requests": [{ "id": "req1", "speaker_id": "sp1", "conversation_ref": ME, "local": "S1" }] });
        assert_eq!(w.run().await.unwrap(), 0);
        let log = log.borrow();
        let upload = log.iter().find(|(p, _)| p == "/v1/audio/samples").expect("samples upload");
        assert_eq!(upload.1["request_id"], "req1");
        let clip = &upload.1["clips"][0];
        assert_eq!(clip["mime"], "audio/wav");
        use base64::Engine;
        let wav = base64::engine::general_purpose::STANDARD.decode(clip["data"].as_str().unwrap()).unwrap();
        assert_eq!(&wav[..4], b"RIFF");
        assert!(wav.len() <= 44 + 160_000 * 2, "at most ten seconds");
    }

    #[test]
    fn sync_replies_are_validated_strictly() {
        assert!(parse_sync(&sync_reply(true)).unwrap().voiceprint.is_some());
        for bad in [
            json!({ "retention_days": 366, "delete_conversations": [] }),
            json!({ "retention_days": 7 }),
            json!({ "retention_days": 7, "delete_conversations": [], "voiceprint": { "vector": [1.0, 0.0], "threshold": 0.5 } }),
            json!({ "retention_days": 7, "delete_conversations": [], "voiceprint": { "vector": vec![0.1; 512], "threshold": 2 } }),
            json!({ "retention_days": 7, "delete_conversations": [], "purge_before": "yesterday" }),
        ] {
            assert!(parse_sync(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_http_hub_only_talks_to_the_local_service() {
        assert!(HttpHub::new("http://127.0.0.1:4000", "t".into()).is_ok());
        assert!(HttpHub::new("http://localhost:4000", "t".into()).is_ok());
        for bad in ["https://127.0.0.1:4000", "http://example.com", "http://user:pw@127.0.0.1:4000", "nonsense"] {
            assert!(HttpHub::new(bad, "t".into()).is_err(), "{bad}");
        }
    }
    #[tokio::test]
    async fn offline_preview_survives_restart_and_respects_fresh_deletes() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path());
        add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
        let (mut first, log, _) = worker(dir.path(), true, json!({}));
        store.save_voice(&first.device, &first.hub.sync).unwrap();
        assert!(store.offline_voice("other").is_none());
        first.remote = true;
        first.hub.sync = json!({ "fixture_offline": true });
        assert_eq!(first.run().await.unwrap(), 0);
        let meta = store.conversations().unwrap().conversations.remove(0);
        assert_eq!(meta.status, AudioStatus::Closed);
        assert!(store.preview(&meta, &first.device).unwrap()["body"].as_str().unwrap().len() > 0);
        assert_eq!(log.borrow().len(), 1);
        assert!(first.inference.cloud_permissions.iter().all(|permit| !*permit));
        let (mut restart, log, _) = worker(dir.path(), true, json!({}));
        restart.remote = true;
        restart.hub.sync["delete_conversations"] = json!([ME]);
        restart.run().await.unwrap();
        assert!(store.preview(&meta, &first.device).is_none());
        assert_eq!(log.borrow().len(), 1);
        restart.hub.sync["delete_conversations"] = json!([]);
        restart.run().await.unwrap();
        assert_eq!(log.borrow().iter().filter(|(op,_)| op=="/v1/ingest").count(), 1);
        assert_eq!(store.conversations().unwrap().conversations[0].status, AudioStatus::Done);
    }

}
