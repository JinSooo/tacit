//! The transcription run (port of `collector/Sources/AudioWorker/Worker.swift`): one pass over the
//! conversations in `closed`, `failed` (under 3 attempts) and, once "me" is known, `waiting_me`; then the
//! listening-sample requests. Runs in its own process (`Tacit.exe audio-worker`), started by the collector in
//! batches and gone when done.
//!
//! Left out on purpose: the Mac's re-labelling of old records (`/v1/audio/lines`): Windows has no records
//! written under older rules.

use super::logic::{self, Decision, LocalSpeaker, TranscriptLine, VoiceWindow, EMBEDDING_DIM};
use crate::audio::logic::{parse_time, AudioMetadata, AudioSegment, AudioStatus, Track};
use crate::audio::store::{AudioStore, StoreError};
use crate::redaction::redact_record;
use crate::uploader::DeliveryReceipt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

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
            WorkerError::Response => "service_reply".to_string(),
            WorkerError::Cache => "cache".to_string(),
            WorkerError::RecordTooLarge => "record_too_large".to_string(),
            WorkerError::Gone => "gone".to_string(),
            WorkerError::RecoveryExpired => "recovery_expired".to_string(),
            WorkerError::RecoveryNoSpeech => "recovery_no_speech".to_string(),
            WorkerError::RecoveryUnconfirmedSelection => "recovery_unconfirmed_selection".to_string(),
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

#[derive(Debug, Clone, PartialEq)]
pub struct Recognition {
    pub text: String,
    pub confidence: Option<f64>,
    pub language: Option<String>,
}

pub trait Inference {
    /// L2-normalised 512-dimensional voiceprint.
    fn embedding(&mut self, samples: &[f32]) -> Result<Vec<f32>, InferenceError>;
    fn transcribe(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError>;
}

pub(crate) type RecognizeClip<'a> = dyn FnMut(&[f32]) -> Result<Recognition, InferenceError> + 'a;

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
        let resp: Value = serde_json::from_str(line.trim()).map_err(|_| WorkerError::Response)?;
        if resp.get("id").and_then(Value::as_u64) != Some(id) {
            return Err(WorkerError::Response);
        }
        let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0) as u16;
        if resp.get("ok").and_then(Value::as_bool) != Some(true) || !(200..300).contains(&status) {
            return Err(WorkerError::Http(status));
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
        let op = if path.starts_with("/v1/audio/sync") {
            "audio.sync"
        } else {
            return Err(WorkerError::Arguments);
        };
        self.call(op, json!({}))
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value, WorkerError> {
        if let Some(reference) = skipped_ref(path) {
            return self.call("audio.skipped", json!({ "conversation_ref": reference }));
        }
        let op = match path {
            "/v1/audio/embeddings" => "audio.embeddings",
            "/v1/audio/samples" => "audio.samples",
            "/v1/audio/lines" => "audio.lines",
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
}

#[derive(Debug, Clone, PartialEq)]
pub struct Voiceprint {
    pub vector: Vec<f32>,
    pub threshold: f64,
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
    Ok(Sync { retention_days, voiceprint, sample_requests, purge_before, delete_conversations })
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
}

fn sort_segments(meta: &mut AudioMetadata) {
    meta.segments.sort_by(|a, b| {
        let (x, y) = (parse_time(&a.t_start).unwrap_or(0.0), parse_time(&b.t_start).unwrap_or(0.0));
        x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.file.cmp(&b.file))
    });
}

fn now_seconds() -> f64 {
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

    fn clustered(&mut self, meta: &AudioMetadata) -> Result<SpeakerCache, WorkerError> {
        if let Some(cache) = self.cached(meta)? {
            if cache.version == CACHE_VERSION {
                return Ok(cache);
            }
        }
        let cache = self.compute_clusters(meta)?;
        self.save(meta, &cache)?;
        Ok(cache)
    }

    /// Voiceprint of every 3 s window, grouped per track, consolidated; short segments get the nearest speaker.
    fn compute_clusters(&mut self, meta: &AudioMetadata) -> Result<SpeakerCache, WorkerError> {
        let mut windows: Vec<VoiceWindow> = Vec::new();
        let mut speakers: Vec<LocalSpeaker> = Vec::new();
        let mut short: Vec<(usize, usize, Vec<f32>)> = Vec::new();
        for (index, segment) in meta.segments.iter().enumerate() {
            let samples = self.audio(meta, segment)?;
            let found = logic::windows(samples.len(), index);
            for mut window in found.clone() {
                let vector = self.inference.embedding(&samples[window.offset..window.offset + window.count])?;
                window.local = logic::assign(&vector, segment.track, window.count as f64 / 16_000.0, &mut speakers);
                windows.push(window);
            }
            // Under 1.5 s there is no stable voiceprint: keep it, and decide who it was after consolidation.
            if found.is_empty() && samples.len() >= logic::SHORT_SEGMENT_SAMPLES {
                short.push((index, samples.len(), self.inference.embedding(&samples)?));
            }
        }
        logic::apply(&logic::consolidate_default(&speakers), &mut windows, &mut speakers);
        for (index, count, vector) in short {
            if let Some(local) = logic::nearest(&vector, meta.segments[index].track, &speakers, 0.3) {
                windows.push(VoiceWindow { segment: index, offset: 0, count, local });
            }
        }
        Ok(SpeakerCache { segments: meta.segments.clone(), windows, speakers, hub: Vec::new(), version: CACHE_VERSION })
    }

    /// Mic segments that are really loudspeaker sound (the same voice as the system sound playing at that time).
    fn bleed_segments(&mut self, meta: &AudioMetadata, windows: &[VoiceWindow]) -> Result<BTreeSet<usize>, WorkerError> {
        let mut sys_voice: HashMap<usize, Option<Vec<f32>>> = HashMap::new();
        let mut out = BTreeSet::new();
        for (i, segment) in meta.segments.iter().enumerate().filter(|(_, s)| s.track == Track::Mic) {
            let (a, b) = (parse_time(&segment.t_start).unwrap_or(0.0), parse_time(&segment.t_end).unwrap_or(0.0));
            let overlapping: Vec<usize> = meta
                .segments
                .iter()
                .enumerate()
                .filter(|(_, s)| s.track == Track::Sys && a < parse_time(&s.t_end).unwrap_or(0.0) && parse_time(&s.t_start).unwrap_or(0.0) < b)
                .map(|(j, _)| j)
                .collect();
            if overlapping.is_empty() {
                continue;
            }
            let samples = self.audio(meta, segment)?;
            if samples.len() < logic::SHORT_SEGMENT_SAMPLES {
                continue;
            }
            let mic = self.inference.embedding(&samples)?;
            let mut sys = Vec::new();
            for j in overlapping {
                if let std::collections::hash_map::Entry::Vacant(slot) = sys_voice.entry(j) {
                    let audio = self.audio(meta, &meta.segments[j])?;
                    slot.insert(if audio.len() >= logic::SHORT_SEGMENT_SAMPLES { Some(self.inference.embedding(&audio)?) } else { None });
                }
                if let Some(Some(v)) = sys_voice.get(&j) {
                    sys.push(v.clone());
                }
            }
            if logic::is_bleed(&mic, &sys) {
                out.insert(i);
            }
        }
        // In a meeting every segment has to hit the voiceprint on its own: a speaker whose other segments look
        // like echo is not hidden along with them.
        Ok(if meta.meeting_apps.is_empty() { logic::expand_bleed_default(&out, windows, &meta.segments) } else { out })
    }

    fn transcribe(&mut self, meta: &AudioMetadata, windows: &[VoiceWindow], skipping: &BTreeSet<usize>,
        mut selected: Option<SelectedSpeech<'_>>) -> Result<Vec<TranscriptLine>, WorkerError> {
        let meeting = !meta.meeting_apps.is_empty();
        let mut lines = Vec::new();
        for (i, segment) in meta.segments.iter().enumerate() {
            // Outside meetings the system track only helps remove echo; it never reaches the record.
            if !meeting && segment.track == Track::Sys && !logic::overlaps_mic(segment, &meta.segments) {
                continue;
            }
            if skipping.contains(&i) {
                continue;
            }
            let (samples, recognition) = if let Some(selected) = selected.as_mut() {
                let Some(clip) = selected.clips.get(&segment.file) else { continue };
                let samples = crate::audio::recovery::read_exact(&self.store, meta, clip)
                    .map_err(|_| WorkerError::RecoveryExpired)?;
                let recognition = (selected.recognize)(&samples)?;
                (samples, recognition)
            } else {
                let samples = self.audio(meta, segment)?;
                let recognition = self.inference.transcribe(&samples)?;
                (samples, recognition)
            };
            // A timestamp and speaker prefix delimit each turn in the hub's plain-text format.
            let text = recognition.text.split(['\r', '\n', '\x0b', '\x0c', '\u{85}', '\u{2028}', '\u{2029}'])
                .map(str::trim).filter(|line| !line.is_empty()).collect::<Vec<_>>().join(" ");
            if !text.is_empty() {
                lines.push(TranscriptLine {
                    segment: segment.clone(),
                    local: logic::majority(&logic::windows_of(windows, i)),
                    text,
                    confidence: recognition.confidence,
                    language: recognition.language,
                    clip_seconds: Some(samples.len() as f64 / 16_000.0),
                });
            }
        }
        Ok(lines)
    }

    fn speech(&mut self, meta: &AudioMetadata, cache: &SpeakerCache,
        selected: Option<SelectedSpeech<'_>>) -> Result<Vec<TranscriptLine>, WorkerError> {
        let meeting = !meta.meeting_apps.is_empty();
        let candidates = self.bleed_segments(meta, &cache.windows)?;
        let nothing = BTreeSet::new();
        let lines = self.transcribe(meta, &cache.windows, if meeting { &nothing } else { &candidates }, selected)?;
        let bleed = logic::confirmed_bleed(&candidates, &meta.segments, &lines, meeting);
        let hidden: BTreeSet<_> = bleed.iter().map(|i| meta.segments[*i].file.as_str()).collect();
        let kept = if meeting { lines.into_iter().filter(|l| !hidden.contains(l.segment.file.as_str())).collect() }
            else { logic::remove_echo(lines) };
        Ok(logic::clean_transcript(kept.into_iter().filter(|line| meeting || line.segment.track == Track::Mic).collect()))
    }

    async fn upload_embeddings(&mut self, meta: &AudioMetadata, cache: &mut SpeakerCache) -> Result<(), WorkerError> {
        let meeting = !meta.meeting_apps.is_empty();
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

    async fn process(&mut self, meta: &mut AudioMetadata, sync: &Sync) -> Result<(), WorkerError> {
        sort_segments(meta);
        let mut cache = self.clustered(meta)?;
        let meeting = !meta.meeting_apps.is_empty();
        // Until "me" is known the voiceprints go up for the one-time confirmation; afterwards roles are decided here.
        if sync.voiceprint.is_none() {
            self.upload_embeddings(meta, &mut cache).await?;
            self.save(meta, &cache)?;
        }
        let voiceprint = sync.voiceprint.as_ref();
        let mut next = logic::decision(&cache.speakers, voiceprint.map(|v| v.vector.as_slice()), voiceprint.map_or(1.0, |v| v.threshold), meeting);
        let mut transcript_device = None;
        if let (Decision::Done, Some(voiceprint)) = (next, voiceprint) {
            let mut labels: HashMap<String, String> = HashMap::from([(String::new(), "对方".to_string())]);
            for speaker in &cache.speakers {
                labels.insert(speaker.local.clone(), if logic::is_self(speaker, &voiceprint.vector, voiceprint.threshold) { "我" } else { "对方" }.to_string());
            }
            let speech = self.speech(meta, &cache, None)?;
            if !meeting && !speech.iter().any(|line| labels.get(&line.local).is_some_and(|label| label == "我")) {
                next = Decision::Skipped;
            } else {
                let record = logic::record(meta, &self.device, &speech, &labels, sync.retention_days);
                if record.body.chars().count() > logic::MAX_BODY_SCALARS {
                    return Err(WorkerError::RecordTooLarge);
                }
                // Secrets never leave the machine in a record: the same rules as every other source.
                let record = redact_record(&record);
                let has_transcript = !record.body.trim().is_empty();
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
                        }
                    }
                    _ => return Err(WorkerError::Response),
                }
            }
        }
        if next == Decision::Skipped {
            self.hub.post(&format!("/v1/audio/conversations/{}/skipped", meta.id), json!({})).await?;
        }
        let mut completed = meta.clone();
        completed.transition(next.status(), now_seconds(), None).map_err(|_| WorkerError::Response)?;
        completed.transcript_device = transcript_device;
        self.store.update_metadata(&completed)?;
        *meta = completed;
        Ok(())
    }

    /// One listening sample for a request: the loudest continuous stretch (up to 10 s) of that speaker, taken from
    /// the three loudest segments, normalised so it can be heard. Quiet far-away voices make useless samples.
    async fn sample(&mut self, meta: &AudioMetadata, request: &SampleRequest) -> Result<(), WorkerError> {
        let Some(cache) = self.cached(meta)?.filter(|c| c.version == CACHE_VERSION) else { return Ok(()) };
        if !cache.hub.iter().any(|s| s.local == request.local && s.speaker_id == request.speaker_id) {
            return Ok(());
        }
        let mut candidates: Vec<usize> = (0..meta.segments.len())
            .filter(|i| cache.windows.iter().any(|w| w.segment == *i && w.local == request.local && w.count >= 24_000))
            .collect();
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
        let cache = self.compute_clusters(&context)?;
        let speech = self.speech(&context, &cache, Some(SelectedSpeech { clips: &selected, recognize }))?;
        if speech.is_empty() { return Err(WorkerError::RecoveryNoSpeech); }
        let mut labels = HashMap::from([(String::new(), "未知说话人".to_string())]);
        for speaker in &cache.speakers {
            let is_me = sync.voiceprint.as_ref().is_some_and(|v| logic::is_self(speaker, &v.vector, v.threshold));
            labels.insert(speaker.local.clone(), if is_me { "我" } else { "对方" }.into());
        }
        let fresh = parse_sync(&self.hub.get(&sync_path).await?)?;
        if !allowed_by_policy(&fresh, &original) { return Err(WorkerError::RecoveryExpired); }
        resolve(&self.store, selection).map_err(|_| WorkerError::RecoveryExpired)?;
        let mut record_meta = original.clone();
        record_meta.segments.retain(|clip| selected.contains_key(&clip.file));
        let record = logic::record(&record_meta, &self.device, &speech, &labels, fresh.retention_days);
        if record.body.chars().count() > logic::MAX_BODY_SCALARS { return Err(WorkerError::RecordTooLarge); }
        let record = redact_record(&record);
        let reply = self.hub.post("/v1/ingest", json!({ "device": self.device, "records": [record], "verify_audio_duplicate": true })).await?;
        let bytes = serde_json::to_vec(&reply).map_err(|_| WorkerError::Response)?;
        let receipt = DeliveryReceipt::parse(&bytes, 1).filter(|r| r.rejected.is_empty()).ok_or(WorkerError::Response)?;
        if receipt.accepted == 0 && reply["verified_duplicates"].as_u64() != Some(1) {
            return Err(WorkerError::RecoveryUnconfirmedSelection);
        }
        let mut completed = original;
        completed.finish_recovery(now_seconds()).map_err(|_| WorkerError::Response)?;
        self.store.update_metadata(&completed)?;
        Ok(())
    }

    /// Returns the number of failures (the process exits 1 when there were any).
    pub async fn run(&mut self) -> Result<u32, WorkerError> {
        let sync = parse_sync(&self.hub.get(&format!("/v1/audio/sync?device={}", self.device)).await?)?;
        let mut all = self.store.conversations()?.conversations;
        all.sort_by(|a, b| parse_time(&a.t_start).partial_cmp(&parse_time(&b.t_start)).unwrap_or(std::cmp::Ordering::Equal));
        let mut failures = 0;
        let unwanted = |meta: &AudioMetadata| {
            sync.delete_conversations.contains(&meta.id) || crate::audio::logic::should_delete(meta, now_seconds(), sync.retention_days, sync.purge_before)
        };
        for mut meta in all.iter().cloned() {
            let due = match meta.status {
                AudioStatus::Closed => true,
                AudioStatus::Failed => meta.attempts.unwrap_or(0) < 3,
                AudioStatus::WaitingMe => sync.voiceprint.is_some(),
                _ => false,
            };
            // Deleting is the collector's job after this run; a conversation waiting to go is never uploaded.
            if !due || unwanted(&meta) {
                continue;
            }
            let started = std::time::Instant::now();
            let mut failure = String::new();
            match self.process(&mut meta, &sync).await {
                Ok(()) => {}
                // Retention removed it while it was being read: nothing to report, nothing to bring back.
                Err(WorkerError::Gone) => continue,
                // The service is away or failing (restarting, busy): the conversation did nothing wrong. It keeps its
                // status and its attempts, and the run ends; the collector starts another one later.
                Err(error @ WorkerError::Http(0 | 500..)) => return Err(error),
                Err(error) => {
                    failures += 1;
                    failure = error.category();
                    // The underlying error can carry request content or transcript text: only a fixed word is stored.
                    if meta.transition(AudioStatus::Failed, now_seconds(), Some(FAILURE_TEXT.into())).is_ok() {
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
        }
        // The first voiceprints of a new voice make the service ask for listening samples; answering them in this
        // run (not ten minutes later) lets the question to the user come with something to listen to.
        let requests = if self.uploaded {
            match self.hub.get(&format!("/v1/audio/sync?device={}", self.device)).await.and_then(|v| parse_sync(&v)) {
                Ok(fresh) => fresh.sample_requests,
                Err(_) => sync.sample_requests.clone(),
            }
        } else {
            sync.sample_requests.clone()
        };
        for request in &requests {
            let Some(mut meta) = all.iter().find(|m| m.id == request.conversation_ref && m.status != AudioStatus::Open && m.manually_recovered != Some(true)).cloned() else { continue };
            if unwanted(&meta) {
                continue;
            }
            sort_segments(&mut meta);
            match self.sample(&meta, request).await {
                Ok(()) | Err(WorkerError::Gone) => {}
                Err(_) => {
                    failures += 1;
                    (self.report)(format!("{} sample_failed", meta.id));
                }
            }
        }
        Ok(failures)
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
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
        log: Rc<RefCell<Vec<(String, Value)>>>,
    }

    impl Hub for FakeHub {
        async fn get(&self, path: &str) -> Result<Value, WorkerError> {
            self.log.borrow_mut().push((path.to_string(), Value::Null));
            Ok(self.sync.clone())
        }

        async fn post(&self, path: &str, body: Value) -> Result<Value, WorkerError> {
            self.log.borrow_mut().push((path.to_string(), body.clone()));
            Ok(match path {
                "/v1/audio/embeddings" => self.embeddings_reply.clone(),
                "/v1/ingest" if self.duplicate_ingest => json!({ "accepted": 0, "duplicates": 1, "rejected": [] }),
                "/v1/ingest" => json!({ "accepted": 1, "duplicates": 0, "rejected": [] }),
                _ => json!({}),
            })
        }
    }

    /// Voice A is a constant +0.3 signal, voice B a constant −0.3; the "text" is chosen by the signal.
    struct FakeInference {
        silence: bool,
        remove_after_transcribing: Option<(usize, std::path::PathBuf)>,
        calls: Rc<RefCell<(usize, usize)>>,
    }

    fn direction(samples: &[f32]) -> Vec<f32> {
        let mut v = vec![0.0f32; EMBEDDING_DIM];
        if samples.iter().sum::<f32>() >= 0.0 { v[0] = 1.0 } else { v[1] = 1.0 }
        v
    }

    impl Inference for FakeInference {
        fn embedding(&mut self, samples: &[f32]) -> Result<Vec<f32>, InferenceError> {
            self.calls.borrow_mut().0 += 1;
            Ok(direction(samples))
        }

        fn transcribe(&mut self, samples: &[f32]) -> Result<Recognition, InferenceError> {
            self.calls.borrow_mut().1 += 1;
            if let Some((after, path)) = &self.remove_after_transcribing {
                if self.calls.borrow().1 == *after {
                    std::fs::remove_dir_all(path).unwrap();
                }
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
            hub: FakeHub { sync: sync_reply(voiceprint), embeddings_reply: embeddings, duplicate_ingest: false, log: Rc::clone(&log) },
            inference: FakeInference { silence: false, remove_after_transcribing: None, calls: Rc::clone(&calls) },
            device: "win-test0001".into(),
            report: Box::new(|_| {}),
            peak_memory: || 0,
            uploaded: false,
        };
        (w, log, calls)
    }

    fn now() -> f64 {
        now_seconds()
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
        assert_eq!(paths, ["/v1/audio/sync?device=win-test0001", "/v1/audio/embeddings", "/v1/audio/sync?device=win-test0001"]);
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
        add_conversation(&store, ME, now() - 600.0, 0.3, -0.3);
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
        assert!(lines[1].contains("对方：好的我会准时到"), "{lines:?}");
        assert!(record["title"].as_str().unwrap().ends_with("· 我、对方"));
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
        assert_eq!(paths, ["/v1/audio/sync?device=win-test0001".to_string(), format!("/v1/audio/conversations/{OTHER}/skipped")]);
        assert_eq!(calls.borrow().1, 0);
        assert_eq!(w.store.conversations().unwrap().conversations[0].status, AudioStatus::Skipped);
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
                hub: Refusing(FakeHub { sync: sync_reply(true), embeddings_reply: json!({}), duplicate_ingest: false, log: Rc::clone(&log) }),
                inference: FakeInference { silence: false, remove_after_transcribing: None, calls: Rc::clone(&calls) },
                device: "win-test0001".into(),
                report: Box::new(|_| {}),
                peak_memory: || 0,
                uploaded: false,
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
                inference: FakeInference { silence: false, remove_after_transcribing: None, calls: Rc::default() },
                device: "win-test0001".into(),
                report: Box::new(|_| {}),
                peak_memory: || 0,
                uploaded: false,
            };
            assert!(matches!(w.run().await, Err(WorkerError::Http(s)) if s == status));
            let meta = w.store.conversations().unwrap().conversations.remove(0);
            assert_eq!((meta.status, meta.attempts), (AudioStatus::Closed, None));
        }
        // A refusal (4xx) is the conversation's own problem and counts.
        let mut w = Worker {
            store: make_store(dir.path()),
            hub: Away(400),
            inference: FakeInference { silence: false, remove_after_transcribing: None, calls: Rc::default() },
            device: "win-test0001".into(),
            report: Box::new(|_| {}),
            peak_memory: || 0,
            uploaded: false,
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
        let error = w.process(&mut copy, &parse_sync(&sync_reply(true)).unwrap()).await.unwrap_err();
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
}
