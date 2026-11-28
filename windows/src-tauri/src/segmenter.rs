use crate::record::{Capture, Record, RecordContext};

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
}

impl Observation {
    pub fn key(&self) -> String {
        format!(
            "{}\x1F{}\x1F{}",
            self.app,
            self.window,
            self.url.as_deref().unwrap_or("")
        )
    }
}

/// Segmentation parameters matching collector/Sources/CollectorCore/Segmenter.swift.
#[derive(Debug, Clone, Copy)]
pub struct SegmenterConfig {
    pub idle_limit_ms: i64,
    pub max_span_ms: i64,
    pub min_span_ms: i64,
}

impl Default for SegmenterConfig {
    fn default() -> Self {
        Self {
            idle_limit_ms: 120_000,
            max_span_ms: 3_600_000,
            min_span_ms: 15_000,
        }
    }
}

#[derive(Debug, Clone)]
struct Current {
    key: String,
    start_ms: i64,
    last_ms: i64,
    app: String,
    app_name: String,
    window: String,
    url: Option<String>,
}

/// Merges continuous foreground window observations into `windows.screen` span records.
///
/// Mirrors `collector/Sources/CollectorCore/Segmenter.swift`:
/// - Closes a segment when switching app/window/URL, idle > `idle_limit_ms` (120s),
///   or duration reaches `max_span_ms` (3600s).
/// - Holds the previous segment on window switch; if the detour lasts < `min_span_ms` (15s)
///   and focus returns to the original window, resumes the held segment without splitting.
/// - Detours shorter than `min_span_ms` are dropped.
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

    pub fn observe(&mut self, o: Observation) -> Vec<Record> {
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
            if detour >= self.config.min_span_ms || o.time_ms - h.last_ms > self.config.idle_limit_ms
            {
                if let Some(held) = self.held.take() {
                    if let Some(rec) = self.emit(held) {
                        out.push(rec);
                    }
                }
            }
        }

        if let Some(c) = &self.current {
            let stale = o.time_ms - c.last_ms > self.config.idle_limit_ms;
            if c.key != o_key && !stale {
                let c = self.current.take().unwrap();
                if self.held.as_ref().is_some_and(|h| h.key == o_key) {
                    self.current = self.held.take();
                } else if c.last_ms - c.start_ms >= self.config.min_span_ms {
                    self.held = Some(c);
                }
                // Detour < min_span_ms is dropped; any existing `held` keeps waiting.
            } else if stale || o.time_ms - c.start_ms >= self.config.max_span_ms {
                out.extend(self.close());
            }
        }

        if self.current.is_none() {
            self.current = Some(Current {
                key: o_key,
                start_ms: o.time_ms,
                last_ms: o.time_ms,
                app: o.app,
                app_name: o.app_name,
                window: o.window,
                url: o.url,
            });
        }

        if let Some(c) = &mut self.current {
            c.last_ms = o.time_ms;
        }

        out
    }

    /// Flush held and current segments (called on idle, lock, pause, blocked window, or exit).
    pub fn flush(&mut self) -> Vec<Record> {
        let mut out = Vec::new();
        if let Some(h) = self.held.take() {
            if let Some(rec) = self.emit(h) {
                out.push(rec);
            }
        }
        out.extend(self.close());
        out
    }

    fn close(&mut self) -> Vec<Record> {
        match self.current.take() {
            Some(c) => self.emit(c).into_iter().collect(),
            None => Vec::new(),
        }
    }

    fn emit(&self, c: Current) -> Option<Record> {
        let duration = c.last_ms - c.start_ms;
        // Skeleton records have empty body, so segments shorter than min_span_ms are dropped.
        if duration < self.config.min_span_ms {
            return None;
        }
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
            window: if c.window.is_empty() {
                None
            } else {
                Some(c.window)
            },
            url: c.url,
            repo: None,
            cwd: None,
            chat: None,
            place: None,
            extra: None,
        };
        Some(Record::new(
            self.device.clone(),
            "windows.screen".to_string(),
            "span".to_string(),
            c.start_ms,
            Some(c.last_ms),
            Some(context),
            title,
            String::new(),
            Capture {
                method: "api".to_string(),
                confidence: None,
            },
        ))
    }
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
        Observation {
            time_ms: T0 + dt_secs * 1000,
            app: app.to_string(),
            app_name: app_name.to_string(),
            window: window.to_string(),
            url: None,
        }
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
        assert_eq!(r.context.as_ref().unwrap().app.as_deref(), Some("notepad.exe"));
        assert_eq!(r.context.as_ref().unwrap().window.as_deref(), Some("doc.md"));
        assert_eq!(r.t_start, format_local_iso(T0));
        assert_eq!(r.t_end.as_deref(), Some(format_local_iso(T0 + 16_000).as_str()));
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
        assert_eq!(out[0].context.as_ref().unwrap().window.as_deref(), Some("a.md"));
    }

    #[test]
    fn short_segment_dropped_and_min_span_kept() {
        let mut s = Segmenter::new("win-abc12345", SegmenterConfig::default());
        assert!(s.observe(obs(0, "a")).is_empty());
        assert!(s.observe(obs(2, "x")).is_empty());
        assert!(s.observe(obs(18, "x")).is_empty());
        let out = s.flush();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].context.as_ref().unwrap().window.as_deref(), Some("x"));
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
        assert_eq!(flushed[0].context.as_ref().unwrap().window.as_deref(), Some("原窗口"));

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
}
