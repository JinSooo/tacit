//! A single manual import over private pipes. The worker has no collector,
//! recording store, owner identity, download service or cloud settings.

#[cfg(windows)]
mod native;
mod original;
mod pcm;
#[cfg(windows)]
mod stream;
mod video;

use crate::redaction::redact_string;
use original::Original;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::Arc;

pub const SUBCOMMAND: &str = "media-import";
const MAX_REPLY: usize = 4 * 1024 * 1024;
const ENVELOPE: usize = 160;
type Result<T> = std::result::Result<T, ()>;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Image,
    Audio,
    Video,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Cue {
    Ocr {
        at_ms: u64,
        text: String,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        repeats_ms: Vec<Vec<u64>>,
    },
    Speech {
        at_ms: u64,
        end_ms: u64,
        text: String,
    },
}

impl Cue {
    fn time(&self) -> u64 {
        match self {
            Self::Ocr { at_ms, .. } | Self::Speech { at_ms, .. } => *at_ms,
        }
    }
}

#[derive(Default, Serialize)]
struct Reply {
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    cues: Vec<Cue>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    partial: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    failed_tracks: Vec<&'static str>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    needs_speech: bool,
    #[serde(skip)]
    used: usize,
    #[serde(skip)]
    previous_video_lines: Option<HashMap<String, (usize, usize)>>,
}

impl Reply {
    fn new(kind: Kind) -> Self {
        Self { previous_video_lines: (kind == Kind::Video).then(HashMap::new), ..Self::default() }
    }

    fn failed(&mut self, track: &'static str) {
        self.partial = true;
        if !self.failed_tracks.contains(&track) {
            self.failed_tracks.push(track);
        }
    }

    fn push(&mut self, cue: Cue) -> Result<()> {
        // Account for JSON escaping as we go. Leave room for the envelope,
        // including the duration and partial flag even if set later.
        let bytes = serde_json::to_vec(&cue).map_err(|_| ())?.len() + 1;
        if self.used + bytes > MAX_REPLY - ENVELOPE {
            return Err(());
        }
        self.used += bytes;
        self.cues.push(cue);
        Ok(())
    }

    fn speech(&mut self, start: f64, end: f64, text: &str) -> Result<()> {
        let text = text.trim();
        if !text.chars().any(char::is_alphanumeric) {
            return Ok(());
        }
        let at_ms = (start * 1000.0).round() as u64;
        let end_ms = (end * 1000.0).round() as u64;
        if !start.is_finite() || !end.is_finite() || end_ms <= at_ms {
            return Err(());
        }
        self.push(Cue::Speech { at_ms, end_ms, text: redact_string(text).0 })
    }

    fn ocr(&mut self, at_ms: u64, lines: impl Iterator<Item = String>) -> Result<()> {
        let mut text = String::new();
        for line in lines {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if text.len() + line.len() > MAX_REPLY {
                return Err(());
            }
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(line);
        }
        let (mut text, _) = redact_string(&text);
        if let Some(previous) = self.previous_video_lines.take() {
            // A line may outlive the rest of its frame. Keep the exact sample
            // times per redacted line, starting a new cue after a gap.
            let mut visible = HashMap::new();
            let mut changed = Vec::new();
            for line in text.lines() {
                let key: String = line.split_whitespace().collect();
                if key.is_empty() || visible.contains_key(&key) {
                    continue;
                }
                if let Some(&(index, row)) = previous.get(&key) {
                    self.observe(index, row, at_ms)?;
                    visible.insert(key, (index, row));
                } else {
                    visible.insert(key, (self.cues.len(), changed.len()));
                    changed.push(line);
                }
            }
            self.previous_video_lines = Some(visible);
            text = changed.join("\n");
        }
        if !text.is_empty() {
            self.push(Cue::Ocr { at_ms, text, repeats_ms: Vec::new() })?;
        }
        Ok(())
    }

    fn observe(&mut self, index: usize, row: usize, at_ms: u64) -> Result<()> {
        let Cue::Ocr { at_ms: first, text, repeats_ms } = &mut self.cues[index] else { return Err(()) };
        if at_ms <= repeats_ms.get(row).and_then(|times| times.last()).copied().unwrap_or(*first) {
            return Ok(());
        }
        // Charge the optional field and its row delimiters once, then only
        // the new timestamp. Never serialize a growing cue on every frame.
        let rows = if repeats_ms.is_empty() { text.lines().count() } else { 0 };
        let overhead = if rows > 0 { 16 + 3 * rows } else { 0 };
        let bytes = overhead + at_ms.to_string().len() + 1;
        if self.used + bytes > MAX_REPLY - ENVELOPE {
            return Err(());
        }
        self.used += bytes;
        if rows > 0 {
            repeats_ms.resize_with(rows, Vec::new);
        }
        repeats_ms[row].push(at_ms);
        Ok(())
    }

    fn finish(mut self, mut output: impl Write) -> Result<()> {
        if self.partial && self.cues.is_empty() {
            return Err(());
        }
        self.cues.sort_by_key(Cue::time);
        let bytes = serde_json::to_vec(&self).map_err(|_| ())?;
        if bytes.len() > MAX_REPLY {
            return Err(());
        }
        output.write_all(&bytes).map_err(|_| ())
    }
}

fn execute(
    input: impl Read,
    output: impl Write,
    recognize: impl FnOnce(Arc<Original>, &mut Reply) -> Result<()>,
) -> Result<()> {
    let original = Arc::new(Original::read_request(input)?);
    let mut reply = Reply::new(original.kind());
    if recognize(original, &mut reply).is_err() {
        reply.partial = true;
    }
    reply.finish(output)
}

#[cfg(windows)]
pub fn run() -> i32 {
    use crate::transcribe::watch::{models_dir, private_output};
    let Ok(output) = private_output() else { return 1 };
    let Ok(models) = models_dir() else { return 1 };
    let result = execute(std::io::stdin().lock(), output, |source, reply| native::recognize(source, &models, reply));
    i32::from(result.is_err())
}

#[cfg(test)]
mod tests;
