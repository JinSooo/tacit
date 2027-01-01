//! One finished watch memo over private pipes. No AudioStore, settings,
//! diagnostics, sample registration, cloud or normal worker dispatch.
mod input;

use super::logic::{self, EMBEDDING_DIM, SAMPLE_RATE as RATE, SHORT_SEGMENT_SAMPLES, WINDOW_SAMPLES};
use super::sherpa::{LocalModels, WordTiming};
use crate::audio::logic::Track;
use crate::audio::vad::{library_path, SherpaApi, SherpaVad, VoiceDetector};
use crate::redaction::redact_string;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Read, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};

pub const SUBCOMMAND: &str = "watch-audio";
const MAX_REPLY: usize = 2 * 1024 * 1024;
type Result<T> = std::result::Result<T, ()>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Owner {
    vector: Vec<f32>,
    threshold: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    v: u8,
    frames: usize,
    manual: bool,
    #[serde(deserialize_with = "Option::deserialize")]
    owner: Option<Owner>,
}

impl Header {
    fn parse(data: &[u8]) -> Result<Self> {
        let header: Self = serde_json::from_slice(data).map_err(|_| ())?;
        // serde also accepts positional tuples for structs. All v1 values
        // are numeric, boolean or null, so every colon denotes a field.
        let fields = if header.owner.is_some() { 6 } else { 4 };
        if header.v != 1
            || !(1..=28_800_000).contains(&header.frames)
            || data.iter().filter(|&&b| b == b':').count() != fields
        {
            return Err(());
        }
        if let Some(owner) = &header.owner {
            if owner.vector.len() != EMBEDDING_DIM
                || logic::unit(&owner.vector).is_empty()
                || !(owner.threshold > 0.0 && owner.threshold <= 1.0)
            {
                return Err(());
            }
        }
        Ok(header)
    }
}

#[derive(Serialize)]
struct Line {
    start: usize,
    end: usize,
    speaker: String,
    text: String,
}

#[derive(Serialize)]
struct Reply {
    v: u8,
    state: &'static str,
    matched_frames: usize,
    lines: Vec<Line>,
}

impl Reply {
    fn denied(matched_frames: usize) -> Self {
        Self {
            v: 1,
            state: "needs_consent",
            matched_frames,
            lines: Vec::new(),
        }
    }
}

/// Keep the 16-bit input and decode only one bounded model window at a time.
struct Pcm(Vec<u8>);

impl Pcm {
    fn samples(&self, range: Range<usize>) -> Vec<f32> {
        self.0[2 * range.start..2 * range.end]
            .chunks_exact(2)
            .map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0)
            .collect()
    }

    fn detect(&self, models: &Path) -> Result<Vec<Range<usize>>> {
        let model = models.join("silero_vad.onnx");
        if !model.is_file() {
            return Err(());
        }
        let api = SherpaApi::load(&library_path()).map_err(|_| ())?;
        let mut vad = SherpaVad::for_watch(api, &model).map_err(|_| ())?;
        let frames = self.0.len() / 2;
        let mut speech = Vec::new();
        let mut cursor = 0;
        for offset in (0..frames).step_by(16_384) {
            let end = frames.min(offset + 16_384);
            for window in self.samples(offset..end).chunks(512) {
                vad.accept(window);
            }
            if end == frames {
                vad.flush();
            }
            // Drain as we go, retaining neither the samples nor per-line vectors.
            for (start, samples) in vad.take_segments() {
                let start = usize::try_from(start).map_err(|_| ())?;
                if start > frames {
                    return Err(());
                }
                let from = start.max(cursor);
                let to = frames.min(start + samples.len());
                if from < to {
                    speech.push(from..to);
                    cursor = to;
                }
            }
        }
        Ok(speech)
    }
}

fn read(mut input: impl Read) -> Result<(Header, Pcm)> {
    let mut prefix = [0; 4];
    input.read_exact(&mut prefix).map_err(|_| ())?;
    let length = u32::from_be_bytes(prefix) as usize;
    if !(1..=16_384).contains(&length) {
        return Err(());
    }
    let mut bytes = vec![0; length];
    input.read_exact(&mut bytes).map_err(|_| ())?;
    let header = Header::parse(&bytes)?;
    let mut pcm = vec![0; header.frames * 2];
    input.read_exact(&mut pcm).map_err(|_| ())?;
    if input.read(&mut [0]).map_err(|_| ())? != 0 {
        return Err(());
    }
    Ok((header, Pcm(pcm)))
}

trait Speech {
    fn vector(&mut self, samples: &[f32]) -> Result<Vec<f32>>;
    fn text(&mut self, samples: &[f32]) -> Result<String>;
    fn timed_text(&mut self, samples: &[f32]) -> Result<(String, Option<WordTiming>)>;
    fn word_timing(&mut self, samples: &[f32]) -> Option<WordTiming>;
}

impl Speech for LocalModels {
    fn timed_text(&mut self, samples: &[f32]) -> Result<(String, Option<WordTiming>)> {
        self.release_extractor();
        LocalModels::timed_text(self, samples).map_err(|_| ())
    }

    fn word_timing(&mut self, samples: &[f32]) -> Option<WordTiming> {
        LocalModels::word_timing(self, samples)
    }

    fn vector(&mut self, samples: &[f32]) -> Result<Vec<f32>> {
        self.embedding(samples).map_err(|_| ())
    }

    fn text(&mut self, samples: &[f32]) -> Result<String> {
        // Speaker matching is finished before ASR starts. Do not keep
        // both models' native buffers resident during long memos.
        self.release_extractor();
        self.fast(samples).map(|result| result.text).map_err(|_| ())
    }
}

// Each ~32 ms window must have the same character. A change anywhere
// keeps the entire gap, regardless of its absolute volume.
fn steady_power(samples: &[f32], hum: bool, spread: f64) -> Option<(f64, f64)> {
    let count = samples.len() / 512;
    if count < 6 {
        return None;
    }
    let (mut low, mut high) = (f64::INFINITY, 0.0_f64);
    for i in 0..count {
        let window = &samples[i * samples.len() / count..(i + 1) * samples.len() / count];
        let first = f64::from(window[0]);
        let (mut previous, mut power, mut cross) = (first, first * first, 0.0);
        for &x in &window[1..] {
            let sample = f64::from(x);
            power += sample * sample;
            cross += previous * sample;
            previous = sample;
        }
        let pair_power = 2.0 * power - first * first - previous * previous;
        let stable = if hum {
            2.0 * cross >= 0.85 * pair_power
        } else {
            (2.0 * cross).abs() <= 0.18 * pair_power
        };
        if power == 0.0 || !stable {
            return None;
        }
        let mean = power / window.len() as f64;
        low = low.min(mean);
        high = high.max(mean);
        if high > spread * low {
            return None;
        }
    }
    Some((low, high))
}

// A pure electronic tone obeys x[n-1] + x[n+1] = 2 cos(w) x[n]. The
// entire clip must fit to within PCM16 rounding error, not just its peak.
fn pure_tone(samples: &[f32]) -> bool {
    let (mut energy, mut product) = (0.0, 0.0);
    for w in samples.windows(3) {
        let x = f64::from(w[1]);
        energy += x * x;
        product += x * (f64::from(w[0]) + f64::from(w[2]));
    }
    if energy <= samples.len() as f64 / (2048.0 * 2048.0) {
        return false;
    }
    let coefficient = product / energy;
    coefficient > 1.79 && coefficient < 1.999 && samples.windows(3).all(|w| {
        (coefficient * f64::from(w[1]) - f64::from(w[0]) - f64::from(w[2])).abs() <= 2.1 / 32768.0
    })
}

// Only probe unpadded gaps missed by VAD. Fit a single mains frequency
// over 100 ms (exactly 5 or 6 periods). Its residual must be stable,
// near-white and at least 10 dB below the original in every window.
// Never feed a filtered signal to ASR, recognition or playback.
fn stationary_noise(samples: &[f32]) -> bool {
    let Some(start) = samples.iter().position(|&v| v != 0.0) else { return true };
    let end = samples.iter().rposition(|&v| v != 0.0).unwrap() + 1;
    let samples = if start.max(samples.len() - end) >= 320 { &samples[start..end] } else { samples };
    if steady_power(samples, false, 1.5).is_some() || input::background(samples) {
        return !input::has_periodic_signal(samples);
    }
    if samples.len() < RATE / 2 {
        return false;
    }
    let Some((low, _)) = steady_power(samples, true, 1.5) else {
        return false;
    };
    if pure_tone(samples) {
        return true;
    }
    let block = RATE / 10;
    for hz in [50.0, 60.0] {
        let step = std::f64::consts::TAU * hz / RATE as f64;
        let basis: Vec<_> = (0..block).map(|i| (step * i as f64).sin_cos()).collect();
        let mut residual = vec![0.0_f32; samples.len()];
        for offset in (0..samples.len()).step_by(block) {
            let start = offset.min(samples.len() - block);
            let (mut a, mut b) = (0.0, 0.0);
            for (i, &(s, c)) in basis.iter().enumerate() {
                let x = f64::from(samples[start + i]);
                a += x * s;
                b += x * c;
            }
            a *= 2.0 / block as f64;
            b *= 2.0 / block as f64;
            for i in offset - start..block {
                residual[start + i] = (f64::from(samples[start + i]) - a * basis[i].0 - b * basis[i].1) as f32;
            }
        }
        if steady_power(&residual, false, 1.3).is_some_and(|(_, high)| high <= low * 0.1) {
            return true;
        }
    }
    false
}

// A VAD cut can leave a fading syllable that hallucinates a second line
// in isolation. Require continuity, decay and 40 ms of digital silence
// before the next clip. Leave separated sounds in the unassigned gap.
fn release_end(pcm: &Pcm, clip: Range<usize>, limit: usize) -> usize {
    const BLOCK: usize = 256;
    const QUIET: usize = RATE / 25;
    let end = clip.end;
    if end >= limit {
        return end;
    }
    let samples = pcm.samples(end - BLOCK..limit.min(end + RATE / 4));
    let (preceding, tail) = samples.split_at(BLOCK);
    // Never decode one-step quantization residue as a separate word.
    // A later sound, even one sample, still has its own recognition pass.
    if limit == pcm.0.len() / 2 && limit - end <= RATE / 25 && clip.len() + tail.len() <= 31 * RATE
        && tail.len() >= BLOCK && preceding.iter().any(|x| x.abs() > 1.0 / 32768.0)
        && preceding[BLOCK - 32..].iter().any(|&x| x != 0.0)
        && tail[..32].iter().any(|&x| x != 0.0)
        && tail[..32].iter().all(|x| x.abs() <= 1.0 / 32768.0)
        && tail[32..].iter().all(|&x| x == 0.0)
    {
        return limit;
    }
    if preceding[BLOCK - 1] == 0.0 || tail[0] == 0.0 {
        return end;
    }
    let mut length = 0;
    for (i, &sample) in tail.iter().enumerate() {
        if sample != 0.0 {
            length = i + 1;
        } else if i + 1 - length >= RATE / 500 {
            break; // Allow brief zero crossings.
        }
    }
    // Preserve the existing short, uninterrupted end-of-file context.
    if limit == pcm.0.len() / 2
        && limit - end <= RATE / 4
        && tail.len() - length < RATE / 500
        && limit - clip.start <= 31 * RATE
    {
        return limit;
    }
    if !(2 * BLOCK..=RATE / 5).contains(&length)
        || clip.len() + length > 31 * RATE
        || tail.len() < length + QUIET
        || tail[length..length + QUIET].iter().any(|&x| x != 0.0)
    {
        return end;
    }
    let power = |window: &[f32]| window.iter().map(|&x| f64::from(x).powi(2)).sum::<f64>();
    let head = power(&tail[..BLOCK]);
    if power(preceding) > head && head > power(&tail[length - BLOCK..length]) {
        end + length
    } else {
        end
    }
}

fn process(
    header: &Header,
    pcm: &Pcm,
    models: &mut impl Speech,
    detect: impl FnOnce() -> Result<Vec<Range<usize>>>,
) -> Result<Reply> {
    if !header.manual && header.owner.is_none() {
        return Ok(Reply::denied(0));
    }
    let mut speakers = Vec::new();
    let mut counts = HashMap::<String, usize>::new();
    let mut phrases = Vec::new();
    let mut cursor = 0;
    let detections = detect()?;
    for voice in detections.iter().filter(|s| s.len() >= SHORT_SEGMENT_SAMPLES) {
        if voice.start < cursor || voice.end > header.frames || voice.len() > 30 * RATE {
            return Err(());
        }
        // Equal windows up to three seconds, a single assignment per phrase.
        let chunks = voice.len().div_ceil(WINDOW_SAMPLES);
        let mut sum = vec![0.0; EMBEDDING_DIM];
        for i in 0..chunks {
            let lower = voice.start + i * voice.len() / chunks;
            let upper = voice.start + (i + 1) * voice.len() / chunks;
            let vector = models.vector(&pcm.samples(lower..upper))?;
            if vector.len() != EMBEDDING_DIM {
                return Err(());
            }
            for (s, v) in sum.iter_mut().zip(vector) {
                *s += v;
            }
        }
        let vector = logic::unit(&sum);
        if vector.is_empty() {
            return Err(());
        }
        let local = logic::assign(&vector, Track::Mic, voice.len() as f64 / RATE as f64, &mut speakers);
        *counts.entry(local.clone()).or_default() += voice.len();
        cursor = voice.end;
        phrases.push((voice.clone(), local));
    }

    // Authorize only from independent clusters and integer speech frames,
    // before any reading labels or padding are computed.
    let mut confirmed = HashSet::new();
    let mut matched = 0;
    for speaker in &mut speakers {
        let frames = counts[&speaker.local];
        speaker.seconds = frames as f64 / RATE as f64;
        if frames >= 6 * RATE
            && header
                .owner
                .as_ref()
                .is_some_and(|owner| logic::cosine(&owner.vector, &speaker.centroid) >= owner.threshold)
        {
            confirmed.insert(speaker.local.clone());
            matched += frames;
        }
    }
    if !header.manual && matched < 20 * RATE {
        return Ok(Reply::denied(matched));
    }

    let groups = logic::consolidate_default(&speakers);
    let mine: HashSet<_> = confirmed.iter().map(|key| &groups[key]).collect();
    let long: HashSet<_> = speakers
        .iter()
        .filter(|s| s.seconds >= 6.0)
        .map(|s| &groups[&s.local])
        .collect();
    let mut numbers = HashMap::new();
    let mut lines = Vec::new();
    let mut text_bytes = 0;
    let mut remaining = detections.iter().peekable();
    let mut recognize = |span: Range<usize>, speaker: Option<&str>| -> Result<()> {
        let samples = pcm.samples(span.clone());
        if samples.iter().all(|&sample| sample == 0.0) {
            return Ok(());
        }
        // A detection too short for a voiceprint still protects speech. Both
        // detections and decode windows are in ascending, nonoverlapping order.
        let mut unconfirmed = false;
        if speaker.is_none() {
            while remaining.next_if(|d| d.end <= span.start).is_some() {}
            unconfirmed = remaining.peek().is_none_or(|d| d.start >= span.end);
            if unconfirmed && stationary_noise(&samples) {
                return Ok(());
            }
        }
        // Playback padding can include somebody else's reply. Never give
        // words recovered from a crop the detected speaker's name.
        let raw = if speaker.is_some() {
            models.text(&samples)?
        } else {
            input::reply(&samples, models, unconfirmed)?
        };
        let raw = raw.trim();
        if !raw.chars().any(char::is_alphanumeric) {
            return Ok(());
        }
        text_bytes += raw.len();
        if text_bytes > MAX_REPLY || lines.len() >= 3600 {
            return Err(());
        }
        // Keep the same single-line result as AudioAnalysis.Models.
        let text = redact_string(raw)
            .0
            .split(['\r', '\n'])
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        lines.push(Line {
            start: span.start,
            end: span.end,
            speaker: speaker.unwrap_or("对方").to_string(),
            text,
        });
        Ok(())
    };
    // After admission, keep quiet speech outside the padded VAD clips for
    // either kind of authorized memo. It never identifies a speaker.
    let preserved = |span: Range<usize>| input::preserved_ranges(span, pcm);
    // Reserve each onset from the original VAD bounds before adding releases.
    let padded_start = |i: usize| {
        let Some((voice, _)) = phrases.get(i) else {
            return header.frames;
        };
        let previous = if i == 0 { 0 } else { phrases[i - 1].0.end };
        if voice.start - previous <= RATE {
            previous
        } else {
            voice.start - 3 * RATE / 4
        }
    };
    cursor = 0;
    for (i, (voice, local)) in phrases.iter().enumerate() {
        let start = padded_start(i);
        for span in preserved(cursor..start) {
            recognize(span, None)?;
        }
        let group = &groups[local];
        let speaker = if mine.contains(group) {
            "我".to_string()
        } else if long.contains(group) {
            let next = numbers.len() + 1;
            format!("对方 {}", numbers.entry(group).or_insert(next))
        } else {
            "对方".to_string()
        };
        cursor = release_end(pcm, start..voice.end, padded_start(i + 1));
        recognize(start..cursor, Some(&speaker))?;
    }
    for span in preserved(cursor..header.frames) {
        recognize(span, None)?;
    }
    let state = if lines.is_empty() { "empty" } else { "ready" };
    Ok(Reply {
        v: 1,
        state,
        matched_frames: matched,
        lines,
    })
}

// A native DLL can use either the CRT descriptors or Win32 standard handles.
// Reserve a separate output pipe before loading any library, then redirect
// both mechanisms for the rest of this single-use process.
#[cfg(windows)]
pub(crate) fn private_output() -> Result<File> {
    use std::os::windows::io::{AsHandle, RawHandle};
    extern "C" {
        fn _open(path: *const std::ffi::c_char, flags: i32, ...) -> i32;
        fn _dup2(from: i32, to: i32) -> i32;
        fn _get_osfhandle(fd: i32) -> isize;
        fn _close(fd: i32) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn SetStdHandle(which: u32, handle: RawHandle) -> i32;
    }

    let output = io::stdout().as_handle().try_clone_to_owned().map_err(|_| ())?;
    // SAFETY: this runs at startup. The duplicated CRT descriptors own the
    // NUL handles used by SetStdHandle until process exit.
    unsafe {
        let sink = _open(c"NUL".as_ptr(), 1); // _O_WRONLY
        if sink < 0 {
            return Err(());
        }
        let ok = _dup2(sink, 1) == 0 && _dup2(sink, 2) == 0;
        if sink > 2 {
            _close(sink);
        }
        if !ok {
            return Err(());
        }
        for (fd, which) in [(1, -11i32), (2, -12i32)] {
            let handle = _get_osfhandle(fd);
            if handle == -1 || SetStdHandle(which as u32, handle as RawHandle) == 0 {
                return Err(());
            }
        }
    }
    Ok(output.into())
}

#[cfg(unix)]
fn private_output() -> Result<File> {
    use std::os::fd::{AsFd, AsRawFd};
    extern "C" {
        fn dup2(from: i32, to: i32) -> i32;
    }
    let output = io::stdout().as_fd().try_clone_to_owned().map_err(|_| ())?;
    let sink = File::options().write(true).open("/dev/null").map_err(|_| ())?;
    for fd in [1, 2] {
        // SAFETY: single-use subprocess, before loading the model library.
        if unsafe { dup2(sink.as_raw_fd(), fd) } < 0 {
            return Err(());
        }
    }
    Ok(output.into())
}

pub(crate) fn models_dir() -> Result<PathBuf> {
    let args: Vec<_> = std::env::args_os().skip(2).collect();
    let [flag, value] = args.as_slice() else {
        return Err(());
    };
    let path = PathBuf::from(value);
    if flag != "--models" || !path.is_absolute() {
        return Err(());
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err(());
        };
        if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
            return Err(());
        }
    }
    Ok(path)
}

fn execute() -> Result<()> {
    let mut output = private_output()?;
    let dir = models_dir()?;
    let (header, pcm) = read(io::stdin().lock())?;
    let reply = process(&header, &pcm, &mut LocalModels::new(&dir), || pcm.detect(&dir))?;
    let bytes = serde_json::to_vec(&reply).map_err(|_| ())?;
    if bytes.len() > MAX_REPLY {
        return Err(());
    }
    output.write_all(&bytes).map_err(|_| ())
}

pub fn run() -> i32 {
    if execute().is_ok() {
        0
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::VecDeque;

    #[derive(Deserialize)]
    struct Fixtures {
        cases: Vec<Example>,
        timing: Vec<Timing>,
        #[serde(rename = "shortAnswers")]
        short_answers: Vec<Answer>,
        #[serde(rename = "invalidHeaders")]
        invalid: Vec<String>,
    }

    #[derive(Deserialize)]
    struct Timing {
        text: String,
        seconds: Option<usize>,
        #[serde(rename = "onsetClick")]
        onset_click: Option<usize>,
        #[serde(rename = "syllableAt")]
        syllable_at: Option<usize>,
        #[serde(rename = "burstAt")]
        burst_at: Option<usize>,
        #[serde(default, rename = "toneBursts")]
        tone_bursts: Vec<(usize, usize, i16)>,
        #[serde(default, rename = "punctuationAt")]
        punctuation_at: Vec<usize>,
        #[serde(rename = "rawWord")]
        raw_word: Option<String>,
        #[serde(rename = "probeWords")]
        probe_words: Option<Vec<String>>,
        #[serde(rename = "rawMS")]
        raw_ms: Option<i32>,
        #[serde(default)]
        detected: bool,
        #[serde(default)]
        modulated: bool,
        #[serde(default)]
        rattle: bool,
        #[serde(default, rename = "softOnset")]
        soft_onset: bool,
        #[serde(rename = "lastMS")]
        markers: VecDeque<Option<i32>>,
        show: bool,
    }

    #[derive(Deserialize)]
    struct Answer {
        name: String,
        #[serde(rename = "rawMS")]
        raw_ms: Option<i32>,
        #[serde(rename = "movedMS")]
        moved_ms: Option<i32>,
        #[serde(rename = "movedWord")]
        moved_word: Option<String>,
        attack: Option<usize>,
        #[serde(rename = "halfPeriod")]
        half_period: Option<usize>,
        #[serde(rename = "middleHalfPeriod")]
        middle_half_period: Option<usize>,
        voiced: Option<usize>,
        offset: Option<usize>,
        #[serde(default)]
        ambient: bool,
        #[serde(default)]
        assigned: bool,
        #[serde(default, rename = "highFrequency")]
        high_frequency: bool,
        level: Option<i16>,
        replies: Vec<String>,
        expected: String,
    }

    #[derive(Deserialize)]
    struct Example {
        name: String,
        frames: usize,
        manual: bool,
        owner: Option<Vec<f32>>,
        threshold: Option<f64>,
        speech: Vec<(usize, usize, f32, f32)>,
        matched: usize,
        state: String,
        lines: Vec<(usize, usize, String)>,
        #[serde(default)]
        silence: bool,
        #[serde(default)]
        levels: Vec<(usize, usize, i16)>,
        #[serde(default)]
        noise: bool,
        pattern: Option<String>,
        tone: Option<u32>,
        island: Option<(usize, usize, u32, i16)>,
    }

    impl Example {
        fn synthetic_pcm(&self) -> Pcm {
            let mut signal = vec![i16::from(!self.silence); self.frames];
            for &(start, end, level) in &self.levels {
                signal[start..end].fill(level);
            }
            if self.noise {
                let mut seed = 1_u32;
                for sample in &mut signal {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    let x = (seed >> 24) as i16 - 128;
                    *sample *= if x == 0 { 1 } else { x };
                }
            }
            if self.pattern.as_deref() == Some("colored") {
                let original = signal.clone();
                for (i, sample) in signal.iter_mut().enumerate() {
                    *sample = original[i.saturating_sub(3)..=i].iter().sum();
                }
            } else if self.pattern.as_deref() == Some("highpass") {
                for i in (1..signal.len()).rev() {
                    signal[i] -= signal[i - 1];
                }
            } else if self.pattern.as_deref() == Some("pulse") {
                for (i, sample) in signal.iter_mut().enumerate() {
                    let gain = 1.0 + 0.7 * (6.0 * std::f64::consts::PI * i as f64 / 16_000.0).sin();
                    *sample = (f64::from(*sample) * gain).round() as i16;
                }
            }
            if let Some(tone) = self.tone {
                let step = std::f64::consts::TAU * f64::from(tone) / 16_000.0;
                for (i, sample) in signal.iter_mut().enumerate() {
                    *sample += (512.0 * (i as f64 * step).sin()).round() as i16;
                }
            }
            if let Some((start, end, hz, amplitude)) = self.island {
                let step = std::f64::consts::TAU * f64::from(hz) / RATE as f64;
                for (i, sample) in signal.iter_mut().enumerate().take(end).skip(start) {
                    *sample += (f64::from(amplitude) * (i as f64 * step).sin()).round() as i16;
                }
            }
            Pcm(signal.into_iter().flat_map(i16::to_le_bytes).collect())
        }
    }

    fn fixtures() -> Fixtures {
        serde_json::from_str(include_str!("../../../../schema/fixtures/watch-worker.json")).unwrap()
    }

    fn padded(mut vector: Vec<f32>) -> Vec<f32> {
        vector.resize(EMBEDDING_DIM, 0.0);
        vector
    }

    #[derive(Default)]
    struct Fake {
        markers: Option<VecDeque<Option<WordTiming>>>,
        original_timing: Option<WordTiming>,
        moved_timing: Option<WordTiming>,
        timing_input: Vec<f32>,
        timing_index: usize,
        attempts: Option<Vec<Vec<f32>>>,
        vectors: VecDeque<Vec<f32>>,
        replies: VecDeque<String>,
        calls: usize,
        text: String,
        fail: Option<usize>,
    }

    impl Speech for Fake {
        fn timed_text(&mut self, samples: &[f32]) -> Result<(String, Option<WordTiming>)> {
            Ok((self.text(samples)?, self.original_timing.take()))
        }

        fn word_timing(&mut self, samples: &[f32]) -> Option<WordTiming> {
            if let Some(first) = self.attempts.as_ref().and_then(|v| v.first()) {
                if samples.len() == first.len() + 4800 {
                    assert!(samples[..4800].iter().all(|&v| v == 0.0));
                    assert_eq!(&samples[4800..], first);
                    return self.moved_timing.take();
                }
            }
            let queue = self.markers.as_mut()?;
            let position = [11520, 21120, 4800][self.timing_index];
            assert_eq!(samples.len(), position + self.timing_input.len() + [3200, 3840, 0][self.timing_index]);
            self.timing_index += 1;
            let end = position + self.timing_input.len();
            assert!(samples[..position].iter().all(|&v| v == 0.0));
            assert_eq!(&samples[position..end], self.timing_input);
            assert!(samples[end..].iter().all(|&v| v == 0.0));
            queue.pop_front().expect("unexpected timing check")
        }

        fn vector(&mut self, samples: &[f32]) -> Result<Vec<f32>> {
            assert!((1..=WINDOW_SAMPLES).contains(&samples.len()));
            self.vectors.pop_front().ok_or(())
        }

        fn text(&mut self, samples: &[f32]) -> Result<String> {
            assert!((SHORT_SEGMENT_SAMPLES..=31 * RATE).contains(&samples.len()));
            if let Some(attempts) = &mut self.attempts {
                assert!(!attempts.iter().any(|input| input == samples));
                attempts.push(samples.to_vec());
            }
            self.calls += 1;
            if self.fail == Some(self.calls) {
                return Err(());
            }
            Ok(self.replies.pop_front().unwrap_or_else(|| self.text.clone()))
        }
    }

    #[test]
    fn only_unsupported_words_in_undetected_gaps_are_questioned() {
        for sample in fixtures().timing {
            let frames = sample.seconds.unwrap_or(1) * RATE;
            let header = Header { v: 1, frames, manual: true, owner: None };
            let mut source = vec![32_i16; frames];
            if sample.seconds.is_some() {
                for value in source.iter_mut().skip(1).step_by(2) { *value = -32; }
            }
            if sample.modulated || sample.rattle || sample.soft_onset {
                let mut seed = 31_u32;
                for (i, value) in source.iter_mut().enumerate() {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    let noise = (seed >> 26) as i16 - 32;
                    *value = if sample.soft_onset {
                        let period = if i / 800 % 2 == 0 { 32 } else { 64 };
                        let wave = ((i % period) as i16 - period as i16 / 2) * 32 / period as i16;
                        noise / 2 + if i < 6000 { 0 } else { wave }
                    } else if sample.rattle {
                        (i % 32) as i16 - 16 + noise / 2
                    } else if (6000..9200).contains(&i) {
                        (i % 80) as i16 - 40
                    } else {
                        noise
                    };
                }
            }
            if let Some(click) = sample.onset_click {
                for (i, value) in source.iter_mut().enumerate() {
                    *value = if i < 6000 { ((i % 80) as i16 - 40) / 2 } else if i % 2 == 0 { 1 } else { -1 };
                }
                source[click] = 1800;
            }
            if let Some(start) = sample.syllable_at {
                for (i, x) in source.iter_mut().enumerate().skip(start).take(6144) {
                    *x = if i / 40 % 2 == 0 { 256 } else { -256 };
                }
            }
            if let Some(start) = sample.burst_at {
                let mut seed = 31_u32;
                for value in &mut source[start..start + 6144] {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    *value = (seed >> 22) as i16 - 512;
                }
            }
            if !sample.tone_bursts.is_empty() {
                source.fill(0);
                for &(start, end, level) in &sample.tone_bursts {
                    for (i, x) in source.iter_mut().enumerate().take(end).skip(start) {
                        *x = if i / 40 % 2 == 0 { level } else { -level };
                    }
                }
            }
            let pcm = Pcm(source.iter().flat_map(|v| v.to_le_bytes()).collect());
            let mut fake = Fake {
                text: sample.text.clone(),
                original_timing: sample.raw_ms.map(|ms| WordTiming::Word(
                    sample.raw_word.as_ref().unwrap_or(&sample.text).clone(), ms as f32 / 1000.0)),
                markers: Some(sample.markers.into_iter().enumerate().map(|(i, ms)| {
                    if sample.punctuation_at.contains(&i) { return Some(WordTiming::Punctuation); }
                    let word = sample.probe_words.as_ref().map(|words| &words[i])
                        .or(sample.raw_word.as_ref()).unwrap_or(&sample.text);
                    ms.map(|t| WordTiming::Word(word.clone(), t as f32 / 1000.0))
                }).collect()),
                timing_input: source.iter().map(|&x| f32::from(x) / 32768.0).collect(),
                ..Default::default()
            };
            let result = process(&header, &pcm, &mut fake, || {
                Ok(sample.detected.then_some(0..4800).into_iter().collect())
            }).unwrap();
            assert!(fake.markers.unwrap().is_empty(), "{}", sample.text);
            assert_eq!(result.lines.len(), usize::from(sample.show), "{}", sample.text);
            assert_eq!(result.matched_frames, 0);
            if sample.show { assert_eq!(result.lines[0].text, sample.text); }
        }
    }

    #[test]
    fn short_answers_preserve_audio_and_cannot_invent_numbers() {
        for sample in fixtures().short_answers {
            let frames = if sample.assigned { 336_000 } else if sample.ambient { 48_000 } else { 32_000 };
            let mut source = vec![0_i16; frames];
            let mut put = |span: Range<usize>, level: i16| {
                let end = span.start + sample.attack.unwrap_or(span.len());
                let third = span.len() / 3;
                let middle = span.start + third..span.start + 2 * third;
                let front = span.start;
                for i in span {
                    let period = if front != 0 && middle.contains(&i) {
                        sample.middle_half_period.or(sample.half_period)
                    } else {
                        sample.half_period
                    };
                    let half_period = if sample.high_frequency || i >= end { 1 } else { period.unwrap_or(40) };
                    source[i] = if (i / half_period) % 2 == 0 { level } else { -level };
                }
            };
            if sample.ambient {
                put(0..frames, 64);
                if sample.voiced.is_none() {
                    put(14_400..17_600, 96);
                }
                let onset = sample.offset.unwrap_or(19_200);
                put(onset..onset + sample.voiced.unwrap_or(9600), sample.level.unwrap_or(256));
            } else {
                let offset = sample.offset.unwrap_or(9600);
                put(offset..offset + sample.voiced.unwrap_or(4800), sample.level.unwrap_or(64));
            }
            let pcm = Pcm(source.iter().copied().flat_map(i16::to_le_bytes).collect());
            let owner = sample.assigned.then(|| Owner { vector: padded(vec![1.0]), threshold: 0.5 });
            let header = Header { v: 1, frames, manual: !sample.assigned, owner };
            let count = sample.replies.len();
            let mut fake = Fake {
                original_timing: sample.raw_ms.map(|ms| WordTiming::Word(sample.replies[0].clone(), ms as f32 / 1000.0)),
                moved_timing: sample.moved_ms.map(|ms| WordTiming::Word(
                    sample.moved_word.unwrap_or_else(|| sample.replies[0].clone()), ms as f32 / 1000.0)),
                attempts: Some(vec![]), replies: sample.replies.into(), ..Default::default()
            };
            let mut detections = vec![];
            if sample.assigned {
                fake.text = "来了。".to_string();
                detections.push(RATE..frames);
                fake.vectors = vec![padded(vec![1.0]); (frames - RATE).div_ceil(WINDOW_SAMPLES)].into();
            }
            let result = process(&header, &pcm, &mut fake, || Ok(detections)).unwrap();
            assert!(fake.attempts.unwrap()[0] == pcm.samples(0..source.len()), "first pass: {}", sample.name);
            assert_eq!(fake.calls, count, "{}", sample.name);
            assert!(fake.moved_timing.is_none(), "{}", sample.name);
            assert_eq!(result.matched_frames, if sample.assigned { 320_000 } else { 0 });
            assert_eq!(result.lines.len(), usize::from(!sample.expected.is_empty()), "{}", sample.name);
            assert_eq!(result.state, if sample.expected.is_empty() { "empty" } else { "ready" });
            if let Some(line) = result.lines.first() {
                let speaker = if sample.assigned { "我" } else { "对方" };
                assert_eq!((line.start, line.end, line.speaker.as_str()), (0, frames, speaker));
                assert_eq!(line.text, sample.expected, "{}", sample.name);
            }
            assert_eq!(pcm.samples(0..source.len()), source.iter().map(|&x| f32::from(x) / 32768.0).collect::<Vec<_>>());
        }
    }

    #[test]
    fn only_independent_speech_authorizes_asr() {
        for sample in fixtures().cases {
            let pcm = sample.synthetic_pcm();
            let header = Header {
                v: 1,
                frames: sample.frames,
                manual: sample.manual,
                owner: sample.owner.map(|v| Owner {
                    vector: padded(v),
                    threshold: sample.threshold.unwrap_or(0.49),
                }),
            };
            let mut fake = Fake {
                text: "合成测试文字".to_string(),
                ..Default::default()
            };
            let mut detected = Vec::new();
            for (start, end, x, y) in sample.speech {
                let span = start..end;
                if span.len() >= SHORT_SEGMENT_SAMPLES {
                    for _ in 0..span.len().div_ceil(WINDOW_SAMPLES) {
                        fake.vectors.push_back(padded(vec![x, y]));
                    }
                }
                detected.push(span);
            }
            let result = process(&header, &pcm, &mut fake, || {
                assert!(header.owner.is_some() || header.manual);
                Ok(detected)
            })
            .unwrap();
            assert_eq!(result.state, sample.state, "{}", sample.name);
            assert_eq!(result.matched_frames, sample.matched, "{}", sample.name);
            assert_eq!(fake.calls, sample.lines.len(), "{}", sample.name);
            if header.owner.is_some() || header.manual {
                assert!(fake.vectors.is_empty());
            }
            let actual: Vec<_> = result
                .lines
                .into_iter()
                .map(|line| {
                    assert_eq!(line.text, "合成测试文字");
                    (line.start, line.end, line.speaker)
                })
                .collect();
            assert_eq!(actual, sample.lines, "{}", sample.name);
        }
    }

    #[test]
    fn framing_requires_exact_bytes_and_valid_headers() {
        for text in fixtures().invalid {
            assert!(Header::parse(text.as_bytes()).is_err());
        }
        let header = br#"{"v":1,"frames":2,"manual":true,"owner":null}"#;
        let mut valid = (header.len() as u32).to_be_bytes().to_vec();
        valid.extend_from_slice(header);
        valid.extend_from_slice(&[0, 128, 255, 127]);
        let (header, pcm) = read(&valid[..]).unwrap();
        assert!(header.manual);
        assert_eq!(pcm.samples(0..2), vec![-1.0, 32767.0 / 32768.0]);
        for bad in [
            vec![],
            vec![0; 3],
            vec![0; 4],
            vec![0, 0, 64, 1],
            vec![255; 4],
            vec![0, 0, 0, 1, 255],
            valid[..valid.len() - 1].to_vec(),
            [valid, vec![0]].concat(),
        ] {
            assert!(read(&bad[..]).is_err());
        }
    }

    #[test]
    fn invalid_voiceprints_cannot_authorize() {
        let parse = |vector: Vec<f32>, threshold: f64| {
            Header::parse(
                &serde_json::to_vec(&json!({
                    "v":1, "frames":28_800_000, "manual":false, "owner":{"vector":vector, "threshold":threshold}
                }))
                .unwrap(),
            )
        };
        let vector = padded(vec![1.0]);
        assert!(parse(vector.clone(), 0.49).is_ok());
        for bad in [padded(vec![]), vec![1.0; 513], vec![1.0]] {
            assert!(parse(bad, 0.49).is_err());
        }
        for threshold in [-1.0, 0.0, 1.1] {
            assert!(parse(vector.clone(), threshold).is_err());
        }
    }

    #[test]
    fn filters_blank_text_redacts_and_fails_instead_of_returning_partial_text() {
        let header = Header {
            v: 1,
            frames: 32_000,
            manual: true,
            owner: None,
        };
        let pcm = Pcm(vec![1; 64_000]);
        let mut fake = Fake {
            text: "  \n ".into(),
            ..Default::default()
        };
        let result = process(&header, &pcm, &mut fake, || Ok(vec![])).unwrap();
        assert_eq!(result.state, "empty");
        assert!(result.lines.is_empty());
        fake.text = " …。！? ".into();
        let result = process(&header, &pcm, &mut fake, || Ok(vec![])).unwrap();
        assert_eq!(result.state, "empty");
        assert!(result.lines.is_empty());
        fake.text = "好。".into();
        let result = process(&header, &pcm, &mut fake, || Ok(vec![])).unwrap();
        assert_eq!(result.state, "ready");
        assert_eq!(result.lines[0].text, "好。");
        fake.text = "4".into();
        let result = process(&header, &pcm, &mut fake, || Ok(vec![])).unwrap();
        assert_eq!(result.state, "ready");
        assert_eq!(result.lines[0].text, "4");
        fake.text = "  合成\r\n\n样例  ".into();
        let result = process(&header, &pcm, &mut fake, || Ok(vec![])).unwrap();
        assert_eq!(result.lines[0].text, "合成 样例");
        fake.text = "密码是987654".into();
        let result = process(&header, &pcm, &mut fake, || Ok(vec![])).unwrap();
        assert!(result.lines[0].text.contains("[已脱敏:"));
        assert!(!result.lines[0].text.contains("987654"));
        fake.calls = 0;
        fake.fail = Some(2);
        fake.vectors = VecDeque::from([padded(vec![1.0]), padded(vec![1.0])]);
        assert!(process(&header, &pcm, &mut fake, || Ok(vec![0..16_000, 16_000..32_000])).is_err());
        assert_eq!(fake.calls, 2);
        fake.text = "x".repeat(MAX_REPLY + 1);
        assert!(process(&header, &pcm, &mut fake, || Ok(vec![])).is_err());
    }
}
