//! The parts of reading window text that need no operating system: which apps never keep text,
//! how lines are cleaned, how often a window is read again, and when the screenshot fallback
//! is worth running. Ported from `collector/Sources/CollectorCore/Policy.swift` and
//! `Record.swift` (`Text`); the Mac tests for those are ported next to them.

use base64::{engine::general_purpose::STANDARD, Engine};
use fancy_regex::Regex;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

/// Fewer characters than this from the accessibility tree means the window is probably
/// self-drawn and worth a screenshot (same threshold as Mac).
pub const MIN_UIA_CHARS: usize = 80;
/// The longest a slow window is left alone for.
const MAX_SLOW_WAIT_MS: i64 = 60_000;
/// An editable field keeps at most this many characters (same as Mac).
pub const EDITABLE_LIMIT: usize = 5000;

/// Apps with their own dedicated source: the screen record keeps only app, title and time.
/// Claude, ChatGPT / Codex and WeChat (both the 4.x `Weixin.exe` and the 3.x `WeChat.exe`
/// name, and the mini-program host).
const DEDICATED_APPS: &[&str] = &[
    "claude.exe",
    "chatgpt.exe",
    "codex.exe",
    "weixin.exe",
    "wechat.exe",
    "wechatappex.exe",
];

pub fn keeps_text(app: &str) -> bool {
    let app = app.trim().to_ascii_lowercase();
    !DEDICATED_APPS.contains(&app.as_str())
}

/// Where an editable field sits in the window: child indexes from the window root. A rewrite of the
/// same field replaces its earlier text instead of piling up every keystroke.
pub type FieldPath = Vec<i32>;

/// What one read of a window produced.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WindowText {
    pub lines: Vec<String>,
    pub editable: BTreeMap<FieldPath, Vec<String>>,
}

impl WindowText {
    pub fn is_empty(&self) -> bool {
        self.lines.is_empty() && self.editable.values().all(Vec::is_empty)
    }
}

#[cfg(any(windows, test))]
#[derive(Default)]
pub(crate) struct DumpLine {
    pub depth: usize,
    pub kind: Option<i32>,
    pub name: String,
    pub rect: ScreenRect,
    pub offscreen: Option<bool>,
    pub password: Option<bool>,
    pub focused: bool,
    pub live_value: Option<String>,
    pub text_pattern: Option<bool>,
}

#[cfg(any(windows, test))]
pub(crate) fn format_dump(lines: &[DumpLine]) -> Vec<String> {
    use crate::redaction::{mask_private_key_text, read_has_private_key, redact_string};

    let mask = read_has_private_key(
        lines
            .iter()
            .filter(|line| line.password == Some(false))
            .flat_map(|line| std::iter::once(line.name.as_str()).chain(line.live_value.as_deref())),
    );
    let shorten = |text: &str, limit| {
        let clean = if mask { mask_private_key_text(text) } else { text.to_owned() };
        redact_string(&clean).0.chars().take(limit).collect::<String>()
    };
    lines.iter().map(|line| {
        let indent = "  ".repeat(line.depth);
        let prefix = format!(
            "{indent}type={:?} rect={:?} off={:?}",
            line.kind, line.rect, line.offscreen,
        );
        if line.password != Some(false) {
            return format!("{prefix} pw={:?} focus={} [skipped password]", line.password, line.focused);
        }
        let name = shorten(&line.name, 40);
        let live_value = line.live_value.as_deref().map(|value| shorten(value, 30));
        redact_string(&format!(
            "{indent}type={:?} name={name:?} rect={:?} off={:?} pw=false focus={} live_value={live_value:?} text_pattern={:?}",
            line.kind, line.rect, line.offscreen, line.focused, line.text_pattern,
        )).0
    }).collect()
}

fn is_newline(c: char) -> bool {
    matches!(
        c,
        '\n' | '\r' | '\u{0B}' | '\u{0C}' | '\u{85}' | '\u{2028}' | '\u{2029}'
    )
}

/// Split into non-empty lines without surrounding whitespace. Control characters (other than
/// the newlines that split) and zero-width marks are dropped.
pub fn lines(text: &str) -> Vec<String> {
    text.split(is_newline)
        .map(|line| {
            line.chars()
                .filter(|c| {
                    !c.is_control()
                        && !matches!(c, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}')
                })
                .collect::<String>()
                .trim()
                .to_string()
        })
        .filter(|line| !line.is_empty())
        .collect()
}

fn private_key_begin() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new("-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----").expect("static regex")
    })
}

fn ascii_token(c: char) -> bool {
    c.is_ascii() && (c as u32) > 32 && (c as u32) < 127
}

fn byte_index(text: &str, chars: usize) -> usize {
    text.char_indices()
        .nth(chars)
        .map_or(text.len(), |(i, _)| i)
}

/// Keep the tail of a long field without leaving half a credential or the tail of a private key.
pub fn capture_suffix(text: &str, limit: usize) -> String {
    let count = text.chars().count();
    if count <= limit {
        return text.to_string();
    }
    let mut start = byte_index(text, count - limit);
    let previous_is_token = text[..start].chars().next_back().is_some_and(ascii_token);
    if start > 0 && previous_is_token {
        while let Some(c) = text[start..].chars().next() {
            if !ascii_token(c) {
                break;
            }
            start += c.len_utf8();
        }
    }
    for found in private_key_begin().captures_iter(text).flatten() {
        let (Some(whole), Some(kind)) = (found.get(0), found.get(1)) else {
            continue;
        };
        if whole.start() >= start {
            continue;
        }
        let end_marker = format!("-----END {}-----", kind.as_str());
        match text[whole.end()..].find(&end_marker) {
            None => return String::new(),
            Some(at) => {
                let end = whole.end() + at + end_marker.len();
                if end > start {
                    start = end;
                }
            }
        }
    }
    text[start..].to_string()
}

pub const TRUNCATED: &str = "…[已截断]";

/// Keep the head of a long field without cutting a credential in half or keeping an unfinished
/// private key block.
pub fn capture_prefix(text: &str, limit: usize) -> String {
    let count = text.chars().count();
    if count <= limit {
        return text.to_string();
    }
    let mut end = byte_index(text, limit);
    if text[end..].chars().next().is_some_and(ascii_token) {
        while let Some(c) = text[..end].chars().next_back() {
            if !ascii_token(c) {
                break;
            }
            end -= c.len_utf8();
        }
    }
    let prefix = &text[..end];
    if let Some(found) = private_key_begin().captures_iter(prefix).flatten().last() {
        if let (Some(whole), Some(kind)) = (found.get(0), found.get(1)) {
            let end_marker = format!("-----END {}-----", kind.as_str());
            if !prefix[whole.end()..].contains(&end_marker) {
                return format!("{}{TRUNCATED}", &prefix[..whole.start()]);
            }
        }
    }
    format!("{prefix}{TRUNCATED}")
}

/// A re-read schedule per window: at least `base` between reads, and when the text read is the same
/// as last time the wait doubles up to `longest`; a change drops it back to `base`.
/// Mac's `OCRSchedule` (15 s up to 2 min) is this with those numbers; the accessibility read uses a
/// shorter pair so typing is caught.
#[derive(Debug, Clone)]
pub struct Backoff {
    base_ms: i64,
    longest_ms: i64,
    entries: HashMap<String, BackoffEntry>,
}

#[derive(Debug, Clone)]
struct BackoffEntry {
    last_ms: i64,
    interval_ms: i64,
    signature: Option<String>,
}

impl Backoff {
    pub fn new(base_ms: i64, longest_ms: i64) -> Self {
        Self {
            base_ms,
            longest_ms,
            entries: HashMap::new(),
        }
    }

    pub fn due(&self, key: &str, now_ms: i64) -> bool {
        match self.entries.get(key) {
            None => true,
            Some(e) => now_ms - e.last_ms > e.interval_ms,
        }
    }

    pub fn started(&mut self, key: &str, now_ms: i64) {
        let base = self.base_ms;
        self.entries
            .entry(key.to_string())
            .and_modify(|e| e.last_ms = now_ms)
            .or_insert(BackoffEntry {
                last_ms: now_ms,
                interval_ms: base,
                signature: None,
            });
        if self.entries.len() > 500 {
            self.entries.retain(|_, e| now_ms - e.last_ms < 600_000);
        }
    }

    /// A read that took long should not come round again soon: wait at least `factor` times as long as
    /// it took, so a window that is slow to read (a page with thousands of rows) costs a bounded share
    /// of a core however often its text changes.
    pub fn slow_down(&mut self, key: &str, cost_ms: u64, factor: i64) {
        if let Some(e) = self.entries.get_mut(key) {
            let wanted = (cost_ms as i64).saturating_mul(factor);
            e.interval_ms = e.interval_ms.max(wanted.min(MAX_SLOW_WAIT_MS));
        }
    }

    pub fn finished(&mut self, key: &str, signature: String) {
        let (base, longest) = (self.base_ms, self.longest_ms);
        if let Some(e) = self.entries.get_mut(key) {
            e.interval_ms = if e.signature.as_deref() == Some(signature.as_str()) {
                (e.interval_ms * 2).min(longest)
            } else {
                base
            };
            e.signature = Some(signature);
        }
    }
}

/// Screenshot text: at least 15 s between recognitions of one window, up to 2 min while unchanged.
pub fn ocr_schedule() -> Backoff {
    Backoff::new(15_000, 120_000)
}

/// Accessibility reads: every 5 s while the text changes, backing off to 20 s while it does not,
/// so a window left open on the same page costs almost nothing.
pub fn uia_schedule() -> Backoff {
    Backoff::new(5_000, 20_000)
}

/// Decides when a window is read and what a finished read changes. One per collector.
#[derive(Debug, Clone)]
pub struct ReadPlanner {
    uia: Backoff,
    ocr: Backoff,
}

/// A read may use about this share of a core at most (1 / factor), however slow the window is.
const READ_COST_FACTOR: i64 = 20;

impl Default for ReadPlanner {
    fn default() -> Self {
        Self {
            uia: uia_schedule(),
            ocr: ocr_schedule(),
        }
    }
}

impl ReadPlanner {
    /// Whether to read the window now; if so, whether the screenshot fallback may run too.
    pub fn plan(&mut self, key: &str, now_ms: i64, ocr_enabled: bool) -> Option<bool> {
        if !self.uia.due(key, now_ms) {
            return None;
        }
        self.uia.started(key, now_ms);
        let allow_ocr = ocr_enabled && self.ocr.due(key, now_ms);
        if allow_ocr {
            self.ocr.started(key, now_ms);
        }
        Some(allow_ocr)
    }

    /// A read came back (`ms` is how long it took).
    pub fn finished(&mut self, key: &str, from_screenshot: bool, text: &WindowText, ms: u64) {
        let schedule = if from_screenshot {
            &mut self.ocr
        } else {
            &mut self.uia
        };
        schedule.finished(key, signature(text));
        schedule.slow_down(key, ms, READ_COST_FACTOR);
    }
}

/// Signature of what was read, to tell "same as last time" from "changed".
pub fn signature(text: &WindowText) -> String {
    let mut out = text.lines.join("\n");
    for (path, lines) in &text.editable {
        out.push_str(&format!("\n#{path:?}\n{}", lines.join("\n")));
    }
    // The scheduler only needs equality. It should not keep a copy of the raw read.
    STANDARD.encode(Sha256::digest(out.as_bytes()))
}

fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x2E80..=0x9FFF | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x20000..=0x2FA1F
    )
}

pub(super) fn is_han(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2FA1F
    )
}

/// Minimum horizontal gap between adjacent OCR words, as a fraction of the line's average word
/// height, before a space is inserted. Calibrated on Windows `zh-Hans-CN` OCR across white, WeChat
/// green, and light-gray backgrounds: spurious mid-word splits (`b rown`, `ove r`) sit around
/// 0.13–0.17 while real Latin word spaces sit around 0.35–0.52.
pub const OCR_WORD_GAP_RATIO: f32 = 0.28;

/// Geometry and text of one word reported by the OCR recognizer inside a single line.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OcrWordBox<'a> {
    pub text: &'a str,
    pub left: f32,
    pub right: f32,
    pub height: f32,
}

/// Whether a recognized line is predominantly Latin text with no Han characters. Used both to
/// normalize fullwidth ASCII punctuation emitted by the Chinese recognizer and to select lines for
/// a secondary English OCR pass when an English language pack is installed.
pub fn is_latin_dominant_line(text: &str) -> bool {
    let mut latin = 0usize;
    let mut ascii_alnum = 0usize;
    let mut non_space = 0usize;
    for c in text.chars() {
        if c.is_whitespace() {
            continue;
        }
        if is_han(c) {
            return false;
        }
        non_space += 1;
        if c.is_ascii_alphabetic() {
            latin += 1;
            ascii_alnum += 1;
        } else if c.is_ascii_digit() {
            ascii_alnum += 1;
        }
    }
    latin >= 3 && ascii_alnum * 2 >= non_space
}

/// Convert fullwidth ASCII punctuation and characters (`！`..`～`, U+FF01..=U+FF5E) to halfwidth
/// ASCII. Only called on Latin-dominant lines with no Han characters so Chinese prose punctuation
/// is untouched.
pub fn normalize_latin_fullwidth(text: &str) -> String {
    text.chars()
        .map(|c| match c as u32 {
            0xFF01..=0xFF5E => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            _ => c,
        })
        .collect()
}

/// Assemble a single OCR line from its word boxes instead of relying on `line.Text()`, which the
/// Windows Simplified Chinese recognizer often splits mid-word on Latin text (`b rown`, `ove r`).
/// Spaces between CJK characters are omitted; other adjacent words get a space only when the
/// horizontal gap reaches [`OCR_WORD_GAP_RATIO`] times the line's mean word height.
pub fn assemble_ocr_words(words: &[OcrWordBox<'_>]) -> Option<String> {
    if words.is_empty() {
        return None;
    }
    let mut ordered: Vec<&OcrWordBox<'_>> = words.iter().collect();
    ordered.sort_by(|a, b| a.left.total_cmp(&b.left));
    let mean_height = (ordered.iter().map(|w| w.height.max(0.0)).sum::<f32>()
        / ordered.len() as f32)
        .max(1.0);
    let mut joined = String::new();
    for (i, word) in ordered.iter().enumerate() {
        if i > 0 {
            let prev = ordered[i - 1];
            let gap = word.left - prev.right;
            let prev_cjk = prev.text.chars().last().is_some_and(is_cjk);
            let next_cjk = word.text.chars().next().is_some_and(is_cjk);
            if !(prev_cjk && next_cjk) && gap >= mean_height * OCR_WORD_GAP_RATIO {
                joined.push(' ');
            }
        }
        joined.push_str(word.text);
    }
    let cleaned = clean_ocr_line(&joined)?;
    if is_latin_dominant_line(&cleaned) {
        let normalized = normalize_latin_fullwidth(&cleaned);
        let trimmed = normalized.trim().to_string();
        trimmed.chars().any(char::is_alphanumeric).then_some(trimmed)
    } else {
        Some(cleaned)
    }
}

/// The Chinese recognizer puts spaces between characters ("你 好 世 界"). Remove spaces between two
/// Chinese characters; spaces between words stay. Lines with nothing readable in them (a lone
/// bar or dash from a border) are dropped.
pub fn clean_ocr_line(line: &str) -> Option<String> {
    let chars: Vec<char> = line.trim().chars().collect();
    let mut out = String::with_capacity(line.len());
    for (i, &c) in chars.iter().enumerate() {
        if c.is_whitespace() {
            let before = out.chars().next_back();
            let after = chars[i + 1..].iter().find(|n| !n.is_whitespace());
            if before.is_some_and(is_cjk) && after.is_some_and(|&n| is_cjk(n)) {
                continue;
            }
            if before.is_some_and(char::is_whitespace) {
                continue;
            }
            out.push(' ');
        } else if !c.is_control() {
            out.push(c);
        }
    }
    let out = out.trim().to_string();
    out.chars().any(char::is_alphanumeric).then_some(out)
}

/// Which language the screenshot recognizer reads with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OcrLanguage {
    /// Simplified Chinese (which also reads Latin text).
    Chinese,
    /// An English recognizer, without Chinese support.
    English,
    /// Neither: the first installed recognizer.
    Other,
    /// No recognizer is installed, so there is no screenshot text at all.
    None,
}

impl OcrLanguage {
    /// Whether Chinese text can be read.
    pub fn reads_chinese(self) -> bool {
        self == Self::Chinese
    }
}

/// Pick the recognizer among the installed language tags: Simplified Chinese first, then any other
/// Chinese, then English, then whatever is there. Returns the index in `tags` and its kind.
pub fn choose_ocr_language(tags: &[String]) -> Option<(usize, OcrLanguage)> {
    let lower: Vec<String> = tags.iter().map(|t| t.to_ascii_lowercase()).collect();
    let find = |pred: &dyn Fn(&str) -> bool| lower.iter().position(|t| pred(t));
    if let Some(i) = find(&|t| t.starts_with("zh-hans") || t == "zh-cn" || t == "zh") {
        return Some((i, OcrLanguage::Chinese));
    }
    if let Some(i) = find(&|t| t.starts_with("zh")) {
        return Some((i, OcrLanguage::Chinese));
    }
    if let Some(i) = find(&|t| t.starts_with("en")) {
        return Some((i, OcrLanguage::English));
    }
    (!tags.is_empty()).then_some((0, OcrLanguage::Other))
}

/// Pick an installed English recognizer (preferring `en-US`, then any `en*` tag) to use as a
/// secondary pass for Latin-only lines when the primary recognizer is Chinese.
pub fn choose_english_ocr_language(tags: &[String]) -> Option<usize> {
    let lower: Vec<String> = tags.iter().map(|t| t.to_ascii_lowercase()).collect();
    lower
        .iter()
        .position(|t| t == "en-us")
        .or_else(|| lower.iter().position(|t| t == "en" || t.starts_with("en-")))
}

/// A point in screen coordinates and a rectangle (left, top, right, bottom).
pub type ScreenRect = (i32, i32, i32, i32);

pub fn rect_contains(rect: ScreenRect, x: i32, y: i32) -> bool {
    x >= rect.0 && x < rect.2 && y >= rect.1 && y < rect.3
}

pub fn rects_intersect(a: ScreenRect, b: ScreenRect) -> bool {
    a.0 < b.2 && b.0 < a.2 && a.1 < b.3 && b.1 < a.3
}

/// Whether a line recognized in a screenshot lies inside an editable field that the accessibility
/// read already has (that text is kept from the field itself, so the screenshot copy is dropped).
pub fn in_editable_field(editable: &[ScreenRect], x: i32, y: i32) -> bool {
    editable.iter().any(|&rect| rect_contains(rect, x, y))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dump_masks_key_text_across_fields_and_nodes_before_shortening() {
        let body = "FakeFixtureOnlyFirstLine12345678";
        let output = format_dump(&[
            DumpLine {
                name: body.into(),
                password: Some(false),
                live_value: Some("-----END PRIVATE KEY-----".into()),
                ..DumpLine::default()
            },
            DumpLine {
                name: body.into(),
                password: Some(false),
                ..DumpLine::default()
            },
        ]);
        assert_eq!(output.len(), 2);
        assert!(output.iter().all(|line| !line.contains("FakeFixture")));
        assert_eq!(output[0].matches("[已脱敏:私钥]").count(), 2);
        assert_eq!(output[1].matches("[已脱敏:私钥]").count(), 1);
    }

    #[test]
    fn dedicated_apps_never_keep_text() {
        for app in [
            "Claude.exe",
            "ChatGPT.exe",
            "codex.exe",
            "Weixin.exe",
            "WeChat.exe",
        ] {
            assert!(!keeps_text(app), "{app}");
        }
        assert!(keeps_text("notepad.exe"));
        assert!(keeps_text("cloudmusic.exe"));
    }

    #[test]
    fn lines_split_trim_and_drop_empty() {
        assert_eq!(
            lines("  第一行 \r\n\r\n\t第二行\n \n"),
            vec!["第一行", "第二行"]
        );
        assert_eq!(lines("a\u{200B}b\u{0}c"), vec!["abc"]);
        assert!(lines(" \n ").is_empty());
    }

    #[test]
    fn text_area_tail_does_not_retain_credential_tails() {
        assert_eq!(
            capture_suffix("说明 AKIA1234567890ABCDEF 后续内容", 12),
            " 后续内容"
        );
        let key = format!(
            "-----BEGIN PRIVATE KEY-----\n{}-----END PRIVATE KEY-----\n后续内容",
            "AbCd0123\n".repeat(100)
        );
        assert_eq!(capture_suffix(&key, 100), "\n后续内容");
        assert_eq!(capture_suffix("短文字", 100), "短文字");
    }

    #[test]
    fn text_area_head_does_not_keep_half_a_credential_or_open_key_block() {
        let cut = capture_prefix("token AKIA1234567890ABCDEF end", 12);
        assert_eq!(cut, format!("token {TRUNCATED}"));
        let key = format!(
            "前文\n-----BEGIN PRIVATE KEY-----\n{}",
            "AbCd0123\n".repeat(100)
        );
        assert_eq!(capture_prefix(&key, 120), format!("前文\n{TRUNCATED}"));
        assert_eq!(capture_prefix("短", 10), "短");
    }

    #[test]
    fn schedule_backs_off_while_window_text_stays_the_same() {
        let mut schedule = ocr_schedule();
        let mut run = |at_s: i64, text: &str| {
            let now = at_s * 1000;
            if !schedule.due("w", now) {
                return false;
            }
            schedule.started("w", now);
            schedule.finished("w", text.to_string());
            true
        };
        assert!(run(0, "a"));
        assert!(!run(15, "a"));
        assert!(run(16, "a")); // second identical read: interval becomes 30 s
        assert!(!run(45, "a"));
        assert!(run(47, "a")); // 60 s
        assert!(run(108, "a")); // 120 s, the longest
        assert!(!run(228, "a"));
        assert!(run(229, "b")); // text changed: back to 15 s
        assert!(run(245, "b"));
        assert!(schedule.due("other", 0));
    }

    #[test]
    fn planner_reads_a_new_window_at_once_and_a_known_one_on_schedule() {
        let mut planner = ReadPlanner::default();
        assert_eq!(planner.plan("w", 0, true), Some(true));
        assert_eq!(
            planner.plan("w", 1_000, true),
            None,
            "read again only after 5 s"
        );
        assert_eq!(
            planner.plan("w", 5_001, true),
            Some(false),
            "the screenshot waits 15 s"
        );
        assert_eq!(planner.plan("w", 15_100, true), Some(true));
        assert_eq!(
            planner.plan("other", 15_100, true),
            Some(true),
            "another window is read at once"
        );
        assert_eq!(
            planner.plan("off", 0, false),
            Some(false),
            "screenshot text off: never allowed"
        );
    }

    #[test]
    fn planner_lets_unchanged_screenshot_text_back_off_to_two_minutes() {
        let mut planner = ReadPlanner::default();
        let text = WindowText {
            lines: vec!["Virtual garden schedule".into()],
            ..WindowText::default()
        };
        for at in [0, 15_001, 45_002, 105_003] {
            assert_eq!(planner.plan("w", at, true), Some(true));
            planner.finished("w", true, &text, 500);
        }
        assert_eq!(planner.plan("w", 165_004, true), Some(false));
        assert_eq!(planner.plan("w", 225_004, true), Some(true));
    }

    #[test]
    fn planner_slows_down_for_a_window_that_is_slow_to_read() {
        let mut planner = ReadPlanner::default();
        planner.plan("big", 0, false);
        let mut text = WindowText::default();
        text.lines.push("x".into());
        planner.finished("big", false, &text, 500);
        assert_eq!(planner.plan("big", 9_000, false), None);
        assert_eq!(planner.plan("big", 10_100, false), Some(false));
    }

    #[test]
    fn a_slow_read_waits_a_multiple_of_its_own_cost() {
        let mut schedule = uia_schedule();
        schedule.started("big", 0);
        schedule.finished("big", "x".into());
        schedule.slow_down("big", 500, 20); // 500 ms read: not again for 10 s
        assert!(!schedule.due("big", 9_999));
        assert!(schedule.due("big", 10_001));
        // A quick read changes nothing, and an absurdly slow one is capped.
        schedule.started("quick", 0);
        schedule.slow_down("quick", 10, 20);
        assert!(schedule.due("quick", 5_001));
        schedule.started("huge", 0);
        schedule.slow_down("huge", 20_000, 20);
        assert!(!schedule.due("huge", 59_999) && schedule.due("huge", 60_001));
    }

    #[test]
    fn accessibility_reads_are_more_frequent_than_screenshots() {
        let mut uia = uia_schedule();
        uia.started("w", 0);
        uia.finished("w", "x".into());
        assert!(!uia.due("w", 5_000));
        assert!(uia.due("w", 5_001));
        uia.started("w", 5_001);
        uia.finished("w", "y".into()); // changed: stay at 5 s
        assert!(uia.due("w", 10_002));
    }

    #[test]
    fn chinese_ocr_spacing_is_removed_but_word_spaces_stay() {
        assert_eq!(clean_ocr_line("你 好 世 界").as_deref(), Some("你好世界"));
        assert_eq!(
            clean_ocr_line("打开 Tacit 设置").as_deref(),
            Some("打开 Tacit 设置")
        );
        assert_eq!(
            clean_ocr_line("Hello   world").as_deref(),
            Some("Hello world")
        );
        assert_eq!(
            clean_ocr_line("会议 2026 年").as_deref(),
            Some("会议 2026 年")
        );
        assert_eq!(clean_ocr_line("—  |"), None);
        assert_eq!(clean_ocr_line("   "), None);
    }

    #[test]
    fn screenshot_lines_inside_an_already_read_editor_are_dropped() {
        let editor = (100, 100, 500, 300);
        assert!(in_editable_field(&[editor], 150, 150));
        assert!(!in_editable_field(&[editor], 600, 150));
        assert!(!in_editable_field(&[], 150, 150));
        assert!(rects_intersect((0, 0, 10, 10), (5, 5, 20, 20)));
        assert!(!rects_intersect((0, 0, 10, 10), (10, 0, 20, 10)));
    }

    #[test]
    fn recognizer_prefers_simplified_chinese_then_english() {
        let tags = |list: &[&str]| list.iter().map(|t| t.to_string()).collect::<Vec<_>>();
        assert_eq!(
            choose_ocr_language(&tags(&["en-US", "zh-Hans-CN"])),
            Some((1, OcrLanguage::Chinese))
        );
        assert_eq!(
            choose_ocr_language(&tags(&["zh-Hant-TW", "en-US"])),
            Some((0, OcrLanguage::Chinese))
        );
        assert_eq!(
            choose_ocr_language(&tags(&["zh-Hant-TW", "zh-Hans-CN"])),
            Some((1, OcrLanguage::Chinese))
        );
        assert_eq!(
            choose_ocr_language(&tags(&["de-DE", "en-GB"])),
            Some((1, OcrLanguage::English))
        );
        assert_eq!(
            choose_ocr_language(&tags(&["ja-JP"])),
            Some((0, OcrLanguage::Other))
        );
        assert_eq!(choose_ocr_language(&[]), None);
        assert!(OcrLanguage::Chinese.reads_chinese() && !OcrLanguage::English.reads_chinese());
    }

    #[test]
    fn signature_tells_changed_from_unchanged_text() {
        let mut a = WindowText::default();
        a.lines.push("一行".into());
        let b = a.clone();
        assert_eq!(signature(&a), signature(&b));
        a.editable.insert(vec![0, 1], vec!["输入中".into()]);
        assert_ne!(signature(&a), signature(&b));
    }

    #[test]
    fn assemble_ocr_words_rejoins_mid_word_splits_and_keeps_word_spaces() {
        // Real measured gaps from Windows zh-Hans-CN OCR on Microsoft YaHei 14pt@150% (#95EC69):
        // "b" -> "rown" and "ove" -> "r" have gap/h = 0.13; word spaces sit at 0.38-0.47.
        let h = 23.5_f32;
        let words = [
            OcrWordBox { text: "The", left: 0.0, right: 35.0, height: h },
            OcrWordBox { text: "quick", left: 45.0, right: 95.0, height: h },
            OcrWordBox { text: "b", left: 105.0, right: 117.0, height: h },
            OcrWordBox { text: "rown", left: 120.0, right: 165.0, height: h },
            OcrWordBox { text: "fox", left: 176.0, right: 205.0, height: h },
            OcrWordBox { text: "jumps", left: 215.0, right: 270.0, height: h },
            OcrWordBox { text: "ove", left: 280.0, right: 312.0, height: h },
            OcrWordBox { text: "r", left: 315.0, right: 322.0, height: h },
            OcrWordBox { text: "the", left: 331.0, right: 360.0, height: h },
            OcrWordBox { text: "lazy", left: 371.0, right: 406.0, height: h },
            OcrWordBox { text: "dog", left: 415.0, right: 450.0, height: h },
        ];
        assert_eq!(
            assemble_ocr_words(&words).as_deref(),
            Some("The quick brown fox jumps over the lazy dog")
        );
    }

    #[test]
    fn assemble_ocr_words_preserves_chinese_and_mixed_lines() {
        let h = 20.0_f32;
        let zh = [
            OcrWordBox { text: "今", left: 0.0, right: 20.0, height: h },
            OcrWordBox { text: "天", left: 28.0, right: 48.0, height: h },
            OcrWordBox { text: "开", left: 56.0, right: 76.0, height: h },
            OcrWordBox { text: "会", left: 84.0, right: 104.0, height: h },
            OcrWordBox { text: "。", left: 105.0, right: 118.0, height: h },
        ];
        assert_eq!(assemble_ocr_words(&zh).as_deref(), Some("今天开会。"));

        let mixed = [
            OcrWordBox { text: "周", left: 0.0, right: 20.0, height: h },
            OcrWordBox { text: "五", left: 21.0, right: 41.0, height: h },
            OcrWordBox { text: "re", left: 48.0, right: 65.0, height: h },
            OcrWordBox { text: "view", left: 67.5, right: 105.0, height: h },
            OcrWordBox { text: "一", left: 112.0, right: 132.0, height: h },
            OcrWordBox { text: "下", left: 133.0, right: 153.0, height: h },
            OcrWordBox { text: "PR", left: 160.0, right: 185.0, height: h },
            OcrWordBox { text: "的", left: 192.0, right: 212.0, height: h },
            OcrWordBox { text: "改", left: 213.0, right: 233.0, height: h },
            OcrWordBox { text: "动", left: 234.0, right: 254.0, height: h },
        ];
        assert_eq!(
            assemble_ocr_words(&mixed).as_deref(),
            Some("周五 review 一下 PR 的改动")
        );
    }

    #[test]
    fn assemble_ocr_words_normalizes_fullwidth_ascii_only_on_latin_lines() {
        let h = 20.0_f32;
        let en = [
            OcrWordBox { text: "Build", left: 0.0, right: 45.0, height: h },
            OcrWordBox { text: "v2", left: 53.0, right: 72.0, height: h },
            OcrWordBox { text: "．", left: 73.0, right: 78.0, height: h },
            OcrWordBox { text: "10", left: 79.0, right: 98.0, height: h },
            OcrWordBox { text: "at", left: 106.0, right: 122.0, height: h },
            OcrWordBox { text: "14", left: 130.0, right: 150.0, height: h },
            OcrWordBox { text: "：", left: 151.0, right: 156.0, height: h },
            OcrWordBox { text: "30", left: 157.0, right: 177.0, height: h },
            OcrWordBox { text: "！", left: 178.0, right: 184.0, height: h },
        ];
        assert_eq!(
            assemble_ocr_words(&en).as_deref(),
            Some("Build v2.10 at 14:30!")
        );

        let zh = [
            OcrWordBox { text: "确", left: 0.0, right: 20.0, height: h },
            OcrWordBox { text: "认", left: 21.0, right: 41.0, height: h },
            OcrWordBox { text: "吗", left: 42.0, right: 62.0, height: h },
            OcrWordBox { text: "？", left: 63.0, right: 78.0, height: h },
        ];
        assert_eq!(assemble_ocr_words(&zh).as_deref(), Some("确认吗？"));
        assert_eq!(assemble_ocr_words(&[]), None);
    }

    #[test]
    fn latin_dominant_line_excludes_han_and_short_or_numeric_lines() {
        assert!(is_latin_dominant_line("The quick brown fox jumps over the lazy dog"));
        assert!(is_latin_dominant_line("The quick brown fox jumps over the 《 azy dog"));
        assert!(is_latin_dominant_line("Build v2.10.4 passed all 128 unit tests!"));
        assert!(!is_latin_dominant_line("周五 review 一下 PR 的改动"));
        assert!(!is_latin_dominant_line("今天下午三点半开会。"));
        assert!(!is_latin_dominant_line("OK"));
        assert!(!is_latin_dominant_line("2026-11-29 14:30"));
        assert!(!is_latin_dominant_line("--- | ==="));
    }

    #[test]
    fn english_ocr_language_prefers_en_us_then_any_english() {
        let tags = |list: &[&str]| list.iter().map(|t| t.to_string()).collect::<Vec<_>>();
        assert_eq!(choose_english_ocr_language(&tags(&["zh-Hans-CN"])), None);
        assert_eq!(
            choose_english_ocr_language(&tags(&["zh-Hans-CN", "en-GB", "en-US"])),
            Some(2)
        );
        assert_eq!(
            choose_english_ocr_language(&tags(&["zh-Hans-CN", "en-GB"])),
            Some(1)
        );
        assert_eq!(choose_english_ocr_language(&tags(&["en"])), Some(0));
    }
}
