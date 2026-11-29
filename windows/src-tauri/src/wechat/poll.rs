use super::{layout::{parse_with_sidebar_hint, ReadLine}, RecordBuilder};
use crate::record::Record;
use chrono::{DateTime, TimeZone};
use std::time::{Duration, Instant};

pub(super) fn chat_lines<'a>(
    lines: impl Iterator<Item = ReadLine<'a>>,
    composer_top: i32,
) -> Vec<ReadLine<'a>> {
    lines
        .filter(|(_, bounds, _)| bounds.3 <= composer_top)
        .collect()
}

const READ_INTERVAL: Duration = Duration::from_secs(8);

#[derive(Default)]
pub(super) struct Poll {
    last_started: Option<Instant>,
    records: RecordBuilder,
}

impl Poll {
    /// Claim one read before touching the window or the recognizer. A failed read also uses a slot.
    pub(super) fn begin(&mut self, enabled: bool, now: Instant) -> bool {
        if !enabled
            || self
                .last_started
                .is_some_and(|last| now.saturating_duration_since(last) < READ_INTERVAL)
        {
            return false;
        }
        self.last_started = Some(now);
        true
    }

    pub(super) fn records<Tz: TimeZone>(
        &mut self,
        lines: &[ReadLine<'_>],
        frame: (i32, i32, f64),
        composer_left: Option<i32>,
        device: &str,
        now: &DateTime<Tz>,
    ) -> Vec<Record> {
        let (width, height, pixels_per_point) = frame;
        parse_with_sidebar_hint(lines, width, height, pixels_per_point, composer_left)
            .map_or_else(Vec::new, |view| self.records.records(view, device, now))
    }
}
