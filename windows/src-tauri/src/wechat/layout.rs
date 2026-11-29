use super::{names, time, ChatView, Message};
use crate::redaction::{mask_private_key_text, read_has_private_key, PRIVATE_KEY_PLACEHOLDER};
use crate::screen_text::logic::ScreenRect;

/// The screen OCR text paired with its existing rectangle representation, relative to the OCR
/// image's top-left corner. Build the bounds from the union of the recognized word rectangles.
pub type OcrLine<'a> = (&'a str, ScreenRect);

// Windows logical points. Initially copied from Mac; tune against the Windows OCR probe.
#[cfg(windows)]
mod platform {
    pub(super) const TITLE_MAX_Y: f64 = 45.0;
    pub(super) const TITLE_MIN_HEIGHT: f64 = 12.0;
    pub(super) const TITLE_RIGHT_INSET: f64 = 60.0;
    pub(super) const SIDEBAR_MAX_WIDTH_RATIO: f64 = 0.5;
    pub(super) const SIDEBAR_TIME_RIGHT_TOLERANCE: f64 = 4.0;
    pub(super) const SIDEBAR_MIN_ALIGNED_TIMES: usize = 3;
    pub(super) const TITLE_TO_CHAT_EDGE: f64 = 15.0;
    pub(super) const CHAT_AREA_INSET: f64 = 5.0;
    pub(super) const TITLE_TO_BODY_GAP: f64 = 4.0;
    pub(super) const MIN_TEXT_HEIGHT: f64 = 10.0;
    pub(super) const DRAFT_LEFT_EXCLUSION: f64 = 30.0;
    pub(super) const SEND_ROW_MIN_Y_RATIO: f64 = 0.7;
    pub(super) const SEND_ROW_RIGHT_INSET: f64 = 100.0;
    pub(super) const SEND_ROW_BODY_GAP: f64 = 12.0;
    pub(super) const NICKNAME_OFFSET: (f64, f64) = (40.0, 60.0);
    pub(super) const TEXT_OFFSET: (f64, f64) = (61.0, 75.0);
    pub(super) const OWN_RIGHT_MARGIN: (f64, f64) = (70.0, 100.0);
    pub(super) const OWN_LEFT_OF_CENTER: f64 = 40.0;
    pub(super) const TIME_CENTER_TOLERANCE: f64 = 30.0;
    pub(super) const NICKNAME_TO_TEXT_GAP: f64 = 45.0;
    pub(super) const BUBBLE_LINE_GAP: f64 = 32.0;
}

// Mac WeChat 4.x measurements in logical points.
#[cfg(not(windows))]
mod platform {
    pub(super) const TITLE_MAX_Y: f64 = 45.0;
    pub(super) const TITLE_MIN_HEIGHT: f64 = 12.0;
    pub(super) const TITLE_RIGHT_INSET: f64 = 60.0;
    pub(super) const SIDEBAR_MAX_WIDTH_RATIO: f64 = 0.5;
    pub(super) const SIDEBAR_TIME_RIGHT_TOLERANCE: f64 = 4.0;
    pub(super) const SIDEBAR_MIN_ALIGNED_TIMES: usize = 3;
    pub(super) const TITLE_TO_CHAT_EDGE: f64 = 15.0;
    pub(super) const CHAT_AREA_INSET: f64 = 5.0;
    pub(super) const TITLE_TO_BODY_GAP: f64 = 4.0;
    pub(super) const MIN_TEXT_HEIGHT: f64 = 10.0;
    pub(super) const DRAFT_LEFT_EXCLUSION: f64 = 30.0;
    pub(super) const SEND_ROW_MIN_Y_RATIO: f64 = 0.7;
    pub(super) const SEND_ROW_RIGHT_INSET: f64 = 100.0;
    pub(super) const SEND_ROW_BODY_GAP: f64 = 12.0;
    pub(super) const NICKNAME_OFFSET: (f64, f64) = (40.0, 60.0);
    pub(super) const TEXT_OFFSET: (f64, f64) = (61.0, 75.0);
    pub(super) const OWN_RIGHT_MARGIN: (f64, f64) = (70.0, 100.0);
    pub(super) const OWN_LEFT_OF_CENTER: f64 = 40.0;
    pub(super) const TIME_CENTER_TOLERANCE: f64 = 30.0;
    pub(super) const NICKNAME_TO_TEXT_GAP: f64 = 45.0;
    pub(super) const BUBBLE_LINE_GAP: f64 = 32.0;
}

use platform::*;

/// Lower ranks win. Drop image viewers and file previews before picking the best window.
pub fn window_rank(title: &str) -> Option<u8> {
    match title.trim_matches(names::foundation_whitespace) {
        "Weixin" | "WeChat" | "微信" => Some(0),
        "Photos and Videos" | "图片和视频" | "图片与视频" | "图片" | "视频" => None,
        title if names::is_file_preview(title) => None,
        _ => Some(1),
    }
}

struct Layout {
    scale: f64,
    width: f64,
}

impl Layout {
    fn new(width_px: i32, pixels_per_point: f64) -> Option<Self> {
        (width_px > 0 && pixels_per_point.is_finite() && pixels_per_point > 0.0).then_some(Self {
            scale: pixels_per_point,
            width: f64::from(width_px),
        })
    }

    fn sidebar_right(&self, lines: &[OcrLine<'_>]) -> Option<f64> {
        let times: Vec<f64> = lines
            .iter()
            .filter_map(|&(text, (_, y, right, _))| {
                let right = f64::from(right);
                (right < self.width * SIDEBAR_MAX_WIDTH_RATIO
                    && f64::from(y) > TITLE_MAX_Y * self.scale
                    && time::looks_like_time(text))
                .then_some(right)
            })
            .collect();
        let mut best = None;
        let mut best_count = SIDEBAR_MIN_ALIGNED_TIMES - 1;
        for &right in &times {
            let count = times
                .iter()
                .filter(|&&other| {
                    (other - right).abs() <= SIDEBAR_TIME_RIGHT_TOLERANCE * self.scale
                })
                .count();
            if count > best_count {
                best = Some(right);
                best_count = count;
            }
        }
        best
    }

    fn title<'a>(&self, lines: &[OcrLine<'a>], sidebar_right: f64) -> Option<OcrLine<'a>> {
        lines
            .iter()
            .copied()
            .filter(|&(text, (left, top, right, bottom))| {
                f64::from(left) > sidebar_right
                    && f64::from(top) < TITLE_MAX_Y * self.scale
                    && f64::from(bottom) - f64::from(top) >= TITLE_MIN_HEIGHT * self.scale
                    && f64::from(right) < self.width - TITLE_RIGHT_INSET * self.scale
                    && !time::looks_like_time(text)
            })
            .min_by_key(|&(_, (left, _, _, _))| left)
    }

    fn column(&self, offset: f64, range: (f64, f64)) -> bool {
        (range.0 * self.scale..=range.1 * self.scale).contains(&offset)
    }

    fn classify(&self, body: &[OcrLine<'_>], index: usize, chat_left: f64, center: f64) -> Kind {
        let (text, (left, top, right, _)) = body[index];
        let (left, right) = (f64::from(left), f64::from(right));
        let offset = left - chat_left;
        if ((left + right) / 2.0 - center).abs() < TIME_CENTER_TOLERANCE * self.scale
            && time::looks_like_time(text)
        {
            Kind::Time
        } else if self.column(self.width - right, OWN_RIGHT_MARGIN)
            && left > center - OWN_LEFT_OF_CENTER * self.scale
        {
            Kind::Mine
        } else if self.column(offset, TEXT_OFFSET) {
            Kind::Other
        } else if self.column(offset, NICKNAME_OFFSET)
            && body
                .get(index + 1)
                .is_some_and(|&(_, (next_left, next_top, _, _))| {
                    self.column(f64::from(next_left) - chat_left, TEXT_OFFSET)
                        && f64::from(next_top) - f64::from(top) < NICKNAME_TO_TEXT_GAP * self.scale
                })
        {
            // A quote has the same alignment as a nickname but no body directly below it.
            Kind::Nickname
        } else {
            Kind::Unknown
        }
    }
}

/// Filter out the sidebar for callers that need only the chat area. Retain the original lines
/// when neither the sidebar nor the header can be recognized, as on Mac.
pub fn chat_area_lines<'a>(
    lines: &[OcrLine<'a>],
    width_px: i32,
    pixels_per_point: f64,
) -> Vec<OcrLine<'a>> {
    let Some(layout) = Layout::new(width_px, pixels_per_point) else {
        return lines.to_vec();
    };
    let right = layout.sidebar_right(lines).or_else(|| {
        layout
            .title(lines, 0.0)
            .map(|(_, (left, _, _, _))| f64::from(left) - TITLE_TO_CHAT_EDGE * layout.scale)
    });
    lines
        .iter()
        .copied()
        .filter(|&(_, (left, _, _, _))| {
            right.is_none_or(|right| f64::from(left) > right + CHAT_AREA_INSET * layout.scale)
        })
        .collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Time,
    Nickname,
    Other,
    Mine,
    Unknown,
}

/// Parse lines in OCR image pixels. `pixels_per_point` is the Windows DPI scale times the resize
/// from capture pixels to OCR pixels (1.0 at 100% DPI with no resize). Scale the Mac point
/// thresholds into the image's coordinate space so line bounds and viewport size stay in pixels.
pub fn parse(
    lines: &[OcrLine<'_>],
    width_px: i32,
    height_px: i32,
    pixels_per_point: f64,
) -> Option<ChatView> {
    let layout = Layout::new(width_px, pixels_per_point)?;
    if height_px <= 0 {
        return None;
    }
    let masked;
    let masked_lines;
    let lines = if read_has_private_key(lines.iter().map(|&(text, _)| text)) {
        masked = lines
            .iter()
            .map(|&(text, _)| mask_private_key_text(text))
            .collect::<Vec<_>>();
        masked_lines = lines
            .iter()
            .zip(&masked)
            .map(|(&(_, bounds), text)| (text.as_str(), bounds))
            .collect::<Vec<_>>();
        &masked_lines
    } else {
        lines
    };
    let scale = layout.scale;
    let sidebar = layout.sidebar_right(lines);
    let (title, (left, _, _, title_bottom)) = layout.title(lines, sidebar.unwrap_or(0.0))?;
    let (chat, is_group) = names::chat_title(title)?;
    let key = names::key(&chat);
    if names::grapheme_count(&key) == 1
        && !sidebar.is_some_and(|right| {
            lines.iter().any(|&(text, (_, top, end, _))| {
                f64::from(end) <= right + SIDEBAR_TIME_RIGHT_TOLERANCE * scale
                    && f64::from(top) > TITLE_MAX_Y * scale
                    && names::key(text) == key
            })
        })
    {
        return None;
    }

    let left = f64::from(left);
    let center = (left - TITLE_TO_CHAT_EDGE * scale + layout.width) / 2.0;
    let send_row = lines
        .iter()
        .filter(|&&(_, (x, y, _, _))| {
            f64::from(x) > layout.width - SEND_ROW_RIGHT_INSET * scale
                && f64::from(y) > f64::from(height_px) * SEND_ROW_MIN_Y_RATIO
        })
        .map(|&(_, (_, y, _, _))| y)
        .min();
    let mut body: Vec<_> = lines
        .iter()
        .copied()
        .filter(|&(_, (x, y, _, bottom))| {
            let top = f64::from(y);
            top > f64::from(title_bottom) + TITLE_TO_BODY_GAP * scale
                && f64::from(bottom) - top >= MIN_TEXT_HEIGHT * scale
                // Draft text starts around the left edge of the header.
                && f64::from(x) > left + DRAFT_LEFT_EXCLUSION * scale
                && send_row.is_none_or(|row| top < f64::from(row) - SEND_ROW_BODY_GAP * scale)
        })
        .collect();
    body.sort_by_key(|&(_, (_, y, _, _))| y);

    let mut messages = Vec::new();
    let mut shown_time = "";
    let mut nickname = None;
    let mut current: Option<(Message, i32, Kind)> = None;
    for (index, &(text, (_, y, _, _))) in body.iter().enumerate() {
        let text = text.trim_matches(names::foundation_horizontal_whitespace);
        let kind = layout.classify(&body, index, left, center);
        if let Some((message, last_y, column)) = current.as_mut() {
            if *column == kind && f64::from(y) - f64::from(*last_y) <= BUBBLE_LINE_GAP * scale {
                if text != PRIVATE_KEY_PLACEHOLDER
                    || message.text.rsplit('\n').next() != Some(PRIVATE_KEY_PLACEHOLDER)
                {
                    message.text.push('\n');
                    message.text.push_str(text);
                }
                *last_y = y;
                continue;
            }
        }
        if let Some((message, _, _)) = current.take() {
            messages.push(message);
        }
        match kind {
            Kind::Time => {
                shown_time = text;
                nickname = None;
            }
            Kind::Nickname => nickname = Some(text),
            Kind::Other | Kind::Mine => {
                let sender = match kind {
                    Kind::Mine => None,
                    _ if is_group => nickname.take(),
                    _ => Some(chat.as_str()),
                };
                current = Some((
                    Message {
                        sender: sender.map(str::to_owned),
                        from_me: kind == Kind::Mine,
                        text: text.to_owned(),
                        shown_time: shown_time.to_owned(),
                    },
                    y,
                    kind,
                ));
            }
            Kind::Unknown => {}
        }
    }
    if let Some((message, _, _)) = current {
        messages.push(message);
    }
    messages.retain(|message| {
        (shown_time.is_empty() || !message.shown_time.is_empty())
            && (message.from_me || message.sender.is_some())
            && has_message_text(&message.text)
    });
    Some(ChatView {
        chat,
        is_group,
        messages,
    })
}

fn has_message_text(text: &str) -> bool {
    text.lines().any(|line| {
        !matches!(
            line.trim(),
            "" | "[图片]" | "[语音]" | "［图片］" | "［语音］"
        )
    })
}
