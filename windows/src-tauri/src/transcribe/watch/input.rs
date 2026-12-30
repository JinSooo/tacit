//! Only the decoder sees the alternate windows. Speaker evidence, sample
//! positions and playback all use the original. Mirrors SpeechWindow.swift.
use super::{Result, Speech, WordTiming, RATE};
use std::ops::Range;

// Preserve complete decisions and directions across scripts.
const DECISIONS: &[&str] = &[
    "yes", "ok", "okay", "go", "stop", "wait", "start", "pause", "play", "on", "off",
    "up", "down", "left", "right", "next", "back", "open", "close", "save", "cancel",
];

// Only check unconfirmed answers. Missing timings never justify removal.
fn unsupported_reply(text: &str, samples: &[f32], original: Option<WordTiming>, models: &mut impl Speech) -> bool {
    let Some(key) = short_key(text) else { return false };
    if !(RATE / 4..=20 * RATE).contains(&samples.len())
        || key.is_empty()
        || (key.chars().count() != 1 && (!key.is_ascii() || text.contains(char::is_whitespace)))
        || samples.iter().any(|s| s.abs() > 2048.0 / 32768.0)
    {
        return false;
    }
    let mut shifted = |lead, tail| {
        let mut probe = vec![0.0; lead + samples.len() + tail];
        probe[lead..lead + samples.len()].copy_from_slice(samples);
        models.word_timing(&probe)
    };
    // A noise bed can yield a different word at the start of every
    // decode, ignoring even the 720 ms and 1320 ms of digital silence.
    // Only an explicit stop has an empty key. Missing timing stays unknown.
    let stationary_key = |reading: &WordTiming| -> Option<String> {
        match reading {
            WordTiming::Punctuation => Some(String::new()),
            WordTiming::Word(word, t) if (0.0..=0.30).contains(t) => {
                short_key(word).filter(|value| !value.is_empty() && value != &key)
            }
            _ => None,
        }
    };
    let Some(first) = shifted(11520, 3200) else { return false };
    // With no pitch movement, two words entirely in the zero prefix
    // already contradict the audio. Never run the same probe twice.
    let mut second = None;
    if let WordTiming::Word(_, t) = &first {
        if !(0.0..=0.48).contains(t) {
            return false;
        }
        if !has_modulated_voice(samples, true) {
            second = shifted(21120, 3840);
            match &second {
                Some(WordTiming::Word(_, t)) => return (0.0..=1.08).contains(t),
                None => return false,
                Some(WordTiming::Punctuation) => {}
            }
        }
    }

    // A fluctuating signal could still contain a quiet reply. Only
    // question an unmodified first word with a full second of context.
    let Some(WordTiming::Word(raw, time)) = original else { return false };
    if samples.len() < RATE || !(0.0..=0.30).contains(&time) || short_key(&raw).as_ref() != Some(&key) {
        return false;
    }
    let Some(first_key) = stationary_key(&first) else { return false };
    let onset = &samples[..RATE / 2];
    if has_voicing(onset, 3, true) {
        return false;
    }
    let silent_onset = time <= 0.24 && !has_modulated_voice(onset, true);
    let long_bed = first_key.is_empty() && silent_onset && samples.len() >= 2 * RATE && !changes_direction(samples);
    let unstable = !DECISIONS.contains(&key.as_str()) && (!first_key.is_empty() || silent_onset)
        && !has_voicing(samples, 3, true);
    if !long_bed && !unstable {
        return false;
    }
    let reading = second.or_else(|| shifted(21120, 3840));
    let Some(second_key) = reading.as_ref().and_then(stationary_key) else { return false };
    if first_key.is_empty() && second_key.is_empty() {
        // Two long prefixes can both erase a genuine syllable. Keep the
        // initial word if it follows a shorter shift within one token step.
        if key.chars().count() != 1 || samples.len() > 2 * RATE
            || !changes_direction(onset) || !has_modulated_voice(samples, true)
        {
            return true;
        }
        return match shifted(4800, 0) {
            None => false,
            Some(WordTiming::Punctuation) => true,
            Some(WordTiming::Word(word, moved)) => {
                short_key(&word).as_ref() != Some(&key) || (moved - time - 0.3).abs() >= 0.061
            }
        };
    }
    if first_key.is_empty() || second_key.is_empty() {
        return unstable && silent_onset;
    }
    if changes_direction(samples) {
        return false;
    }
    // A replacement fixed to the very same frame of artificial silence
    // despite ten token steps of movement is not a second confirmation.
    first_key != second_key || (key.chars().count() == 1 && time <= 0.24
        && matches!((&first, &reading), (WordTiming::Word(_, a), Some(WordTiming::Word(_, b))) if a == b))
}

// Reframing can replace real speech with a different word in the prefix.
// Keep a changing pitch contour with 96 ms of strong evidence or 192 ms
// of weaker periodicity, ignoring digital padding and a steady tone.
fn has_modulated_voice(samples: &[f32], protecting: bool) -> bool {
    let Some(first) = samples.iter().position(|&x| x != 0.0) else { return false };
    let last = samples.iter().rposition(|&x| x != 0.0).unwrap();
    let active = &samples[first..=last];
    let frames = active.windows(512).step_by(256);
    let powers: Vec<_> = frames.clone().map(frame_power).collect();
    let peak = reference_power(active, &powers, protecting);
    let (mut strong, mut weak) = (0, 0);
    let (mut low, mut high) = (1.0_f64, 0.0_f64);
    for (frame, energy) in frames.zip(powers) {
        if energy * 16.0 <= peak {
            continue;
        }
        let adjacent = correlation(frame, 1);
        let mut pitch = 0.0_f64;
        if adjacent > 0.4 {
            for delay in (40..=244).step_by(4) {
                pitch = pitch.max(correlation(frame, delay));
            }
            if pitch > 0.35 {
                weak += 1;
            }
            if adjacent > 0.85 && pitch > 0.6 {
                strong += 1;
            }
        }
        low = low.min(pitch);
        high = high.max(pitch);
        if high - low >= 0.2 && (strong >= 6 || weak >= 12) {
            return true;
        }
    }
    false
}

pub(super) fn reply(samples: &[f32], models: &mut impl Speech, unconfirmed: bool) -> Result<String> {
    let Some(start) = samples.iter().position(|&x| x != 0.0) else {
        return Ok(String::new());
    };
    let end = samples.iter().rposition(|&x| x != 0.0).unwrap() + 1;
    let (original, timing) = if samples.len() < RATE / 2 {
        let mut padded = vec![0.0; RATE / 2];
        padded[..samples.len()].copy_from_slice(samples);
        models.timed_text(&padded)?
    } else {
        models.timed_text(samples)?
    };
    let candidate = recover(&original, samples, start..end, models);
    if let Some(WordTiming::Word(raw, time)) = timing.as_ref() {
        if supports_original_word(&original, raw, *time, samples, start..end) {
            let Some(text) = candidate.as_ref() else { return Ok(original) };
            // When two crops switch scripts, move the entire input by
            // 300 ms. Allow one 60 ms step of token alignment error.
            if start.min(samples.len() - end) >= RATE / 5 && short_key(text).as_deref().is_some_and(all_han) {
                let mut moved = vec![0.0; 4800];
                moved.extend_from_slice(samples);
                if let Some(WordTiming::Word(word, shifted)) = models.word_timing(&moved) {
                    if whole_word(&word) == whole_word(&original) && (shifted - *time - 0.3).abs() < 0.061 {
                        return Ok(original);
                    }
                }
            }
        }
    }
    let text = candidate.unwrap_or(original);
    if unconfirmed && unsupported_reply(text.trim(), samples, timing, models) {
        return Ok(String::new());
    }
    Ok(text)
}

// Timing describes the last token. "A way" cannot corroborate "Away".
fn whole_word(text: &str) -> Option<String> {
    let key = short_key(text)?;
    (key.len() >= 2 && key.is_ascii() && text.to_lowercase().contains(key.as_str())).then_some(key)
}

// Only protect the existing reading. Require 96 ms of sustained signal
// near its actual word time, well above the preceding room level.
fn supports_original_word(text: &str, raw: &str, time: f32, samples: &[f32], signal: Range<usize>) -> bool {
    if samples.len() > 2 * RATE || signal.len() <= 6400 || !(0.5..=2.0).contains(&time) {
        return false;
    }
    let Some(key) = whole_word(text) else { return false };
    if whole_word(raw) != Some(key) {
        return false;
    }
    let center = (time * RATE as f32).round() as usize;
    if !signal.contains(&center) {
        return false;
    }
    let baseline = &samples[..center - 4800];
    let floor = frame_power(baseline) / baseline.len() as f64;
    let mut run = 0;
    let window = &samples[center - 3840..(center + 3840).min(samples.len())];
    for (j, frame) in window.chunks_exact(512).enumerate() {
        let energy = frame_power(frame) / frame.len() as f64;
        let peak = f64::from(frame.iter().fold(0_f32, |p, &x| p.max(x.abs())));
        // A noise burst can sustain the same level. Require correlated
        // samples before skipping the independent timestamp checks.
        let sustained = energy > 8.0 * floor && energy * 64.0 >= peak * peak && correlation(frame, 1) > 0.85;
        run = if sustained { run + 1 } else { 0 };
        // Allow one 60 ms token step, not a different, nearby syllable.
        let i = center - 3840 + j * 512;
        if run >= 3 && i - 2 * 512 <= center + 960 && i + 512 >= center - 960 {
            return true;
        }
    }
    false
}

// A device may hold its last sample or repeat a sample pair. Only skip
// exact runs of 20 ms or longer at the edges, on the optional retry.
fn retry_signal(samples: &[f32], mut span: Range<usize>) -> Range<usize> {
    if span.len() < 320 {
        return span;
    }
    let run = |w: &&[f32]| w[0] == w[2];
    let lead = 2 + samples[span.clone()].windows(3).take_while(run).count();
    if lead >= 320 {
        span.start += lead;
        while span.start < span.end && samples[span.start] == 0.0 { span.start += 1; }
    }
    if span.len() >= 320 {
        let tail = 2 + samples[span.clone()].windows(3).rev().take_while(run).count();
        if tail >= 320 {
            span.end -= tail;
            while span.end > span.start && samples[span.end - 1] == 0.0 { span.end -= 1; }
        }
    }
    span
}

fn recover(original: &str, samples: &[f32], signal: Range<usize>, models: &mut impl Speech) -> Option<String> {
    let key = short_key(original)?;
    if DECISIONS.contains(&key.as_str()) || samples[signal.clone()].iter().any(|s| s.abs() > 2048.0 / 32768.0) {
        return None;
    }
    let signal = retry_signal(samples, signal);
    if signal.is_empty() {
        return None;
    }
    let silence = signal.start.max(samples.len() - signal.end);
    let signal = &samples[signal];
    let peak = signal.iter().fold(0_f32, |p, &x| p.max(x.abs()));
    if (1280..=2 * RATE).contains(&signal.len()) && silence >= 320 {
        if all_han(&key)
            || !signal.iter().any(|&v| v < 0.0)
            || !signal.iter().any(|&v| v > 0.0)
            || signal.iter().filter(|&&v| v != 0.0).take(800).count() < 800
            || (signal.len() > 6400 && silence < RATE / 2)
            // Two key clicks can fill a short dithered window.
            || (!has_voicing(signal, 3, false) && (signal.len() <= 6400 || !has_modulated_voice(signal, false)))
        {
            return None;
        }
        corroborate(&key, samples, models, true, |margin| {
            if signal.len() <= 6400 {
                padded_reply(signal, peak, margin)
            } else {
                let mut input = vec![0.0; (RATE / 2).max(signal.len() + 2 * margin)];
                input[margin..margin + signal.len()].copy_from_slice(signal);
                input
            }
        })
    } else if let Some(range) = foreground(samples, false) {
        // A lone vowel in room noise can lose its quieter consonants
        // in both crops. Require more evidence than in digital silence.
        let voice = &samples[range.clone()];
        if key.is_empty() {
            if !changes_direction(voice) || !has_voicing(voice, 6, false) || !has_modulated_voice(voice, false) {
                return None;
            }
        } else if !has_voicing(voice, 6, false) && !has_modulated_voice(voice, false) {
            return None;
        }
        corroborate(&key, samples, models, false, |context| {
            let mut input = samples[range.start - context..range.end + context].to_vec();
            input.resize(input.len().max(RATE / 2), 0.0);
            input
        })
    } else {
        None
    }
}

fn all_han(key: &str) -> bool {
    !key.is_empty() && key.chars().all(|c| ('\u{3400}'..='\u{9fff}').contains(&c))
}

fn short_key(text: &str) -> Option<String> {
    // Only restrict optional replacements. Rust is_numeric does not include
    // Chinese numerals; keep this policy aligned with SpeechWindow.swift.
    const LOCKED: &str="不没沒别別未无無勿否非甭莫零〇幺一二两兩三四五六七八九十百千万萬亿億兆壹贰貳叁參肆伍陆陸柒捌玖拾佰仟廿卅俩倆";
    const KEEP: &[&str] = &[
        "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
        "eleven", "twelve", "no", "nope", "not", "none", "never", "nothing", "dont", "cant",
        "cannot", "wont", "isnt", "arent", "didnt", "doesnt", "wasnt", "twenty", "thirty", "forty",
        "fifty", "sixty", "eighty", "ninety",
    ];
    let mut key = String::new();
    let mut start = 0;
    for c in text.to_lowercase().chars() {
        if c.is_numeric() || c == '\'' || c == '’' {
            return None;
        }
        if c.is_alphabetic() {
            if key.chars().count() >= 6 || LOCKED.contains(c) {
                return None;
            }
            key.push(c);
        } else {
            if KEEP.contains(&&key[start..]) {
                return None;
            }
            start = key.len();
        }
    }
    (!KEEP.contains(&&key[start..]) && !KEEP.contains(&key.as_str())).then_some(key)
}

// Never count duplicate inputs as independent votes or let a failed
// optional inference erase the full-window result.
fn corroborate(
    key: &str,
    samples: &[f32],
    models: &mut impl Speech,
    isolated: bool,
    retry: impl Fn(usize) -> Vec<f32>,
) -> Option<String> {
    let first = retry(if isolated { 240 } else { 640 });
    if first == samples {
        return None;
    }
    let candidate = models.text(&first).ok()?;
    let other = short_key(&candidate)?;
    if other.is_empty() || other == key || (all_han(key) && !other.contains(key)) {
        return None;
    }
    if let (Some(last), Some(suffix)) = (key.chars().last(), other.strip_prefix(key)) {
        if suffix.chars().all(|c| c == last) {
            return None;
        }
    }
    // With exact silence a retry may complete the original spelling.
    // A different English word can be a hallucinated affirmative.
    if !all_han(&other) && !(isolated && !key.is_empty() && other.is_ascii() && other.starts_with(key)) {
        return None;
    }
    let second = retry(if isolated { 0 } else { 1280 });
    if second == first || second == samples || short_key(&models.text(&second).ok()?)? != other {
        return None;
    }
    // Two tight crops of a pulsing alarm can agree on a word. After
    // an empty room pass also check 160 ms of original context per side.
    if !isolated && key.is_empty() {
        let wide = retry(2560);
        if wide == first || wide == second || wide == samples || short_key(&models.text(&wide).ok()?)? != other {
            return None;
        }
    }
    Some(candidate)
}

fn padded_reply(samples: &[f32], peak: f32, margin: usize) -> Vec<f32> {
    // Match SpeechWindow.swift. Shift the actual onset even at frame zero.
    let mut padded = vec![0.0; (RATE / 2).max(800 + samples.len() + 2560 + 2 * margin)];
    let mut seed = 1_u32;
    let gain = 0.375 / peak;
    for value in &mut padded {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        *value = ((seed >> 16) as i32 - 32768) as f32 * (0.375 / (2048.0 * 32768.0));
    }
    for (y, &x) in padded[800 + margin..].iter_mut().zip(samples) {
        *y += x * gain;
    }
    padded
}

fn foreground(samples: &[f32], at_boundary: bool) -> Option<Range<usize>> {
    const SIZE: usize = 320;
    const EDGE: usize = 25;
    // At a cut just before stop there may be no trailing background.
    // Use the real lead only, without looking beyond this clip.
    let short_tail = samples.len() < 2 * RATE;
    if short_tail && (!at_boundary || samples.len() <= RATE) {
        return None;
    }
    let count = if short_tail { samples.len().div_ceil(SIZE) } else { samples.len() / SIZE };
    let stop = if short_tail { count } else { count - EDGE };
    let power = |i: usize| {
        let end = if i == count - 1 {
            samples.len()
        } else {
            (i + 1) * SIZE
        };
        let frame = &samples[i * SIZE..end];
        frame
            .iter()
            .map(|&x| f64::from(x) * f64::from(x))
            .sum::<f64>()
            / frame.len() as f64
    };
    let ends: Vec<_> = (0..EDGE).chain(stop..count).map(power).collect();
    let floor = ends.iter().sum::<f64>() / ends.len() as f64;
    if (!at_boundary && floor <= 0.0) || ends.iter().any(|&e| e < floor / 3.0 || e > 2.5 * floor) {
        return None;
    }
    let (mut low, mut high, mut active, mut peak) = (count, 0, 0, 0_f64);
    for i in EDGE..stop {
        let energy = power(i);
        if energy > 1.8 * floor {
            // Keep only the rise through the cut. Sound after 200 ms
            // of quiet belongs to a separate playback interval.
            if short_tail && i >= high + 10 {
                if high > RATE / SIZE {
                    break;
                }
                low = i;
                active = 0;
                peak = 0.0;
            }
            active += 1;
            low = low.min(i);
            high = i + 1;
            peak = peak.max(energy);
            if high - low > 100 {
                return None;
            }
        }
    }
    if short_tail && active < 5 {
        return None;
    }
    let distinct = if at_boundary { peak >= 12.0 * floor } else { active >= 4 && peak >= 4.0 * floor };
    (high >= low + 5 && distinct).then_some(low * SIZE..(high * SIZE).min(samples.len()))
}

// A 20 ms energy grid can hide part of a pause at both ends. Check exact
// digital silence in the entire clip, including its playback padding.
fn crossing(samples: &[f32]) -> Option<Range<usize>> {
    let voice = foreground(samples, true).filter(|s| s.start < RATE && s.end > RATE)?;
    let pad = RATE / 5;
    let clip = voice.start - pad..(voice.end + pad).min(samples.len());
    let exact = clip_at_pause(samples, clip, 0.0, 0.0)?;
    let lead = &samples[..RATE / 2];
    let peak = lead.iter().fold(0_f32, |p, &v| p.max(v.abs()));
    if peak == 0.0 {
        return Some(exact);
    }
    let power = frame_power(lead) / lead.len() as f64;
    clip_at_pause(samples, exact, peak * 1.5, power * 24.0)
}

// A low consonant can resemble a pause. Require a strong 20 ms of
// sound on each side before treating room noise as a separation.
fn clip_at_pause(samples: &[f32], clip: Range<usize>, peak: f32, power: f64) -> Option<Range<usize>> {
    let pad = RATE / 5;
    let strong = |frame: &[f32]| power == 0.0 || frame_power(frame) > power * frame.len() as f64;
    let mut lower = clip.start;
    let mut upper = clip.end;
    let mut previous = None;
    for (i, &value) in samples.iter().enumerate().take(upper).skip(lower) {
        if value.abs() <= peak { continue; }
        if let Some(last) = previous {
            if i - last > pad
                && strong(&samples[usize::saturating_sub(last, 319)..=last])
                && strong(&samples[i..(i + 320).min(samples.len())])
            {
                if i < RATE {
                    lower = i - pad;
                } else if last < RATE {
                    return None;
                } else {
                    upper = last + 1 + pad;
                    break;
                }
            }
        }
        previous = Some(i);
    }
    Some(lower..upper)
}

// An isolated excursion through a fixed boundary gets one continuous
// decode with 200 ms on either side. Every sample is still visited once.
pub(super) fn preserved_ranges(span: Range<usize>, pcm: &super::Pcm) -> Vec<Range<usize>> {
    let limit = 20 * RATE;
    let mut result = Vec::new();
    let mut start = span.start;
    for cut in (start + limit..span.end).step_by(limit) {
        let window = pcm.samples(cut - RATE..(cut + RATE).min(span.end));
        if let Some(clip) = crossing(&window) {
            let lower = cut - RATE + clip.start;
            let upper = cut - RATE + clip.end;
            result.extend([start..lower, lower..upper]);
            start = upper;
            continue;
        }
        result.push(start..cut);
        start = cut;
    }
    if start < span.end {
        result.push(start..span.end);
    }
    result
}

fn frame_power(frame: &[f32]) -> f64 {
    frame.iter().map(|&x| f64::from(x).powi(2)).sum()
}

// Reject steady tones and isolated frequency steps. Require both a rise
// and a fall at 2 ms, with a 1 ms change in adjacent strong frames.
fn changes_direction(samples: &[f32]) -> bool {
    let frames = samples.windows(512).step_by(256);
    let powers: Vec<_> = frames.clone().map(frame_power).collect();
    let peak = powers.iter().copied().fold(0.0, f64::max);
    let (mut low, mut high) = (1.0_f64, -1.0_f64);
    let (mut rise, mut fall, mut local) = (false, false, false);
    let mut previous: Option<f64> = None;
    for (frame, energy) in frames.zip(powers) {
        if energy * 4.0 <= peak {
            previous = None;
            continue;
        }
        let value = correlation(frame, 32);
        low = low.min(value);
        high = high.max(value);
        rise |= value - low >= 0.6;
        fall |= high - value >= 0.6;
        let fast = correlation(frame, 16);
        local |= previous.is_some_and(|last| (fast - last).abs() >= 0.1);
        if rise && fall && local {
            return true;
        }
        previous = Some(fast);
    }
    false
}

// A tap can fill two overlapping frames. Require three pitched frames
// within 112 ms for a retry.
fn has_voicing(samples: &[f32], minimum_frames: usize, protecting: bool) -> bool {
    let frames = samples.windows(512).step_by(256);
    let powers: Vec<_> = frames.clone().map(frame_power).collect();
    let peak = reference_power(samples, &powers, protecting);
    let mut recent = Vec::with_capacity(minimum_frames);
    let mut total = 0;
    for (i, (frame, power)) in frames.zip(powers).enumerate() {
        if power * 16.0 > peak && correlation(frame, 1) > 0.85
            && (40..=244).step_by(4).any(|lag| correlation(frame, lag) > 0.6)
        {
            total += 1;
            recent.retain(|&start| i - start <= 5);
            if total >= minimum_frames && recent.len() >= 2 {
                return true;
            }
            recent.push(i);
        }
    }
    false
}

// Do not let a sample louder than the rest of its frame combined set
// the reference for rejecting an existing word. Retries keep the peak.
fn reference_power(samples: &[f32], powers: &[f64], protecting: bool) -> f64 {
    let mut peak = 0.0;
    for (frame, &power) in samples.windows(512).step_by(256).zip(powers) {
        if power > peak && !(protecting && frame.iter().any(|&x| 2.0 * f64::from(x) * f64::from(x) > power)) {
            peak = power;
        }
    }
    peak
}

fn correlation(frame: &[f32], lag: usize) -> f64 {
    let mut cross = 0.0;
    let mut norm = 0.0;
    for (&left, &right) in frame[lag..].iter().zip(frame) {
        let (x, y) = (f64::from(left), f64::from(right));
        cross += x * y;
        norm += x * x + y * y;
    }
    if norm > 0.0 {
        2.0 * cross / norm
    } else {
        0.0
    }
}

// Only test VAD-negative gaps. Keep any ambiguous window, including an
// isolated change of level or a brief run of correlated samples.
pub(super) fn background(samples: &[f32]) -> bool {
    if samples.len() < RATE {
        return false;
    }
    let count = samples.len() / 512;
    let (mut low, mut high) = (f64::INFINITY, 0_f64);
    let (mut lower, mut upper) = (f64::INFINITY, f64::NEG_INFINITY);
    let mut levels: Vec<f64> = Vec::with_capacity(count);
    let mut recent = [0.0; 8];
    let mut sum = 0.0;
    let mut diffuse = true;
    for i in 0..count {
        let frame = &samples[i * samples.len() / count..(i + 1) * samples.len() / count];
        let power: f64 = frame.iter().map(|&x| f64::from(x) * f64::from(x)).sum();
        if power <= 0.0 {
            return false;
        }
        let r = correlation(frame, 1);
        lower = lower.min(r);
        upper = upper.max(r);
        sum += r - recent[i % 8];
        recent[i % 8] = r;
        if r.abs() > 0.22 || (i >= 7 && sum.abs() > 8.0 * 0.06) {
            diffuse = false;
        }
        let low_pass = lower >= 0.4 && upper <= 0.85 && upper - lower <= 0.2;
        let high_pass = lower >= -0.7 && upper <= -0.3 && upper - lower <= 0.2;
        if !(diffuse || low_pass || high_pass)
            || correlation(frame, 8).abs() > 0.3
            || correlation(frame, 64).abs() > 0.3
        {
            return false;
        }
        let level = power / frame.len() as f64;
        if levels
            .last()
            .is_some_and(|&last| level.max(last) > 5.0 * level.min(last))
        {
            return false;
        }
        levels.push(level);
        low = low.min(level);
        high = high.max(level);
    }
    if !diffuse {
        return high <= 2.0 * low;
    }
    if high <= 1.5 * low {
        return true;
    }
    if high < 4.0 * low || high > 64.0 * low {
        return false;
    }
    // Two full swings with hysteresis distinguish a recurring noise floor
    // from a single rise and fall.
    let middle = (low * high).sqrt();
    let mut state = None;
    let mut changes = 0;
    let (mut last, mut shortest, mut longest) = (0, count, 0);
    for (index, level) in levels.into_iter().enumerate() {
        if level >= middle * 1.5 || level <= middle / 1.5 {
            let up = level > middle;
            if state.is_some_and(|previous| previous != up) {
                if changes > 0 {
                    shortest = shortest.min(index - last);
                    longest = longest.max(index - last);
                }
                last = index;
                changes += 1;
            }
            state = Some(up);
        }
    }
    changes >= 4 && longest <= 3 * shortest
}

// A short vowel can be audible even in a gap with stable mean power.
pub(super) fn has_periodic_signal(samples: &[f32]) -> bool {
    const SIZE: usize = 2048;
    samples.len() >= SIZE
        && (0..samples.len() - SIZE / 2)
            .step_by(SIZE / 2)
            .any(|offset| {
                let start = offset.min(samples.len() - SIZE);
                let frame = &samples[start..start + SIZE];
                [40, 80]
                    .iter()
                    .any(|&lag| correlation(frame, lag).abs() > 0.15)
            })
}
