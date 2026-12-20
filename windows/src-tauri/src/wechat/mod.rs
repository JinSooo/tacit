//! Pure window layout and record production for WeChat 4.x, ported from the Mac collector.
//! See docs/contracts.md §1.1 for the shared record format.

pub(crate) mod collector;
#[cfg(windows)]
mod input_bounds;
#[cfg(any(windows, test))]
mod poll;
pub use collector::WeChatRun;

pub(crate) mod forward;
mod forward_archive;
mod forward_format;
mod layout;
mod names;
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
mod picture;
mod records;
mod time;
mod times;

pub use layout::{chat_area_lines, parse, window_rank, OcrLine};
pub use forward::ObservedRecordBuilder as RecordBuilder;
pub use records::fingerprint;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    /// The nickname in a group, the chat name in a direct chat, or None for one's own message.
    pub sender: Option<String>,
    pub from_me: bool,
    pub text: String,
    pub pass1_text: String,
    pub shown_time: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatView {
    pub chat: String,
    pub is_group: bool,
    pub sidebar_name: bool,
    pub messages: Vec<Message>,
}

#[cfg(test)]
mod tests;
