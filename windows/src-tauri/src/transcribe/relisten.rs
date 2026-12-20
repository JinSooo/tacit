//! Second-pass reading copy. Sentence coordinates are authenticated by the audio store.
use super::{
    logic::{self, TranscriptLine},
    worker::{self, Hub, Inference, Sync, Worker, WorkerError},
};
use crate::audio::logic::{parse_time, ulid, AudioMetadata, AudioStatus};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::OnceLock;

const MEMBERS: &str = "/v1/audio/conversation-relisten/members";
const SET: &str = "/v1/audio/conversation-relisten";
const QUIET_SECONDS: f64 = 600.0;

pub(super) fn terms(reply: &Value) -> Vec<String> {
    reply["transcription_terms"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(24)
        .map(str::to_owned)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct Index {
    lines: Vec<Line>,
    body_digest: [u8; 32],
    pending: Option<Pending>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
struct Line {
    file: String,
    clock: String,
    start_ms: i64,
    frames: usize,
    #[serde(default)]
    first_frame: usize,
    language: Option<String>,
    speaker: Option<String>,
}

impl Line {
    fn samples<'a>(&self, decoded: &'a [f32]) -> Option<&'a [f32]> {
        decoded.get(self.first_frame..self.first_frame.checked_add(self.frames)?)
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
struct Pending {
    initially_collapsed: BTreeSet<usize>,
    initial_batch: String,
    initial_sent: bool,
    final_batch: String,
    language: Option<String>,
    outcomes: BTreeMap<usize, Action>,
    final_lines: Option<BTreeMap<usize, Action>>,
}

impl Index {
    pub(super) fn new(
        meta: &AudioMetadata,
        lines: &[TranscriptLine],
        fragments: BTreeSet<usize>,
        labels: &HashMap<String, String>,
        body: &str,
        auto: bool,
    ) -> Option<Self> {
        let clock = logic::Clock::of(meta);
        let indexed = lines
            .iter()
            .map(|line| {
                Some(Line {
                    file: line.segment.file.clone(),
                    clock: clock.text(&line.segment.t_start, true),
                    start_ms: (parse_time(&line.segment.t_start)? * 1000.0).round() as i64,
                    first_frame: line.first_frame,
                    frames: (line.clip_seconds? * 16_000.0).round() as usize,
                    language: line.language.as_deref().filter(|lang| language_known(lang)).map(str::to_owned),
                    speaker: if labels.get(&line.local).is_some_and(|label| label == "我") {
                        Some("self".into())
                    } else {
                        (!line.local.is_empty()).then(|| format!("{}/{}", meta.id, line.local))
                    },
                })
            })
            .collect::<Option<Vec<_>>>()?;
        if indexed.is_empty() {
            return None;
        }
        let index = Self {
            lines: indexed,
            body_digest: Sha256::digest(body.as_bytes()).into(),
            pending: auto.then(|| Pending {
                initially_collapsed: fragments,
                initial_sent: false,
                initial_batch: ulid(),
                final_batch: ulid(),
                language: None,
                outcomes: BTreeMap::new(),
                final_lines: None,
            }),
        };
        index.originals(body)?;
        Some(index)
    }

    fn for_locators(body: &str, locators: &[super::registration::Locator]) -> Option<Self> {
        let raw = body.split('\n').collect::<Vec<_>>();
        let lines = locators.iter().enumerate().map(|(position, locator)| {
            let (clock, _) = raw.get(position)?.strip_prefix('[')?.split_once(']')?;
            chrono::NaiveTime::parse_from_str(clock, "%H:%M:%S").ok()?;
            (locator.index == position && locator.frames[0] < locator.frames[1]).then(|| Line {
                file: locator.file.clone(), clock: clock.into(), start_ms: 0,
                frames: locator.frames[1].saturating_sub(locator.frames[0]), first_frame: locator.frames[0],
                language: None, speaker: None,
            })
        }).collect::<Option<Vec<_>>>()?;
        let index = Self { lines, body_digest: Sha256::digest(body.as_bytes()).into(), pending: None };
        index.originals(body)?;
        Some(index)
    }

    fn originals<'a>(&self, body: &'a str) -> Option<Vec<&'a str>> {
        let digest: [u8; 32] = Sha256::digest(body.as_bytes()).into();
        static REDACTION: OnceLock<regex::Regex> = OnceLock::new();
        let redacted = REDACTION.get_or_init(|| regex::Regex::new(r"\[已脱敏:[^\]\r\n]+\]").unwrap());
        if redacted.is_match(body) || self.body_digest != digest || body.split('\n').count() != self.lines.len() {
            return None;
        }
        body.split('\n')
            .zip(&self.lines)
            .map(|(line, location)| {
                let rest = line.strip_prefix('[')?.strip_prefix(&location.clock)?.strip_prefix(']')?;
                let (speaker, text) = rest.split_once('：')?;
                if speaker.trim().is_empty() {
                    return None;
                }
                Some(text.trim_start_matches([' ', '\t', '\u{3000}']))
            })
            .collect()
    }

    fn last_speech(&self) -> Option<f64> {
        self.lines
            .iter()
            .map(|line| line.start_ms + (line.frames as i64 / 16))
            .max()
            .map(|ms| ms as f64 / 1000.0)
    }

    pub(super) fn pending(&self) -> bool {
        self.pending.is_some()
    }

    /// Whether a run would get anywhere: fragments the reading copy still shows, or a scene that has been quiet long
    /// enough to be listened to again.
    pub(super) fn due(&self, now: f64) -> bool {
        self.pending.as_ref().is_some_and(|pending| {
            (!pending.initial_sent && !pending.initially_collapsed.is_empty())
                || self.last_speech().is_some_and(|last| now - last >= QUIET_SECONDS)
        })
    }

    pub(crate) fn has_originals(&self, store: &crate::audio::store::AudioStore, meta: &AudioMetadata) -> bool {
        if meta.removing_original_audio == Some(true) || store.cut_fenced(meta) { return false; }
        let Ok(dir) = store.directory(meta) else { return false };
        !self.lines.is_empty()
            && self.lines.iter().all(|line| {
                line.frames > 0
                    && meta.segments.iter().any(|segment| segment.file == line.file)
                    && std::fs::symlink_metadata(dir.join(&line.file)).is_ok_and(|m| m.is_file())
            })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct Member {
    record_id: String,
    revision_id: String,
    t_start: String,
    t_end: String,
    duration_ms: Option<i64>,
}

#[derive(Deserialize)]
pub(crate) struct Members {
    members: Vec<Member>,
    revision_id: String,
    eligible: bool,
    body: Option<String>,
}

impl Members {
    fn originals<'a>(&'a self, root: &str, index: &Index) -> Option<Vec<&'a str>> {
        if self.eligible && self.revision_id == root {
            index.originals(self.body.as_deref()?)
        } else {
            None
        }
    }
}

pub(crate) async fn members(hub: &impl Hub, root: &str) -> Result<Members, WorkerError> {
    serde_json::from_value(hub.post(MEMBERS, json!({ "record_id": root })).await?).map_err(|_| WorkerError::Response)
}

pub(crate) fn fragment_index(part: &crate::segment_cut::Fragment, detail: &Members) -> Option<Index> {
    let index = Index::for_locators(detail.body.as_deref()?, &part.locators)?;
    eligible(&index, &part.record, detail).then_some(index)
}

pub(crate) fn original_index(
    store: &crate::audio::store::AudioStore, meta: &AudioMetadata, device: &str, detail: &Members,
) -> Option<Index> {
    if meta.status != AudioStatus::Done || crate::segment_cut::is_replaced(store, meta)
        || meta.transcript_device.as_deref().is_some_and(|owner| owner != device)
    {
        return None;
    }
    let index = match &meta.relisten {
        Some(index) => index.clone(),
        None => Index::for_locators(detail.body.as_deref()?, &super::registration::refinement_locators(
            store, meta, device, detail.body.as_deref()?,
        )?)?,
    };
    (eligible(&index, &meta.id, detail) && index.has_originals(store, meta)).then_some(index)
}

fn eligible(index: &Index, root: &str, detail: &Members) -> bool {
    detail.originals(root, index).is_some()
}

async fn submit(
    hub: &impl Hub,
    root: &str,
    index: &Index,
    snapshot: &Members,
    batch: &str,
    outcomes: &BTreeMap<usize, Action>,
) -> Result<(), WorkerError> {
    let originals = snapshot.originals(root, index).ok_or(WorkerError::Http(409))?;
    let mut rows = Vec::new();
    for (&position, action) in outcomes {
        let original = originals.get(position).ok_or(WorkerError::Response)?;
        match action {
            Action::Keep => {}
            Action::Collapse => rows.push(json!({ "line_index": position, "original_text": original, "collapsed": true })),
            Action::Replace(text) => rows.push(json!({ "line_index": position, "original_text": original, "replacement": text })),
        }
    }
    let reply = hub
        .post(
            SET,
            json!({ "record_id": root, "revision_id": root, "batch_id": batch, "lines": rows }),
        )
        .await?;
    reply["duplicate"].as_bool().ok_or(WorkerError::Response)?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
enum Action {
    Keep,
    Collapse,
    Replace(String),
}

impl Action {
    fn classify(text: &str, language: Option<&str>, main: &str) -> Self {
        static FILLER: OnceLock<fancy_regex::Regex> = OnceLock::new();
        static HAN: OnceLock<fancy_regex::Regex> = OnceLock::new();
        let filler = FILLER.get_or_init(|| fancy_regex::Regex::new(r"(?i)^(uh+|um+|hmm+|mm+|er+|ah+)$").unwrap());
        let han = HAN.get_or_init(|| fancy_regex::Regex::new(r"[\p{sc=Han}&&\p{L}]").unwrap());
        let only_filler = text
            .split(|c: char| !c.is_alphanumeric())
            .filter(|word| !word.is_empty())
            .all(|word| word.chars().all(|ch| "嗯啊哦噢喔呃额唉哎诶欸哈呀哼".contains(ch)) || filler.is_match(word).unwrap_or(false));
        let chinese = matches!(main, "zh" | "yue");
        let matches = language == Some(main) || chinese && (matches!(language, Some("zh" | "yue")) || han.is_match(text).unwrap_or(false));
        if matches && !only_filler {
            super::quality::line(text).map_or(Self::Collapse, |text| Self::Replace(crate::redaction::redact_string(&text).0))
        } else {
            Self::Collapse
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Segment {
    id: String,
    language: Option<String>,
    duration_ms: i64,
    speaker: Option<String>,
    start_ms: i64,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    main_language: Option<String>,
    retry_segment_ids: Vec<String>,
    keep_segment_ids: Vec<String>,
}

fn language_known(language: &str) -> bool {
    matches!(language, "zh" | "yue" | "en" | "ja" | "ko")
}

fn plan(segments: &[Segment]) -> Plan {
    let speech: Vec<_> = segments.iter().filter(|seg| seg.duration_ms > 0).collect();
    let mut durations = HashMap::new();
    let mut unknown = 0;
    for segment in &speech {
        if let Some(language) = segment.language.as_deref().filter(|lang| language_known(lang)) {
            *durations.entry(language).or_insert(0) += segment.duration_ms;
        } else {
            unknown += segment.duration_ms;
        }
    }
    let known: i64 = durations.values().sum();
    let main = durations
        .iter()
        .find(|&(_, &duration)| duration >= 5_000 && duration * 100 >= known * 75)
        .filter(|_| unknown * 100 <= (unknown + known) * 20)
        .map(|(&language, _)| language);
    let mut retry = Vec::new();
    if let Some(main) = main {
        let connected =
            |previous: usize, current: usize| speech[current].start_ms - (speech[previous].start_ms + speech[previous].duration_ms) <= 2000;
        let mut sustained = BTreeSet::new();
        let mut previous_by_speaker = HashMap::new();
        for (i, segment) in speech.iter().enumerate() {
            if i > 0 && speech[i - 1].language == segment.language && connected(i - 1, i) {
                sustained.extend([i - 1, i]);
            }
            if let Some(previous) = segment.speaker.as_deref().and_then(|speaker| previous_by_speaker.insert(speaker, i)) {
                if speech[previous].language == segment.language && connected(previous, i) {
                    sustained.extend([previous, i]);
                }
            }
        }
        for (i, segment) in speech.iter().enumerate() {
            let Some(language) = segment.language.as_deref().filter(|v| *v != main) else {
                continue;
            };
            let isolated_cantonese = main == "zh"
                && i > 0
                && i + 1 < speech.len()
                && speech[i - 1].language.as_deref() == Some("zh")
                && speech[i + 1].language.as_deref() == Some("zh")
                && connected(i - 1, i)
                && connected(i, i + 1);
            if segment.duration_ms <= 2000
                && durations.get(language).is_some_and(|duration| duration * 100 <= known * 10)
                && !sustained.contains(&i)
                && (language != "yue" || isolated_cantonese)
            {
                retry.push(segment.id.clone());
            }
        }
    }
    let keep = segments
        .iter()
        .filter(|segment| !retry.contains(&segment.id))
        .map(|segment| segment.id.clone())
        .collect();
    Plan {
        main_language: main.map(str::to_owned),
        retry_segment_ids: retry,
        keep_segment_ids: keep,
    }
}

fn retained(sync: &Sync, meta: &AudioMetadata) -> bool {
    meta.status == AudioStatus::Done && meta.removing_original_audio != Some(true) && crate::audio::recovery::allowed_by_policy(sync, meta)
}

fn terminal(error: &WorkerError) -> bool {
    matches!(error, WorkerError::Http(400 | 403 | 404 | 409 | 413))
}

impl<H: Hub, I: Inference> Worker<H, I> {
    /// Manual re-transcription updates a full root in the reading copy and uses its original lines as local hints.
    pub(super) async fn refine(
        &self,
        roots: &[String],
        mut recognize: impl FnMut(&[f32], &[String]) -> Result<worker::Recognition, worker::InferenceError>,
    ) -> Result<usize, WorkerError> {
        let query = format!("/v1/audio/sync?device={}&conversation_relisten=1", self.device);
        let terms_flag = if self.remote { "" } else { "&local_terms=1" };
        let initial = self.hub.get(&format!("{query}{terms_flag}")).await?;
        let sync = worker::parse_sync(&initial)?;
        if !sync.relisten {
            return Err(WorkerError::Response);
        }
        let vocabulary = super::quality::Vocabulary::new(&terms(&initial));
        let recordings = self
            .store
            .conversations()?
            .conversations
            .into_iter()
            .filter(|m| roots.contains(&m.id))
            .map(|meta| (meta.id.clone(), meta))
            .collect::<HashMap<_, _>>();
        let fragments = crate::segment_cut::fragment_roots(&self.store, roots);
        let mut completed = 0;
        for id in roots {
            let result = async {
                let fragment = fragments.iter().find(|(_, part)| part.record == *id);
                let meta = recordings.get(id).or_else(|| fragment.map(|(meta, _)| meta));
                let Some(meta) = meta.filter(|meta| retained(&sync, meta) && !self.store.cut_fenced(meta)) else { return Ok(false) };
                if fragment.is_some_and(|(_, part)| sync.delete_conversations.contains(&part.reference)) { return Ok(false); }
                let snapshot = members(&self.hub, id).await?;
                let index = if let Some((_, part)) = fragment { fragment_index(part, &snapshot) } else { original_index(&self.store, meta, &self.device, &snapshot) };
                let Some(index) = index.as_ref().filter(|index| index.has_originals(&self.store, meta)) else { return Ok(false) };
                let Some(originals) = snapshot.originals(id, index) else {
                    return Ok(false);
                };
                let mut outcomes = BTreeMap::new();
                for (position, (line, original)) in index.lines.iter().zip(originals).enumerate() {
                    let samples = self.store.read_segment(meta, &line.file)?;
                    let Some(samples) = line.samples(&samples) else { return Ok(false) };
                    let text = recognize(samples, &vocabulary.supported(original))?.text;
                    let Some(text) = super::quality::line(&text) else { return Ok(false) };
                    outcomes.insert(position, Action::Replace(crate::redaction::redact_string(&text).0));
                }
                let fresh = members(&self.hub, id).await?;
                let fresh_sync = worker::parse_sync(&self.hub.get(&query).await?)?;
                if !fresh_sync.relisten || !retained(&fresh_sync, meta) || fresh.body != snapshot.body || !index.has_originals(&self.store, meta) {
                    return Ok(false);
                }
                if fragment.is_some_and(|(_, part)| fresh_sync.delete_conversations.contains(&part.reference)) { return Ok(false); }
                submit(&self.hub, id, index, &fresh, &ulid(), &outcomes).await?;
                if fragment.is_none() && meta.relisten.is_some() { self.clear_pending(&mut meta.clone()); }
                Ok(true)
            }
            .await;
            match result {
                Ok(true) => completed += 1,
                Ok(false) => {}
                Err(error @ WorkerError::Inference(worker::InferenceError::Models | worker::InferenceError::Library)) if completed == 0 => {
                    return Err(error)
                }
                Err(_) => eprintln!("manual_transcription_skipped"),
            }
        }
        Ok(completed)
    }

    /// The Mac's transient index: while relistening is off, the fragments of this first pass still fold in the
    /// readable version. Nothing is saved, so no later pass can reach the audio again.
    pub(super) async fn publish_transient(&self, meta: &AudioMetadata, index: &Index) -> Result<(), WorkerError> {
        if meta.removing_original_audio == Some(true) { return Ok(()); }
        let Some(pending) = index.pending.as_ref().filter(|p| !p.initial_sent && !p.initially_collapsed.is_empty()) else {
            return Ok(());
        };
        let detail = members(&self.hub, &meta.id).await?;
        let outcomes = pending.initially_collapsed.iter().map(|&i| (i, Action::Collapse)).collect();
        submit(&self.hub, &meta.id, index, &detail, &pending.initial_batch, &outcomes).await
    }

    pub(super) async fn publish_initial(&self, meta: &mut AudioMetadata) -> Result<(), WorkerError> {
        if !self.store.allows_relisten() || meta.removing_original_audio == Some(true) { return Ok(()); }
        let Some(index) = meta.relisten.as_ref() else { return Ok(()) };
        let Some(pending) = index.pending.as_ref().filter(|p| !p.initial_sent && !p.initially_collapsed.is_empty()) else {
            return Ok(());
        };
        let detail = members(&self.hub, &meta.id).await?;
        if !self.store.allows_relisten() { return Ok(()); }
        let outcomes = pending.initially_collapsed.iter().map(|&i| (i, Action::Collapse)).collect();
        submit(&self.hub, &meta.id, index, &detail, &pending.initial_batch, &outcomes).await?;
        if let Some(pending) = meta.relisten.as_mut().and_then(|index| index.pending.as_mut()) {
            pending.initial_sent = true;
        }
        self.store.update_metadata(meta)?;
        Ok(())
    }

    pub(super) async fn settle_relisten(&mut self, sync: &Sync, known: &BTreeSet<String>) {
        let Ok(scan) = self.store.conversations() else { return };
        let mut by_root = BTreeMap::new();
        for mut meta in scan.conversations.into_iter().filter(|meta| meta.relisten.is_some()) {
            // Another backend's recordings in the shared folder wait for that backend.
            if self.store.cut_fenced(&meta) || meta.transcript_device.as_ref().is_some_and(|device| *device != self.device) {
                continue;
            }
            if retained(sync, &meta) {
                by_root.insert(meta.id.clone(), meta);
            } else if meta.status == AudioStatus::Done && meta.relisten.as_ref().is_some_and(Index::pending) {
                self.clear_pending(&mut meta);
            }
        }
        let roots: Vec<_> = by_root
            .iter()
            .filter(|(_, meta)| meta.relisten.as_ref().is_some_and(Index::pending))
            .map(|(root, _)| root.clone())
            .collect();
        let mut handled = BTreeSet::new();
        for root in roots {
            if !self.store.allows_relisten() { break; }
            if handled.contains(&root) {
                continue;
            }
            let result = async {
                let meta = by_root.get_mut(&root).ok_or(WorkerError::Gone)?;
                self.publish_initial(meta).await?;
                if meta
                    .relisten
                    .as_ref()
                    .and_then(Index::last_speech)
                    .is_none_or(|last| worker::now_seconds() - last < QUIET_SECONDS)
                {
                    return Ok(());
                }
                let snapshot = members(&self.hub, &root).await?;
                if !snapshot.eligible {
                    return Err(WorkerError::Http(409));
                }
                handled.extend(snapshot.members.iter().map(|member| member.record_id.clone()));
                self.settle_scene(&root, &snapshot, &mut by_root, known).await
            }
            .await;
            self.inference.end_relisten();
            if let Err(error) = result {
                if matches!(error, WorkerError::DeliveryPaused) { break; }
                if terminal(&error) {
                    if let Some(meta) = by_root.get_mut(&root) {
                        self.clear_pending(meta);
                    }
                } else {
                    eprintln!("relisten_scene_deferred");
                }
            }
        }
    }

    fn clear_pending(&self, meta: &mut AudioMetadata) {
        if let Some(index) = &mut meta.relisten {
            index.pending = None;
        }
        let _ = self.store.update_metadata(meta);
    }

    fn recording_has_priority(&self, known: &BTreeSet<String>, latest: f64) -> bool {
        !self.store.allows_relisten() || self.store.conversations().map_or(true, |scan| {
            scan.conversations.iter().any(|m| {
                (m.status == AudioStatus::Closed && !known.contains(&m.id))
                    || (m.status == AudioStatus::Open && parse_time(&m.updated_at).is_some_and(|at| at > latest))
            })
        })
    }

    async fn settle_scene(
        &mut self,
        root: &str,
        snapshot: &Members,
        recordings: &mut BTreeMap<String, AudioMetadata>,
        known: &BTreeSet<String>,
    ) -> Result<(), WorkerError> {
        let latest = snapshot
            .members
            .iter()
            .filter_map(|member| {
                recordings
                    .get(&member.record_id)
                    .and_then(|m| m.relisten.as_ref())
                    .and_then(Index::last_speech)
                    .or_else(|| parse_time(&member.t_end))
            })
            .fold(0.0, f64::max);
        if worker::now_seconds() - latest < QUIET_SECONDS || self.recording_has_priority(known, latest) {
            return Ok(());
        }
        let mut speech = Vec::new();
        let mut positions = HashMap::new();
        for member in &snapshot.members {
            let id = &member.record_id;
            if member.revision_id != *id {
                if let Some(meta) = recordings.get_mut(id) {
                    self.clear_pending(meta);
                }
                continue;
            }
            if let Some(index) = recordings.get(id).and_then(|m| m.relisten.as_ref()) {
                for (position, line) in index.lines.iter().enumerate() {
                    let key = format!("{id}/{position}");
                    positions.insert(key.clone(), (id, position));
                    speech.push(Segment {
                        id: key,
                        start_ms: line.start_ms,
                        duration_ms: (line.frames / 16) as i64,
                        language: line.language.clone(),
                        speaker: line.speaker.clone(),
                    });
                }
            } else if let (Some(start), Some(end)) = (parse_time(&member.t_start), parse_time(&member.t_end)) {
                let span = ((end - start) * 1000.0).clamp(0.0, 86_400_000.0) as i64;
                speech.push(Segment {
                    id: id.clone(),
                    start_ms: (start * 1000.0) as i64,
                    duration_ms: member.duration_ms.unwrap_or(span).clamp(0, span),
                    language: None,
                    speaker: None,
                });
            }
        }
        speech.sort_by(|a, b| (a.start_ms, &a.id).cmp(&(b.start_ms, &b.id)));
        let plan = plan(&speech);
        for member in &snapshot.members {
            let Some(meta) = recordings.get_mut(&member.record_id) else { continue };
            let Some(pending) = meta.relisten.as_mut().and_then(|i| i.pending.as_mut()) else {
                continue;
            };
            if pending.final_lines.is_none() && pending.language != plan.main_language {
                pending.language = plan.main_language.clone();
                pending.outcomes.clear();
                self.store.update_metadata(meta)?;
            }
        }
        for key in &plan.retry_segment_ids {
            if self.recording_has_priority(known, latest) {
                return Ok(());
            }
            let Some(&(id, position)) = positions.get(key) else { continue };
            let Some(meta) = recordings.get_mut(id) else { continue };
            let Some(index) = meta.relisten.as_ref() else { continue };
            if index
                .pending
                .as_ref()
                .is_none_or(|p| p.final_lines.is_some() || p.outcomes.contains_key(&position))
            {
                continue;
            }
            let line = &index.lines[position];
            let result = self
                .store
                .read_segment(meta, &line.file)
                .ok()
                .and_then(|samples| self.inference.relisten(line.samples(&samples)?, plan.main_language.as_deref()?).ok());
            let outcome = match (result, plan.main_language.as_deref()) {
                (Some(recognition), Some(language)) => Action::classify(&recognition.text, recognition.language.as_deref(), language),
                _ => Action::Keep,
            };
            if let Some(pending) = meta.relisten.as_mut().and_then(|i| i.pending.as_mut()) {
                pending.outcomes.insert(position, outcome);
                self.store.update_metadata(meta)?;
            }
        }

        let fresh = members(&self.hub, root).await?;
        if fresh.members != snapshot.members || self.recording_has_priority(known, latest) {
            return Ok(());
        }
        for member in &snapshot.members {
            let id = &member.record_id;
            let Some(meta) = recordings.get_mut(id) else { continue };
            let Some(pending) = meta.relisten.as_mut().and_then(|i| i.pending.as_mut()) else {
                continue;
            };
            let detail = if id == root { &fresh } else { &members(&self.hub, id).await? };
            if detail.members != snapshot.members || self.recording_has_priority(known, latest) {
                return Ok(());
            }
            if pending.final_lines.is_none() {
                let wanted: BTreeSet<_> = plan
                    .retry_segment_ids
                    .iter()
                    .filter_map(|key| positions.get(key).filter(|(owner, _)| *owner == id).map(|(_, pos)| *pos))
                    .collect();
                pending.final_lines = Some(
                    pending
                        .outcomes
                        .iter()
                        .filter(|(pos, _)| wanted.contains(pos))
                        .map(|(pos, value)| (*pos, value.clone()))
                        .collect(),
                );
                self.store.update_metadata(meta)?;
            }
            let index = meta.relisten.as_ref().unwrap();
            let pending = index.pending.as_ref().unwrap();
            match submit(
                &self.hub,
                &meta.id,
                index,
                detail,
                &pending.final_batch,
                pending.final_lines.as_ref().unwrap(),
            )
            .await
            {
                Ok(()) => self.clear_pending(meta),
                Err(error) if terminal(&error) => self.clear_pending(meta),
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_conversation_language_and_relisten_outcomes_match() {
        let fixture: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/conversation-language.json")).unwrap();
        for row in fixture["cases"].as_array().unwrap() {
            let segments: Vec<Segment> = serde_json::from_value(row["segments"].clone()).unwrap();
            assert_eq!(
                plan(&segments),
                serde_json::from_value::<Plan>(row["expected"].clone()).unwrap(),
                "{}",
                row["name"]
            );
        }
        for row in fixture["relisten_outcome"].as_array().unwrap() {
            let text = row["text"].as_str().unwrap();
            let expected = if row["expected"] == "replace" {
                Action::Replace(text.trim().into())
            } else {
                Action::Collapse
            };
            assert_eq!(
                Action::classify(text, row["language"].as_str(), row["main"].as_str().unwrap()),
                expected,
                "{}",
                row["name"]
            );
        }
    }
}
