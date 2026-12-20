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
    Unchanged,
    Refused,
    /// The first-run choices come before anything is recorded.
    NotReady,
}

#[derive(Default)]
pub(crate) struct RecordingPause {
    deadline: watch::Sender<Option<Pause>>,
    file: Option<PathBuf>,
}

impl RecordingPause {
    pub(crate) fn load(data: &Path, now: DateTime<Utc>) -> Self {
        let file = data.join("recording-pause.json");
        let saved: Option<Pause> = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .filter(|pause: &Pause| pause.until > now);
        Self {
            deadline: watch::channel(saved).0,
            file: Some(file),
        }
    }

    pub(crate) fn current(&self) -> Option<Pause> {
        *self.deadline.borrow()
    }

    pub(crate) fn deadline(&self) -> Option<DateTime<Utc>> {
        self.current().map(|pause| pause.until)
    }

    pub(crate) fn observe(&self, record: impl FnOnce(bool)) {
        // Serialize baselines with transitions reported from apply().
        let deadline = self.deadline.borrow();
        record(deadline.is_some());
    }

    pub(crate) async fn run_timer(&self, mut shutdown: watch::Receiver<bool>, expire: impl Fn()) {
        let mut deadlines = self.deadline.subscribe();
        while !*shutdown.borrow() {
            let deadline = deadlines.borrow_and_update().map(|pause| pause.until);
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
        // Keep capture and the durable deadline in the same critical section.
        let mut set_capture_paused = Some(set_capture_paused);
        let mut result = PauseResult::Unchanged;
        self.deadline.send_if_modified(|saved| {
            let active = saved.filter(|pause| pause.until > now);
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
                PauseAction::CommandHour => extend(hour),
                PauseAction::CommandTomorrow => extend(tomorrow()),
                PauseAction::CommandResume if active.is_some_and(|pause| !pause.by_command) => {
                    result = PauseResult::Refused;
                    return false;
                }
                PauseAction::CommandResume => None,
                PauseAction::Expire if active.is_none() => None,
                PauseAction::Expire => return false,
            };
            if *saved == next {
                return false;
            }
            if let Some(set) = set_capture_paused.take() {
                set(next.is_some());
            }
            // The file only carries the pause over a restart. A full disk must not keep recording on.
            if let Some(path) = &self.file {
                let bytes = serde_json::to_vec(&next).expect("pause is serializable");
                let _ = crate::config::atomic_write(path, &bytes);
            }
            *saved = next;
            result = PauseResult::Changed;
            true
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
        let pause = RecordingPause::default();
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
    fn pausing_works_when_the_disk_takes_no_more_files() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc.with_ymd_and_hms(2026, 4, 19, 10, 0, 0).unwrap();
        let pause = RecordingPause::load(&dir.path().join("missing"), now);
        let capturing = Cell::new(true);
        for action in [PauseAction::Hour, PauseAction::CommandTomorrow] {
            capturing.set(true);
            let result = pause.apply(action, now, |paused| capturing.set(!paused));
            assert_eq!(result, PauseResult::Changed);
            assert!(!capturing.get());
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
