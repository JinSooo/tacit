//! Pure transcription rules, ported one to one from the Mac worker
//! (`CollectorCore/AudioWorkerLogic.swift`). Every constant and tie-break is the Mac's; the shared
//! test vectors in `schema/fixtures/speaker-consolidation.json` run against `consolidate`.
//! No I/O, no native code.

use crate::audio::logic::{parse_time, AudioMetadata, AudioSegment, AudioStatus, Track, UnixSeconds};
use crate::record::{clamp_title, Capture, MediaItem, Record, RecordContext};
use chrono::{DateTime, FixedOffset, SecondsFormat};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use unicode_segmentation::UnicodeSegmentation;

pub const SAMPLE_RATE: usize = 16_000;
/// Window of one voiceprint: 3 s, hop 3 s; windows under 1.5 s are not measured.
pub const WINDOW_SAMPLES: usize = 48_000;
pub const MIN_WINDOW_SAMPLES: usize = 24_000;
/// Segments under 0.5 s are mostly coughs and knocks: not recognised as a person.
pub const SHORT_SEGMENT_SAMPLES: usize = 8_000;
/// Mic and system sound are the same voice when their voiceprints are at least this similar.
pub const BLEED_THRESHOLD: f64 = 0.55;
/// A local speaker joins an existing one at this similarity (per track).
pub const ASSIGN_THRESHOLD: f64 = 0.6;
pub const EMBEDDING_DIM: usize = 512;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceWindow {
    pub segment: usize,
    pub offset: usize,
    pub count: usize,
    #[serde(default)]
    pub local: String,
}

impl VoiceWindow {
    pub fn new(segment: usize, offset: usize, count: usize) -> Self {
        Self { segment, offset, count, local: String::new() }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalSpeaker {
    pub local: String,
    pub track: Track,
    pub seconds: f64,
    pub centroid: Vec<f32>,
    #[serde(rename = "weightedSum")]
    pub weighted_sum: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TranscriptLine {
    pub segment: AudioSegment,
    pub local: String,
    pub text: String,
    pub confidence: Option<f64>,
    pub language: Option<String>,
    pub clip_seconds: Option<f64>,
    pub first_frame: usize,
}

impl TranscriptLine {
    pub fn new(segment: AudioSegment, local: &str, text: &str) -> Self {
        Self { segment, local: local.into(), text: text.into(), confidence: None, language: None, clip_seconds: None, first_frame: 0 }
    }
}

fn start_of(segment: &AudioSegment) -> f64 {
    segment.sample_start().unwrap_or(0.0)
}

fn end_of(segment: &AudioSegment) -> f64 {
    segment.coverage_end().unwrap_or(0.0)
}

// A segment may contain a shorter one. Stop scanning only when the entire
// earlier prefix has ended. Return source order for deterministic text joins.
struct Span {
    index: usize,
    start: f64,
    end: f64,
    latest_end: f64,
}

pub(super) struct OverlapIndex(Vec<Span>);

impl OverlapIndex {
    pub(super) fn new<'a>(segments: impl Iterator<Item = &'a AudioSegment>, track: Track) -> Self {
        let mut spans: Vec<_> = segments.enumerate().filter(|(_, s)| s.track == track)
            .map(|(index, segment)| {
                let end = end_of(segment);
                Span { index, start: start_of(segment), end, latest_end: end }
            }).collect();
        spans.sort_unstable_by(|a, b| a.start.total_cmp(&b.start));
        let mut latest = f64::NEG_INFINITY;
        for span in &mut spans {
            latest = latest.max(span.end);
            span.latest_end = latest;
        }
        Self(spans)
    }

    pub(super) fn overlapping(&self, segment: &AudioSegment, margin: f64) -> Vec<usize> {
        if self.0.is_empty() { return Vec::new(); }
        let start = start_of(segment) - margin;
        let end = end_of(segment) + margin;
        let upper = self.0.partition_point(|s| s.start < end);
        let mut matches: Vec<_> = self.0[..upper].iter().rev().take_while(|s| s.latest_end > start)
            .filter(|s| s.end > start).map(|s| s.index).collect();
        matches.sort_unstable();
        matches
    }
}

/// Windows of one segment: 3 s each, the tail only when it is at least 1.5 s.
pub fn windows(count: usize, segment: usize) -> Vec<VoiceWindow> {
    if count < MIN_WINDOW_SAMPLES {
        return Vec::new();
    }
    (0..count)
        .step_by(WINDOW_SAMPLES)
        .filter_map(|offset| {
            let n = WINDOW_SAMPLES.min(count - offset);
            (n >= MIN_WINDOW_SAMPLES).then(|| VoiceWindow::new(segment, offset, n))
        })
        .collect()
}

/// L2-normalises; empty when the vector has no usable length (zero, NaN, infinite).
pub fn unit(vector: &[f32]) -> Vec<f32> {
    let norm = vector.iter().fold(0.0f64, |sum, v| sum + f64::from(*v) * f64::from(*v)).sqrt();
    if !norm.is_finite() || norm <= 0.0 {
        return Vec::new();
    }
    vector.iter().map(|v| (f64::from(*v) / norm) as f32).collect()
}

pub fn cosine(a: &[f32], b: &[f32]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return -1.0;
    }
    unit(a).iter().zip(unit(b).iter()).fold(0.0, |sum, (x, y)| sum + f64::from(*x) * f64::from(*y))
}

/// Puts a window into the closest speaker of the same track (similarity >= 0.6), or opens a new `S<n>`.
/// Ties keep the earlier speaker.
pub fn assign(vector: &[f32], track: Track, seconds: f64, speakers: &mut Vec<LocalSpeaker>) -> String {
    let v = unit(vector);
    let mut best: Option<(usize, f64)> = None;
    for (i, speaker) in speakers.iter().enumerate().filter(|(_, s)| s.track == track) {
        let c = cosine(&speaker.centroid, &v);
        if best.is_none_or(|(_, b)| c > b) {
            best = Some((i, c));
        }
    }
    if let Some((i, c)) = best {
        if c >= ASSIGN_THRESHOLD {
            let speaker = &mut speakers[i];
            speaker.weighted_sum = speaker.weighted_sum.iter().zip(v.iter()).map(|(sum, x)| sum + f64::from(*x) * seconds).collect();
            speaker.centroid = unit(&speaker.weighted_sum.iter().map(|x| *x as f32).collect::<Vec<_>>());
            speaker.seconds += seconds;
            return speaker.local.clone();
        }
    }
    // Consolidated speakers leave gaps in the numbering: a count would name two voices the same.
    let taken = speakers.iter().filter_map(|s| s.local.strip_prefix('S')?.parse::<usize>().ok()).max().unwrap_or(0);
    let local = format!("S{}", taken + 1);
    speakers.push(LocalSpeaker {
        local: local.clone(),
        track,
        seconds,
        weighted_sum: v.iter().map(|x| f64::from(*x) * seconds).collect(),
        centroid: v,
    });
    local
}

/// Re-merges the speakers of one conversation (same track only): long ones (>= `big_seconds`) merge pairwise
/// at similarity >= `join`, short ones attach to the most similar long one at >= `attach`; with no long speaker
/// nothing moves. Returns old local → new local.
pub fn consolidate(speakers: &[LocalSpeaker], big_seconds: f64, join: f64, attach: f64) -> HashMap<String, String> {
    struct Group {
        head: String,
        seconds: f64,
        sum: Vec<f64>,
    }
    fn center(group: &Group) -> Vec<f32> {
        unit(&group.sum.iter().map(|x| *x as f32).collect::<Vec<_>>())
    }
    let mut map = HashMap::new();
    for track in [Track::Mic, Track::Sys] {
        let own: Vec<&LocalSpeaker> = speakers.iter().filter(|s| s.track == track).collect();
        let mut longs: Vec<&LocalSpeaker> = own.iter().copied().filter(|s| s.seconds >= big_seconds).collect();
        longs.sort_by(|a, b| b.seconds.partial_cmp(&a.seconds).unwrap_or(std::cmp::Ordering::Equal));
        let mut groups: Vec<Group> = longs
            .iter()
            .map(|s| Group { head: s.local.clone(), seconds: s.seconds, sum: unit(&s.centroid).iter().map(|x| f64::from(*x) * s.seconds).collect() })
            .collect();
        let mut members: HashMap<String, Vec<String>> = groups.iter().map(|g| (g.head.clone(), vec![g.head.clone()])).collect();
        loop {
            let mut best: Option<(usize, usize, f64)> = None;
            for i in 0..groups.len() {
                for j in (i + 1)..groups.len() {
                    let c = cosine(&center(&groups[i]), &center(&groups[j]));
                    if c >= join && c > best.map_or(-2.0, |b| b.2) {
                        best = Some((i, j, c));
                    }
                }
            }
            let Some((i, j, _)) = best else { break };
            let moved = members.remove(&groups[j].head).unwrap_or_default();
            members.entry(groups[i].head.clone()).or_default().extend(moved);
            let gone = groups.remove(j);
            groups[i].seconds += gone.seconds;
            groups[i].sum = groups[i].sum.iter().zip(gone.sum.iter()).map(|(a, b)| a + b).collect();
        }
        for group in &groups {
            for member in members.get(&group.head).into_iter().flatten() {
                map.insert(member.clone(), group.head.clone());
            }
        }
        for speaker in own.iter().filter(|s| s.seconds < big_seconds) {
            let mut best: Option<(f64, &str)> = None;
            for group in &groups {
                let c = cosine(&center(group), &speaker.centroid);
                if best.is_none_or(|(b, _)| c > b) {
                    best = Some((c, &group.head));
                }
            }
            let target = match best {
                Some((c, head)) if c >= attach => head.to_string(),
                _ => speaker.local.clone(),
            };
            map.insert(speaker.local.clone(), target);
        }
    }
    map
}

pub fn consolidate_default(speakers: &[LocalSpeaker]) -> HashMap<String, String> {
    consolidate(speakers, 6.0, 0.5, 0.3)
}

/// Rewrites windows and speakers by a `consolidate` result: merged speakers add their seconds and weighted sums.
pub fn apply(map: &HashMap<String, String>, windows: &mut [VoiceWindow], speakers: &mut Vec<LocalSpeaker>) {
    for window in windows.iter_mut() {
        if let Some(to) = map.get(&window.local) {
            window.local = to.clone();
        }
    }
    let mut merged: HashMap<String, LocalSpeaker> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for speaker in speakers.iter() {
        let head = map.get(&speaker.local).cloned().unwrap_or_else(|| speaker.local.clone());
        if let Some(existing) = merged.get_mut(&head) {
            existing.seconds += speaker.seconds;
            existing.weighted_sum = existing.weighted_sum.iter().zip(speaker.weighted_sum.iter()).map(|(a, b)| a + b).collect();
            existing.centroid = unit(&existing.weighted_sum.iter().map(|x| *x as f32).collect::<Vec<_>>());
        } else {
            let mut copy = speaker.clone();
            copy.local = head.clone();
            merged.insert(head.clone(), copy);
            order.push(head);
        }
    }
    *speakers = order.into_iter().filter_map(|head| merged.remove(&head)).collect();
}

/// Short segments: the most similar speaker of the same track, but only at >= 0.3.
pub fn nearest(vector: &[f32], track: Track, speakers: &[LocalSpeaker], minimum: f64) -> Option<String> {
    let mut best: Option<(f64, &str)> = None;
    for speaker in speakers.iter().filter(|s| s.track == track) {
        let c = cosine(&speaker.centroid, vector);
        if c >= minimum && best.is_none_or(|(b, _)| c > b) {
            best = Some((c, &speaker.local));
        }
    }
    best.map(|(_, local)| local.to_string())
}

/// The local speaker with the most windows; ties go to the smaller label; empty when there are no windows.
pub fn majority(windows: &[&VoiceWindow]) -> String {
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for window in windows {
        *counts.entry(window.local.as_str()).or_default() += 1;
    }
    let mut best: Option<(&str, usize)> = None;
    for (local, n) in counts {
        if best.is_none_or(|(_, b)| n > b) {
            best = Some((local, n));
        }
    }
    best.map(|(local, _)| local.to_string()).unwrap_or_default()
}

pub fn windows_of(all: &[VoiceWindow], segment: usize) -> Vec<&VoiceWindow> {
    all.iter().filter(|w| w.segment == segment).collect()
}

/// Repeated lookups preserve source order, including short windows appended after clustering.
pub(super) struct VoiceWindows<'a>(HashMap<usize, Vec<&'a VoiceWindow>>);

impl<'a> VoiceWindows<'a> {
    pub(super) fn new(all: &'a [VoiceWindow]) -> Self {
        let mut by_segment = HashMap::<_, Vec<_>>::new();
        for window in all {
            by_segment.entry(window.segment).or_default().push(window);
        }
        Self(by_segment)
    }

    pub(super) fn get(&self, segment: usize) -> &[&'a VoiceWindow] {
        self.0.get(&segment).map(Vec::as_slice).unwrap_or_default()
    }
}

pub(super) const MINIMUM_BLEED_HITS: usize = 3;

/// When most segments of a mic speaker are loudspeaker sound, that speaker *is* the loudspeaker voice
/// (music, video): drop the rest of its segments too.
pub fn expand_bleed(bleed: &std::collections::BTreeSet<usize>, windows: &[VoiceWindow], segments: &[AudioSegment], share: f64, minimum: usize) -> std::collections::BTreeSet<usize> {
    if bleed.len() < minimum { return bleed.clone(); }
    let windows = VoiceWindows::new(windows);
    let mut by_speaker: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (i, segment) in segments.iter().enumerate() {
        if segment.track != Track::Mic {
            continue;
        }
        let local = majority(windows.get(i));
        if !local.is_empty() {
            by_speaker.entry(local).or_default().push(i);
        }
    }
    let mut out = bleed.clone();
    for segs in by_speaker.values() {
        let hit = segs.iter().filter(|i| bleed.contains(i)).count();
        if hit >= minimum && hit as f64 / segs.len() as f64 >= share {
            out.extend(segs.iter().copied());
        }
    }
    out
}

pub fn expand_bleed_default(bleed: &std::collections::BTreeSet<usize>, windows: &[VoiceWindow], segments: &[AudioSegment]) -> std::collections::BTreeSet<usize> {
    expand_bleed(bleed, windows, segments, 0.5, MINIMUM_BLEED_HITS)
}

pub fn is_bleed(mic: &[f32], sys: &[Vec<f32>]) -> bool {
    sys.iter().any(|s| cosine(mic, s) >= BLEED_THRESHOLD)
}

/// A similar voiceprint is not enough during a meeting. Confirm the echo
/// with nearby system text, within the same meeting when the clock is known.
pub fn confirmed_bleed_line<'a>(mic: &TranscriptLine, system: impl Iterator<Item = &'a TranscriptLine>) -> bool {
    let start = start_of(&mic.segment) - 3.0;
    let end = end_of(&mic.segment) + 3.0;
    let mut nearby = system.filter(|line| start < end_of(&line.segment) && start_of(&line.segment) < end).collect::<Vec<_>>();
    nearby.sort_by(|a, b| start_of(&a.segment).total_cmp(&start_of(&b.segment)));
    let text: String = nearby.iter().map(|line| line.text.as_str()).collect();
    coverage(&mic.text, &text) >= 0.6
}

/// Continuous windows of one segment merged into ranges (for picking a listening sample).
pub fn runs(windows: &[&VoiceWindow]) -> Vec<std::ops::Range<usize>> {
    let mut sorted: Vec<&&VoiceWindow> = windows.iter().collect();
    sorted.sort_by_key(|w| w.offset);
    let mut ranges: Vec<std::ops::Range<usize>> = Vec::new();
    for window in sorted {
        match ranges.last_mut() {
            Some(last) if last.end == window.offset => last.end = window.offset + window.count,
            _ => ranges.push(window.offset..window.offset + window.count),
        }
    }
    ranges
}

/// Root-mean-square level in dBFS.
pub fn dbfs(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return f64::NEG_INFINITY;
    }
    let power = samples.iter().fold(0.0f64, |sum, v| sum + f64::from(*v) * f64::from(*v)) / samples.len() as f64;
    if power > 0.0 { 10.0 * power.log10() } else { f64::NEG_INFINITY }
}

/// The loudest stretch of up to `limit` samples inside the given ranges (levels within 1 dB keep the longer).
pub fn loudest(ranges: &[std::ops::Range<usize>], samples: &[f32], limit: usize) -> Option<(std::ops::Range<usize>, f64)> {
    let mut best: Option<(std::ops::Range<usize>, f64)> = None;
    let mut sorted: Vec<&std::ops::Range<usize>> = ranges.iter().collect();
    sorted.sort_by_key(|r| std::cmp::Reverse(r.len()));
    for r in sorted {
        let lo = r.start;
        let hi = r.end.min(samples.len());
        if hi <= lo {
            continue;
        }
        let width = limit.min(hi - lo);
        let hop = (width / 2).max(1);
        let mut start = lo;
        while start < hi {
            let end = hi.min(start + width);
            let level = dbfs(&samples[start..end]);
            if best.as_ref().is_none_or(|(_, b)| level > *b + 1.0) {
                best = Some((start..end, level));
            }
            if end == hi {
                break;
            }
            start += hop;
        }
    }
    best
}

/// Raises the peak of a listening sample to 0.7, at most 16 times (about 24 dB); loud enough stays as is.
pub fn normalize(samples: &[f32], target: f32, max_gain: f32) -> Vec<f32> {
    let peak = samples.iter().fold(0.0f32, |m, v| m.max(v.abs()));
    if !peak.is_finite() || peak <= 0.0 {
        return samples.to_vec();
    }
    let gain = max_gain.min(target / peak);
    if gain <= 1.0 {
        return samples.to_vec();
    }
    samples.iter().map(|v| (v * gain).clamp(-1.0, 1.0)).collect()
}

pub fn normalize_default(samples: &[f32]) -> Vec<f32> {
    normalize(samples, 0.7, 16.0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    WaitingMe,
    Done,
    Skipped,
}

impl Decision {
    pub fn status(self) -> AudioStatus {
        match self {
            Decision::WaitingMe => AudioStatus::WaitingMe,
            Decision::Done => AudioStatus::Done,
            Decision::Skipped => AudioStatus::Skipped,
        }
    }
}

pub fn is_self(speaker: &LocalSpeaker, voiceprint: &[f32], threshold: f64) -> bool {
    speaker.track == Track::Mic && cosine(&speaker.centroid, voiceprint) >= threshold
}

/// A meeting is always transcribed; otherwise the microphone track must hold "me", and as long as nobody knows who
/// that is the conversation waits.
pub fn decision(speakers: &[LocalSpeaker], voiceprint: Option<&[f32]>, threshold: f64, meeting: bool) -> Decision {
    if meeting {
        return Decision::Done;
    }
    let Some(voiceprint) = voiceprint else { return Decision::WaitingMe };
    if speakers.iter().any(|s| is_self(s, voiceprint, threshold)) { Decision::Done } else { Decision::Skipped }
}

/// What everyone in one conversation is called: the confirmed voice is 我, the others are 对方 1, 对方 2 … in the order
/// they first speak, and a short phrase nobody can be matched to is 对方. The voices of others are not kept across
/// conversations, so a number means something inside this one only. A voice of under six seconds that joined nobody is
/// mostly someone's first words or noise: numbering those once counted a single conversation up to 对方 22.
/// `lines` are in the order they are written.
pub fn speaker_labels(speakers: &[LocalSpeaker], lines: &[TranscriptLine], voiceprint: Option<(&[f32], f64)>) -> HashMap<String, String> {
    let mut labels = HashMap::from([(String::new(), OTHERS.to_string())]);
    for speaker in speakers {
        if voiceprint.is_some_and(|(vector, threshold)| is_self(speaker, vector, threshold)) {
            labels.insert(speaker.local.clone(), ME.into());
        } else if speaker.seconds < 6.0 {
            labels.insert(speaker.local.clone(), OTHERS.into());
        }
    }
    let mut next = 1;
    for line in lines {
        if !labels.contains_key(&line.local) {
            labels.insert(line.local.clone(), format!("{OTHERS} {next}"));
            next += 1;
        }
    }
    labels
}

fn letters_and_digits(text: &str) -> String {
    text.graphemes(true)
        .filter(|g| g.chars().next().is_some_and(|c| c.is_alphabetic() || c.is_numeric()))
        .collect()
}

/// Drops symbol-only results, and — when one language clearly dominates — very short foreign fragments
/// (under 2 s and one or two characters, or a short English word).
pub fn clean_transcript(lines: Vec<TranscriptLine>) -> Vec<TranscriptLine> {
    let (speech, fragments) = transcript_fragments(lines);
    speech.into_iter().enumerate().filter_map(|(index, line)| (!fragments.contains(&index)).then_some(line)).collect()
}

pub(super) fn transcript_fragments(lines: Vec<TranscriptLine>) -> (Vec<TranscriptLine>, BTreeSet<usize>) {
    struct Entry {
        line: TranscriptLine,
        words: String,
        language: Option<String>,
    }
    let speech: Vec<Entry> = lines
        .into_iter()
        .filter_map(|line| {
            let words = letters_and_digits(&line.text);
            if words.is_empty() {
                return None;
            }
            // Mandarin and Cantonese both have Han fragments: dialect recognition is not foreign-language noise.
            let language = line.language.clone().map(|l| if l == "yue" { "zh".to_string() } else { l });
            Some(Entry { line, words, language })
        })
        .collect();
    let mut seconds: BTreeMap<String, f64> = BTreeMap::new();
    for entry in &speech {
        if let (Some(language), Some(duration)) = (&entry.language, entry.line.clip_seconds) {
            *seconds.entry(language.clone()).or_default() += duration;
        }
    }
    let total: f64 = seconds.values().sum();
    let main = seconds.iter().fold(None::<(&String, f64)>, |best, (k, v)| match best {
        Some((_, bv)) if *v <= bv => best,
        _ => Some((k, *v)),
    });
    let Some((main_language, main_seconds)) = main else {
        return (speech.into_iter().map(|e| e.line).collect(), BTreeSet::new());
    };
    if main_seconds < (5.0f64).max(total * 0.75) {
        return (speech.into_iter().map(|e| e.line).collect(), BTreeSet::new());
    }
    let main_language = main_language.clone();
    let fragments = speech.iter().enumerate().filter_map(|(i, entry)| {
        let (Some(language), Some(duration)) = (&entry.language, entry.line.clip_seconds) else { return None };
        if language == &main_language || duration >= 2.0 { return None; }
        let length = entry.words.graphemes(true).count();
        let short_word = (1..=5).contains(&length) && entry.words.bytes().all(|c| c.is_ascii_alphabetic());
        (length <= 2 || short_word).then_some(i)
    }).collect();
    (speech.into_iter().map(|e| e.line).collect(), fragments)
}

/// Edit-distance similarity of two strings, 0–1 (0 when either is empty).
pub fn similarity(lhs: &str, rhs: &str) -> f64 {
    let a: Vec<&str> = lhs.graphemes(true).collect();
    let b: Vec<&str> = rhs.graphemes(true).collect();
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.iter().enumerate() {
        let mut next = vec![0usize; b.len() + 1];
        next[0] = i + 1;
        for (j, y) in b.iter().enumerate() {
            next[j + 1] = (next[j] + 1).min(row[j + 1] + 1).min(row[j] + usize::from(x != y));
        }
        row = next;
    }
    1.0 - row[b.len()] as f64 / a.len().max(b.len()) as f64
}

pub fn overlaps_mic(segment: &AudioSegment, all: &[AudioSegment]) -> bool {
    all.iter().any(|m| m.track == Track::Mic && start_of(m) < end_of(segment) && start_of(segment) < end_of(m))
}

/// How much of the mic text appears, in order, in the system text (letters and digits only), 0–1.
pub fn coverage(mic: &str, sys: &str) -> f64 {
    let mic = letters_and_digits(mic);
    let sys = letters_and_digits(sys);
    let a: Vec<&str> = mic.graphemes(true).collect();
    let b: Vec<&str> = sys.graphemes(true).collect();
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let mut row = vec![0usize; b.len() + 1];
    for x in &a {
        let mut prev = 0;
        for j in 0..b.len() {
            let keep = row[j + 1];
            row[j + 1] = if *x == b[j] { prev + 1 } else { row[j + 1].max(row[j]) };
            prev = keep;
        }
    }
    row[b.len()] as f64 / a.len() as f64
}

/// Loudspeaker sound the microphone picked up (video, music, the other side): it says the same thing as the system
/// track at the same time. The system segments overlapping a mic sentence are joined and compared; a mic sentence
/// whose letters mostly appear in them is an echo. Sentences under 4 characters only count by whole-line similarity.
#[cfg(test)]
fn remove_echo(lines: Vec<TranscriptLine>) -> Vec<TranscriptLine> {
    remove_echo_excluding(lines, |_| false)
}

pub(super) fn remove_echo_excluding(lines: Vec<TranscriptLine>, in_meeting: impl Fn(&AudioSegment) -> bool) -> Vec<TranscriptLine> {
    let system = OverlapIndex::new(lines.iter().map(|l| &l.segment), Track::Sys);
    let keep = lines.iter().map(|mic| {
        if mic.segment.track != Track::Mic || in_meeting(&mic.segment) {
            return true;
        }
        let overlapping = system.overlapping(&mic.segment, 0.0);
        if overlapping.is_empty() { return true; }
        if overlapping.iter().any(|&i| similarity(&mic.text, &lines[i].text) >= 0.6) {
            return false;
        }
        let letters = letters_and_digits(&mic.text).graphemes(true).count();
        letters < 4 || coverage(&mic.text, &overlapping.iter().map(|&i| lines[i].text.as_str()).collect::<String>()) < 0.6
    }).collect::<Vec<_>>();
    // All decisions use the original indices. Move the surviving strings only once.
    let mut kept: Vec<_> = lines.into_iter().zip(keep).filter_map(|(line, keep)| keep.then_some(line)).collect();
    kept.sort_by(|a, b| start_of(&a.segment).partial_cmp(&start_of(&b.segment)).unwrap_or(std::cmp::Ordering::Equal));
    kept
}

/// Clock time in the time zone of the conversation's start, which is the zone the hub reads `[HH:MM:SS]` in.
#[derive(Debug, Clone, Copy)]
pub struct Clock {
    offset: FixedOffset,
}

impl Clock {
    pub fn of(meta: &AudioMetadata) -> Self {
        let offset = DateTime::parse_from_rfc3339(&meta.t_start).map(|d| *d.offset()).unwrap_or_else(|_| FixedOffset::east_opt(0).unwrap());
        Self { offset }
    }

    pub fn text(&self, iso: &str, seconds: bool) -> String {
        let Ok(at) = DateTime::parse_from_rfc3339(iso) else { return String::new() };
        at.with_timezone(&self.offset).format(if seconds { "%H:%M:%S" } else { "%H:%M" }).to_string()
    }

    pub fn iso(&self, at: UnixSeconds) -> String {
        DateTime::from_timestamp(at.floor() as i64, 0)
            .map(|d| d.with_timezone(&self.offset).to_rfc3339_opts(SecondsFormat::Secs, false))
            .unwrap_or_default()
    }
}

pub const ME: &str = "我";
pub const OTHERS: &str = "对方";
pub const UNKNOWN_SPEAKER: &str = "未知说话人";
pub const MAX_BODY_SCALARS: usize = 200_000;

/// The History record of a transcribed conversation: one line per spoken segment, `[HH:MM:SS] label：text`.
/// Labels are the storage protocol (`我`, `对方`, `对方 1`) in every UI language. `display` replaces the label of single
/// lines, by their position in time; the title keeps naming the speakers.
pub fn record(
    meta: &AudioMetadata, device: &str, lines: &[TranscriptLine], labels: &HashMap<String, String>,
    display: &BTreeMap<usize, String>, retention_days: u32,
) -> Record {
    let clock = Clock::of(meta);
    let mut lines: Vec<&TranscriptLine> = lines.iter().collect();
    lines.sort_by(|a, b| {
        let (x, y) = (start_of(&a.segment), start_of(&b.segment));
        x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.segment.file.cmp(&b.segment.file))
    });
    let label = |local: &str| -> String {
        labels.get(local).cloned().unwrap_or_else(|| if local.is_empty() { UNKNOWN_SPEAKER.to_string() } else { local.to_string() })
    };
    let mut used: Vec<&str> = lines.iter().map(|l| l.local.as_str()).collect();
    used.sort_unstable();
    used.dedup();
    // One person may carry several local labels inside a conversation: the title lists names once.
    let mut seen = std::collections::HashSet::new();
    let names: Vec<String> = used.iter().map(|u| label(u)).filter(|n| seen.insert(n.clone())).collect();
    let t_end = meta.t_end.clone().unwrap_or_else(|| meta.t_start.clone());
    let title = format!("对话 · {}–{} · {}", clock.text(&meta.t_start, false), clock.text(&t_end, false), names.join("、"));
    let body = lines.iter().enumerate().map(|(index, line)| {
        let label = display.get(&index).cloned().unwrap_or_else(|| label(&line.local));
        format!("[{}] {label}：{}", clock.text(&line.segment.t_start, true), line.text)
    }).collect::<Vec<_>>().join("\n");
    let average = |track: Track| -> serde_json::Value {
        let values: Vec<f64> = meta.segments.iter().filter(|s| s.track == track).map(|s| s.dbfs).collect();
        if values.is_empty() { serde_json::Value::Null } else { serde_json::json!(values.iter().sum::<f64>() / values.len() as f64) }
    };
    let confidences: Vec<f64> = lines.iter().filter_map(|l| l.confidence).collect();
    let confidence = (confidences.len() == lines.len() && !confidences.is_empty()).then(|| confidences.iter().sum::<f64>() / confidences.len() as f64);
    let start = parse_time(&meta.t_start).unwrap_or(0.0);
    let end = parse_time(&t_end).unwrap_or(start);
    let mut tracks: Vec<&str> = meta.segments.iter().map(|s| s.track.prefix()).collect();
    tracks.sort_unstable();
    tracks.dedup();
    let mut extra = BTreeMap::new();
    extra.insert("speech_seconds".to_string(), serde_json::json!(meta.segments.iter().map(|s| end_of(s) - start_of(s)).sum::<f64>()));
    extra.insert("mic_dbfs".to_string(), average(Track::Mic));
    extra.insert("sys_dbfs".to_string(), average(Track::Sys));
    extra.insert("tracks".to_string(), serde_json::json!(tracks));
    let expires = (retention_days > 0).then(|| clock.iso(end + f64::from(retention_days) * 86_400.0));
    // The conversation id doubles as the record id: a retry after a lost reply is a duplicate, not a second record.
    let mut record = Record::new(
        device.to_string(),
        "windows.audio".to_string(),
        "span".to_string(),
        (start * 1000.0) as i64,
        Some((end * 1000.0) as i64),
        Some(RecordContext {
            app: meta.has_meeting_context().then(|| meta.meeting_apps.first().cloned()).flatten(),
            window: None,
            url: None,
            repo: None,
            cwd: None,
            chat: None,
            place: None,
            extra: Some(extra),
        }),
        clamp_title(&title, 200),
        body,
        Capture { method: "asr".into(), confidence },
    );
    record.id = meta.id.clone();
    record.t_start = meta.t_start.clone();
    record.t_end = Some(t_end);
    record.source_ref = Some(meta.id.clone());
    record.people = Some(Vec::new());
    record.media = Some(vec![MediaItem { path: format!("audio/{}/{}", &meta.t_start[..10], meta.id), kind: "audio".into(), expires: Some(expires) }]);
    record
}

/// 16 kHz mono 16-bit PCM WAV.
pub fn wav(samples: &[f32]) -> Vec<u8> {
    wav_pcm16(samples.iter().map(|s| (s.clamp(-1.0, 1.0) * 32767.0).round() as i16))
}

pub(super) fn wav_pcm16(samples: impl ExactSizeIterator<Item = i16>) -> Vec<u8> {
    let mut out = Vec::with_capacity(44 + samples.len() * 2);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + samples.len() as u32 * 2).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&16_000u32.to_le_bytes());
    out.extend_from_slice(&32_000u32.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(samples.len() as u32 * 2).to_le_bytes());
    for s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::logic::iso;
    use std::collections::BTreeSet;

    fn segment(file: &str, track: Track, start: f64, end: f64) -> AudioSegment {
        AudioSegment::new(file.into(), track, start, end, -20.0)
    }

    fn speaker(local: &str, v: &[f32], seconds: f64, track: Track) -> LocalSpeaker {
        let u = unit(v);
        LocalSpeaker { local: local.into(), track, seconds, weighted_sum: u.iter().map(|x| f64::from(*x) * seconds).collect(), centroid: u }
    }

    fn line(track: Track, offset: f64, length: f64, text: &str) -> TranscriptLine {
        TranscriptLine::new(segment(&format!("{}-{}.enc", track.prefix(), offset as i64), track, 1_794_000_000.0 + offset, 1_794_000_000.0 + offset + length), "S1", text)
    }

    #[test]
    fn echo_index_preserves_nested_spans_source_order_and_mixed_votes() {
        #[derive(Deserialize)]
        struct Clip { track: Track, start: f64, end: f64 }
        #[derive(Deserialize)]
        struct Query { start: f64, end: f64, margin: f64, expected: Vec<usize> }
        #[derive(Deserialize)]
        struct Vote { segment: usize, local: String }
        #[derive(Deserialize)]
        struct Check { candidates: BTreeSet<usize>, expected: BTreeSet<usize> }
        #[derive(Deserialize)]
        struct Fixture {
            clips: Vec<Clip>, queries: Vec<Query>, tracks: Vec<Track>, votes: Vec<Vote>, checks: Vec<Check>,
        }
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../schema/fixtures/audio-echo-index.json");
        let input: Fixture = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let clip = |track, a, b| segment("fixture", track, 1_700_000_000.0 + a, 1_700_000_000.0 + b);
        let clips: Vec<_> = input.clips.iter().map(|s| clip(s.track, s.start, s.end)).collect();
        let system = OverlapIndex::new(clips.iter(), Track::Sys);
        for q in input.queries {
            assert_eq!(system.overlapping(&clip(Track::Mic, q.start, q.end), q.margin), q.expected);
        }
        let segments: Vec<_> = input.tracks.iter().map(|&t| clip(t, 0.0, 10.0)).collect();
        let windows: Vec<_> = input.votes.into_iter().map(|v|
            VoiceWindow { segment: v.segment, offset: 0, count: 48_000, local: v.local }).collect();
        let grouped = VoiceWindows::new(&windows);
        for i in 0..segments.len() {
            assert_eq!(grouped.get(i), windows_of(&windows, i));
        }
        for check in input.checks {
            assert_eq!(expand_bleed_default(&check.candidates, &windows, &segments), check.expected);
        }
    }

    #[test]
    fn overlap_matches_scan_for_legacy_seconds_and_precise_clip_boundaries() {
        let base = 1_790_000_000.0;
        let mut clips: Vec<_> = (0..160).map(|i| {
            let start = base + ((i * 13) % 37) as f64 / 2.0;
            let track = if i % 3 == 0 { Track::Sys } else { Track::Mic };
            let mut s = segment("clip", track, start, start + (i % 9 + 1) as f64 / 3.0);
            if i % 4 == 0 { s.sample_start_us = None; }
            if i % 5 == 0 { s.t_end = iso(start + 4.0); }
            s
        }).collect();
        clips.push(segment("all", Track::Sys, base, base + 120.0));
        for track in [Track::Sys, Track::Mic] {
            let index = OverlapIndex::new(clips.iter(), track);
            for query in &clips {
                for margin in [0.0, 3.0] {
                    let expected: Vec<_> = clips.iter().enumerate().filter(|(_, s)|
                        s.track == track && start_of(query) - margin < end_of(s) && start_of(s) < end_of(query) + margin)
                        .map(|(i, _)| i).collect();
                    assert_eq!(index.overlapping(query, margin), expected);
                }
            }
        }
    }

    #[test]
    fn review_short_foreign_fragments_count_visible_characters() {
        let lines = clean_transcript(vec![
            lang_line("明天下午三点开会", "zh", 8.0),
            lang_line("가나", "ko", 1.0),
            lang_line("가나다", "ko", 1.0),
        ]);
        assert_eq!(lines.iter().map(|line| line.text.as_str()).collect::<Vec<_>>(),
            ["明天下午三点开会", "가나다"]);
    }

    #[test]
    fn review_echo_comparison_counts_visible_characters() {
        assert!((similarity("가나", "가너") - 0.5).abs() < 0.0001);
        assert!((coverage("가나", "가너") - 0.5).abs() < 0.0001);
        let kept = remove_echo(vec![
            line(Track::Mic, 0.0, 2.0, "가나"),
            line(Track::Sys, 1.0, 2.0, "이제 가나 그만"),
        ]);
        assert_eq!(kept.len(), 2, "coverage alone cannot remove a two-character line");
    }

    fn lang_line(text: &str, language: &str, seconds: f64) -> TranscriptLine {
        let mut l = line(Track::Mic, 0.0, seconds, text);
        l.language = Some(language.into());
        l.clip_seconds = Some(seconds);
        l
    }

    #[test]
    fn transcript_keeps_short_replies_and_complete_foreign_speech() {
        let speech = lang_line("这里是合成对话的主要内容", "zh", 18.0);
        let reply = lang_line("好", "zh", 0.6);
        let dialect = lang_line("可以", "yue", 0.8);
        let sentence = lang_line("I can read the full sentence.", "en", 3.0);
        let noisy = vec![lang_line("。", "en", 1.0), lang_line("あ", "ja", 0.6), lang_line("okay", "en", 0.9)];
        let mut input = vec![speech.clone(), reply.clone()];
        input.extend(noisy);
        input.extend([sentence.clone(), dialect.clone()]);
        let texts: Vec<String> = clean_transcript(input).into_iter().map(|l| l.text).collect();
        assert_eq!(texts, [&speech, &reply, &sentence, &dialect].map(|l| l.text.clone()));
        let only_english: Vec<String> = clean_transcript(vec![sentence.clone(), lang_line("OK", "en", 0.8)]).into_iter().map(|l| l.text).collect();
        assert_eq!(only_english, vec![sentence.text, "OK".to_string()]);
    }

    fn timed(track: Track, start: &str, end: &str, text: &str) -> TranscriptLine {
        let at = |t: &str| parse_time(&format!("2026-11-11T{t}+08:00")).unwrap();
        TranscriptLine::new(segment(&format!("{}-{start}.enc", track.prefix()), track, at(start), at(end)), "S1", text)
    }

    #[test]
    fn meeting_bleed_requires_text_coverage() {
        let question = timed(Track::Mic, "16:22:43", "16:22:55", "呃，这个card指的是是卡片是吗？卡片对卡片呃，那大家就先从panel开始，就先后开卡片。");
        let question_sys = timed(Track::Sys, "16:22:45", "16:22:55", "那大家就先从灯开始，就先摆开盒掉。");
        let analysis = timed(Track::Mic, "16:30:42", "16:30:57", "可能开头就是不管是货架还是箱子，就是数清楚，就是和库房去核对，就是对准O我全部都写了嗯，就是样品登记对吧？嗯，呃入库顺序");
        let analysis_sys = timed(Track::Sys, "16:30:45", "16:30:55", "这些都写了，就是样品登记，对吧？");
        let echo = timed(Track::Mic, "16:34:30", "16:34:34", "有些标签可能需要在平板上重新打印。");
        // The system segment was cut early and ends a second before the mic one: still inside 3 s either side.
        let echo_sys = timed(Track::Sys, "16:34:21", "16:34:29", "还有，有些标签可能需要在平板上重新打印。");
        assert!(is_bleed(&[1.0, 0.1], &[vec![1.0, 0.0]]));
        for (mic, sys, hidden) in [(&question, &question_sys, false), (&analysis, &analysis_sys, false), (&echo, &echo_sys, true)] {
            assert_eq!(confirmed_bleed_line(mic, std::iter::once(sys)), hidden);
            assert!(!confirmed_bleed_line(mic, std::iter::empty()));
        }
        let before = timed(Track::Sys, "16:34:20", "16:34:28", "有些标签可能需要");
        let after = timed(Track::Sys, "16:34:36", "16:34:40", "在平板上重新打印。");
        assert!(confirmed_bleed_line(&echo, [&after, &before].into_iter()));
        let distant = timed(Track::Sys, "16:33:00", "16:33:10", &echo.text);
        assert!(!confirmed_bleed_line(&echo, std::iter::once(&distant)));
    }

    #[test]
    fn windows_split_in_three_seconds_and_tails_under_a_second_and_a_half_are_dropped() {
        assert!(windows(23_999, 0).is_empty());
        assert_eq!(windows(72_000, 2).iter().map(|w| w.count).collect::<Vec<_>>(), [48_000, 24_000]);
        assert_eq!(windows(71_999, 2).iter().map(|w| w.count).collect::<Vec<_>>(), [48_000]);
        assert_eq!(windows(72_000, 2)[1].offset, 48_000);
    }

    #[test]
    fn sample_clip_prefers_loud_run_and_normalizes_volume() {
        // Two equally long runs: a quiet one (0.01) first, a normal one (0.3) second. Longest-first would pick the quiet one.
        let mut samples = vec![0.0f32; 96_000];
        samples[..24_000].fill(0.01);
        samples[48_000..72_000].fill(0.3);
        let best = loudest(&[0..24_000, 48_000..72_000], &samples, 96_000).unwrap();
        assert_eq!(best.0, 48_000..72_000);
        assert!(best.1 > -20.0);
        // Within 1 dB the longer one stays.
        let mut close = vec![0.0f32; 72_000];
        close[..24_000].fill(0.1);
        close[48_000..72_000].fill(0.105);
        assert_eq!(loudest(&[48_000..72_000, 0..24_000], &close, 96_000).unwrap().0, 48_000..72_000);
        // A run whose first half is silence: the sliding window finds the sound.
        let mut late = vec![0.0f32; 96_000];
        late[64_000..80_000].fill(0.2);
        let found = loudest(std::slice::from_ref(&(0..96_000)), &late, 32_000).unwrap().0;
        assert!(found.start >= 48_000 && found.end >= 80_000);
        let windows = [VoiceWindow::new(0, 0, 48_000), VoiceWindow::new(0, 48_000, 24_000), VoiceWindow::new(0, 96_000, 24_000)];
        assert_eq!(runs(&windows.iter().collect::<Vec<_>>()), [0..72_000, 96_000..120_000]);
        assert!(loudest(&[], &samples, 96_000).is_none());
    }

    #[test]
    fn sample_normalization_boosts_quiet_speech_without_clipping() {
        let quiet = normalize_default(&[0.02, -0.02, 0.01]);
        // Raising a 0.02 peak to 0.7 needs 35x, above the 16x cap: stops at 0.32.
        assert!((quiet[0] - 0.32).abs() < 0.0001);
        assert!(quiet.iter().all(|v| v.abs() <= 1.0));
        assert!((normalize_default(&[0.001, -0.001])[0] - 0.016).abs() < 0.0001);
        assert_eq!(normalize_default(&[0.8, -0.8]), vec![0.8, -0.8]);
        assert_eq!(normalize_default(&[0.0, 0.0]), vec![0.0, 0.0]);
    }

    #[test]
    fn clustering_and_majority_are_stable() {
        let mut speakers = Vec::new();
        assert_eq!(assign(&[2.0, 0.0], Track::Mic, 3.0, &mut speakers), "S1");
        assert_eq!(assign(&[1.0, 1.0], Track::Mic, 1.5, &mut speakers), "S1");
        assert!((speakers[0].seconds - 4.5).abs() < 0.001);
        assign(&[0.8, 0.6], Track::Mic, 3.0, &mut speakers);
        let expected = unit(&[(3.0 + 1.5 / 2f64.sqrt() + 2.4) as f32, (1.5 / 2f64.sqrt() + 1.8) as f32]);
        assert!(cosine(&speakers[0].centroid, &expected) > 0.99999);
        assert_eq!(assign(&[-1.0, 0.0], Track::Mic, 3.0, &mut speakers), "S2");
        assert_eq!(assign(&[1.0, 0.0], Track::Sys, 3.0, &mut speakers), "S3");
        speakers.remove(0);
        assert_eq!(assign(&[0.0, 1.0], Track::Sys, 3.0, &mut speakers), "S4", "S3 is somebody else already");
        let votes: Vec<VoiceWindow> = ["S2", "S1", "S2"].iter().map(|l| VoiceWindow { segment: 0, offset: 0, count: 48_000, local: (*l).into() }).collect();
        assert_eq!(majority(&votes.iter().collect::<Vec<_>>()), "S2");
        assert_eq!(majority(&votes.iter().take(2).collect::<Vec<_>>()), "S1");
        assert_eq!(majority(&[]), "");
    }

    #[test]
    fn a_meeting_is_transcribed_and_everything_else_needs_me() {
        let mut speakers = Vec::new();
        assign(&[1.0, 0.0], Track::Mic, 3.0, &mut speakers);
        assert_eq!(decision(&speakers, None, 0.49, true), Decision::Done);
        assert_eq!(decision(&speakers, None, 0.49, false), Decision::WaitingMe);
        assert_eq!(decision(&speakers, Some(&[1.0, 0.0]), 0.49, false), Decision::Done);
        assert_eq!(decision(&speakers, Some(&[0.0, 1.0]), 0.49, true), Decision::Done);
        assert_eq!(decision(&speakers, Some(&[0.0, 1.0]), 0.49, false), Decision::Skipped);
        speakers[0].track = Track::Sys;
        assert_eq!(decision(&speakers, Some(&[1.0, 0.0]), 0.49, false), Decision::Skipped);
    }

    /// The Mac's `speakerLabels`: numbers follow the first words, short unmatched voices get none.
    #[test]
    fn others_are_numbered_in_the_order_they_first_speak() {
        let speakers = [
            speaker("S1", &[1.0, 0.0, 0.0], 30.0, Track::Mic),
            speaker("S2", &[0.0, 1.0, 0.0], 20.0, Track::Sys),
            speaker("S3", &[0.0, 0.0, 1.0], 12.0, Track::Sys),
            speaker("S4", &[0.0, 1.0, 1.0], 5.9, Track::Sys),
            speaker("S5", &[1.0, 1.0, 1.0], 40.0, Track::Sys),
        ];
        let spoken = |local: &str, offset: f64| {
            let mut spoken = line(Track::Sys, offset, 2.0, "合成");
            spoken.local = local.into();
            spoken
        };
        let lines = [spoken("S3", 0.0), spoken("S4", 3.0), spoken("", 6.0), spoken("S1", 9.0), spoken("S2", 12.0), spoken("S3", 15.0)];
        let named = |me: Option<(&[f32], f64)>| {
            let labels = speaker_labels(&speakers, &lines, me);
            assert!(!labels.contains_key("S5"), "who says nothing uses up no number");
            ["S1", "S2", "S3", "S4", ""].map(|local| labels[local].clone())
        };
        assert_eq!(named(Some((&[1.0, 0.0, 0.0], 0.49))), ["我", "对方 2", "对方 1", "对方", "对方"]);
        assert_eq!(named(None), ["对方 2", "对方 3", "对方 1", "对方", "对方"]);
    }

    #[test]
    fn echo_requires_both_overlap_and_similar_text() {
        assert!((similarity("你好世界啊", "你好世界呀") - 0.8).abs() < 0.0001);
        assert_eq!(similarity("", ""), 0.0);
        assert_eq!(remove_echo(vec![line(Track::Mic, 0.0, 2.0, "你好世界"), line(Track::Sys, 1.0, 2.0, "你好世界")]).len(), 1);
        assert_eq!(remove_echo(vec![line(Track::Mic, 0.0, 2.0, "你好世界"), line(Track::Sys, 2.0, 2.0, "你好世界")]).len(), 2);
        assert_eq!(remove_echo(vec![line(Track::Mic, 0.0, 2.0, "完全不同"), line(Track::Sys, 1.0, 2.0, "你好世界")]).len(), 2);
    }

    #[test]
    fn the_same_sentence_on_both_tracks_is_kept_once() {
        // Spoken aloud, picked up by the microphone and also present in the system mix.
        let kept = remove_echo(vec![
            line(Track::Mic, 10.0, 4.0, "明天下午三点我们在会议室评审方案"),
            line(Track::Sys, 10.0, 4.0, "明天下午三点我们在会议室评审方案。"),
            line(Track::Mic, 20.0, 3.0, "好的我来准备材料"),
        ]);
        let mic: Vec<&str> = kept.iter().filter(|l| l.segment.track == Track::Mic).map(|l| l.text.as_str()).collect();
        assert_eq!(mic, ["好的我来准备材料"]);
        // The system copy stays for the caller to drop outside meetings (it never reaches the record).
        assert_eq!(kept.iter().filter(|l| l.segment.track == Track::Sys).count(), 1);
    }

    #[test]
    fn history_shape_title_body_and_wav() {
        let start = 1_794_000_000.0;
        let mut meta = AudioMetadata::new(start);
        meta.t_end = Some(iso(start + 3.0));
        meta.meeting_apps = vec!["zoom.exe".into()];
        let seg = segment("mic-0001.enc", Track::Mic, start, start + 3.0);
        meta.segments = vec![seg.clone()];
        let mut one = TranscriptLine::new(seg.clone(), "S1", "合成测试");
        one.confidence = Some(0.75);
        let labels: HashMap<String, String> = [("S1".to_string(), "我".repeat(300))].into();
        let record = record(&meta, "win-test0001", &[one], &labels, &BTreeMap::new(), 7);
        assert!(record.title.chars().count() <= 200);
        assert!(record.body.contains("：合成测试"));
        assert_eq!(record.capture.confidence, Some(0.75));
        assert_eq!(record.source, "windows.audio");
        assert_eq!(record.source_ref.as_deref(), Some(meta.id.as_str()));
        assert_eq!(record.id, meta.id);
        assert_eq!(record.people, Some(vec![]));
        assert_eq!(record.context.as_ref().unwrap().app.as_deref(), Some("zoom.exe"));
        assert!(record.media.as_ref().unwrap()[0].expires.is_some());
        assert_eq!(record.media.as_ref().unwrap()[0].path, format!("audio/{}/{}", &meta.t_start[..10], meta.id));
        // A person split into several local labels appears once in the title.
        let split = self::record(
            &meta,
            "win-test0001",
            &["S1", "S2", "S3"].map(|l| TranscriptLine::new(seg.clone(), l, "合成")),
            &[("S1", "我"), ("S2", "同事"), ("S3", "我")].map(|(a, b)| (a.to_string(), b.to_string())).into(),
            &BTreeMap::new(),
            7,
        );
        assert!(split.title.ends_with(" · 我、同事"), "{}", split.title);
        let unlimited = self::record(&meta, "win-test0001", &[TranscriptLine::new(seg, "S1", "合成")], &HashMap::new(), &BTreeMap::new(), 0);
        assert_eq!(unlimited.media.unwrap()[0].expires, Some(None));
        let data = wav(&[0.0, 1.0, -1.0]);
        assert_eq!(data.len(), 50);
        assert_eq!(&data[..4], b"RIFF");
        assert_eq!(i16::from_le_bytes([data[48], data[49]]), -32767);
    }

    #[test]
    fn body_lines_use_the_conversation_clock_and_sort_by_time() {
        let start = parse_time("2026-11-29T14:00:00+08:00").unwrap();
        let mut meta = AudioMetadata::with_id("01J00000000000000000000009".into(), start);
        meta.t_start = "2026-11-29T14:00:00+08:00".into();
        meta.t_end = Some("2026-11-29T14:01:00+08:00".into());
        let later = AudioSegment { file: "mic-0002.enc".into(), track: Track::Mic, t_start: "2026-11-29T14:00:40+08:00".into(), t_end: "2026-11-29T14:00:44+08:00".into(), dbfs: -20.0, sample_start_us: None };
        let first = AudioSegment { file: "mic-0001.enc".into(), track: Track::Mic, t_start: "2026-11-29T14:00:05+08:00".into(), t_end: "2026-11-29T14:00:09+08:00".into(), dbfs: -20.0, sample_start_us: None };
        let labels: HashMap<String, String> = [("S1".to_string(), "我".to_string()), ("S2".to_string(), "对方".to_string())].into();
        let lines = [TranscriptLine::new(later, "S2", "收到"), TranscriptLine::new(first, "S1", "你好")];
        let plain = self::record(&meta, "win-x", &lines, &labels, &BTreeMap::new(), 7);
        assert_eq!(plain.body, "[14:00:05] 我：你好\n[14:00:40] 对方：收到");
        // A label of one line counts from the first spoken line and leaves the title alone.
        let record = record(&meta, "win-x", &lines, &labels, &BTreeMap::from([(1, "对方 2".to_string())]), 7);
        assert_eq!(record.body, "[14:00:05] 我：你好\n[14:00:40] 对方 2：收到");
        assert_eq!(record.title, plain.title);
        assert!(record.title.starts_with("对话 · 14:00–14:01 · "));
    }

    #[test]
    fn consolidate_merges_long_speakers_and_attaches_short_ones() {
        let mut speakers = vec![
            speaker("S1", &[1.0, 0.0, 0.0], 100.0, Track::Mic),
            speaker("S2", &[0.9, 0.3, 0.0], 40.0, Track::Mic), // the same person split in two long ones
            speaker("S3", &[0.0, 1.0, 0.0], 80.0, Track::Mic), // another person
            speaker("S4", &[0.7, 0.5, 0.0], 3.0, Track::Mic),  // short windows, each like one person
            speaker("S5", &[0.1, 0.9, 0.3], 2.0, Track::Mic),
            speaker("S6", &[0.0, 0.0, 1.0], 2.0, Track::Mic), // like nobody
            speaker("S7", &[1.0, 0.0, 0.0], 50.0, Track::Sys), // the other track never merges with mic
        ];
        let map = consolidate_default(&speakers);
        assert_eq!(map["S2"], "S1");
        assert_eq!(map["S4"], "S1");
        assert_eq!(map["S5"], "S3");
        assert_eq!(map["S6"], "S6");
        assert_eq!(map["S7"], "S7");
        let mut windows = vec![
            VoiceWindow { segment: 0, offset: 0, count: 48_000, local: "S2".into() },
            VoiceWindow { segment: 1, offset: 0, count: 48_000, local: "S5".into() },
        ];
        apply(&map, &mut windows, &mut speakers);
        assert_eq!(windows.iter().map(|w| w.local.as_str()).collect::<Vec<_>>(), ["S1", "S3"]);
        assert_eq!(speakers.iter().map(|s| s.local.as_str()).collect::<Vec<_>>(), ["S1", "S3", "S6", "S7"]);
        assert!((speakers[0].seconds - 143.0).abs() < 0.001);
        // All short (a few-second conversation): nothing moves.
        let short = consolidate_default(&[speaker("A", &[1.0, 0.0], 2.0, Track::Mic), speaker("B", &[1.0, 0.0], 2.0, Track::Mic)]);
        assert_eq!(short, HashMap::from([("A".to_string(), "A".to_string()), ("B".to_string(), "B".to_string())]));
        assert_eq!(nearest(&[0.2, 1.0, 0.0], Track::Mic, &speakers, 0.3).as_deref(), Some("S3"));
        assert_eq!(nearest(&[0.0, 0.0, -1.0], Track::Mic, &speakers, 0.3), None);
    }

    /// Shared with the Mac and Android implementations.
    #[test]
    fn consolidation_follows_the_shared_contract_vectors() {
        #[derive(Deserialize)]
        struct Speaker {
            local: String,
            seconds: f64,
            centroid: Vec<f32>,
        }
        #[derive(Deserialize)]
        struct Sample {
            name: String,
            speakers: Vec<Speaker>,
            groups: Vec<Vec<String>>,
        }
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../schema/fixtures/speaker-consolidation.json");
        let cases: Vec<Sample> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let speakers: Vec<LocalSpeaker> = case
                .speakers
                .iter()
                .map(|s| LocalSpeaker { local: s.local.clone(), track: Track::Mic, seconds: s.seconds, centroid: s.centroid.clone(), weighted_sum: s.centroid.iter().map(|v| f64::from(*v) * s.seconds).collect() })
                .collect();
            let map = consolidate_default(&speakers);
            let mut groups: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for s in &speakers {
                groups.entry(map.get(&s.local).cloned().unwrap_or_else(|| s.local.clone())).or_default().push(s.local.clone());
            }
            let mut got: Vec<Vec<String>> = groups.into_values().map(|mut g| { g.sort(); g }).collect();
            got.sort_by(|a, b| a[0].cmp(&b[0]));
            assert_eq!(got, case.groups, "shared case {}", case.name);
        }
    }

    #[test]
    fn bleed_and_text_coverage_catch_speaker_sound() {
        assert!(is_bleed(&[1.0, 0.1], &[vec![0.0, 1.0], vec![1.0, 0.0]]));
        assert!(!is_bleed(&[1.0, 0.0], &[vec![0.3, 1.0]]));
        assert!(!is_bleed(&[1.0, 0.0], &[]));
        assert_eq!(coverage("走过了冬就到家", "走过了冬天，就到家了"), 1.0);
        assert_eq!(coverage("完全不同的话", "走过了冬天"), 0.0);
        // The two tracks cut differently: one mic sentence spans two system segments, joined for the comparison.
        let kept = remove_echo(vec![
            line(Track::Mic, 0.0, 6.0, "走过了冬就到家"),
            line(Track::Sys, 0.0, 3.0, "走过了冬天"),
            line(Track::Sys, 3.0, 3.0, "就到家了"),
            line(Track::Mic, 0.0, 1.0, "是"),
        ]);
        assert_eq!(kept.iter().filter(|l| l.segment.track == Track::Mic).map(|l| l.text.as_str()).collect::<Vec<_>>(), ["是"]);
    }

    #[test]
    fn speaker_mostly_from_loudspeaker_is_dropped_whole() {
        let segments: Vec<AudioSegment> = (0..10).map(|i| segment(&format!("mic-{i}.enc"), Track::Mic, 1_794_000_000.0 + f64::from(i) * 10.0, 1_794_000_000.0 + f64::from(i) * 10.0 + 3.0)).collect();
        // 0–5 are the music voice S2, 6–9 are me, S1.
        let windows: Vec<VoiceWindow> = (0..10).map(|i| VoiceWindow { segment: i, offset: 0, count: 48_000, local: if i < 6 { "S2".into() } else { "S1".into() } }).collect();
        let set = |items: &[usize]| items.iter().copied().collect::<BTreeSet<_>>();
        assert_eq!(expand_bleed_default(&set(&[0, 1, 2, 3]), &windows, &segments), set(&[0, 1, 2, 3, 4, 5]));
        // A stray sentence of mine misjudged does not remove me whole.
        assert_eq!(expand_bleed_default(&set(&[0, 1, 2, 3, 7]), &windows, &segments), set(&[0, 1, 2, 3, 4, 5, 7]));
        // Two hits are too few to judge.
        assert_eq!(expand_bleed_default(&set(&[0, 1]), &windows, &segments), set(&[0, 1]));
    }

    #[test]
    fn unit_and_cosine_reject_degenerate_vectors() {
        assert!(unit(&[0.0, 0.0]).is_empty());
        assert!(unit(&[f32::NAN, 1.0]).is_empty());
        assert_eq!(cosine(&[1.0], &[1.0, 0.0]), -1.0);
        assert_eq!(cosine(&[], &[]), -1.0);
        assert!((cosine(&[3.0, 4.0], &[3.0, 4.0]) - 1.0).abs() < 1e-6);
    }
}
