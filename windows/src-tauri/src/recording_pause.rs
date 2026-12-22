use crate::{capture_state::Observation, operation_trace::Journal};
use chrono::{DateTime, Local, NaiveTime, TimeDelta, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::watch;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PauseAction {
    Hour,
    Tomorrow,
    Resume,
    RetrySave,
    #[serde(skip)]
    CommandHour,
    #[serde(skip)]
    CommandTomorrow,
    #[serde(skip)]
    CommandResume,
    #[serde(skip)]
    Expire,
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
pub(crate) struct Pause {
    pub(crate) until: DateTime<Utc>,
    pub(crate) by_command: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum PauseResult {
    Changed,
    SaveFailed,
    Unchanged,
    Refused,
    /// The first-run choices come before anything is recorded.
    NotReady,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct PauseState {
    pub(crate) current: Option<Pause>,
    pub(crate) save_failed: bool,
}

const PAUSE_FILE: &str = "recording-pause.json";
const HISTORY_FILE: &str = "recording-pause-history.json";
const MAX_SAFE_TIMESTAMP: i64 = 9_007_199_254_740_991;
// Keep the value comfortably below Windows' limit for a single environment variable.
const MAX_PAUSE_ENV_BYTES: usize = 16_000;

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
struct ActivePause {
    start: i64,
    pause: Pause,
}

#[derive(Debug, Default, Deserialize, Serialize)]
struct PauseHistory {
    completed: Vec<[i64; 2]>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    active: Option<ActivePause>,
}

impl PauseHistory {
    fn current(&self) -> Option<Pause> {
        self.active.map(|active| active.pause)
    }

    fn finish(&mut self, now: DateTime<Utc>) {
        if let Some(active) = self.active.take() {
            self.completed
                .push([active.start, active.pause.until.min(now).timestamp_millis()]);
            normalize(&mut self.completed);
        }
    }

    fn set(&mut self, next: Option<Pause>, now: DateTime<Utc>) {
        match (self.active, next) {
            (Some(active), Some(pause)) if active.pause.until > now => {
                self.active = Some(ActivePause {
                    start: active.start.min(now.timestamp_millis()),
                    pause,
                });
            }
            (_, next) => {
                self.finish(now);
                self.active = next.map(|pause| ActivePause {
                    start: now.timestamp_millis(),
                    pause,
                });
            }
        }
    }

    fn intervals(&self) -> Vec<[i64; 2]> {
        let mut intervals = self.completed.clone();
        if let Some(active) = self.active {
            intervals.push([active.start, active.pause.until.timestamp_millis()]);
            normalize(&mut intervals);
        }
        intervals
    }
}

fn normalize(intervals: &mut Vec<[i64; 2]>) {
    intervals.sort_unstable();
    let mut count = 0;
    for index in 0..intervals.len() {
        let [start, end] = intervals[index];
        if start >= end {
            continue;
        }
        if count > 0 && start < intervals[count - 1][1] {
            intervals[count - 1][1] = intervals[count - 1][1].max(end);
        } else {
            intervals[count] = [start, end];
            count += 1;
        }
    }
    intervals.truncate(count);
}

fn read_saved<T: serde::de::DeserializeOwned>(path: &Path) -> std::io::Result<Option<T>> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(std::io::Error::other),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn legacy_history(data: &Path, now: DateTime<Utc>) -> std::io::Result<PauseHistory> {
    let active = read_saved::<Option<Pause>>(&data.join(PAUSE_FILE))?
        .flatten()
        .filter(|pause| pause.until > now)
        .map(|pause| ActivePause {
            start: now.timestamp_millis(),
            pause,
        });
    Ok(PauseHistory {
        active,
        ..PauseHistory::default()
    })
}

fn read_history(data: &Path, now: DateTime<Utc>) -> std::io::Result<(PauseHistory, bool)> {
    let Some(mut history) = read_saved::<PauseHistory>(&data.join(HISTORY_FILE))? else {
        let history = legacy_history(data, now)?;
        let migrated = history.active.is_some();
        return Ok((history, migrated));
    };
    if history.completed.iter().any(|[start, end]| {
        start >= end || *start < -MAX_SAFE_TIMESTAMP || *end > MAX_SAFE_TIMESTAMP
    }) || history
        .completed
        .windows(2)
        .any(|pair| pair[0][1] > pair[1][0])
        || history.active.is_some_and(|active| {
            active.start < -MAX_SAFE_TIMESTAMP
                || active.start > active.pause.until.timestamp_millis()
        })
    {
        return Err(std::io::Error::other("invalid recording pause history"));
    }
    if history.current().is_some_and(|pause| pause.until <= now) {
        history.finish(now);
    }
    Ok((history, false))
}

#[derive(Default)]
struct PauseBook {
    history: PauseHistory,
    save_failed: bool,
    history_blocked: bool,
}

impl PauseBook {
    fn save(&mut self, data: &Path, now: DateTime<Utc>) -> std::io::Result<()> {
        if self.history_blocked {
            // Preserve repaired on-disk intervals as well as changes made during the failure.
            let (history, _) = read_history(data, now)?;
            self.history.completed.extend(history.intervals());
            normalize(&mut self.history.completed);
            self.history_blocked = false;
        }
        let history = serde_json::to_vec(&self.history).expect("pause history is serializable");
        crate::config::atomic_write(&data.join(HISTORY_FILE), &history)?;
        // Keep the original file readable by older builds. Launches that understand the
        // history use it first, even if interrupted before this compatibility write.
        let current = serde_json::to_vec(&self.history.current()).expect("pause is serializable");
        crate::config::atomic_write(&data.join(PAUSE_FILE), &current)
    }
}

#[derive(Default)]
pub(crate) struct RecordingPause {
    deadline: watch::Sender<PauseBook>,
    data: Option<PathBuf>,
}

impl RecordingPause {
    pub(crate) fn load(data: &Path, now: DateTime<Utc>) -> Self {
        let book = match read_history(data, now) {
            Ok((history, migrated)) => {
                let mut book = PauseBook {
                    history,
                    ..PauseBook::default()
                };
                book.save_failed = migrated && book.save(data, now).is_err();
                book
            }
            Err(_) => PauseBook {
                history: legacy_history(data, now).unwrap_or_default(),
                history_blocked: true,
                ..PauseBook::default()
            },
        };
        Self {
            deadline: watch::channel(book).0,
            data: Some(data.to_path_buf()),
        }
    }

    pub(crate) fn current(&self) -> Option<Pause> {
        self.state().current
    }

    pub(crate) fn state(&self) -> PauseState {
        let book = self.deadline.borrow();
        PauseState {
            current: book.history.current(),
            save_failed: book.save_failed,
        }
    }

    pub(crate) fn plugin_environment(&self) -> Option<String> {
        let book = self.deadline.borrow();
        if book.history_blocked {
            return None;
        }
        let intervals: Vec<i64> = book.history.intervals().into_iter().flatten().collect();
        let json = serde_json::to_string(&intervals).expect("pause timestamps are serializable");
        (json.len() <= MAX_PAUSE_ENV_BYTES).then_some(json)
    }

    pub(crate) fn deadline(&self) -> Option<DateTime<Utc>> {
        self.current().map(|pause| pause.until)
    }

    pub(crate) fn observe(&self, record: impl FnOnce(bool)) {
        // Serialize baselines with transitions reported from apply().
        let deadline = self.deadline.borrow();
        record(deadline.history.current().is_some());
    }

    pub(crate) async fn run_timer(&self, mut shutdown: watch::Receiver<bool>, expire: impl Fn()) {
        let mut deadlines = self.deadline.subscribe();
        while !*shutdown.borrow() {
            let deadline = deadlines
                .borrow_and_update()
                .history
                .current()
                .map(|pause| pause.until);
            let wait = async {
                if let Some(until) = deadline {
                    // Recheck wall time after sleep or a clock change.
                    let remaining = (until - Utc::now()).to_std().unwrap_or_default();
                    tokio::time::sleep(remaining.min(Duration::from_secs(60))).await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! {
                _ = shutdown.changed() => break,
                _ = deadlines.changed() => {},
                _ = wait => expire(),
            }
        }
    }

    pub(crate) fn apply_to_collector(
        &self,
        action: PauseAction,
        now: DateTime<Utc>,
        flag: &AtomicBool,
        journal: &Journal,
        on_applied: impl FnOnce(bool),
    ) -> PauseResult {
        self.apply(action, now, |paused| {
            let changed = flag.swap(paused, Ordering::SeqCst) != paused;
            on_applied(paused);
            if changed {
                journal.observe_current_capture(Observation::Pause(paused));
            }
        })
    }

    fn apply(
        &self,
        action: PauseAction,
        now: DateTime<Utc>,
        set_capture_paused: impl FnOnce(bool),
    ) -> PauseResult {
        // Serialize capture transitions, persistence and retries.
        let mut result = PauseResult::Unchanged;
        self.deadline.send_if_modified(|saved| {
            let current = saved.history.current();
            let active = current.filter(|pause| pause.until > now);
            let hour = now + TimeDelta::hours(1);
            let tomorrow = || tomorrow(now.with_timezone(&Local)).unwrap_or(hour);
            let manual = |until| {
                Some(Pause {
                    until,
                    by_command: false,
                })
            };
            let extend = |until| {
                Some(Pause {
                    until: active.map_or(until, |pause| pause.until.max(until)),
                    by_command: active.is_none_or(|pause| pause.by_command),
                })
            };
            let next = match action {
                PauseAction::Hour => manual(hour),
                PauseAction::Tomorrow => manual(tomorrow()),
                PauseAction::Resume => None,
                PauseAction::RetrySave if saved.save_failed => active,
                PauseAction::RetrySave => return false,
                PauseAction::CommandHour => extend(hour),
                PauseAction::CommandTomorrow => extend(tomorrow()),
                PauseAction::CommandResume if active.is_some_and(|pause| !pause.by_command) => {
                    result = PauseResult::Refused;
                    return false;
                }
                PauseAction::CommandResume => None,
                PauseAction::Expire if active.is_none() && current.is_some() => None,
                PauseAction::Expire => return false,
            };
            if current == next && !saved.save_failed {
                return false;
            }
            if current != next {
                saved.history.set(next, now);
                set_capture_paused(next.is_some());
            }
            let save_failed = self
                .data
                .as_ref()
                .is_some_and(|data| saved.save(data, now).is_err());
            let changed = current != next || saved.save_failed != save_failed;
            saved.save_failed = save_failed;
            result = if save_failed {
                PauseResult::SaveFailed
            } else {
                PauseResult::Changed
            };
            changed
        });
        result
    }
}

fn tomorrow<Tz: TimeZone>(now: DateTime<Tz>) -> Option<DateTime<Utc>> {
    let midnight = now.date_naive().succ_opt()?.and_time(NaiveTime::MIN);
    let zone = now.timezone();
    // Some timezones advance their clocks at midnight. Use the first valid
    // minute of the new day (or the next midnight if that day was skipped).
    (0..=24 * 60).find_map(|minutes| {
        zone.from_local_datetime(&(midnight + TimeDelta::minutes(minutes)))
            .earliest()
            .map(|time| time.to_utc())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;
    use std::cell::Cell;

    #[tokio::test]
    async fn background_timer_resumes_capture_and_publishes_the_cleared_deadline() {
        use crate::operation_trace::test_support::{events, local_files};
        use serde_json::json;

        let dir = tempfile::tempdir().unwrap();
        local_files(dir.path());
        let journal = Journal::new(dir.path().into());
        let pause = RecordingPause::load(dir.path(), Utc::now());
        let (stop, shutdown) = watch::channel(false);
        let mut changed = pause.deadline.subscribe();
        let paused = AtomicBool::new(false);
        let timer = pause.run_timer(shutdown, || {
            pause.apply_to_collector(PauseAction::Expire, Utc::now(), &paused, &journal, |_| {});
        });
        let commands = async {
            let past = Utc::now() - TimeDelta::hours(2);
            pause.apply_to_collector(PauseAction::Hour, past, &paused, &journal, |_| {});
            pause.apply_to_collector(
                PauseAction::Hour,
                past + TimeDelta::minutes(5),
                &paused,
                &journal,
                |_| {},
            );
            assert!(paused.load(Ordering::SeqCst));
            changed.borrow_and_update();
            changed.changed().await.unwrap();
            assert_eq!(pause.deadline(), None);
            assert!(!paused.load(Ordering::SeqCst));
            stop.send(true).unwrap();
        };
        tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(timer, commands)
        })
        .await
        .expect("an expired pause is cleared without an open app window");
        assert_eq!(
            std::fs::read(dir.path().join("recording-pause.json")).unwrap(),
            b"null"
        );
        let recorded = events(&journal, dir.path());
        let recorded = recorded.as_array().unwrap();
        assert_eq!(recorded.len(), 2);
        assert_eq!(
            recorded[0]["attrs"],
            json!({"control":"pause","target":"collector","value":"paused"})
        );
        assert_eq!(
            recorded[1]["attrs"],
            json!({"control":"pause","target":"collector","value":"resumed"})
        );
        assert!(
            recorded[0]["at_ms"].as_i64().unwrap()
                > (Utc::now() - TimeDelta::hours(1)).timestamp_millis()
        );
    }

    #[test]
    fn an_agent_can_only_end_its_own_pause_and_cannot_shorten_any_pause() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        let earlier = now - TimeDelta::minutes(5);
        let later = now + TimeDelta::minutes(5);
        let pause = RecordingPause::load(dir.path(), now);
        pause.apply(PauseAction::Hour, now, |_| {});
        assert_eq!(
            pause.apply(PauseAction::CommandHour, earlier, |_| {}),
            PauseResult::Unchanged
        );
        assert_eq!(
            pause.apply(PauseAction::CommandHour, later, |_| {}),
            PauseResult::Changed
        );
        let pause = RecordingPause::load(dir.path(), later);
        assert_eq!(pause.deadline(), Some(later + TimeDelta::hours(1)));
        assert_eq!(
            pause.apply(PauseAction::CommandResume, later, |_| panic!("resumed")),
            PauseResult::Refused
        );
        pause.apply(PauseAction::Resume, later, |_| {});
        pause.apply(PauseAction::CommandHour, later, |_| {});
        let pause = RecordingPause::load(dir.path(), later);
        assert_eq!(
            pause.apply(PauseAction::CommandResume, later, |_| {}),
            PauseResult::Changed
        );
        assert_eq!(RecordingPause::load(dir.path(), later).deadline(), None);
    }

    #[test]
    fn a_failed_pause_stops_capture_and_repeated_actions_retry_the_same_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        for (folder, action, by_command) in [
            ("manual", PauseAction::Hour, false),
            ("command", PauseAction::CommandHour, true),
        ] {
            let data = dir.path().join(folder);
            std::fs::write(&data, b"not a directory").unwrap();
            let pause = RecordingPause::load(&data, now);
            let capturing = Cell::new(true);
            let expected = Some(Pause {
                until: now + TimeDelta::hours(1),
                by_command,
            });

            assert_eq!(
                pause.apply(action, now, |paused| capturing.set(!paused)),
                PauseResult::SaveFailed
            );
            assert!(!capturing.get());
            assert!(pause.state().save_failed);
            assert_eq!(pause.current(), expected);
            assert_eq!(RecordingPause::load(&data, now).current(), None);
            assert_eq!(
                pause.apply(action, now, |_| panic!("capture already paused")),
                PauseResult::SaveFailed
            );
            if !by_command {
                assert_eq!(
                    pause.apply(PauseAction::CommandResume, now, |_| panic!("manual pause")),
                    PauseResult::Refused
                );
            }

            std::fs::remove_file(&data).unwrap();
            assert_eq!(
                pause.apply(action, now, |_| panic!("capture already paused")),
                PauseResult::Changed
            );
            assert!(!pause.state().save_failed);
            assert_eq!(RecordingPause::load(&data, now).current(), expected);
        }
    }

    #[test]
    fn retry_save_keeps_the_original_deadline_and_owner() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        let data = dir.path().join("data");
        std::fs::write(&data, b"not a directory").unwrap();
        let pause = RecordingPause::load(&data, now);
        assert_eq!(
            pause.apply(PauseAction::CommandHour, now, |_| {}),
            PauseResult::SaveFailed
        );
        let expected = pause.current();
        let later = now + TimeDelta::minutes(5);

        std::fs::remove_file(&data).unwrap();
        assert_eq!(
            pause.apply(PauseAction::RetrySave, later, |_| panic!(
                "capture already paused"
            )),
            PauseResult::Changed
        );
        assert_eq!(RecordingPause::load(&data, later).current(), expected);
        assert_eq!(
            pause.apply(PauseAction::RetrySave, later, |_| panic!("already saved")),
            PauseResult::Unchanged
        );
    }

    #[test]
    fn active_pause_survives_restart_and_expiry_or_manual_resume_closes_its_range() {
        let dir = tempfile::tempdir().unwrap();
        let start = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        let pause = RecordingPause::load(dir.path(), start);
        assert_eq!(
            pause.apply(PauseAction::CommandHour, start, |_| {}),
            PauseResult::Changed
        );

        let extended = start + TimeDelta::minutes(15);
        let restarted = RecordingPause::load(dir.path(), extended);
        assert_eq!(
            restarted.apply(PauseAction::CommandHour, extended, |_| {}),
            PauseResult::Changed
        );
        let extended_until = extended + TimeDelta::hours(1);
        let intervals = |pause: &RecordingPause| {
            serde_json::from_str::<Vec<i64>>(&pause.plugin_environment().unwrap()).unwrap()
        };
        assert_eq!(
            intervals(&restarted),
            [start.timestamp_millis(), extended_until.timestamp_millis()]
        );
        let expired_while_closed = RecordingPause::load(dir.path(), extended_until);
        assert!(expired_while_closed.current().is_none());
        assert_eq!(intervals(&expired_while_closed), intervals(&restarted));

        let short_start = extended_until + TimeDelta::minutes(5);
        let short_end = short_start + TimeDelta::milliseconds(200);
        expired_while_closed.apply(PauseAction::Hour, short_start, |_| {});
        expired_while_closed.apply(PauseAction::Resume, short_end, |_| {});
        let restarted = RecordingPause::load(dir.path(), short_end);
        assert_eq!(
            intervals(&restarted),
            [
                start.timestamp_millis(),
                extended_until.timestamp_millis(),
                short_start.timestamp_millis(),
                short_end.timestamp_millis(),
            ]
        );
        assert!(restarted.current().is_none());
    }

    #[test]
    fn unsaved_ranges_remain_available_in_memory_and_retry_persists_them() {
        let dir = tempfile::tempdir().unwrap();
        let start = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        let file = dir.path().join(HISTORY_FILE);
        let pause = RecordingPause::load(dir.path(), start);
        std::fs::create_dir(&file).unwrap();

        let end = start + TimeDelta::minutes(2);
        assert_eq!(
            pause.apply(PauseAction::Hour, start, |_| {}),
            PauseResult::SaveFailed
        );
        assert_eq!(
            pause.apply(PauseAction::Resume, end, |_| {}),
            PauseResult::SaveFailed
        );
        let expected =
            serde_json::to_string(&[start.timestamp_millis(), end.timestamp_millis()]).unwrap();
        assert_eq!(
            pause.plugin_environment().as_deref(),
            Some(expected.as_str())
        );

        std::fs::remove_dir(file).unwrap();
        assert_eq!(
            pause.apply(PauseAction::RetrySave, end, |_| {}),
            PauseResult::Changed
        );
        let restarted = RecordingPause::load(dir.path(), end);
        assert_eq!(restarted.plugin_environment(), Some(expected));
    }

    #[test]
    fn restart_uses_the_pause_history_when_the_legacy_mirror_could_not_be_written() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        let pause = RecordingPause::load(dir.path(), now);
        let legacy = dir.path().join(PAUSE_FILE);
        std::fs::create_dir(&legacy).unwrap();
        assert_eq!(
            pause.apply(PauseAction::Hour, now, |_| {}),
            PauseResult::SaveFailed
        );
        let restarted = RecordingPause::load(dir.path(), now);
        assert_eq!(restarted.current(), pause.current());
        assert_eq!(restarted.plugin_environment(), pause.plugin_environment());

        std::fs::remove_dir(legacy).unwrap();
        assert_eq!(
            pause.apply(PauseAction::RetrySave, now, |_| {}),
            PauseResult::Changed
        );
        let mirror: Option<Pause> = read_saved(&dir.path().join(PAUSE_FILE)).unwrap().unwrap();
        assert_eq!(mirror, pause.current());
    }

    #[test]
    fn invalid_or_over_budget_history_cannot_be_passed_to_plugins() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        let file = dir.path().join(HISTORY_FILE);
        std::fs::write(&file, br#"{"completed":[[4,2]],"active":null}"#).unwrap();
        let pause = RecordingPause::load(dir.path(), now);
        assert!(pause.plugin_environment().is_none());
        assert_eq!(
            pause.apply(PauseAction::Hour, now, |_| {}),
            PauseResult::SaveFailed
        );
        assert_eq!(
            std::fs::read(&file).unwrap(),
            br#"{"completed":[[4,2]],"active":null}"#
        );

        let large = PauseHistory {
            completed: (0..1000)
                .map(|i| {
                    let start = now.timestamp_millis() - 4000 + i * 4;
                    [start, start + 1]
                })
                .collect(),
            active: None,
        };
        std::fs::write(&file, serde_json::to_vec(&large).unwrap()).unwrap();
        let paused = RecordingPause::load(dir.path(), now);
        assert!(paused.plugin_environment().is_none());
    }

    #[test]
    fn a_failed_resume_or_expiry_can_repair_the_saved_state_without_pausing_again() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        for (folder, action, at) in [
            ("resume", PauseAction::CommandResume, now),
            ("expiry", PauseAction::Expire, now + TimeDelta::hours(1)),
        ] {
            let data = dir.path().join(folder);
            let backup = dir.path().join(format!("{folder}-backup"));
            std::fs::create_dir(&data).unwrap();
            // A file written by an earlier build is still readable.
            let file = data.join("recording-pause.json");
            std::fs::write(
                &file,
                br#"{"until":"2026-04-19T11:00:00Z","by_command":true}"#,
            )
            .unwrap();
            let pause = RecordingPause::load(&data, now);
            assert!(pause.current().unwrap().by_command);
            let capturing = Cell::new(false);
            std::fs::rename(&data, &backup).unwrap();
            std::fs::write(&data, b"not a directory").unwrap();

            assert_eq!(
                pause.apply(action, at, |paused| capturing.set(!paused)),
                PauseResult::SaveFailed
            );
            assert!(capturing.get());
            assert!(pause.state().save_failed);
            assert_eq!(pause.current(), None);

            std::fs::remove_file(&data).unwrap();
            std::fs::rename(&backup, &data).unwrap();
            assert!(RecordingPause::load(&data, now).current().is_some());
            let retry = if matches!(action, PauseAction::Expire) {
                PauseAction::RetrySave
            } else {
                action
            };
            assert_eq!(
                pause.apply(retry, at, |_| panic!("capture already resumed")),
                PauseResult::Changed
            );
            assert_eq!(std::fs::read(file).unwrap(), b"null");
            assert!(!pause.state().save_failed);
            assert_eq!(RecordingPause::load(&data, at).current(), None);
        }
    }

    #[test]
    fn tomorrow_starts_at_local_midnight_instead_of_utc_or_twenty_four_hours_later() {
        let zone = FixedOffset::east_opt(8 * 3600).unwrap();
        let now = zone.with_ymd_and_hms(2026, 12, 31, 23, 30, 0).unwrap();
        let expected = Utc.with_ymd_and_hms(2026, 12, 31, 16, 0, 0).unwrap();
        assert_eq!(tomorrow(now), Some(expected));
    }

    #[test]
    fn expired_timer_cannot_resume_a_new_pause_and_manual_resume_clears_the_deadline() {
        let pause = RecordingPause::default();
        let capturing = Cell::new(true);
        let now = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        let apply = |action, at| {
            pause.apply(action, at, |paused| capturing.set(!paused)) == PauseResult::Changed
        };
        let hour = TimeDelta::hours(1);
        let later = now + TimeDelta::minutes(5);

        assert!(apply(PauseAction::Hour, now));
        assert_eq!(pause.deadline(), Some(now + hour));
        assert!(!capturing.get());
        assert!(apply(PauseAction::Hour, later));
        assert!(!apply(PauseAction::Expire, now + hour));
        assert_eq!(pause.deadline(), Some(later + hour));
        assert!(!capturing.get());
        assert!(apply(PauseAction::Expire, later + hour));
        assert!(capturing.get());
        assert_eq!(pause.deadline(), None);

        assert!(apply(PauseAction::Hour, later + hour));
        assert_eq!(pause.deadline(), Some(later + hour + hour));
        assert!(apply(PauseAction::Resume, later + hour));
        assert!(capturing.get());
        assert_eq!(pause.deadline(), None);
        assert!(!apply(PauseAction::Expire, later + hour + hour));
    }
}
