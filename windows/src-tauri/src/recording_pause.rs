use crate::{capture_state::Observation, operation_trace::Journal};
use chrono::{DateTime, Local, NaiveTime, TimeDelta, TimeZone, Utc};
use serde::Deserialize;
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
    Toggle,
    #[serde(skip)]
    Expire,
}

#[derive(Default)]
pub(crate) struct RecordingPause {
    deadline: watch::Sender<Option<DateTime<Utc>>>,
}

impl RecordingPause {
    pub(crate) fn deadline(&self) -> Option<DateTime<Utc>> {
        *self.deadline.borrow()
    }

    pub(crate) fn observe(&self, record: impl FnOnce(bool)) {
        // Serialize baselines with transitions reported from apply().
        let deadline = self.deadline.borrow();
        record(deadline.is_some());
    }

    pub(crate) async fn run_timer(&self, mut shutdown: watch::Receiver<bool>, expire: impl Fn()) {
        let mut deadlines = self.deadline.subscribe();
        while !*shutdown.borrow() {
            let deadline = *deadlines.borrow_and_update();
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
    ) -> bool {
        self.apply(action, now, |paused| {
            let changed = flag.swap(paused, Ordering::SeqCst) != paused;
            on_applied(paused);
            if changed {
                journal.observe_current_capture(Observation::Pause(paused));
            }
        })
    }

    pub(crate) fn apply(
        &self,
        action: PauseAction,
        now: DateTime<Utc>,
        set_capture_paused: impl FnOnce(bool),
    ) -> bool {
        // Keep the capture transition and its deadline in the same critical section.
        // The timer must recheck the deadline in case the user resumed or paused again.
        let mut set_capture_paused = Some(set_capture_paused);
        self.deadline.send_if_modified(|deadline| {
            let hour = || Some(now + TimeDelta::hours(1));
            let next = match action {
                PauseAction::Hour => hour(),
                PauseAction::Tomorrow => tomorrow(now.with_timezone(&Local)),
                PauseAction::Resume => None,
                PauseAction::Toggle if deadline.is_some_and(|until| until > now) => None,
                PauseAction::Toggle => hour(),
                PauseAction::Expire if deadline.is_some_and(|until| until <= now) => None,
                PauseAction::Expire => return false,
            };
            if *deadline == next {
                return false;
            }
            if let Some(set) = set_capture_paused.take() {
                set(next.is_some());
            }
            *deadline = next;
            true
        })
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
        let apply = |action, at| pause.apply(action, at, |paused| capturing.set(!paused));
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

        assert!(apply(PauseAction::Toggle, later + hour));
        assert_eq!(pause.deadline(), Some(later + hour + hour));
        assert!(apply(PauseAction::Resume, later + hour));
        assert!(capturing.get());
        assert_eq!(pause.deadline(), None);
        assert!(!apply(PauseAction::Expire, later + hour + hour));
    }
}
