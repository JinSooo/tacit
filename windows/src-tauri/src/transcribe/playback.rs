//! Local echo checks for automatic, timed meetings.
//! Keep in sync with MeetingPlayback.swift via schema/fixtures/meeting-playback.json.

use super::logic::coverage;
use crate::redaction::redact_string;
use std::collections::HashSet;

/// Playback start minus microphone start at 16 kHz. Estimate one delayed
/// copy on a sparse grid, then check the fit against the full overlap.
pub(super) fn subtract(mic: &[f32], playback: &[f32], offset: isize) -> Option<Vec<f32>> {
    const RADIUS: isize = 4000; // 250 ms
    let m = mic.len() as isize;
    let n = playback.len() as isize;
    if m.min(n) < 48_000 || offset < -n || offset >= m || !mic.iter().chain(playback).all(|s| s.is_finite()) {
        return None;
    }
    let start = 0.max(offset + RADIUS);
    let end = m.min(offset + n - RADIUS);
    if end - start < 24_000 {
        return None;
    }
    let width = (end - start) / 384;
    // Jitter the grid so that periodic sounds are not always sampled at the same phase.
    let probes: [isize; 384] = std::array::from_fn(|i| {
        let i = i as isize;
        start + i * width + (i * 7919 % 1021) * width / 1021
    });
    let (mut best, mut lag) = (0.0, offset);
    for delay in offset - RADIUS..=offset + RADIUS {
        let (mut xy, mut yy) = (0.0, 0.0);
        for &i in &probes {
            let y = f64::from(playback[(i - delay) as usize]);
            xy += f64::from(mic[i as usize]) * y;
            yy += y * y;
        }
        if yy > 1e-8 && xy * xy / yy > best {
            best = xy * xy / yy;
            lag = delay;
        }
    }
    let overlap = 0.max(lag)..m.min(lag + n);
    let (mut xx, mut xy, mut yy) = (0.0_f64, 0.0, 0.0);
    for i in overlap.clone() {
        let x = f64::from(mic[i as usize]);
        let y = f64::from(playback[(i - lag) as usize]);
        xx += x * x;
        xy += x * y;
        yy += y * y;
    }
    // Ignore weak fits and playback-dominated audio.
    if xx.min(yy) <= 1e-8 || !(0.12..=0.55).contains(&(xy.abs() / (xx * yy).sqrt())) {
        return None;
    }
    let gain = xy / yy;
    let mut cleaned = mic.to_vec();
    for i in overlap {
        let y = f64::from(playback[(i - lag) as usize]);
        cleaned[i as usize] = (f64::from(mic[i as usize]) - gain * y).clamp(-1.0, 1.0) as f32;
    }
    Some(cleaned)
}

fn suitable(text: &str) -> bool {
    text.len() <= 1024
        && (4..=256).contains(&text.chars().filter(|c| c.is_alphanumeric()).count())
        && redact_string(text).1 == 0
}

const NUMERALS: &str = "零〇一二两兩三四五六七八九十百千万萬亿億半";

fn protected(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.chars().any(|c| {
        (c.is_numeric() && !NUMERALS.contains(c))
            || "幺壹贰貳叁叄參肆伍陆陸柒捌玖拾佰仟兆廿卅卌不没沒无無未否非别別勿唔冇咪".contains(c)
    }) || lower.contains("n't")
        || lower.contains("n’t")
        || lower.split(|c: char| !c.is_ascii_alphabetic()).any(|s| {
            matches!(
                s,
                "no" | "not"
                    | "never"
                    | "cannot"
                    | "zero"
                    | "one"
                    | "two"
                    | "three"
                    | "four"
                    | "five"
                    | "six"
                    | "seven"
                    | "eight"
                    | "nine"
                    | "ten"
                    | "eleven"
                    | "twelve"
                    | "thirteen"
                    | "fourteen"
                    | "fifteen"
                    | "sixteen"
                    | "seventeen"
                    | "eighteen"
                    | "nineteen"
                    | "twenty"
                    | "thirty"
                    | "forty"
                    | "fifty"
                    | "sixty"
                    | "seventy"
                    | "eighty"
                    | "ninety"
                    | "hundred"
                    | "thousand"
                    | "million"
                    | "billion"
                    | "half"
            )
        })
}

fn quantities(text: &str) -> Vec<(char, Option<char>)> {
    let mut chars = text.chars().peekable();
    let mut result = Vec::new();
    while let Some(c) = chars.next() {
        if NUMERALS.contains(c) {
            result.push((c, chars.peek().copied()));
        }
    }
    result
}

// Keep Latin words intact even in mixed-language speech.
fn tokens(text: &str) -> Vec<String> {
    let (mut result, mut word) = (Vec::new(), String::new());
    for c in text.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            word.push(c);
        } else {
            if !word.is_empty() {
                result.push(std::mem::take(&mut word));
            }
            if c.is_alphanumeric() {
                result.push(c.to_string());
            }
        }
    }
    if !word.is_empty() {
        result.push(word);
    }
    result
}

fn shares_phrase(words: &[String], reference: &str) -> bool {
    let other = tokens(reference);
    let pairs: HashSet<_> = other.windows(2).collect();
    words.windows(2).any(|p| pairs.contains(p))
}

// Character coverage is a poor proxy for a shared English sentence.
// Only exempt long statements with very few shared words and no common pair.
pub(super) fn distinct_english(text: &str, reference: &str) -> bool {
    if !suitable(text) || !suitable(reference) {
        return false;
    }
    let (a, b) = (tokens(text), tokens(reference));
    if a.len() < 8
        || b.len() < 8
        || !a.iter().chain(&b).all(|t| t.is_ascii())
        || a.iter().collect::<HashSet<_>>().len() < 6
    {
        return false;
    }
    let spoken: HashSet<_> = b.iter().collect();
    a.iter().filter(|w| spoken.contains(*w)).count() * 4 <= a.len() && !shares_phrase(&a, reference)
}

pub(super) fn can_check(original: &str, reference: &str) -> bool {
    suitable(original)
        && suitable(reference)
        && !protected(original)
        && shares_phrase(&tokens(original), reference)
        && coverage(&original.to_lowercase(), &reference.to_lowercase()) < 0.5
}

pub(super) fn accepts(second: &str, original: &str, reference: &str) -> bool {
    if !suitable(second)
        || protected(second)
        || second.contains(['\r', '\n', '\x0b', '\x0c', '\u{85}', '\u{2028}', '\u{2029}'])
    {
        return false;
    }
    let normalize = |text: &str| text.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect::<String>();
    let before = normalize(original);
    let after = normalize(second);
    let (n, m) = (before.chars().count(), after.chars().count());
    let (a, b) = (tokens(original), tokens(second));
    if a.len() == b.len() && a.iter().zip(&b).filter(|(x, y)| x != y).take(2).count() <= 1 {
        return false;
    }
    before != after
        && m * 5 >= n * 4
        && m <= n * 2
        && quantities(&before) == quantities(&after)
        && coverage(&before, &after) >= 0.6
        && !shares_phrase(&b, reference)
        && coverage(&after, &reference.to_lowercase()) < 0.5
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Cases {
        signals: Vec<Signal>,
        phrases: Vec<Phrase>,
        english: Vec<English>,
    }

    #[derive(Deserialize)]
    struct English {
        mic: String,
        playback: String,
        distinct: bool,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Signal {
        frames: usize,
        system_frames: usize,
        offset: isize,
        delay: isize,
        leak: f32,
        near: f32,
        clean: bool,
    }

    #[derive(Deserialize)]
    struct Phrase {
        original: String,
        second: String,
        reference: String,
        eligible: Option<bool>,
        accept: bool,
    }

    fn noise(len: usize, mut seed: u32) -> Vec<f32> {
        (0..len)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                ((seed >> 16) as i32 - 32768) as f32 / 131072.0
            })
            .collect()
    }

    #[test]
    fn meeting_playback_shared_decisions() {
        let cases: Cases =
            serde_json::from_str(include_str!("../../../../schema/fixtures/meeting-playback.json")).unwrap();
        for e in cases.english {
            assert_eq!(distinct_english(&e.mic, &e.playback), e.distinct, "{}", e.mic);
            if e.distinct {
                assert!(coverage(&e.mic, &e.playback) >= 0.6);
            }
        }
        for s in cases.signals {
            let playback = noise(s.system_frames, 7);
            let near: Vec<_> = noise(s.frames, 71).iter().map(|x| x * s.near).collect();
            let mut mixed = near.clone();
            for (i, x) in mixed.iter_mut().enumerate() {
                if let Some(&y) = playback.get((i as isize - s.delay) as usize) {
                    *x += y * s.leak;
                }
            }
            let result = subtract(&mixed, &playback, s.offset);
            assert_eq!(result.is_some(), s.clean, "delay {}, gain {}", s.delay, s.leak);
            if let Some(result) = result {
                assert_eq!(result.len(), near.len());
                assert!(near.iter().zip(result).all(|(a, b)| (a - b).abs() < 0.01));
            }
        }
        for p in cases.phrases {
            let eligible = can_check(&p.original, &p.reference);
            if let Some(expected) = p.eligible {
                assert_eq!(eligible, expected, "{} eligibility", p.original);
            }
            let use_second = eligible && accepts(&p.second, &p.original, &p.reference);
            assert_eq!(use_second, p.accept, "{}", p.original);
        }
    }
}
