//! Pure window layout and record production for WeChat 4.x, ported from the Mac collector.
//! See docs/contracts.md §1.1 for the shared record format.

pub(crate) mod collector;
#[cfg(windows)]
mod input_bounds;
#[cfg(any(windows, test))]
mod poll;
pub use collector::WeChatRun;

mod layout;
mod names;
mod records;
mod time;
mod times;

pub use layout::{chat_area_lines, parse, window_rank, OcrLine};
pub use records::{fingerprint, RecordBuilder};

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
    pub messages: Vec<Message>,
}

#[cfg(test)]
mod tests;
