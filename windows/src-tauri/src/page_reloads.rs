//! Kept for the lifetime of the collector, including when the main webview is closed.
//! Nothing here goes into the operation log or a report sent to another machine.
use crate::record::format_local_iso;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Mutex;
use tauri::{State, WebviewWindow};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub(crate) enum Reason {
    #[serde(rename = "clear.own_edit")]
    OwnEdit,
    #[serde(rename = "clear.sync_removed")]
    SyncRemoved,
    #[serde(rename = "clear.sync_reset")]
    SyncReset,
    #[serde(rename = "clear.backend")]
    Backend,
    #[serde(rename = "refresh.sync")]
    Sync,
    #[serde(rename = "refresh.content")]
    Content,
    #[serde(rename = "timeline.load")]
    Load,
    #[serde(rename = "timeline.changed")]
    Changed,
    #[serde(rename = "position.restore")]
    Restore,
}

#[derive(Default, Serialize)]
struct Entry {
    total: u64,
    peak: u64,
    last: String,
    #[serde(skip)]
    minute: i64,
    #[serde(skip)]
    in_minute: u64,
}

#[derive(Serialize)]
pub(crate) struct PageReloads {
    since: String,
    entries: Mutex<BTreeMap<Reason, Entry>>,
}

impl PageReloads {
    pub(crate) fn new() -> Self {
        Self {
            since: format_local_iso(Utc::now().timestamp_millis()),
            entries: Mutex::default(),
        }
    }

    fn note(&self, reason: Reason, millis: i64) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = entries.entry(reason).or_default();
        let minute = millis.div_euclid(60_000);
        if minute != entry.minute {
            entry.minute = minute;
            entry.in_minute = 0;
        }
        entry.in_minute += 1;
        entry.total += 1;
        entry.peak = entry.peak.max(entry.in_minute);
        entry.last = format_local_iso(millis);
    }
}

#[tauri::command]
pub(crate) fn note_page_reload(window: WebviewWindow, stats: State<'_, PageReloads>, reason: Reason) {
    if window.label() == crate::window::WINDOW_LABEL {
        stats.note(reason, Utc::now().timestamp_millis());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn reloads_count_calendar_minutes_without_accepting_or_storing_content() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../schema/fixtures/page-reloads.json")).unwrap();
        let start = chrono::DateTime::parse_from_rfc3339(fixture["since"].as_str().unwrap()).unwrap();
        let stats = PageReloads::new();
        assert!(serde_json::from_str::<Reason>(r#""fictional document title""#).is_err());
        assert!(stats.entries.lock().unwrap().is_empty());
        for sample in fixture["samples"].as_array().unwrap() {
            let reason = serde_json::from_value(sample["reason"].clone()).unwrap();
            let times = sample["seconds"].as_array().unwrap();
            for time in times {
                stats.note(reason, start.timestamp_millis() + time.as_i64().unwrap() * 1000);
            }
            let output = serde_json::to_value(&stats).unwrap();
            let entry = &output["entries"][sample["reason"].as_str().unwrap()];
            assert_eq!(entry["total"], times.len());
            assert_eq!(entry["peak"], sample["peak"]);
            assert_eq!(entry.as_object().unwrap().len(), 3);
            assert_eq!(
                entry["last"],
                format_local_iso(start.timestamp_millis() + times.last().unwrap().as_i64().unwrap() * 1000)
            );
        }
    }
}
