//! On-demand comparison only. The worker that decides who may be transcribed
//! never sees these user-selected references.
use crate::transcribe::logic::{cosine, unit};
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

pub(super) const RATE: usize = 16_000;
const MIN: usize = RATE * 6;
const MAX: usize = RATE * 12;

pub(super) fn number(line: &str) -> Option<&str> {
    static PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[ \t　]*(?:\[\d\d:\d\d:\d\d\][ \t　]*)?对方[ \t　]*([0-9]+)[：:]").unwrap());
    let n = PREFIX.captures(line)?.get(1)?.as_str().trim_start_matches('0');
    (!n.is_empty()).then_some(n)
}

pub(super) fn valid_name(name: &str) -> bool {
    static RESERVED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(?:我|对方(?:\s*[0-9]+)?|me|speaker\s*[0-9]+)$").unwrap());
    !name.is_empty()
        && name.trim() == name
        && name.chars().count() <= 32
        && !name
            .chars()
            .any(|c| c.is_control() || "[]：:\u{2028}\u{2029}".contains(c))
        && !RESERVED.is_match(name)
        && crate::redaction::redact_string(name).1 == 0
}

/// Pairs of line index and number of frames, ordered for playback.
pub(super) fn selection(anchor: usize, frames: &[usize]) -> Vec<(usize, usize)> {
    if !frames.get(anchor).is_some_and(|n| *n >= RATE / 2) {
        return vec![];
    }
    let mut remaining = MAX;
    let mut chosen = vec![];
    for distance in 0..frames.len() {
        let after = (distance > 0).then(|| anchor + distance);
        for i in [anchor.checked_sub(distance), after].into_iter().flatten() {
            let Some(&n) = frames.get(i).filter(|n| **n >= RATE / 2) else {
                continue;
            };
            let count = n.min(remaining);
            remaining -= count;
            chosen.push((i, count));
            if MAX - remaining >= MIN {
                chosen.sort_unstable();
                return chosen;
            }
        }
    }
    vec![]
}

/// Return one example, ignoring duplicate spellings when measuring ambiguity.
pub(super) fn closest<'a>(query: &[f32], rows: impl Iterator<Item = (&'a str, &'a [f32])>) -> Option<usize> {
    if query.len() != 512 || unit(query).is_empty() {
        return None;
    }
    let mut by_name = HashMap::new();
    for (index, (name, vector)) in rows.enumerate() {
        if vector.len() != 512 || unit(vector).is_empty() {
            continue;
        }
        let score = cosine(query, vector);
        let best = by_name.entry(name).or_insert((score, index));
        if score > best.0 {
            *best = (score, index);
        }
    }
    let mut scores = by_name.into_values().collect::<Vec<_>>();
    scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
    let &(top, index) = scores.first()?;
    (top >= 0.66 && scores.get(1).is_none_or(|next| top - next.0 >= 0.20)).then_some(index)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    fn vector(score: f32) -> Vec<f32> {
        let mut v = vec![0.; 512];
        v[0] = score;
        v[1] = (1. - score * score).sqrt();
        v
    }

    #[test]
    fn shared_voice_rules() {
        #[derive(Deserialize)]
        struct Selection {
            anchor: usize,
            frames: Vec<usize>,
            indices: Vec<usize>,
            count: usize,
        }
        #[derive(Deserialize)]
        struct Match {
            scores: Vec<f32>,
            best: Option<usize>,
        }
        #[derive(Deserialize)]
        struct Cases {
            selection: Vec<Selection>,
            matches: Vec<Match>,
        }
        let cases: Cases =
            serde_json::from_str(include_str!("../../../../schema/fixtures/speaker-recognition.json")).unwrap();
        for item in cases.selection {
            let picked = selection(item.anchor, &item.frames);
            assert_eq!(picked.iter().map(|p| p.0).collect::<Vec<_>>(), item.indices);
            assert_eq!(picked.iter().map(|p| p.1).sum::<usize>(), item.count);
        }
        for item in cases.matches {
            let rows = item
                .scores
                .into_iter()
                .enumerate()
                .map(|(i, s)| (i.to_string(), vector(s)))
                .collect::<Vec<_>>();
            assert_eq!(
                closest(&vector(1.), rows.iter().map(|(name, v)| (name.as_str(), v.as_slice()))),
                item.best
            );
        }
        let rows = [
            ("同名", vector(0.72)),
            ("同名", vector(0.77)),
            ("其他", vec![f32::NAN; 512]),
        ];
        assert_eq!(
            closest(&vector(1.), rows.iter().map(|(name, v)| (*name, v.as_slice()))),
            Some(1)
        );
        assert_eq!(number("[10:12:00] 对方 003：虚构"), Some("3"));
        assert!(number("我：虚构").is_none());
        for name in ["我", "对方 02", "Speaker 7", "藏：文", "", "换\n行"] {
            assert!(!valid_name(name));
        }
    }
}
