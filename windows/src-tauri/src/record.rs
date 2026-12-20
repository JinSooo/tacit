use chrono::{DateTime, FixedOffset, Local, SecondsFormat, TimeZone};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecordContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<BTreeMap<String, serde_json::Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MediaItem {
    pub path: String,
    pub kind: String,
    /// Absent for media without an expiry field, or explicitly null when audio is kept indefinitely.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Capture {
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Record {
    pub id: String,
    pub schema: u8,
    pub device: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub people: Option<Vec<String>>,
    pub kind: String,
    pub t_start: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub t_end: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<RecordContext>,
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<Vec<MediaItem>>,
    pub capture: Capture,
    pub sensitivity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redactions: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub corrects: Option<String>,
}

pub const MAX_TITLE_CHARS: usize = 200;

impl Record {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        device: String,
        source: String,
        kind: String,
        start_ms: i64,
        end_ms: Option<i64>,
        context: Option<RecordContext>,
        title: String,
        body: String,
        capture: Capture,
    ) -> Self {
        let normalized_title = if title.trim().is_empty() {
            "（无标题）".to_string()
        } else {
            title
        };
        Self {
            id: make_ulid(start_ms),
            schema: 1,
            device,
            source,
            source_ref: None,
            people: None,
            kind,
            t_start: format_local_iso(start_ms),
            t_end: end_ms.map(format_local_iso),
            context,
            title: normalized_title,
            body,
            media: None,
            capture,
            sensitivity: "normal".to_string(),
            redactions: None,
            corrects: None,
        }
    }
}

const ULID_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

struct UlidState {
    recent: HashMap<u64, [u8; 16]>,
    order: VecDeque<u64>,
}

impl UlidState {
    fn new() -> Self {
        Self {
            recent: HashMap::new(),
            order: VecDeque::new(),
        }
    }
}

fn ulid_state() -> &'static Mutex<UlidState> {
    static STATE: OnceLock<Mutex<UlidState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(UlidState::new()))
}

/// Generate a 26-char monotonic ULID for the given unix timestamp in milliseconds.
pub fn make_ulid(time_ms: i64) -> String {
    let time = if time_ms < 0 { 0u64 } else { time_ms as u64 };
    let mut state = ulid_state().lock().unwrap_or_else(|e| e.into_inner());
    let rand_digits = if let Some(last) = state.recent.get(&time) {
        let mut next = *last;
        let mut i = next.len();
        let mut carry = true;
        while i > 0 && carry {
            i -= 1;
            if next[i] == 31 {
                next[i] = 0;
            } else {
                next[i] += 1;
                carry = false;
            }
        }
        next
    } else {
        let mut rng = rand::thread_rng();
        let mut next = [0u8; 16];
        for digit in &mut next {
            *digit = rng.gen_range(0..32);
        }
        next[0] %= 16;
        next
    };

    if state.recent.insert(time, rand_digits).is_some() {
        state.order.retain(|&t| t != time);
    }
    state.order.push_back(time);
    while state.order.len() > 256 {
        if let Some(oldest) = state.order.pop_front() {
            state.recent.remove(&oldest);
        }
    }
    drop(state);

    let mut out = [0u8; 26];
    let mut t = time;
    for i in (0..10).rev() {
        out[i] = ULID_ALPHABET[(t % 32) as usize];
        t /= 32;
    }
    for (i, &d) in rand_digits.iter().enumerate() {
        out[10 + i] = ULID_ALPHABET[d as usize];
    }
    String::from_utf8(out.to_vec()).expect("ULID alphabet is ASCII")
}

/// Format unix milliseconds as RFC 3339 with the machine's local timezone offset.
pub fn format_local_iso(time_ms: i64) -> String {
    let utc = DateTime::from_timestamp_millis(time_ms).unwrap_or(DateTime::UNIX_EPOCH);
    let local: DateTime<Local> = utc.into();
    local.to_rfc3339_opts(SecondsFormat::Secs, false)
}

pub fn format_offset_iso(time_ms: i64, offset_secs: i32) -> String {
    let utc = DateTime::from_timestamp_millis(time_ms).unwrap_or(DateTime::UNIX_EPOCH);
    let tz = FixedOffset::east_opt(offset_secs)
        .unwrap_or_else(|| FixedOffset::east_opt(0).unwrap());
    tz.from_utc_datetime(&utc.naive_utc())
        .to_rfc3339_opts(SecondsFormat::Secs, false)
}

/// Truncate to `limit` Unicode scalar values without cutting an ASCII token in half.
pub fn capture_prefix(text: &str, limit: usize, suffix: &str) -> String {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    if chars.len() <= limit {
        return text.to_string();
    }
    let is_ascii_token = |c: char| (c as u32) > 32 && (c as u32) < 127;
    let mut end_idx = limit;
    if end_idx < chars.len() && is_ascii_token(chars[end_idx].1) {
        while end_idx > 0 && is_ascii_token(chars[end_idx - 1].1) {
            end_idx -= 1;
        }
    }
    let byte_end = if end_idx < chars.len() {
        chars[end_idx].0
    } else {
        text.len()
    };
    let prefix = &text[..byte_end];
    // Avoid leaving an unclosed PEM private key header if truncated inside one.
    if let Some(begin_pos) = prefix.rfind("-----BEGIN ") {
        if let Some(header_end_rel) = prefix[begin_pos..].find("PRIVATE KEY-----") {
            let after_header = begin_pos + header_end_rel + "PRIVATE KEY-----".len();
            if !prefix[after_header..].contains("-----END ") {
                return format!("{}{}", &prefix[..begin_pos], suffix);
            }
        }
    }
    format!("{prefix}{suffix}")
}

/// Collapse whitespace to single spaces and clamp to `max_chars` Unicode scalar values.
pub fn clamp_title(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let val = if collapsed.is_empty() {
        "（无标题）".to_string()
    } else {
        collapsed
    };
    let mut clamped = if val.chars().count() <= max_chars {
        val
    } else {
        capture_prefix(&val, max_chars.saturating_sub(1), "…")
    };
    if clamped.chars().count() > max_chars {
        clamped = clamped.chars().take(max_chars).collect();
    }
    clamped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shared_record_keeps_every_field() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../../schema/fixtures/mac-record.json")).unwrap();
        let record: Record = serde_json::from_value(sample.clone()).unwrap();
        assert_eq!(serde_json::to_value(record).unwrap(), sample);
    }

    #[test]
    fn existing_media_without_an_expiry_still_omits_it() {
        let expected = serde_json::json!({ "path": "manual/picture.png", "kind": "image" });
        let mut with_null = expected.clone();
        with_null["expires"] = serde_json::Value::Null;
        for input in [expected.clone(), with_null] {
            let item: MediaItem = serde_json::from_value(input).unwrap();
            assert_eq!(serde_json::to_value(item).unwrap(), expected);
        }
    }

    #[test]
    fn ulid_format_and_monotonic_order() {
        let t0 = 1_794_000_000_000i64;
        let a = make_ulid(t0);
        let b = make_ulid(t0 + 1000);
        assert_eq!(a.len(), 26);
        assert!(a.bytes().all(|c| ULID_ALPHABET.contains(&c)));
        assert!(a[..10] < b[..10]);

        let ids: Vec<String> = (0..500)
            .map(|i| {
                let _ = make_ulid(t0 + (i + 1) * 1000);
                make_ulid(t0)
            })
            .collect();
        for pair in ids.windows(2) {
            assert!(pair[0] < pair[1], "{} should be < {}", pair[0], pair[1]);
        }
    }

    #[test]
    fn offset_iso_has_explicit_offset() {
        let s = format_offset_iso(1_794_000_000_000, 8 * 3600);
        assert!(s.ends_with("+08:00"), "unexpected timestamp: {s}");
    }

    #[test]
    fn title_clamp_handles_empty_and_long() {
        assert_eq!(clamp_title("   \n\t ", 200), "（无标题）");
        let long = "长".repeat(300);
        assert_eq!(clamp_title(&long, 200).chars().count(), 200);
        assert!(clamp_title(&long, 200).ends_with('…'));
    }
}
