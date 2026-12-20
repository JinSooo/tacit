use chrono::{Duration, LocalResult, NaiveDate, NaiveDateTime, Offset, TimeZone};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

static HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?m)^·([^\n]+)\n[ \t]*(?:([0-9]{4})年([0-9]{1,2})月([0-9]{1,2})日|([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2}))[ \t]+([0-9]{1,2}):([0-9]{2})[ \t]*\n",
).unwrap()
});
static MEDIA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"\A\[(?:图片|视频|Image|Photo|Video)\] +[^ \t\n\r\x0C\x0B][^\n\r\x{85}\x{2028}\x{2029}]*\z",
).unwrap()
});

pub(super) struct Message {
    pub(super) sender: String,
    pub(super) time: i64,
    pub(super) minute: String,
    pub(super) body: String,
}

pub(super) fn kotlin_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || ('\u{1c}'..='\u{1f}').contains(&c)
}

fn export_space(c: char) -> bool {
    kotlin_space(c) || c == '\u{85}'
}

pub(super) fn parse(text: &str, zone: &impl TimeZone) -> Option<Vec<Message>> {
    let text = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .replace("\r\n", "\n");
    let mut headers = HEADER.captures_iter(&text).peekable();
    let first = headers.peek()?.get(0)?;
    if !text[..first.start()].trim_matches(export_space).is_empty() {
        return None;
    }
    let mut messages = Vec::new();
    while let Some(header) = headers.next() {
        let sender = header[1].trim_matches(export_space);
        if sender.is_empty() {
            return None;
        }
        let date = if header.get(2).is_some() { 2 } else { 5 };
        let year = header[date].parse().ok()?;
        let month = header[date + 1].parse().ok()?;
        let day = header[date + 2].parse().ok()?;
        let hour = header[8].parse().ok()?;
        let minute = header[9].parse().ok()?;
        let local = NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hour, minute, 0)?;
        let start = header.get(0)?.end();
        let end = headers
            .peek()
            .and_then(|next| next.get(0))
            .map_or(text.len(), |next| next.start());
        messages.push(Message {
            sender: sender.to_owned(),
            time: resolve(zone, local)?,
            minute: format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}"),
            body: text[start..end].trim_matches(export_space).to_owned(),
        });
    }
    Some(messages)
}

fn resolve(zone: &impl TimeZone, local: NaiveDateTime) -> Option<i64> {
    match zone.from_local_datetime(&local) {
        LocalResult::Single(date) | LocalResult::Ambiguous(date, _) => {
            Some(date.timestamp_millis())
        }
        LocalResult::None => {
            // For a skipped wall-clock minute, keep its minutes relative to the start of the gap.
            let before = (1..=48).find_map(|hours| {
                zone.from_local_datetime(&(local - Duration::hours(hours)))
                    .earliest()
            })?;
            Some(
                local.and_utc().timestamp_millis()
                    - i64::from(before.offset().fix().local_minus_utc()) * 1000,
            )
        }
    }
}

pub(super) fn skips_media(body: &str) -> bool {
    let mut lines = body
        .split(['\r', '\n'])
        .map(|line| line.trim_matches(kotlin_space))
        .filter(|line| !line.is_empty())
        .peekable();
    lines.peek().is_some() && lines.all(|line| MEDIA.is_match(line))
}

pub(super) fn source_ref(
    chat: &str,
    sender: &str,
    from_me: bool,
    minute: &str,
    body: &str,
    occurrence: usize,
) -> String {
    let chat: String = chat
        .chars()
        .filter(|&c| !(c.is_whitespace() && c != '\u{85}' || c == '\u{feff}'))
        .collect();
    let fields = [
        chat.as_str(),
        if from_me { "\u{1}me" } else { sender },
        minute,
        body,
        &occurrence.to_string(),
    ];
    format!(
        "wxf:{}",
        hex(&Sha256::digest(fields.join("\0").as_bytes())[..12])
    )
}

pub(super) fn speaker_key(sender: &str) -> String {
    hex(&Sha256::digest(sender.as_bytes()))
}

pub(super) fn batch_key(messages: &[Message]) -> String {
    let mut digest = Sha256::new();
    for message in messages {
        for field in [&message.sender, &message.minute, &message.body] {
            digest.update((field.len() as u32).to_be_bytes());
            digest.update(field.as_bytes());
        }
    }
    hex(&digest.finalize())
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut result = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}
