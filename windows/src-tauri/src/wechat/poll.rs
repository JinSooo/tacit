use super::{layout::ReadLine, picture::Page, ChatView, RecordBuilder};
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

/// Recognizing the same chat again waits this long. Another chat is read as soon as it is seen.
const READ_INTERVAL: Duration = Duration::from_secs(8);
/// While another app is in front, the WeChat window is looked at this often.
const BACKGROUND_INTERVAL: Duration = Duration::from_secs(15);

/// What to do with the chat on screen.
#[derive(Debug, PartialEq)]
pub(super) enum Look {
    /// It looks the same as last time, so it still says the same.
    Same(Option<ChatView>),
    Read,
    Wait,
}

#[derive(Default)]
pub(super) struct Poll {
    last_look: Option<Instant>,
    last_read: Option<(Page, Instant)>,
    /// What the last recognized page said, `None` when it was not a chat.
    said: Option<(Page, Option<ChatView>)>,
    records: RecordBuilder,
}

impl Poll {
    /// Claim one look before touching the window. A failed look also uses a slot.
    pub(super) fn begin(&mut self, enabled: bool, front: bool, now: Instant) -> bool {
        let waits = |last: Instant| now.saturating_duration_since(last) < BACKGROUND_INTERVAL;
        if !enabled || (!front && self.last_look.is_some_and(waits)) {
            return false;
        }
        self.last_look = Some(now);
        true
    }

    /// Claim one recognition before starting it. A failed one also uses a slot.
    pub(super) fn look(&mut self, page: Page, now: Instant) -> Look {
        if let Some((_, view)) = self.said.as_ref().filter(|(said, view)| {
            said.same_contents(page) && (view.is_some() || said.sidebar == page.sidebar)
        }) {
            return Look::Same(view.clone());
        }
        let waits = self.last_read.is_some_and(|(last, at)| {
            last.same_chat(page) && now.saturating_duration_since(at) < READ_INTERVAL
        });
        if waits {
            return Look::Wait;
        }
        self.last_read = Some((page, now));
        Look::Read
    }

    pub(super) fn said(&mut self, page: Page, view: Option<ChatView>) {
        self.said = Some((page, view));
    }

    pub(super) fn records<Tz: TimeZone>(
        &mut self,
        view: Option<ChatView>,
        device: &str,
        now: &DateTime<Tz>,
    ) -> Vec<Record> {
        view.map_or_else(Vec::new, |view| self.records.records(view, device, now))
    }
}
