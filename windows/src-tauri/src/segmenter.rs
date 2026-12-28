use crate::record::{Capture, Record, RecordContext};
use crate::redaction::{mask_private_key_text, read_has_private_key, redact_screen_text, ScreenTextByte};
use crate::screen_text::logic::{keeps_text, FieldPath};
use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

/// Monotonic segment generation assigned whenever a new segment starts, so stale async text reads
/// for an earlier segment (even with the same app, title, URL and HWND) are discarded.
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

/// How the text of an observation was read.
pub const METHOD_UIA: &str = "uia";
pub const METHOD_OCR: &str = "ocr";

/// A single observation of the foreground window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Observation {
    pub time_ms: i64,
    /// Lowercase executable name (e.g. "chrome.exe").
    pub app: String,
    /// Friendly display name (FileDescription or executable stem).
    pub app_name: String,
    pub window: String,
    pub url: Option<String>,
    /// Native window handle (0 when unknown, e.g. synthetic tests). Distinguishes two windows that
    /// share the same app and title.
    pub hwnd: isize,
    /// Text read from the window with this observation (usually empty: reads finish later and arrive
    /// through [`Segmenter::apply_text`]).
    pub lines: Vec<String>,
    /// Editable fields by position in the window; a later read of the same field replaces the earlier one.
    pub editable: BTreeMap<FieldPath, Vec<String>>,
    pub method: &'static str,
}

impl Observation {
    /// A skeleton observation: app, title and time only.
    pub fn new(time_ms: i64, app: String, app_name: String, window: String) -> Self {
        Self {
            time_ms,
            app,
            app_name,
            window,
            url: None,
            hwnd: 0,
            lines: Vec::new(),
            editable: BTreeMap::new(),
            method: METHOD_UIA,
        }
    }

    pub fn with_hwnd(mut self, hwnd: isize) -> Self {
        self.hwnd = hwnd;
        self
    }

    pub fn with_url(mut self, url: Option<String>) -> Self {
        self.url = url;
        self
    }

    /// One page in one window. Maps and players rewrite the query or the fragment while they are used, which does not
    /// make another page.
    pub fn key(&self) -> String {
        let url = self.url.as_deref().unwrap_or("");
        let page = url.split(['?', '#']).next().unwrap_or(url);
        format!("{}\x1F{}\x1F{page}\x1F{}", self.app, self.window, self.hwnd)
    }
}

/// Segmentation parameters matching collector/Sources/CollectorCore/Segmenter.swift.
#[derive(Debug, Clone, Copy)]
pub struct SegmenterConfig {
    pub idle_limit_ms: i64,
    pub max_span_ms: i64,
    pub min_span_ms: i64,
    /// A record's body is cut at this many characters and continues in the next record.
    pub max_body: usize,
    /// Close a segment when its buffered body exceeds this many characters.
    pub max_buffered_body: usize,
}

impl Default for SegmenterConfig {
    fn default() -> Self {
        let max_body = 100_000;
        Self {
            idle_limit_ms: 120_000,
            max_span_ms: 3_600_000,
            min_span_ms: 15_000,
            max_body,
            max_buffered_body: 4 * max_body,
        }
    }
}

#[derive(Debug, Clone, Default)]
struct Current {
    key: String,
    hwnd: isize,
    generation: u64,
    start_ms: i64,
    last_ms: i64,
    app: String,
    app_name: String,
    window: String,
    url: Option<String>,
    lines: Vec<(String, &'static str)>,
    seen: HashSet<String>,
    editable: BTreeMap<FieldPath, (Vec<String>, &'static str)>,
    // Count the text actually retained, including each draft and one newline per line.
    buffered_chars: usize,
}

impl Current {
    fn push_line(&mut self, line: String, method: &'static str) -> bool {
        if self.seen.insert(line.clone()) {
            self.lines.push((line, method));
            true
        } else {
            false
        }
    }

    fn continuation(&self) -> Self {
        Self {
            key: self.key.clone(),
            hwnd: self.hwnd,
            generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
            start_ms: self.last_ms,
            last_ms: self.last_ms,
            app: self.app.clone(),
            app_name: self.app_name.clone(),
            window: self.window.clone(),
            url: self.url.clone(),
            ..Self::default()
        }
    }
}

/// Merges continuous foreground window observations into `windows.screen` span records.
///
/// The window-switching and timing rules follow `collector/Sources/CollectorCore/Segmenter.swift`.
/// - Closes a segment when switching app/window/URL, idle > `idle_limit_ms` (120s),
///   duration reaches `max_span_ms` (3600s), or buffered text exceeds `max_buffered_body`.
///   At close, redact the whole body before splitting it at `max_body` characters.
/// - Holds the previous segment on window switch; if the detour lasts < `min_span_ms` (15s)
///   and focus returns to the original window, resumes the held segment without splitting.
/// - Detours shorter than `min_span_ms` are dropped.
/// - Text arrives with the observation or later ([`Segmenter::apply_text`]); only new lines are
///   kept, and an editable field keeps its latest value only.
/// - Apps with their own source never keep text, whatever is fed in.
pub struct Segmenter {
    device: String,
    config: SegmenterConfig,
    current: Option<Current>,
    held: Option<Current>,
}

impl Segmenter {
    pub fn new(device: impl Into<String>, config: SegmenterConfig) -> Self {
        Self {
            device: device.into(),
            config,
            current: None,
            held: None,
        }
    }

    pub fn set_device(&mut self, device: impl Into<String>) {
        self.device = device.into();
    }

    pub fn current_key(&self) -> Option<&str> {
        self.current.as_ref().map(|c| c.key.as_str())
    }

    pub fn current_hwnd(&self) -> Option<isize> {
        self.current.as_ref().map(|c| c.hwnd)
    }

    pub fn current_generation(&self) -> Option<u64> {
        self.current.as_ref().map(|c| c.generation)
    }

    pub fn observe(&mut self, mut o: Observation) -> Vec<Record> {
        if !keeps_text(&o.app) {
            o.url = None;
            o.lines.clear();
            o.editable.clear();
        }
        // The address is looked up apart from the window and can be missing for a moment. Until another address is
        // read, the same title in the same window is the same page.
        for c in [self.current.as_mut(), self.held.as_mut()].into_iter().flatten() {
            if (&c.app, &c.window, c.hwnd) != (&o.app, &o.window, o.hwnd) {
                continue;
            }
            match (&c.url, &o.url) {
                (Some(url), None) => o.url = Some(url.clone()),
                (None, Some(url)) => {
                    c.url = Some(url.clone());
                    c.key = o.key();
                }
                _ => {}
            }
        }
        let o_key = o.key();
        let mut out = Vec::new();

        if let Some(h) = &self.held {
            let detour = self
                .current
                .as_ref()
                .map(|c| {
                    let end = if c.key == o_key { o.time_ms } else { c.last_ms };
                    end - c.start_ms
                })
                .unwrap_or(0);
            if detour >= self.config.min_span_ms
                || o.time_ms - h.last_ms > self.config.idle_limit_ms
            {
                if let Some(held) = self.held.take() {
                    out.extend(self.emit(held, false));
                }
            }
        }

        if let Some(c) = &self.current {
            let stale = o.time_ms - c.last_ms > self.config.idle_limit_ms;
            let switching = c.key != o_key;
            if switching && !stale {
                let c = self.current.take().unwrap();
                if self.held.as_ref().is_some_and(|h| h.key == o_key) {
                    self.current = self.held.take();
                } else if c.last_ms - c.start_ms >= self.config.min_span_ms {
                    self.held = Some(c);
                }
                // Detour < min_span_ms is dropped; any existing `held` keeps waiting.
            } else if stale || o.time_ms - c.start_ms >= self.config.max_span_ms {
                out.extend(self.close(switching));
            }
        }

        if self.current.is_none() {
            self.current = Some(Self::begin(&o, &o_key));
        }

        if let Some(c) = &mut self.current {
            c.last_ms = o.time_ms;
        }
        out.extend(self.append(&o.lines, o.editable, o.method));

        out
    }

    /// Text read after the observation (the read runs on its own thread). If the window, handle, or
    /// segment generation has changed in the meantime the result is dropped, so one window's or
    /// earlier segment's text never lands in another's segment.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_text(
        &mut self,
        key: &str,
        hwnd: isize,
        generation: u64,
        lines: &[String],
        editable: BTreeMap<FieldPath, Vec<String>>,
        method: &'static str,
        _time_ms: i64,
    ) -> Vec<Record> {
        let Some(c) = &self.current else {
            return Vec::new();
        };
        if c.key != key || c.hwnd != hwnd || c.generation != generation || !keeps_text(&c.app) {
            return Vec::new();
        }
        self.append(lines, editable, method)
    }

    /// Flush held and current segments (called on idle, lock, pause, blocked window, or exit).
    pub fn flush(&mut self) -> Vec<Record> {
        let mut out = Vec::new();
        if let Some(h) = self.held.take() {
            out.extend(self.emit(h, false));
        }
        out.extend(self.close(false));
        out
    }

    fn begin(o: &Observation, key: &str) -> Current {
        Current {
            key: key.to_string(),
            hwnd: o.hwnd,
            generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
            start_ms: o.time_ms,
            last_ms: o.time_ms,
            app: o.app.clone(),
            app_name: o.app_name.clone(),
            window: o.window.clone(),
            url: o.url.clone(),
            ..Current::default()
        }
    }

    fn append(
        &mut self,
        lines: &[String],
        editable: BTreeMap<FieldPath, Vec<String>>,
        method: &'static str,
    ) -> Vec<Record> {
        let Some(c) = &mut self.current else {
            return Vec::new();
        };
        let mask = read_has_private_key(
            lines.iter().chain(editable.values().flatten()).map(String::as_str),
        );
        // Repeated screens tend to have runs of known lines. Skip copies for these,
        // but let insertion alone check new runs so we don't hash every new line twice.
        // Masking can change the key, so masked reads only compare sanitized lines.
        let mut check_seen = !mask && !c.seen.is_empty();
        for line in lines {
            if check_seen && c.seen.contains(line) {
                continue;
            }
            let line = if mask { mask_private_key_text(line) } else { line.clone() };
            let chars = line.chars().count() + 1;
            let added = c.push_line(line, method);
            check_seen = !mask && !added;
            if added {
                c.buffered_chars += chars;
            }
        }
        for (position, mut lines) in editable {
            if mask {
                for line in &mut lines {
                    *line = mask_private_key_text(line);
                }
            }
            let previous = if lines.is_empty() {
                c.editable.remove(&position)
            } else {
                c.buffered_chars += lines
                    .iter()
                    .map(|line| line.chars().count() + 1)
                    .sum::<usize>();
                c.editable.insert(position, (lines, method))
            };
            if let Some((lines, _)) = previous {
                c.buffered_chars -= lines
                    .iter()
                    .map(|line| line.chars().count() + 1)
                    .sum::<usize>();
            }
        }
        // The joined body has no trailing newline.
        if c.buffered_chars.saturating_sub(1) <= self.config.max_buffered_body {
            return Vec::new();
        }
        // The whole read has been scrubbed and added, including the latest drafts.
        let next = c.continuation();
        let out = self.close(false);
        self.current = Some(next);
        out
    }

    fn close(&mut self, switching: bool) -> Vec<Record> {
        match self.current.take() {
            Some(c) => self.emit(c, switching),
            None => Vec::new(),
        }
    }

    fn emit(&self, mut c: Current, switching: bool) -> Vec<Record> {
        let duration = c.last_ms - c.start_ms;
        // A short segment is kept only when it has text and was not left for another window:
        // flushing on lock or pause keeps what was read, a quick glance at a window does not.
        if duration < self.config.min_span_ms
            && (switching || (c.lines.is_empty() && c.editable.is_empty()))
        {
            return Vec::new();
        }
        for (field, method) in std::mem::take(&mut c.editable).into_values() {
            for line in field {
                c.push_line(line, method);
            }
        }
        let mut body = String::new();
        let mut ocr_ranges = Vec::new();
        for (index, (line, method)) in c.lines.into_iter().enumerate() {
            if index > 0 {
                body.push('\n');
            }
            let start = body.len();
            body.push_str(&line);
            if method == METHOD_OCR {
                ocr_ranges.push(start..body.len());
            }
        }
        let (body, bytes) = redact_screen_text(&body, ocr_ranges);
        let window_name = if c.window.is_empty() {
            "无标题"
        } else {
            c.window.as_str()
        };
        let display_app = if c.app_name.is_empty() {
            c.app.as_str()
        } else {
            c.app_name.as_str()
        };
        let title = format!("{display_app} · {window_name}");
        let context = RecordContext {
            app: Some(c.app),
            window: (!c.window.is_empty()).then_some(c.window),
            url: c.url,
            repo: None,
            cwd: None,
            chat: None,
            place: None,
            extra: None,
        };
        let mut records = Vec::new();
        let mut start = 0;
        loop {
            let end = start + body_piece_end(&body[start..], &bytes[start..], self.config.max_body);
            let piece = &body[start..end];
            let metadata = &bytes[start..end];
            let (method, confidence) = if metadata.iter().any(|byte| byte.ocr) {
                ("ocr", Some(0.7))
            } else if !piece.is_empty() {
                ("ax", None)
            } else {
                ("api", None)
            };
            let mut record = Record::new(
                self.device.clone(),
                "windows.screen".to_string(),
                "span".to_string(),
                c.start_ms,
                Some(c.last_ms),
                Some(context.clone()),
                title.clone(),
                piece.to_owned(),
                Capture {
                    method: method.to_string(),
                    confidence,
                },
            );
            let redactions = metadata.iter().filter(|byte| byte.redaction_start).count();
            if redactions > 0 {
                record.redactions = Some(redactions as u64);
                record.sensitivity = "redacted".to_string();
            }
            records.push(record);
            if end == body.len() {
                break;
            }
            start = end + usize::from(body.as_bytes()[end] == b'\n');
            if start == body.len() {
                break;
            }
        }
        records
    }
}

/// Prefer cutting between lines. A single long line may be split, but a redaction placeholder
/// is always kept whole, even if the caller sets a smaller limit than the placeholder itself.
fn body_piece_end(body: &str, bytes: &[ScreenTextByte], max_body: usize) -> usize {
    let Some((end, next)) = body.char_indices().nth(max_body.max(1)) else {
        return body.len();
    };
    if next == '\n' {
        return end;
    }
    if let Some(newline) = body[..end].rfind('\n').filter(|&at| at > 0) {
        return newline;
    }
    if let Some(open) = bytes[..end].iter().rposition(|byte| byte.redaction_start) {
        let close = open + body[open..].find(']').expect("redaction placeholder end");
        if end <= close {
            return if open > 0 { open } else { close + 1 };
        }
    }
    end
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::format_local_iso;

    const T0: i64 = 1_794_000_000_000;

    fn obs(dt_secs: i64, window: &str) -> Observation {
        obs_app(dt_secs, "notepad.exe", "Notepad", window)
    }

    fn obs_app(dt_secs: i64, app: &str, app_name: &str, window: &str) -> Observation {
        Observation::new(
            T0 + dt_secs * 1000,
            app.to_string(),
            app_name.to_string(),
            window.to_string(),
        )
    }

    fn with_lines(mut o: Observation, lines: &[&str]) -> Observation {
        o.lines = lines.iter().map(|l| l.to_string()).collect();
        o
    }

    fn with_editable(mut o: Observation, fields: &[(&[i32], &[&str])]) -> Observation {
        for (path, lines) in fields {
            o.editable
                .insert(path.to_vec(), lines.iter().map(|l| l.to_string()).collect());
        }
        o
    }

    fn bodies(records: &[Record]) -> Vec<&str> {
        records.iter().map(|r| r.body.as_str()).collect()
    }

    #[test]
    fn switching_window_waits_for_min_span_before_emitting_held() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        assert!(s.observe(obs(0, "doc.md")).is_empty());
        assert!(s.observe(obs(16, "doc.md")).is_empty());
        assert!(s.observe(obs(17, "other.md")).is_empty());
        // Once the new window reaches 15s (17 -> 32), the held segment is emitted.
        let out = s.observe(obs(32, "other.md"));
        assert_eq!(out.len(), 1);
        let r = &out[0];
        assert_eq!(r.device, "win-abc12345");
        assert_eq!(r.source, "windows.screen");
        assert_eq!(r.kind, "span");
        assert_eq!(r.body, "");
        assert_eq!(r.title, "Notepad · doc.md");
        assert_eq!(r.capture.method, "api");
        assert_eq!(
            r.context.as_ref().unwrap().app.as_deref(),
            Some("notepad.exe")
        );
        assert_eq!(
            r.context.as_ref().unwrap().window.as_deref(),
            Some("doc.md")
        );
        assert_eq!(r.t_start, format_local_iso(T0));
        assert_eq!(
            r.t_end.as_deref(),
            Some(format_local_iso(T0 + 16_000).as_str())
        );
    }

    #[test]
    fn brief_detour_returns_to_same_segment() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        let events = [
            obs(0, "长文档"),
            obs(40, "长文档"),
            obs(41, "瞄一眼"),
            obs(48, "瞄一眼"),
            obs(49, "长文档"),
            obs(90, "长文档"),
            obs(91, "下一个窗口"),
            obs(110, "下一个窗口"),
        ];
        let mut results: Vec<Record> = events.into_iter().flat_map(|e| s.observe(e)).collect();
        results.extend(s.flush());
        let windows: Vec<Option<&str>> = results
            .iter()
            .map(|r| r.context.as_ref().and_then(|c| c.window.as_deref()))
            .collect();
        assert_eq!(windows, vec![Some("长文档"), Some("下一个窗口")]);
        assert_eq!(
            results[0].t_end.as_deref(),
            Some(format_local_iso(T0 + 90_000).as_str())
        );
    }

    #[test]
    fn quick_window_switches_are_dropped() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        let events = [
            obs(0, "初始文档"),
            obs(16, "初始文档"),
            obs(17, "闪过的窗口"),
            obs(18, "三秒的窗口"),
            obs(21, "三秒的窗口"),
            obs(22, "四秒的窗口"),
            obs(26, "四秒的窗口"),
            obs(27, "确认后的文档"),
            obs(43, "确认后的文档"),
        ];
        let mut results: Vec<Record> = events.into_iter().flat_map(|e| s.observe(e)).collect();
        results.extend(s.flush());
        let windows: Vec<Option<&str>> = results
            .iter()
            .map(|r| r.context.as_ref().and_then(|c| c.window.as_deref()))
            .collect();
        assert_eq!(windows, vec![Some("初始文档"), Some("确认后的文档")]);
    }

    #[test]
    fn idle_gap_closes_segment() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        assert!(s.observe(obs(0, "a.md")).is_empty());
        assert!(s.observe(obs(20, "a.md")).is_empty());
        let out = s.observe(obs(200, "a.md"));
        assert_eq!(out.len(), 1);
        assert_eq!(
            out[0].context.as_ref().unwrap().window.as_deref(),
            Some("a.md")
        );
    }

    #[test]
    fn short_segment_dropped_and_min_span_kept() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        assert!(s.observe(obs(0, "a")).is_empty());
        assert!(s.observe(obs(2, "x")).is_empty());
        assert!(s.observe(obs(18, "x")).is_empty());
        let out = s.flush();
        assert_eq!(out.len(), 1);
        assert_eq!(
            out[0].context.as_ref().unwrap().window.as_deref(),
            Some("x")
        );
        assert!(out[0].body.is_empty());
    }

    #[test]
    fn held_segment_written_on_flush_and_after_idle() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        assert!(s.observe(obs(0, "原窗口")).is_empty());
        assert!(s.observe(obs(20, "原窗口")).is_empty());
        assert!(s.observe(obs(21, "插段")).is_empty());
        let flushed = s.flush();
        assert_eq!(flushed.len(), 1);
        assert_eq!(
            flushed[0].context.as_ref().unwrap().window.as_deref(),
            Some("原窗口")
        );

        assert!(s.observe(obs(300, "原窗口")).is_empty());
        assert!(s.observe(obs(320, "原窗口")).is_empty());
        assert!(s.observe(obs(321, "插段")).is_empty());
        let after_idle = s.observe(obs(500, "原窗口"));
        assert_eq!(after_idle.len(), 1);
        assert_eq!(
            after_idle[0].context.as_ref().unwrap().window.as_deref(),
            Some("原窗口")
        );
    }

    #[test]
    fn max_span_splits_long_segment() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        assert!(s.observe(obs(0, "long.md")).is_empty());
        for minute in 1..=59 {
            assert!(s.observe(obs(minute * 60, "long.md")).is_empty());
        }
        let split = s.observe(obs(3600, "long.md"));
        assert_eq!(split.len(), 1);
        assert_eq!(split[0].t_start, format_local_iso(T0));
        assert_eq!(
            split[0].t_end.as_deref(),
            Some(format_local_iso(T0 + 59 * 60 * 1000).as_str())
        );
        assert!(s.current_key().is_some());
    }

    #[test]
    fn record_json_omits_optional_none_fields() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        let _ = s.observe(obs_app(0, "chrome.exe", "Google Chrome", "Example"));
        let _ = s.observe(obs_app(20, "chrome.exe", "Google Chrome", "Example"));
        let rec = &s.flush()[0];
        let val = serde_json::to_value(rec).unwrap();
        let obj = val.as_object().unwrap();
        assert_eq!(obj["schema"], 1);
        assert_eq!(obj["source"], "windows.screen");
        assert_eq!(obj["kind"], "span");
        assert!(obj["t_end"].is_string());
        assert!(!obj.contains_key("source_ref"));
        assert!(!obj.contains_key("redactions"));
        let ctx = obj["context"].as_object().unwrap();
        assert_eq!(ctx["app"], "chrome.exe");
        assert_eq!(ctx["window"], "Example");
        assert!(!ctx.contains_key("url"));
    }

    fn text_obs(dt_secs: i64, window: &str, lines: &[&str]) -> Observation {
        with_lines(obs(dt_secs, window), lines)
    }

    #[test]
    fn switching_window_closes_segment_and_dedupes_lines() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        assert!(s
            .observe(text_obs(0, "doc.md", &["第一行", "第二行"]))
            .is_empty());
        assert!(s
            .observe(text_obs(16, "doc.md", &["第二行", "第三行"]))
            .is_empty());
        assert!(s.observe(text_obs(17, "other.md", &["新窗口"])).is_empty());
        // The window left for is only confirmed after 15 s, then the earlier segment is written.
        let out = s.observe(obs(32, "other.md"));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].body, "第一行\n第二行\n第三行");
        assert_eq!(out[0].title, "Notepad · doc.md");
        assert_eq!(out[0].capture.method, "ax");
        assert_eq!(out[0].capture.confidence, None);
    }

    #[test]
    fn repeated_ocr_lines_keep_the_first_source_and_do_not_use_the_buffer_twice() {
        let mut s = Segmenter::new("win-example", SegmenterConfig {
            max_buffered_body: 5,
            ..SegmenterConfig::default()
        });
        s.observe(text_obs(0, "exhibit", &["花园", "画册"]));
        let mut repeat = text_obs(5, "exhibit", &["画册", "花园", "花园"]);
        repeat.method = METHOD_OCR;
        assert!(s.observe(repeat).is_empty());
        let original = s.flush();
        assert_eq!(bodies(&original), ["花园\n画册"]);
        assert_eq!(original[0].capture.method, "ax");

        s.observe(text_obs(10, "exhibit", &["花园", "画册"]));
        let mut changed = text_obs(15, "exhibit", &["画册", "花园", "新增"]);
        changed.method = METHOD_OCR;
        let records = s.observe(changed);
        assert_eq!(bodies(&records), ["花园\n画册\n新增"]);
        assert_eq!(records[0].capture.method, "ocr");
    }

    #[test]
    fn editing_one_field_keeps_only_its_latest_value_and_drops_erased_drafts() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        let first = with_editable(
            text_obs(0, "doc.md", &["第一处可搜索正文"]),
            &[(&[0], &["输入中"]), (&[1], &["稍后清空"])],
        );
        let second = with_editable(
            text_obs(3, "doc.md", &["第二处可搜索正文"]),
            &[(&[0], &["输入中的扩写"]), (&[2], &["另外的编辑区"])],
        );
        let third = with_editable(
            obs(6, "doc.md"),
            &[(&[0], &["重新写的最终稿"]), (&[1], &[])],
        );
        for o in [first, second, third] {
            s.observe(o);
        }
        assert_eq!(
            bodies(&s.flush()),
            vec!["第一处可搜索正文\n第二处可搜索正文\n重新写的最终稿\n另外的编辑区"]
        );
    }

    #[test]
    fn quick_window_switches_drop_even_when_text_was_read() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        let events = [
            text_obs(0, "初始文档", &["可用文字"]),
            obs(16, "初始文档"),
            text_obs(17, "闪过的窗口", &["一次快照"]),
            text_obs(18, "三秒的窗口", &["三秒的文字"]),
            obs(21, "三秒的窗口"),
            text_obs(22, "四秒的窗口", &["四秒的文字"]),
            obs(26, "四秒的窗口"),
            text_obs(27, "确认后的文档", &["继续工作"]),
            obs(43, "确认后的文档"),
        ];
        let mut results: Vec<Record> = events.into_iter().flat_map(|e| s.observe(e)).collect();
        results.extend(s.flush());
        assert_eq!(bodies(&results), vec!["可用文字", "继续工作"]);
    }

    #[test]
    fn a_short_window_switch_does_not_write_a_separate_screen_record() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        let events = [
            text_obs(0, "短切换", &["这次切换有正文"]),
            obs(12, "短切换"),
            text_obs(13, "已达到时长", &["这段继续保留"]),
            obs(28, "已达到时长"),
            obs(29, "下一个窗口"),
        ];
        let mut results: Vec<Record> = events.into_iter().flat_map(|e| s.observe(e)).collect();
        results.extend(s.flush());
        assert_eq!(bodies(&results), vec!["这段继续保留"]);
    }

    #[test]
    fn a_page_keeps_its_segment_while_its_address_is_unknown_or_only_its_query_changes() {
        let page = |secs: i64, url: Option<&str>| {
            obs_app(secs, "msedge.exe", "Edge", "示例地图").with_hwnd(7).with_url(url.map(str::to_owned))
        };
        let mut seg = Segmenter::new("win-test1234", SegmenterConfig::default());
        for (secs, url) in [
            (0, None),
            (2, Some("https://maps.example/view?at=1")),
            (4, None),
            (12, Some("https://maps.example/view?at=2#zoom")),
            (20, Some("https://maps.example/view")),
            // A short look at another page, then at another window. The address is not known at once on return.
            (22, Some("https://maps.example/print")),
            (24, Some("https://maps.example/view")),
        ] {
            assert!(seg.observe(page(secs, url)).is_empty());
        }
        assert!(seg.observe(obs(26, "notes.txt")).is_empty());
        assert!(seg.observe(page(28, None)).is_empty());
        assert!(seg.observe(page(44, Some("https://maps.example/print"))).is_empty());
        let mut records = seg.observe(page(60, Some("https://maps.example/print")));
        records.extend(seg.flush());
        let at = |secs: i64| crate::record::format_local_iso(T0 + secs * 1000);
        let spans: Vec<_> = records
            .into_iter()
            .map(|r| (r.context.unwrap().url.unwrap(), r.t_start, r.t_end.unwrap()))
            .collect();
        assert_eq!(
            spans,
            [
                ("https://maps.example/view?at=1".to_owned(), at(0), at(28)),
                ("https://maps.example/print".to_owned(), at(44), at(60)),
            ]
        );
    }

    #[test]
    fn dedicated_app_segments_keep_only_window_metadata() {
        for app in [
            "claude.exe",
            "codex.exe",
            "chatgpt.exe",
            "weixin.exe",
            "wechat.exe",
        ] {
            let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
            let mut first = with_editable(
                with_lines(obs_app(0, app, "Dedicated", "合成窗口"), &["窗口正文"]),
                &[(&[0], &["输入框"])],
            );
            first.url = Some("https://synthetic.example".into());
            s.observe(first);
            let key = s.current_key().unwrap().to_string();
            let gen = s.current_generation().unwrap();
            s.apply_text(
                &key,
                0,
                gen,
                &["延迟的识字结果".to_string()],
                Default::default(),
                METHOD_OCR,
                T0 + 3_000,
            );
            s.observe(with_lines(
                obs_app(18, app, "Dedicated", "合成窗口"),
                &["后续正文"],
            ));
            let records = s.flush();
            assert_eq!(records.len(), 1, "{app}");
            assert_eq!(records[0].body, "", "{app}");
            assert_eq!(records[0].capture.method, "api", "{app}");
            let ctx = records[0].context.as_ref().unwrap();
            assert_eq!(ctx.app.as_deref(), Some(app));
            assert_eq!(ctx.window.as_deref(), Some("合成窗口"));
            assert_eq!(ctx.url, None);
            assert!(records[0].t_end.is_some());
        }
    }

    #[test]
    fn capacity_split_does_not_emit_an_intermediate_edit() {
        let config = SegmenterConfig {
            max_body: 18,
            ..SegmenterConfig::default()
        };
        let mut s = Segmenter::new("win-abc12345", config);
        let first = with_editable(
            text_obs(0, "doc.md", &["aaaaaaaaaa"]),
            &[(&[0], &["旧草稿"])],
        );
        assert!(s.observe(first).is_empty());
        let second = with_editable(
            text_obs(6, "doc.md", &["bbbbbbbbbb"]),
            &[(&[0], &["最终稿"])],
        );
        let mut split = s.observe(second);
        split.extend(s.flush());
        assert_eq!(bodies(&split), vec!["aaaaaaaaaa", "bbbbbbbbbb\n最终稿"]);
    }

    #[test]
    fn buffered_body_limit_redacts_before_splitting_as_new_lines_accumulate() {
        let config = SegmenterConfig {
            max_body: 36,
            max_buffered_body: 53,
            ..SegmenterConfig::default()
        };
        let mut s = Segmenter::new("win-abc12345", config);
        for index in 0..3 {
            let first = format!("第{index:02}行：{}", "文".repeat(20));
            let second = format!("第{index:02}行：{}", "字".repeat(20));
            let time = index * 8;
            assert!(s.observe(text_obs(time, "logs", &[&first, &second])).is_empty());
            // A repeated ordinary line consumes no additional space.
            assert!(s.observe(text_obs(time + 3, "logs", &[&first])).is_empty());
            let records = s.observe(text_obs(
                time + 4, "logs", &[BEGIN_KEY, FAKE_A, FAKE_B, END_KEY],
            ));
            let redacted = format!("{second}\n{KEY_MARKER}");
            assert_eq!(bodies(&records), vec![first.as_str(), redacted.as_str()]);
            assert!(records
                .iter()
                .all(|record| record.body.chars().count() <= config.max_body));
            assert_key_redactions(&records, 1);
            assert!(s.current.as_ref().unwrap().lines.is_empty());
        }
        assert!(s.flush().is_empty());
    }

    #[test]
    fn buffered_body_limit_counts_latest_drafts_and_rejects_old_generation() {
        let config = SegmenterConfig {
            max_body: 32,
            max_buffered_body: 45,
            ..SegmenterConfig::default()
        };
        let mut s = Segmenter::new("win-abc12345", config);
        let original = "旧草稿".repeat(8);
        let erased = "将被清空".repeat(3);
        let first = with_editable(
            obs(0, "编辑器").with_hwnd(0x55),
            &[(&[0], &[&original]), (&[1], &[&erased])],
        );
        assert!(s.observe(first).is_empty());
        let generation = s.current_generation().unwrap();
        let key = s.current_key().unwrap().to_owned();
        let replacement = "替换稿".repeat(8);
        assert!(s
            .observe(with_editable(
                obs(1, "编辑器").with_hwnd(0x55),
                &[(&[0], &[&replacement]), (&[1], &[])],
            ))
            .is_empty());
        assert_eq!(s.current_generation(), Some(generation));

        let draft = "最终稿".repeat(10);
        let line = "记".repeat(15);
        let records = s.apply_text(
            &key,
            0x55,
            generation,
            std::slice::from_ref(&line),
            BTreeMap::from([(vec![0], vec![draft.clone()])]),
            METHOD_UIA,
            T0 + 1_000,
        );
        assert_eq!(bodies(&records), vec![line.as_str(), draft.as_str()]);
        let new_generation = s.current_generation().unwrap();
        assert!(new_generation > generation);
        assert_eq!(s.current_key(), Some(key.as_str()));
        assert_eq!(s.current_hwnd(), Some(0x55));
        assert!(s.current.as_ref().unwrap().editable.is_empty());

        assert!(s
            .apply_text(
                &key,
                0x55,
                generation,
                &["迟到".repeat(30)],
                BTreeMap::new(),
                METHOD_UIA,
                T0 + 2_000,
            )
            .is_empty());
        assert_eq!(s.current_generation(), Some(new_generation));
        assert!(s
            .apply_text(
                &key,
                0x55,
                new_generation,
                &["新段正文".to_string()],
                BTreeMap::new(),
                METHOD_UIA,
                T0 + 2_000,
            )
            .is_empty());
        let next = s.flush();
        assert_eq!(bodies(&next), vec!["新段正文"]);
        assert_eq!(records[0].t_end.as_deref(), Some(next[0].t_start.as_str()));
    }

    const BEGIN_KEY: &str = "-----BEGIN RSA PRIVATE KEY-----";
    const END_KEY: &str = "-----END RSA PRIVATE KEY-----";
    const FAKE_A: &str = "FakeFixtureOnlyFirstLine12345678";
    const FAKE_B: &str = "FakeFixtureOnlyMiddleLine12345678";
    const FAKE_C: &str = "FakeFixtureOnlyLastLine98765432=";
    const KEY_MARKER: &str = "[已脱敏:私钥]";

    fn assert_key_redactions(records: &[Record], count: u64) {
        for record in records {
            for line in [FAKE_A, FAKE_B, FAKE_C, BEGIN_KEY, END_KEY] {
                assert!(!record.body.contains(line), "private material in fixture body");
            }
        }
        let markers: usize = records.iter().map(|r| r.body.matches(KEY_MARKER).count()).sum();
        assert_eq!(markers as u64, count);
        assert_eq!(records.iter().filter_map(|r| r.redactions).sum::<u64>(), count);
    }

    #[test]
    fn orphan_end_and_unclosed_begin_on_one_line_are_masked_in_the_read() {
        let mut s = Segmenter::new("win-fixture", SegmenterConfig::default());
        let delimiters = format!("{END_KEY}{BEGIN_KEY}");
        s.observe(text_obs(
            0, "fixture.txt", &["Public notes", FAKE_A, &delimiters, FAKE_B],
        ));
        let current = s.current.as_ref().unwrap();
        assert_eq!(
            current.lines.iter().map(|(line, _)| line.as_str()).collect::<Vec<_>>(),
            ["Public notes", KEY_MARKER]
        );
        assert_key_redactions(&s.flush(), 1);
    }

    #[test]
    fn complete_key_read_preserves_an_earlier_ordinary_line() {
        let mut s = Segmenter::new("win-fixture", SegmenterConfig::default());
        s.observe(text_obs(0, "fixture.txt", &["示例编号", FAKE_A, "说明完毕"]));
        s.observe(text_obs(1, "fixture.txt", &[BEGIN_KEY, FAKE_A, END_KEY]));
        let records = s.flush();
        assert_eq!(
            bodies(&records),
            [format!("示例编号\n{FAKE_A}\n说明完毕\n{KEY_MARKER}")]
        );
        assert_eq!(records[0].redactions, Some(1));
    }

    #[test]
    fn orphan_footer_preserves_public_prefix_and_suffix() {
        let mut s = Segmenter::new("win-fixture", SegmenterConfig::default());
        let line = format!("公开前缀 {END_KEY} {FAKE_A} 公开后缀");
        s.observe(text_obs(0, "fixture.txt", &[&line]));
        let records = s.flush();
        assert_eq!(bodies(&records), [format!("公开前缀 {KEY_MARKER} 公开后缀")]);
        assert_key_redactions(&records, 1);
    }

    #[test]
    fn scrolling_key_fragments_and_complete_read_leave_one_marker() {
        let mut s = Segmenter::new("win-fixture", SegmenterConfig::default());
        s.observe(text_obs(0, "fixture.txt", &[BEGIN_KEY, FAKE_A, FAKE_B]));
        s.observe(text_obs(1, "fixture.txt", &[FAKE_B, FAKE_C, END_KEY]));
        s.observe(text_obs(2, "fixture.txt", &[BEGIN_KEY, FAKE_A, FAKE_B, FAKE_C, END_KEY]));
        let records = s.flush();
        assert_eq!(bodies(&records), [KEY_MARKER]);
        assert_key_redactions(&records, 1);
    }

    #[test]
    fn redacts_unfinished_private_key_when_buffer_closes() {
        let config = SegmenterConfig {
            max_body: 25,
            max_buffered_body: 80,
            ..SegmenterConfig::default()
        };
        let mut s = Segmenter::new("win-fixture", config);
        let prefix = "文".repeat(75);
        let records = s.observe(text_obs(0, "fixture.txt", &[&prefix, BEGIN_KEY, FAKE_A]));
        assert_eq!(records.len(), 4);
        assert_eq!(records[3].body, KEY_MARKER);
        assert_key_redactions(&records, 1);
        assert!(s.flush().is_empty());
    }

    #[test]
    fn redacts_private_key_tail_in_the_next_segment() {
        let config = SegmenterConfig {
            max_body: 60,
            max_buffered_body: 100,
            ..SegmenterConfig::default()
        };
        let mut s = Segmenter::new("win-fixture", config);
        let prefix = "文".repeat(100);
        let first = s.observe(text_obs(0, "fixture.txt", &[&prefix, BEGIN_KEY, FAKE_A]));
        assert_key_redactions(&first, 1);
        s.observe(text_obs(
            1, "fixture.txt",
            &["Public notes", "ShortLine", FAKE_B, FAKE_C, END_KEY, "More public notes"],
        ));
        let next = s.flush();
        assert_eq!(
            bodies(&next),
            ["Public notes\nShortLine\n[已脱敏:私钥]\nMore public notes"]
        );
        assert_key_redactions(&next, 1);
    }

    #[test]
    fn private_key_marker_lines_deduplicate_like_ordinary_lines() {
        for keys in [
            vec![BEGIN_KEY, FAKE_A, FAKE_B, END_KEY],
            vec![BEGIN_KEY, FAKE_A, END_KEY, BEGIN_KEY, FAKE_C, END_KEY],
        ] {
            let mut s = Segmenter::new("win-fixture", SegmenterConfig::default());
            s.observe(text_obs(0, "fixture.txt", &keys));
            s.observe(text_obs(1, "fixture.txt", &keys));
            let records = s.flush();
            assert_eq!(bodies(&records), [KEY_MARKER]);
            assert_key_redactions(&records, 1);
        }
    }

    #[test]
    fn static_boundaries_mask_a_key_line_in_an_editable_draft() {
        let mut s = Segmenter::new("win-fixture", SegmenterConfig::default());
        s.observe(with_editable(
            text_obs(0, "fixture.txt", &["Public notes", BEGIN_KEY, END_KEY]),
            &[(&[0], &[FAKE_A, "New draft"])],
        ));
        let records = s.flush();
        assert_eq!(bodies(&records), ["Public notes\n[已脱敏:私钥]\nNew draft"]);
        assert_key_redactions(&records, 1);
    }

    #[test]
    fn redacts_a_private_key_across_the_default_capacity_boundary() {
        let config = SegmenterConfig::default();
        let mut s = Segmenter::new("win-abc12345", config);
        let prefix = "文".repeat(config.max_body - 30);
        let mut records = s.observe(text_obs(
            0,
            "fixture.txt",
            &[
                &prefix,
                "-----BEGIN PRIVATE KEY-----",
                "SyntheticFixtureOnly42",
            ],
        ));
        records.extend(s.observe(text_obs(
            2,
            "fixture.txt",
            &["-----END PRIVATE KEY-----", "Virtual garden schedule"],
        )));
        records.extend(s.flush());
        assert_eq!(
            bodies(&records),
            vec![
                format!("{prefix}\n[已脱敏:私钥]"),
                "Virtual garden schedule".into()
            ]
        );
        assert_eq!(records[0].sensitivity, "redacted");
        assert_eq!(records[0].redactions, Some(1));
        assert_eq!(records[1].redactions, None);
        let scrubbed = crate::redaction::redact_record(&records[0]);
        assert_eq!(scrubbed.body, records[0].body);
        assert_eq!(scrubbed.redactions, records[0].redactions);
    }

    #[test]
    fn capacity_split_keeps_a_redaction_placeholder_whole() {
        let config = SegmenterConfig {
            max_body: 16,
            ..SegmenterConfig::default()
        };
        let mut s = Segmenter::new("win-abc12345", config);
        s.observe(text_obs(0, "fixture.txt", &["说明 password=1234 结尾"]));
        let records = s.flush();
        assert_eq!(
            bodies(&records),
            vec!["说明 password=", "[已脱敏:密码] 结尾"]
        );
        assert_eq!(records[0].redactions, None);
        assert_eq!(records[1].redactions, Some(1));
    }

    #[test]
    fn capacity_split_marks_only_bodies_containing_ocr() {
        let config = SegmenterConfig {
            max_body: 18,
            ..SegmenterConfig::default()
        };
        let mut s = Segmenter::new("win-abc12345", config);
        s.observe(text_obs(0, "doc.md", &["界面正文"]));
        let key = s.current_key().unwrap().to_owned();
        let generation = s.current_generation().unwrap();
        let mut records = s.apply_text(
            &key,
            0,
            generation,
            &["aaa".to_string(), "bbbbbbbbbb".to_string()],
            Default::default(),
            METHOD_OCR,
            T0,
        );
        records.extend(s.observe(text_obs(2, "doc.md", &["仅来自界面的最终一行内容"])));
        records.extend(s.flush());
        assert_eq!(
            bodies(&records),
            vec!["界面正文\naaa", "bbbbbbbbbb", "仅来自界面的最终一行内容"]
        );
        let captures: Vec<_> = records
            .iter()
            .map(|record| (record.capture.method.as_str(), record.capture.confidence))
            .collect();
        assert_eq!(
            captures,
            vec![("ocr", Some(0.7)), ("ocr", Some(0.7)), ("ax", None)]
        );
    }

    #[test]
    fn oversized_body_splits() {
        let config = SegmenterConfig {
            max_body: 25,
            ..SegmenterConfig::default()
        };
        let mut s = Segmenter::new("win-abc12345", config);
        let mut out = s.observe(text_obs(
            0,
            "doc.md",
            &["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"],
        ));
        out.extend(s.flush());
        assert_eq!(bodies(&out), vec!["aaaaaaaaaa\nbbbbbbbbbb", "cccccccccc"]);
    }

    #[test]
    fn idle_gap_closes_segment_with_its_text() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        s.observe(text_obs(0, "a.md", &["a"]));
        let out = s.observe(text_obs(200, "a.md", &["b"]));
        assert_eq!(bodies(&out), vec!["a"]);
    }

    #[test]
    fn a_short_segment_with_text_is_kept_on_flush_but_not_when_switched_away() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        s.observe(text_obs(0, "a.md", &["写了点东西"]));
        s.observe(obs(5, "a.md"));
        // Lock, pause or idle flush: what was read is kept even though it is under 15 s.
        assert_eq!(bodies(&s.flush()), vec!["写了点东西"]);
        // The same window left for another after a long idle gap: switching drops the short one.
        s.observe(text_obs(1000, "b.md", &["短"]));
        s.observe(obs(1005, "b.md"));
        let out = s.observe(obs(1300, "c.md"));
        assert!(out.is_empty());
    }

    #[test]
    fn text_that_arrives_later_joins_only_the_window_it_was_read_from() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        s.observe(obs(0, "文档").with_hwnd(0x11));
        let key = s.current_key().unwrap().to_string();
        let gen = s.current_generation().unwrap();
        assert!(s
            .apply_text(
                &key,
                0x11,
                gen,
                &["你好".to_string()],
                Default::default(),
                METHOD_OCR,
                T0
            )
            .is_empty());
        assert!(s
            .apply_text(
                "别的窗口",
                0x11,
                gen,
                &["丢弃".to_string()],
                Default::default(),
                METHOD_OCR,
                T0
            )
            .is_empty());
        s.observe(obs(8, "文档").with_hwnd(0x11));
        let r = &s.flush()[0];
        assert_eq!(r.body, "你好");
        assert_eq!(r.capture.method, "ocr");
        assert_eq!(r.capture.confidence, Some(0.7));
    }

    #[test]
    fn same_title_different_hwnd_or_new_segment_generation_drops_stale_results() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        // Window A (hwnd=0x100) and Window B (hwnd=0x200) share the exact same app and title.
        s.observe(obs(0, "无标题").with_hwnd(0x100));
        let key_a = s.current_key().unwrap().to_string();
        let gen_a = s.current_generation().unwrap();
        s.observe(obs(20, "无标题").with_hwnd(0x100));

        // Switch to Window B with identical app + title but different hwnd.
        s.observe(obs(21, "无标题").with_hwnd(0x200));
        let key_b = s.current_key().unwrap().to_string();
        let gen_b = s.current_generation().unwrap();
        assert_ne!(key_a, key_b);
        assert_ne!(gen_a, gen_b);

        // Stale read from Window A must be rejected by Window B.
        s.apply_text(
            &key_a,
            0x100,
            gen_a,
            &["窗口A的旧内容".to_string()],
            Default::default(),
            METHOD_UIA,
            T0 + 22_000,
        );
        // Even with Window B's key, wrong hwnd or wrong generation must be rejected.
        s.apply_text(
            &key_b,
            0x100,
            gen_b,
            &["句柄不匹配".to_string()],
            Default::default(),
            METHOD_UIA,
            T0 + 22_000,
        );
        s.apply_text(
            &key_b,
            0x200,
            gen_a,
            &["代次不匹配".to_string()],
            Default::default(),
            METHOD_UIA,
            T0 + 22_000,
        );
        s.apply_text(
            &key_b,
            0x200,
            gen_b,
            &["窗口B的新内容".to_string()],
            Default::default(),
            METHOD_UIA,
            T0 + 22_000,
        );
        let mut records = s.observe(obs(40, "无标题").with_hwnd(0x200));
        records.extend(s.flush());
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].body, "");
        assert_eq!(records[1].body, "窗口B的新内容");

        // Re-opening the same hwnd + title after flush creates a fresh generation; old generation is dropped.
        s.observe(obs(60, "无标题").with_hwnd(0x200));
        let gen_b2 = s.current_generation().unwrap();
        assert_ne!(gen_b, gen_b2);
        s.apply_text(
            &key_b,
            0x200,
            gen_b,
            &["上一段的迟到结果".to_string()],
            Default::default(),
            METHOD_UIA,
            T0 + 61_000,
        );
        s.observe(obs(80, "无标题").with_hwnd(0x200));
        let second_batch = s.flush();
        assert_eq!(second_batch.len(), 1);
        assert_eq!(second_batch[0].body, "");
    }

    #[test]
    fn mixed_uia_and_ocr_segment_is_marked_ocr() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        s.observe(text_obs(0, "文档", &["文档"]));
        let key = s.current_key().unwrap().to_string();
        let gen = s.current_generation().unwrap();
        s.apply_text(
            &key,
            0,
            gen,
            &["识别出的文档内容".to_string()],
            Default::default(),
            METHOD_OCR,
            T0,
        );
        let r = &s.flush()[0];
        assert_eq!(r.body, "文档\n识别出的文档内容");
        assert_eq!(r.capture.method, "ocr");
        assert_eq!(r.capture.confidence, Some(0.7));
    }

    #[test]
    fn a_window_read_later_by_uia_alone_is_marked_ax() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        s.observe(obs(0, "文档"));
        let key = s.current_key().unwrap().to_string();
        let gen = s.current_generation().unwrap();
        let mut field = BTreeMap::new();
        field.insert(vec![0, 2], vec!["只在输入框里".to_string()]);
        s.apply_text(&key, 0, gen, &["正文".to_string()], field, METHOD_UIA, T0);
        s.observe(obs(20, "文档"));
        let r = &s.flush()[0];
        assert_eq!(r.body, "正文\n只在输入框里");
        assert_eq!(r.capture.method, "ax");
        assert_eq!(r.capture.confidence, None);
    }

    #[test]
    fn apply_text_clears_erased_editable_draft_and_separates_scrolled_regions() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        s.observe(obs(0, "编辑器").with_hwnd(0x55));
        let key = s.current_key().unwrap().to_string();
        let gen = s.current_generation().unwrap();

        let mut first = BTreeMap::new();
        first.insert(vec![0, 1], vec!["临时草稿".to_string()]);
        first.insert(vec![0, 1, -1, 500], vec!["滚动位置正文".to_string()]);
        s.apply_text(&key, 0x55, gen, &[], first, METHOD_UIA, T0 + 1_000);

        // User clears the top editable region: empty Vec removes only that entry, keeping scrolled text.
        let mut cleared = BTreeMap::new();
        cleared.insert(vec![0, 1], Vec::new());
        s.apply_text(&key, 0x55, gen, &[], cleared, METHOD_UIA, T0 + 5_000);
        s.observe(obs(20, "编辑器").with_hwnd(0x55));

        let records = s.flush();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].body, "滚动位置正文");
    }

    #[test]
    fn brief_detour_returns_to_the_same_screen_record_with_all_its_text() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        let events = [
            text_obs(0, "长文档", &["第一段正文"]),
            obs(40, "长文档"),
            text_obs(41, "瞄一眼", &["插段文字"]),
            obs(48, "瞄一眼"),
            text_obs(49, "长文档", &["第二段正文"]),
            obs(90, "长文档"),
            text_obs(91, "下一个窗口", &["新的正文"]),
            obs(110, "下一个窗口"),
        ];
        let mut results: Vec<Record> = events.into_iter().flat_map(|e| s.observe(e)).collect();
        results.extend(s.flush());
        assert_eq!(results[0].body, "第一段正文\n第二段正文");
        assert_eq!(results[1].body, "新的正文");
    }
}
