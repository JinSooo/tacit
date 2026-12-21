use super::{names, picture::Picture, time, ChatView, Message};
use crate::redaction::{read_has_private_key, PRIVATE_KEY_PLACEHOLDER};
use crate::screen_text::{logic::ScreenRect, rec_logic::mask_ocr_versions};

/// The screen OCR text paired with its existing rectangle representation, relative to the OCR
/// image's top-left corner. Build the bounds from the union of the recognized word rectangles.
pub type OcrLine<'a> = (&'a str, ScreenRect);

/// First-pass text for layout and message identity, original bounds, and best text for the body.
pub(super) type ReadLine<'a> = (&'a str, ScreenRect, &'a str);

pub(super) fn with_pass1<'a>(lines: &[OcrLine<'a>]) -> Vec<ReadLine<'a>> {
    lines.iter().map(|&(text, bounds)| (text, bounds, text)).collect()
}

// Windows WeChat 4.1.15 logical points, measured at 144 DPI (150%, 1551x1160 window).
#[cfg(windows)]
mod platform {
    // Measured: Windows 4.1.15 at 144 DPI has a top title bar strip; chat header top is 47.33 pt
    // (71 px, bottom 61.33 pt), while first sidebar row / body time starts at 96.0 pt.
    pub(super) const TITLE_MAX_Y: f64 = 65.0;
    // Measured: Windows 4.1.15 at 144 DPI chat header height is 14.0 pt (21 px).
    pub(super) const TITLE_MIN_HEIGHT: f64 = 12.0;
    pub(super) const TITLE_RIGHT_INSET: f64 = 60.0;
    pub(super) const SIDEBAR_MAX_WIDTH_RATIO: f64 = 0.5;
    // Note: Windows.Media.Ocr at 144 DPI does not reliably detect faint gray sidebar timestamps;
    // keep 4.0 pt tolerance for frames where sidebar times appear and fall back to left-aligned
    // sidebar rows (measured L=125.33-126.0 pt, max R=288.67 pt) / UIA composer left edge.
    pub(super) const SIDEBAR_TIME_RIGHT_TOLERANCE: f64 = 4.0;
    pub(super) const SIDEBAR_MIN_ALIGNED_TIMES: usize = 3;
    pub(super) const TITLE_TO_CHAT_EDGE: f64 = 15.0;
    pub(super) const CHAT_AREA_INSET: f64 = 5.0;
    pub(super) const TITLE_TO_BODY_GAP: f64 = 4.0;
    // Measured: Windows 4.1.15 at 144 DPI time separators are 9.33 pt (14 px) tall; message lines
    // are 12.67-14.67 pt, while small in-image noise stays <= 8 pt.
    pub(super) const MIN_TEXT_HEIGHT: f64 = 8.5;
    pub(super) const DRAFT_LEFT_EXCLUSION: f64 = 30.0;
    pub(super) const SEND_ROW_MIN_Y_RATIO: f64 = 0.7;
    pub(super) const SEND_ROW_RIGHT_INSET: f64 = 100.0;
    pub(super) const SEND_ROW_BODY_GAP: f64 = 12.0;
    // Estimated from Mac WeChat 4.x (group chats not tested on Windows 4.1.15).
    pub(super) const NICKNAME_OFFSET: (f64, f64) = (40.0, 60.0);
    // Windows 4.2.1.10 at 144 DPI: both incoming wrapped lines start 66 pt from the title.
    pub(super) const TEXT_OFFSET: (f64, f64) = (61.0, 75.0);
    // Measured: Windows 4.1.15 at 144 DPI own-bubble right margin is 95.33-96.67 pt (7 bubbles);
    // right avatar icon sits at 39.33 pt.
    pub(super) const OWN_RIGHT_MARGIN: (f64, f64) = (75.0, 115.0);
    // Measured: Windows 4.1.15 at 144 DPI a full-width wrapped own bubble starts at L=504.67 pt
    // (166.5 pt left of chat center 671.17 pt, 181.33 pt right of title left).
    pub(super) const OWN_LEFT_OF_CENTER: f64 = 200.0;
    // Measured: Windows 4.1.15 at 144 DPI wrapped own-bubble lines left-align within 0.67 pt.
    pub(super) const OWN_CONTINUATION_LEFT_TOLERANCE: f64 = 8.0;
    // Measured: Windows 4.1.15 at 144 DPI time separators sit 5.83-6.17 pt from chat center.
    pub(super) const TIME_CENTER_TOLERANCE: f64 = 30.0;
    pub(super) const NICKNAME_TO_TEXT_GAP: f64 = 45.0;
    // Measured: Windows 4.1.15 at 144 DPI intra-bubble wrapped line step is 18.67 pt (28 px);
    // consecutive separate bubbles are 55.33-56.0 pt (83-84 px) apart.
    pub(super) const BUBBLE_LINE_GAP: f64 = 30.0;
    // Measured: Windows 4.1.15 at 144 DPI UIA ChatInputField left (327.33 pt) is 4.0 pt right of
    // the chat title (323.33 pt), while sidebar right edge / '+' icon ends at 290.0 pt.
    pub(super) const COMPOSER_TO_SIDEBAR_SLACK: f64 = 20.0;

    /// Where an outgoing bubble ends, in whole logical points. Estimated: text in these bubbles ends 12 pt further
    /// from the window edge than on the Mac, so the bubble is moved by the same distance.
    pub(in crate::wechat) mod bubble {
        pub(in crate::wechat) const TOP: i32 = 65;
        pub(in crate::wechat) const STRIP: i32 = 200;
        pub(in crate::wechat) const PADDING_FROM_RIGHT: i32 = 94;
        pub(in crate::wechat) const RIGHT_MARGIN: std::ops::RangeInclusive<i32> = 77..=92;
    }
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
    pub(super) const OWN_CONTINUATION_LEFT_TOLERANCE: f64 = 8.0;
    pub(super) const TIME_CENTER_TOLERANCE: f64 = 30.0;
    pub(super) const NICKNAME_TO_TEXT_GAP: f64 = 45.0;
    pub(super) const BUBBLE_LINE_GAP: f64 = 32.0;
    pub(super) const COMPOSER_TO_SIDEBAR_SLACK: f64 = 20.0;

    #[cfg_attr(not(test), allow(dead_code))]
    pub(in crate::wechat) mod bubble {
        pub(in crate::wechat) const TOP: i32 = 45;
        pub(in crate::wechat) const STRIP: i32 = 200;
        pub(in crate::wechat) const PADDING_FROM_RIGHT: i32 = 82;
        pub(in crate::wechat) const RIGHT_MARGIN: std::ops::RangeInclusive<i32> = 65..=80;
    }
}

pub(super) use platform::bubble;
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

    fn sidebar_right(&self, lines: &[ReadLine<'_>], column_fallback: bool) -> Option<f64> {
        let times: Vec<f64> = lines
            .iter()
            .filter_map(|&(text, (_, y, right, _), _)| {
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
        if best.is_some() || !column_fallback {
            return best;
        }
        // Fallback when OCR misses faint gray sidebar timestamps (observed on Windows WeChat
        // 4.1.15 at 144 DPI): locate a left-aligned column of sidebar chat names/previews in the
        // left half and confirm a chat header still appears to its right.
        let left_half: Vec<(f64, f64)> = lines
            .iter()
            .filter_map(|&(_, (left, y, right, _), _)| {
                let right = f64::from(right);
                (right < self.width * SIDEBAR_MAX_WIDTH_RATIO
                    && f64::from(y) > TITLE_MAX_Y * self.scale)
                    .then_some((f64::from(left), right))
            })
            .collect();
        let mut best_col: Option<(usize, f64)> = None;
        for &(left, _) in &left_half {
            let mut count = 0usize;
            let mut max_right = 0.0_f64;
            for &(other_left, other_right) in &left_half {
                if (other_left - left).abs() <= SIDEBAR_TIME_RIGHT_TOLERANCE * self.scale {
                    count += 1;
                    max_right = max_right.max(other_right);
                }
            }
            if count >= SIDEBAR_MIN_ALIGNED_TIMES
                && best_col.is_none_or(|(best_n, _)| count > best_n)
            {
                best_col = Some((count, max_right));
            }
        }
        best_col
            .map(|(_, max_right)| max_right)
            .filter(|&right| self.title(lines, right).is_some())
    }

    /// Cross-check the title against the name on the highlighted timestamp's own row.
    fn selected_name(&self, lines: &[ReadLine<'_>], title: &str, left: f64, picture: &Picture<'_>) -> Option<String> {
        let scale = self.scale;
        let right = self.sidebar_right(lines, false);
        let mid_y = |top, bottom| (f64::from(top) + f64::from(bottom)) / 2.0;
        let mut times = lines.iter().filter(|&&(text, (_, top, end, bottom), _)| {
            let end = f64::from(end);
            f64::from(top) > TITLE_MAX_Y * scale
                && end < left - 10.0 * scale
                && time::looks_like_time(text)
                && right.is_none_or(|right| (right - end).abs() <= SIDEBAR_TIME_RIGHT_TOLERANCE * scale)
                && picture.is_selected_row(right.unwrap_or(end) + 3.0 * scale, mid_y(top, bottom))
        });
        let &(_, (time_left, top, _, bottom), _) = times.next()?;
        if times.next().is_some() {
            return None;
        }

        let title_key = names::key(title);
        let y = mid_y(top, bottom);
        let mut names = lines.iter().filter_map(|&(text, (_, top, end, bottom), _)| {
            (f64::from(bottom - top) >= TITLE_MIN_HEIGHT * scale
                && end < time_left
                && (mid_y(top, bottom) - y).abs() < 6.0 * scale)
                .then(|| names::normalize(text))
                .filter(|name| {
                    names::is_valid(name)
                        && !name.ends_with('…')
                        && !name.ends_with("...")
                        && names::near(&names::key(name), &title_key)
                })
        });
        let name = names.next()?;
        names.next().is_none().then_some(name)
    }

    fn title<'a>(&self, lines: &[ReadLine<'a>], sidebar_right: f64) -> Option<ReadLine<'a>> {
        lines
            .iter()
            .copied()
            .filter(|&(text, (left, top, right, bottom), _)| {
                f64::from(left) > sidebar_right
                    && f64::from(top) < TITLE_MAX_Y * self.scale
                    && f64::from(bottom) - f64::from(top) >= TITLE_MIN_HEIGHT * self.scale
                    && f64::from(right) < self.width - TITLE_RIGHT_INSET * self.scale
                    && !time::looks_like_time(text)
            })
            .min_by_key(|&(_, (left, _, _, _), _)| left)
    }

    fn column(&self, offset: f64, range: (f64, f64)) -> bool {
        (range.0 * self.scale..=range.1 * self.scale).contains(&offset)
    }

    fn classify(&self, body: &[ReadLine<'_>], index: usize, chat_left: f64, center: f64, picture: Option<&Picture<'_>>) -> Kind {
        let (text, (left, top, right, _), _) = body[index];
        let (left, right) = (f64::from(left), f64::from(right));
        let offset = left - chat_left;
        if ((left + right) / 2.0 - center).abs() < TIME_CENTER_TOLERANCE * self.scale
            && time::looks_like_time(text)
        {
            Kind::Time
        } else if self.column(offset, TEXT_OFFSET) {
            // In a narrow pane a long message can touch both columns. Only then consult its fill.
            if self.column(self.width - right, OWN_RIGHT_MARGIN)
                && picture.is_some_and(|p| p.has_outgoing_background(body[index].1))
            {
                Kind::Mine
            } else {
                Kind::Other
            }
        } else if self.column(self.width - right, OWN_RIGHT_MARGIN)
            && offset > TEXT_OFFSET.1 * self.scale
            && left > center - OWN_LEFT_OF_CENTER * self.scale
        {
            Kind::Mine
        } else if self.column(offset, NICKNAME_OFFSET)
            && body
                .get(index + 1)
                .is_some_and(|&(_, (next_left, next_top, _, _), _)| {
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
    let lines = with_pass1(lines);
    let right = layout.sidebar_right(&lines, false).or_else(|| {
        layout
            .title(&lines, 0.0)
            .map(|(_, (left, _, _, _), _)| f64::from(left) - TITLE_TO_CHAT_EDGE * layout.scale)
    });
    lines
        .iter()
        .copied()
        .filter(|&(_, (left, _, _, _), _)| {
            right.is_none_or(|right| f64::from(left) > right + CHAT_AREA_INSET * layout.scale)
        })
        .map(|(text, bounds, _)| (text, bounds))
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

/// Pixels from the top of the window to below the chat's title.
#[cfg(windows)]
pub(super) fn title_bottom(scale: f64) -> i32 {
    (TITLE_MAX_Y * scale) as i32
}

pub(super) fn composer_sidebar_edge(composer_left_px: i32, scale: f64) -> Option<f64> {
    let right = f64::from(composer_left_px) - COMPOSER_TO_SIDEBAR_SLACK * scale;
    (right > 0.0).then_some(right)
}

/// Parse lines in OCR image pixels. `pixels_per_point` is the Windows DPI scale times the resize
/// from capture pixels to OCR pixels (1.0 at 100% DPI with no resize). Scale the logical-point
/// thresholds into the image's coordinate space so line bounds and viewport size stay in pixels.
pub fn parse(
    lines: &[OcrLine<'_>],
    width_px: i32,
    height_px: i32,
    pixels_per_point: f64,
) -> Option<ChatView> {
    let frame = (width_px, height_px, pixels_per_point);
    parse_with_sidebar_hint(&with_pass1(lines), frame, None, None)
}

/// `picture` is the screenshot the lines were read from. Text inside an image someone sent is left out with it.
pub(super) fn parse_with_sidebar_hint(
    lines: &[ReadLine<'_>],
    (width_px, height_px, pixels_per_point): (i32, i32, f64),
    composer_left_px: Option<i32>,
    picture: Option<&Picture<'_>>,
) -> Option<ChatView> {
    let layout = Layout::new(width_px, pixels_per_point)?;
    if height_px <= 0 {
        return None;
    }
    let masked;
    let masked_lines;
    let lines = if read_has_private_key(lines.iter().flat_map(|&(pass1, _, text)| [pass1, text])) {
        masked = lines
            .iter()
            .map(|&(pass1, _, text)| mask_ocr_versions(pass1, text))
            .collect::<Vec<_>>();
        masked_lines = lines
            .iter()
            .zip(&masked)
            .map(|(&(_, bounds, _), (pass1, text))| (pass1.as_str(), bounds, text.as_str()))
            .collect::<Vec<_>>();
        &masked_lines
    } else {
        lines
    };
    let chat_lines;
    let lines = match picture {
        Some(picture) => {
            chat_lines = lines
                .iter()
                .copied()
                .filter(|&(_, bounds, _)| !picture.is_image_text(bounds))
                .collect::<Vec<_>>();
            &chat_lines
        }
        None => lines,
    };
    let scale = layout.scale;
    let hint_right = composer_left_px.and_then(|x| composer_sidebar_edge(x, scale));
    // Short incoming bubbles also form a left-aligned column, so the alignment fallback only runs
    // when UIA did not report the composer's left edge.
    let detected_sidebar = layout.sidebar_right(lines, hint_right.is_none());
    let sidebar = match (detected_sidebar, hint_right) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    let (title, (left, _, _, title_bottom), _) = layout.title(lines, sidebar.unwrap_or(0.0))?;
    let (mut chat, is_group) = names::chat_title(title)?;
    let left = f64::from(left);
    let key = names::key(&chat);
    if let Some(picture) = picture {
        // Windows UI Automation exposes the composer bounds but no reliable chat name.
        chat = layout.selected_name(lines, &chat, left, picture)?;
    } else if names::grapheme_count(&key) == 1
        && !sidebar.is_some_and(|right| {
            lines.iter().any(|&(text, (_, top, end, _), _)| {
                f64::from(end) <= right + SIDEBAR_TIME_RIGHT_TOLERANCE * scale
                    && f64::from(top) > TITLE_MAX_Y * scale
                    && names::key(text) == key
            })
        })
    {
        return None;
    }

    // A one-pixel shift in the recognized title can push a wide outgoing bubble
    // across the center-based cutoff. UI Automation gives us a stable pane edge.
    let chat_edge = hint_right.unwrap_or(left - TITLE_TO_CHAT_EDGE * scale);
    let center = (chat_edge + layout.width) / 2.0;
    let send_row = lines
        .iter()
        .filter(|&&(_, (x, y, right, _), _)| {
            f64::from(x) > layout.width - SEND_ROW_RIGHT_INSET * scale
                && f64::from(right) > layout.width - OWN_RIGHT_MARGIN.0 * scale
                && f64::from(y) > f64::from(height_px) * SEND_ROW_MIN_Y_RATIO
        })
        .map(|&(_, (_, y, _, _), _)| y)
        .min();
    let mut body: Vec<_> = lines
        .iter()
        .copied()
        .filter(|&(_, (x, y, _, bottom), _)| {
            let top = f64::from(y);
            top > f64::from(title_bottom) + TITLE_TO_BODY_GAP * scale
                && f64::from(bottom) - top >= MIN_TEXT_HEIGHT * scale
                // Draft text starts around the left edge of the header; own avatars sit to the
                // right of own-message bubbles.
                && f64::from(x) > left + DRAFT_LEFT_EXCLUSION * scale
                && f64::from(x) < layout.width - OWN_RIGHT_MARGIN.0 * scale
                && send_row.is_none_or(|row| top < f64::from(row) - SEND_ROW_BODY_GAP * scale)
        })
        .collect();
    body.sort_by_key(|&(_, (_, y, _, _), _)| y);
    let times = split_times(&body, center, scale);
    for (date, clock, time) in &times {
        let (left, ..) = body[*date].1;
        let (_, top, right, bottom) = body[*clock].1;
        body[*clock] = (time.as_str(), (left, top, right, bottom), time.as_str());
    }
    let mut index = 0;
    body.retain(|_| {
        index += 1;
        times.iter().all(|&(date, ..)| date != index - 1)
    });

    let mut messages = Vec::new();
    let mut shown_time = String::new();
    let mut nickname = None;
    let mut current: Option<(Message, i32, i32, Kind)> = None;
    for (index, &(pass1, (x, y, _, _), text)) in body.iter().enumerate() {
        let text = text.trim_matches(names::foundation_horizontal_whitespace);
        let pass1 = pass1.trim_matches(names::foundation_horizontal_whitespace);
        let kind = layout.classify(&body, index, left, center, picture);
        if let Some((message, last_y, last_left, column)) = current.as_mut() {
            let close_vertically = f64::from(y) - f64::from(*last_y) <= BUBBLE_LINE_GAP * scale;
            // Wrapped continuation lines inside an own bubble are left-aligned with the first
            // line and shorter, so their right edge falls left of OWN_RIGHT_MARGIN.
            let own_continuation = *column == Kind::Mine
                && kind == Kind::Unknown
                && (f64::from(x) - f64::from(*last_left)).abs()
                    <= OWN_CONTINUATION_LEFT_TOLERANCE * scale;
            if close_vertically && (*column == kind || own_continuation) {
                append_message_line(&mut message.text, text);
                append_message_line(&mut message.pass1_text, pass1);
                *last_y = y;
                continue;
            }
        }
        if let Some((message, _, _, _)) = current.take() {
            messages.push(message);
        }
        match kind {
            Kind::Time => {
                shown_time = time::clean(pass1);
                nickname = None;
            }
            Kind::Nickname => nickname = Some(pass1),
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
                        pass1_text: pass1.to_owned(),
                        shown_time: shown_time.clone(),
                    },
                    y,
                    x,
                    kind,
                ));
            }
            Kind::Unknown => {}
        }
    }
    if let Some((message, _, _, _)) = current {
        messages.push(message);
    }
    messages.retain(|message| {
        (message.from_me || message.sender.is_some()) && has_message_text(&message.text)
    });
    Some(ChatView {
        chat,
        is_group,
        sidebar_name: picture.is_some(),
        messages,
    })
}

/// A recognizer can return the day and the clock of one separator as two lines. Returns the positions of both and the
/// joined text.
fn split_times(body: &[ReadLine<'_>], center: f64, scale: f64) -> Vec<(usize, usize, String)> {
    let times: Vec<_> = body
        .iter()
        .enumerate()
        .filter(|(_, (text, ..))| time::looks_like_time(text))
        .map(|(index, &(text, bounds, _))| (index, time::clean(text), bounds))
        .collect();
    times
        .iter()
        .filter(|(_, text, _)| text.chars().all(|c| c.is_ascii_digit() || c == ':'))
        .filter_map(|(clock, text, (left, top, right, bottom))| {
            let mut before = times.iter().filter(|(_, day, date)| {
                let middle = |top: i32, bottom: i32| f64::from(top + bottom) / 2.0;
                let gap = f64::from(left - date.2);
                !day.contains(':')
                    && (middle(date.1, date.3) - middle(*top, *bottom)).abs() <= 4.0 * scale
                    && (-2.0 * scale..=12.0 * scale).contains(&gap)
                    && (middle(date.0, *right) - center).abs() < TIME_CENTER_TOLERANCE * scale
            });
            match (before.next(), before.next()) {
                (Some((date, day, _)), None) => Some((*date, *clock, format!("{day} {text}"))),
                _ => None,
            }
        })
        .collect()
}

fn append_message_line(message: &mut String, line: &str) {
    if line != PRIVATE_KEY_PLACEHOLDER || message.rsplit('\n').next() != Some(PRIVATE_KEY_PLACEHOLDER) {
        message.push('\n');
        message.push_str(line);
    }
}

fn has_message_text(text: &str) -> bool {
    text.lines().any(|line| {
        !matches!(
            line.trim(),
            "" | "[图片]" | "[语音]" | "［图片］" | "［语音］"
        )
    })
}
