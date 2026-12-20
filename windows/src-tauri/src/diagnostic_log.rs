//! The app's own part of the local logs (`logs/collector.log`), and the lines the diagnostics copy from them.
//! The backend writes `hub.log` and `distill.log` itself (`hub/src/log-retention.ts`) and rotates all of them.

use chrono::{DateTime, FixedOffset};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

const LOGS: [&str; 3] = ["hub.log", "distill.log", "collector.log"];
const TAIL_BYTES: u64 = 128 * 1024;
static LABEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\A[A-Za-z][A-Za-z0-9_.:-]{0,63}\z").unwrap());
static TIMESTAMP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})\z").unwrap());
static PRIVATE_FIELD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("(?i)token|secret|key|password|authorization|credential|body|title|path|query|project|search").unwrap());

fn label(value: &str) -> Option<&str> {
    (LABEL.is_match(value) && crate::redaction::redact_string(value).1 == 0).then_some(value)
}

fn event(raw: &[u8]) -> Option<(Option<DateTime<FixedOffset>>, Map<String, Value>, Option<String>)> {
    let mut fields = serde_json::from_slice::<Map<String, Value>>(raw).ok()?;
    let timestamp = fields.remove("at").and_then(|value| {
        let text = value.as_str()?;
        if !TIMESTAMP.is_match(text) {
            return None;
        }
        Some((DateTime::parse_from_rfc3339(text).ok()?, text.to_owned()))
    });
    let field = |aliases: &[&str]| aliases.iter().find_map(|key| fields.get(*key)?.as_str().and_then(label));
    let mut safe = Map::new();
    safe.insert("code".into(), field(&["code", "category"])?.into());
    if let Some(component) = field(&["component", "location", "step"]) {
        safe.insert("component".into(), component.into());
    }
    if let Some(name) = field(&["name"]) {
        safe.insert("name".into(), name.into());
    }
    for (key, value) in fields {
        if (value.is_number() || value.is_boolean())
            && !matches!(key.as_str(), "component" | "location" | "step" | "code" | "category" | "name" | "times")
            && !PRIVATE_FIELD.is_match(&key)
            && label(&key).is_some()
        {
            safe.insert(key, value);
        }
    }
    let (at, text) = timestamp.map_or((None, None), |(at, text)| (Some(at), Some(text)));
    Some((at, safe, text))
}

fn tail(file: &Path) -> Option<(Vec<u8>, bool)> {
    let meta = fs::symlink_metadata(file).ok()?;
    if !meta.is_file() || crate::config::is_redirected(&meta) {
        return None;
    }
    let mut file = File::open(file).ok()?;
    let offset = file.seek(SeekFrom::End(0)).ok()?.saturating_sub(TAIL_BYTES + 1);
    let truncated = offset != 0 || meta.len() > TAIL_BYTES;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut data = Vec::new();
    file.take(TAIL_BYTES + 1).read_to_end(&mut data).ok()?;
    Some((data, truncated))
}

/// What the app itself writes down, with the same names as `DiagnosticLog.Event` on the Mac. Fixed fields only.
pub(crate) enum Event {
    Started { at_login: bool },
    /// Where in the program, such as `uploader.rs:120`. The message may hold records, so it is left out.
    Panicked { place: Option<String> },
    SetupFinished { failure: Option<&'static str> },
    /// `devices` or `relay`: a settings page that could not be read, with a fixed reason.
    SettingsReadFailed { section: &'static str, reason: &'static str },
    AudioWorkerLaunchFailed,
    AudioWorkerExit { status: Option<i32> },
    StatusWriteFailed,
    OutboxDropped { total: u64 },
    OutboxDegraded,
}

impl Event {
    fn fields(&self) -> (&'static str, &'static str, Value) {
        match self {
            Self::Started { at_login } => ("collector", "started", json!({
                "version": env!("CARGO_PKG_VERSION"), "launched_by": if *at_login { "login" } else { "user" },
            })),
            Self::Panicked { place } => ("collector", "uncaught_exception", json!({ "name": place.as_deref().unwrap_or("panic") })),
            Self::SetupFinished { failure } => ("setup", "setup_finished", match failure {
                Some(reason) => json!({ "ok": false, "name": reason }),
                None => json!({ "ok": true }),
            }),
            Self::SettingsReadFailed { section, reason } => {
                ("viewer", if *section == "devices" { "devices_read_failed" } else { "relay_read_failed" }, json!({ "name": reason }))
            }
            Self::AudioWorkerLaunchFailed => ("audio-worker", "audio_worker_launch_failed", json!({})),
            Self::AudioWorkerExit { status } => ("audio-worker", "audio_worker_exit", json!({ "status": status })),
            Self::StatusWriteFailed => ("collector", "status_write_failed", json!({})),
            Self::OutboxDropped { total } => ("collector", "outbox_dropped", json!({ "dropped": total })),
            Self::OutboxDegraded => ("collector", "outbox_degraded", json!({})),
        }
    }

    /// Trouble that can come back every few seconds is written at most every ten minutes, with how often it happened.
    fn repeats(&self) -> bool {
        !matches!(self, Self::Started { .. } | Self::Panicked { .. } | Self::SetupFinished { .. })
    }
}

#[derive(Default)]
struct Rate(HashMap<&'static str, (u64, Option<Instant>)>);

impl Rate {
    fn count(&mut self, code: &'static str, now: Instant) -> Option<u64> {
        let (count, last) = self.0.entry(code).or_default();
        *count += 1;
        if last.is_some_and(|last| now.duration_since(last) < Duration::from_secs(600)) {
            return None;
        }
        *last = Some(now);
        Some(*count)
    }
}

pub(crate) fn record(dir: &Path, event: Event) {
    static RATE: LazyLock<Mutex<Rate>> = LazyLock::new(Mutex::default);
    let (component, code, mut line) = event.fields();
    if event.repeats() {
        let Some(count) = RATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).count(code, Instant::now()) else { return };
        line["count"] = count.into();
    }
    line["at"] = crate::record::format_local_iso(chrono::Utc::now().timestamp_millis()).into();
    line["component"] = component.into();
    line["code"] = code.into();
    append(dir, &line);
}

/// Leaves a line behind before a panic ends the app or one of its tasks.
pub(crate) fn watch_panics(dir: &Path) {
    let (dir, usual) = (dir.to_owned(), std::panic::take_hook());
    std::panic::set_hook(Box::new(move |info| {
        let place = info.location().and_then(|at| {
            Some(format!("{}:{}", at.file().rsplit(['/', '\\']).next()?, at.line()))
        });
        record(&dir, Event::Panicked { place });
        usual(info);
    }));
}

fn append(dir: &Path, line: &Value) {
    let logs = dir.join("logs");
    if fs::create_dir(&logs).is_err() && !fs::symlink_metadata(&logs).is_ok_and(|meta| meta.is_dir() && !crate::config::is_redirected(&meta)) {
        return;
    }
    let path = logs.join("collector.log");
    if fs::symlink_metadata(&path).is_ok_and(|meta| !meta.is_file() || crate::config::is_redirected(&meta)) {
        return;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT.0);
    }
    let Ok(mut file) = options.open(path) else { return };
    // The backend rotates this file. Without a backend it must not grow for ever.
    if file.metadata().is_ok_and(|meta| meta.is_file() && !crate::config::is_redirected(&meta) && meta.len() < 5 * 1024 * 1024) {
        let _ = file.write_all(format!("{line}\n").as_bytes());
    }
}

/// Only these three structured logs are read. Group after dropping private fields so changes in
/// messages or credentials cannot create new groups or show up in copied diagnostics.
pub(crate) fn recent_events(dir: &Path) -> Vec<Value> {
    let logs = dir.join("logs");
    if !fs::symlink_metadata(&logs).is_ok_and(|meta| meta.is_dir() && !crate::config::is_redirected(&meta)) {
        return Vec::new();
    }
    let mut groups = HashMap::new();
    let mut order = 0;
    for name in LOGS {
        let Some((data, truncated)) = tail(&logs.join(name)) else { continue };
        let lines = if truncated { data.iter().position(|byte| *byte == b'\n').map_or(&[][..], |index| &data[index + 1..]) } else { &data };
        let mut lines: Vec<_> = lines.rsplit(|byte| *byte == b'\n').take(2000).collect();
        lines.reverse();
        for raw in lines {
            let Some((at, safe, stamp)) = event(raw) else { continue };
            order += 1;
            let key = Value::Object(safe.clone()).to_string();
            let group = groups.entry(key).or_insert_with(|| (at, order, 0usize, stamp.clone(), safe));
            group.2 += 1;
            if at >= group.0 {
                (group.0, group.1, group.3) = (at, order, stamp);
            }
        }
    }
    let mut groups: Vec<_> = groups.into_values().collect();
    groups.sort_unstable_by_key(|group| (group.0, group.1));
    let skip = groups.len().saturating_sub(30);
    groups
        .into_iter()
        .skip(skip)
        .map(|(_, _, times, stamp, mut safe)| {
            if let Some(stamp) = stamp {
                safe.insert("at".into(), stamp.into());
            }
            if times > 1 {
                safe.insert("times".into(), times.into());
            }
            Value::Object(safe)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_trouble_is_written_once_in_ten_minutes_and_shows_up_in_the_preview() {
        let (mut rate, now) = (Rate::default(), Instant::now());
        assert_eq!(rate.count("outbox_degraded", now), Some(1));
        assert_eq!(rate.count("outbox_degraded", now + Duration::from_secs(599)), None);
        assert_eq!(rate.count("outbox_dropped", now), Some(1));
        assert_eq!(rate.count("outbox_degraded", now + Duration::from_secs(600)), Some(3));

        let dir = tempfile::tempdir().unwrap();
        record(dir.path(), Event::Started { at_login: true });
        record(dir.path(), Event::AudioWorkerExit { status: Some(3) });
        record(dir.path(), Event::Panicked { place: Some("uploader.rs:120".into()) });
        let events = recent_events(dir.path());
        assert_eq!((&events[2]["code"], &events[2]["name"]), (&json!("uncaught_exception"), &json!("uploader.rs:120")));
        assert_eq!((&events[0]["code"], &events[0]["component"]), (&json!("started"), &json!("collector")));
        assert_eq!((&events[1]["code"], &events[1]["status"]), (&json!("audio_worker_exit"), &json!(3)));
        // The version and who started the app are text, so the copied diagnostics leave them to their own lines.
        assert!(events[0].get("version").is_none() && events[0].get("launched_by").is_none());
    }

    #[test]
    fn offline_log_preview_matches_shared_privacy_and_grouping_cases() {
        let fixture: Value = serde_json::from_str(include_str!("../../../schema/fixtures/diagnostic-log-preview.json")).unwrap();
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("logs")).unwrap();
        for (name, lines) in fixture["logs"].as_object().unwrap() {
            let data = lines.as_array().unwrap().iter().map(|line| line.as_str().unwrap()).collect::<Vec<_>>().join("\n");
            fs::write(dir.path().join("logs").join(name), data).unwrap();
        }
        assert_eq!(Value::Array(recent_events(dir.path())), fixture["events"]);
    }

    #[test]
    fn selects_latest_thirty_groups_and_reads_only_the_log_tail() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("logs")).unwrap();
        let path = dir.path().join("logs/hub.log");
        let mut data = "{\"code\":\"old_event\"}\n".to_owned() + &" ".repeat(TAIL_BYTES as usize) + "\n";
        for count in 0..32 {
            data.push_str(&format!("{{\"code\":\"timeout\",\"count\":{count}}}\n"));
        }
        data.push_str("{\"code\":\"timeout\",\"count\":31}\n");
        fs::write(path, data).unwrap();
        let events = recent_events(dir.path());
        assert_eq!(events.len(), 30);
        assert_eq!(events[0]["count"], 2);
        assert_eq!(events[29]["times"], 2);
    }
}
