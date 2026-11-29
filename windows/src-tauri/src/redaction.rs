use crate::record::{clamp_title, Record, MAX_TITLE_CHARS};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use fancy_regex::{Captures, Regex};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::OnceLock;

const PLACEHOLDER_PREFIX: &str = "[已脱敏:";
const PRIVATE_KEY_PLACEHOLDER: &str = "[已脱敏:私钥]";

#[derive(Clone, Copy, Default)]
pub(crate) struct ScreenTextByte {
    pub ocr: bool,
    pub redaction_start: bool,
}

fn private_key_markers() -> &'static Regex {
    static MARKERS: OnceLock<Regex> = OnceLock::new();
    MARKERS.get_or_init(|| {
        Regex::new(r"-----(BEGIN|END) ((?:[A-Z0-9]+ )*PRIVATE KEY)-----").expect("static regex")
    })
}

fn is_pem_body_line(line: &str) -> bool {
    !line.is_empty()
        && line
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

pub(crate) type PrivateKeyLine = [u8; 32];

pub(crate) struct PrivateKeyRead {
    pub chunks: Vec<PrivateKeyChunk>,
    pub key_lines: HashSet<PrivateKeyLine>,
}

pub(crate) struct PrivateKeyChunk {
    pub text: String,
    pub redactions: u64,
}

/// Scrub one read while preserving the boundaries of its draft fields or OCR messages.
pub(crate) fn redact_private_key_read(
    chunks: impl IntoIterator<Item = impl AsRef<str>>,
) -> Option<PrivateKeyRead> {
    let mut input = String::new();
    let mut spans = Vec::new();
    for chunk in chunks {
        let chunk = chunk.as_ref();
        if !input.is_empty() && !chunk.is_empty() {
            input.push('\n');
        }
        let start = input.len();
        input.push_str(chunk);
        spans.push(start..input.len());
    }
    let ranges = captured_private_key_ranges(&input);
    if ranges.is_empty() {
        return None;
    }
    let key_lines: HashSet<_> = ranges
        .iter()
        .flat_map(|range| input[range.clone()].lines())
        .filter_map(private_key_line)
        .collect();
    let chunks = spans
        .into_iter()
        .map(|span| {
            let mut text = String::new();
            let mut redactions = 0;
            let mut cursor = span.start;
            let first = ranges.partition_point(|range| range.end <= span.start);
            for range in ranges[first..]
                .iter()
                .take_while(|range| range.start < span.end)
            {
                text.push_str(&input[cursor..range.start.max(span.start)]);
                if range.start >= span.start {
                    text.push_str(PRIVATE_KEY_PLACEHOLDER);
                    redactions += 1;
                }
                cursor = range.end.min(span.end);
            }
            text.push_str(&input[cursor..span.end]);
            if !key_lines.is_empty() {
                text = text
                    .split('\n')
                    .filter(|line| {
                        private_key_line(line).is_none_or(|hash| !key_lines.contains(&hash))
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
            }
            PrivateKeyChunk { text, redactions }
        })
        .collect();
    Some(PrivateKeyRead { chunks, key_lines })
}

/// Recognize long base64 lines so earlier sightings of the same material can be purged.
pub(crate) fn private_key_line(line: &str) -> Option<PrivateKeyLine> {
    let line = line.trim_end_matches('\r');
    (line.len() >= 16 && is_pem_body_line(line)).then(|| Sha256::digest(line.as_bytes()).into())
}

/// Find complete and partial PEM blocks within a single captured text.
fn captured_private_key_ranges(input: &str) -> Vec<Range<usize>> {
    if !input.contains("PRIVATE KEY-----") {
        return Vec::new();
    }
    let mut ranges: Vec<Range<usize>> = Vec::new();
    let mut open = Vec::new();
    let mut markers = private_key_markers().captures_iter(input).flatten().peekable();
    while let Some(marker) = markers.next() {
        let whole = marker.get(0).unwrap();
        let kind = marker.get(2).unwrap().as_str();
        if &marker[1] == "BEGIN" {
            open.push((kind, whole.start()));
        } else if let Some(&(expected, start)) = open.last() {
            if expected == kind {
                open.pop();
                if open.is_empty() {
                    ranges.push(start..whole.end());
                }
            }
        } else {
            let lower_bound = ranges.last().map_or(0, |range| range.end);
            let mut start = line_start(input, lower_bound, whole.start());
            while start > lower_bound {
                let previous = line_start(input, lower_bound, start - 1);
                let line = input[previous..start - 1].trim_end_matches('\r');
                if line.len() < 16 || !is_pem_body_line(line) {
                    break;
                }
                start = previous;
            }
            let line_end = input[whole.end()..]
                .find('\n')
                .map_or(input.len(), |offset| whole.end() + offset);
            // Leave another delimiter on the same line for the next iteration.
            let end = if markers
                .peek()
                .is_some_and(|next| next.get(0).unwrap().start() < line_end)
            {
                whole.end()
            } else {
                line_end
            };
            ranges.push(start..end);
        }
    }
    if let Some(&(_, start)) = open.first() {
        let lower_bound = ranges.last().map_or(0, |range| range.end);
        ranges.push(line_start(input, lower_bound, start)..input.len());
    }
    ranges
}

fn line_start(input: &str, lower_bound: usize, at: usize) -> usize {
    input[lower_bound..at]
        .rfind('\n')
        .map_or(lower_bound, |offset| lower_bound + offset + 1)
}

fn redact_captured_private_keys(
    input: &str,
    screen_bytes: &mut Option<Vec<ScreenTextByte>>,
) -> Option<(String, u64)> {
    let ranges = captured_private_key_ranges(input);
    if ranges.is_empty() {
        return None;
    }
    let count = ranges.len() as u64;
    let mut output = String::with_capacity(input.len());
    let mut updated = screen_bytes.as_ref().map(|_| Vec::with_capacity(input.len()));
    let mut cursor = 0;
    for range in ranges {
        output.push_str(&input[cursor..range.start]);
        output.push_str(PRIVATE_KEY_PLACEHOLDER);
        if let (Some(bytes), Some(updated)) = (screen_bytes.as_ref(), updated.as_mut()) {
            updated.extend_from_slice(&bytes[cursor..range.start]);
            updated.resize(
                updated.len() + PRIVATE_KEY_PLACEHOLDER.len(),
                ScreenTextByte {
                    ocr: bytes[range.clone()].iter().any(|byte| byte.ocr),
                    redaction_start: false,
                },
            );
        }
        cursor = range.end;
    }
    output.push_str(&input[cursor..]);
    if let (Some(bytes), Some(mut updated)) = (screen_bytes.as_ref(), updated) {
        updated.extend_from_slice(&bytes[cursor..]);
        *screen_bytes = Some(updated);
    }
    Some((output, count))
}

struct Patterns {
    auth_basic: Regex,
    simple: Vec<(&'static str, Regex)>,
    map_key: Regex,
    bearer: Regex,
    standalone_basic: Regex,
    url_password: Regex,
    url_creds: Regex,
    assignment: Regex,
    account_pair: Regex,
    short_password: Regex,
    login_line: Regex,
    single_line: Regex,
    login_context: Regex,
    clip_exclusions: Vec<Regex>,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let re = |p: &str| Regex::new(p).unwrap_or_else(|e| panic!("invalid regex {p}: {e}"));
        Patterns {
            auth_basic: re(r"(?i)(\b(?:Proxy-)?Authorization:[ \t]*Basic[ \t]+)[A-Za-z0-9+/]+=*"),
            simple: vec![
                ("私钥", re(r"-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----")),
                ("AWS", re(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b")),
                ("GitHub", re(r"\b(?:gh[pors]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b")),
                ("Anthropic", re(r"\bsk-ant-[A-Za-z0-9_-]{16,}")),
                ("OpenAI", re(r"\bsk-(?!ant-)[A-Za-z0-9_-]{16,}")),
                ("Slack", re(r"\bxox[a-z]-[A-Za-z0-9-]{10,}")),
                ("Stripe", re(r"\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}")),
                ("Google", re(r"\bAIza[0-9A-Za-z_-]{35}")),
                ("GitLab", re(r"\bglpat-[A-Za-z0-9_-]{20,}")),
                ("HuggingFace", re(r"\bhf_[A-Za-z0-9]{30,}\b")),
                ("JWT", re(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}\b")),
            ],
            map_key: re(r"(?i)([?&](?:amp;)?tk=)[a-f0-9]{32}(?![a-f0-9])"),
            bearer: re(r"(?i)(\b(?:Bearer|Token)\s+)[A-Za-z0-9._~+/\-]{16,}=*"),
            standalone_basic: re(r"(\bBasic[ \t]+)([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])"),
            url_password: re(r"(?i)(\b[a-z][a-z0-9+.-]*://[^\s/@:]+:)([^\s/@]+)(@)"),
            url_creds: re(r"(?i)(\b(?:https?|wss?|socks(?:4a?|5h?)?)://)[^\s/@:?#]+(@)(?=[^\s/@?#])"),
            assignment: re(
                r#"(?i)((?:["']?)(?:password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|secret|client_secret)["']?\s*[:=]\s*)(["']?)([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{16,})\2"#,
            ),
            account_pair: re(
                r"(?i)((?:账号|帐号|账户|用户名|\busername|\baccount)[ \t]*(?:[/／][ \t]*)?(?:密码|口令|password|passwd|pwd)[ \t]*(?:是|为)?[ \t]*[:：=][ \t\r\n]*)([^\s/／:：=]{1,128}(?:[ \t]*[/／][ \t]*|[ \t]+|\r?\n[ \t]*))([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{1,128})",
            ),
            short_password: re(
                r#"(?i)((?:\b(?:password|passwd|pwd)\b|密码|口令)["']?[ \t]*(?:[:：=]|为[:：]?|是[:：]?|\r?\n)[ \t]*)(["']?)([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{4,128})\2"#,
            ),
            login_line: re(
                r"(?i)(https?\\?[ \t\r\n]*:[ \t\r\n]*//[^\s]+[ \t\r\n]+)((?!https?://)[^\s]{1,64})([ \t\r\n]+)((?!https?://)[A-Za-z0-9_+/.=~%!@#$^&*?:\-]{8,128})",
            ),
            single_line: re(r"(^|\n)([ \t]*)([^\s\n]+)([ \t]*)(?=\r?\n|$)"),
            login_context: re(r"(?i)账号|帐号|用户名|密码|口令|\b(?:password|login|sign in)\b"),
            clip_exclusions: vec![
                re(r"(?i)^(?:[a-z][a-z0-9+.-]*://|www\.)"),
                re(r"^[^@]+@[^@]+\.[^@]+$"),
                re(r"(?i)^(?:[a-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/])"),
                re(r#"^[^\\/:*?"<>|]+(?:[\\/][^\\/:*?"<>|]+)+$"#),
                re(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"),
                re(r"\.[A-Za-z][A-Za-z0-9]{0,5}$"),
                re(r"^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+$"),
                re(r"^(?:[A-Za-z]+|[0-9]+)$"),
            ],
        }
    })
}

fn replace_with<F>(
    input: &str,
    regex: &Regex,
    screen_bytes: &mut Option<Vec<ScreenTextByte>>,
    mut transform: F,
) -> (String, u64)
where
    F: FnMut(&Captures<'_>, usize, usize) -> Option<String>,
{
    let mut output = String::with_capacity(input.len());
    let mut last = 0usize;
    let mut count = 0u64;
    let mut search_from = 0usize;
    let mut updated_bytes = None;

    while search_from <= input.len() {
        let next = match regex.captures_from_pos(input, search_from) {
            Ok(Some(caps)) => caps,
            _ => break,
        };
        let Some(whole) = next.get(0) else { break };
        let start = whole.start();
        let end = whole.end();

        if let Some(replacement) = transform(&next, start, end) {
            if let Some(bytes) = screen_bytes.as_ref() {
                let updated = updated_bytes.get_or_insert_with(|| Vec::with_capacity(input.len()));
                updated.extend_from_slice(&bytes[last..start]);
                // Every transform inserts one placeholder and may preserve a prefix and suffix
                // of the matched text (for example the URL around a password).
                let marker = replacement
                    .rfind(PLACEHOLDER_PREFIX)
                    .expect("redaction placeholder");
                let marker_end =
                    marker + replacement[marker..].find(']').expect("placeholder end") + 1;
                let suffix = replacement.len() - marker_end;
                updated.extend_from_slice(&bytes[start..start + marker]);
                let ocr = bytes[start + marker..end - suffix]
                    .iter()
                    .any(|byte| byte.ocr);
                let marker_start = updated.len();
                updated.resize(
                    marker_start + marker_end - marker,
                    ScreenTextByte {
                        ocr,
                        redaction_start: false,
                    },
                );
                updated[marker_start].redaction_start = true;
                updated.extend_from_slice(&bytes[end - suffix..end]);
            }
            output.push_str(&input[last..start]);
            output.push_str(&replacement);
            last = end;
            count += 1;
        }

        if end == search_from {
            // Guard against zero-width match loops.
            if let Some(ch) = input[search_from..].chars().next() {
                search_from += ch.len_utf8();
            } else {
                break;
            }
        } else {
            search_from = end;
        }
    }

    output.push_str(&input[last..]);
    if let Some(mut updated) = updated_bytes {
        updated.extend_from_slice(&screen_bytes.as_ref().unwrap()[last..]);
        *screen_bytes = Some(updated);
    }
    (output, count)
}

fn char_classes(value: &str) -> usize {
    let mut lower = false;
    let mut upper = false;
    let mut digit = false;
    let mut other = false;
    for ch in value.chars() {
        if ch.is_ascii_lowercase() {
            lower = true;
        } else if ch.is_ascii_uppercase() {
            upper = true;
        } else if ch.is_ascii_digit() {
            digit = true;
        } else {
            other = true;
        }
    }
    usize::from(lower) + usize::from(upper) + usize::from(digit) + usize::from(other)
}

pub fn shannon_entropy(value: &str) -> f64 {
    let len = value.chars().count();
    if len == 0 {
        return 0.0;
    }
    let mut counts: HashMap<char, usize> = HashMap::new();
    for ch in value.chars() {
        *counts.entry(ch).or_insert(0) += 1;
    }
    let total = len as f64;
    counts.values().fold(0.0, |sum, &n| {
        let p = (n as f64) / total;
        sum - p * p.log2()
    })
}

pub fn is_clipboard_password(value: &str) -> bool {
    let len = value.len();
    if !(8..=64).contains(&len) || !value.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return false;
    }
    let p = patterns();
    if p.clip_exclusions
        .iter()
        .any(|re| re.is_match(value).unwrap_or(false))
    {
        return false;
    }
    char_classes(value) >= 3
}

fn slice_char_window(text: &str, match_start_byte: usize, match_end_byte: usize) -> &str {
    let before = &text[..match_start_byte];
    let start_byte = before
        .char_indices()
        .rev()
        .nth(299)
        .map(|(idx, _)| idx)
        .unwrap_or(0);
    let after = &text[match_end_byte..];
    let end_byte = after
        .char_indices()
        .nth(100)
        .map(|(idx, _)| match_end_byte + idx)
        .unwrap_or(text.len());
    &text[start_byte..end_byte]
}

/// Redact secrets in a string, matching `hub/src/redact.ts` and `schema/fixtures/redaction.json`.
pub fn redact_string(input: &str) -> (String, u64) {
    redact_with_screen_bytes(input, &mut None)
}

/// Redact a captured string that may start or end inside a private key.
pub(crate) fn redact_captured_string(input: &str) -> (String, u64) {
    let Some((text, count)) = redact_captured_private_keys(input, &mut None) else {
        return redact_string(input);
    };
    let (text, other_count) = redact_string(&text);
    (text, count + other_count)
}

/// Redact the whole screen body and carry the source of each byte through the replacements so
/// that the caller can split it into records with independent capture and redaction metadata.
pub(crate) fn redact_screen_text(
    input: &str,
    ocr_ranges: Vec<Range<usize>>,
) -> (String, Vec<ScreenTextByte>) {
    let mut bytes = vec![ScreenTextByte::default(); input.len()];
    for range in ocr_ranges {
        for byte in &mut bytes[range] {
            byte.ocr = true;
        }
    }
    let mut screen_bytes = Some(bytes);
    let pem_redacted = redact_captured_private_keys(input, &mut screen_bytes);
    let input = pem_redacted.as_ref().map_or(input, |(text, _)| text.as_str());
    let (text, _) = redact_with_screen_bytes(input, &mut screen_bytes);
    let mut bytes = screen_bytes.unwrap();
    // Mark only the placeholders that survived line deduplication, including those
    // inserted before buffering. The split uses these positions for per-record counts.
    for (start, _) in text.match_indices(PRIVATE_KEY_PLACEHOLDER) {
        bytes[start].redaction_start = true;
    }
    (text, bytes)
}

fn redact_with_screen_bytes(
    input: &str,
    screen_bytes: &mut Option<Vec<ScreenTextByte>>,
) -> (String, u64) {
    if input.is_empty() {
        return (String::new(), 0);
    }
    let p = patterns();
    let mut count = 0u64;

    let (mut text, c) = replace_with(input, &p.auth_basic, screen_bytes, |caps, _, _| {
        Some(format!("{}[已脱敏:Basic]", caps.get(1)?.as_str()))
    });
    count += c;

    for (label, regex) in &p.simple {
        let (next, c) = replace_with(&text, regex, screen_bytes, |_, _, _| {
            Some(format!("[已脱敏:{label}]"))
        });
        text = next;
        count += c;
    }

    let (next, c) = replace_with(&text, &p.map_key, screen_bytes, |caps, _, _| {
        Some(format!("{}[已脱敏:地图密钥]", caps.get(1)?.as_str()))
    });
    text = next;
    count += c;

    let (next, c) = replace_with(&text, &p.bearer, screen_bytes, |caps, _, _| {
        Some(format!("{}[已脱敏:Bearer]", caps.get(1)?.as_str()))
    });
    text = next;
    count += c;

    let (next, c) = replace_with(&text, &p.standalone_basic, screen_bytes, |caps, _, _| {
        let value = caps.get(2)?.as_str();
        if value.len() % 4 != 0 {
            return None;
        }
        let decoded_bytes = BASE64_STANDARD.decode(value).ok()?;
        let decoded = String::from_utf8(decoded_bytes).ok()?;
        if !decoded.contains(':')
            || decoded
                .chars()
                .any(|ch| (ch as u32) < 0x20 || (ch as u32) == 0x7f || ch == '\u{fffd}')
        {
            return None;
        }
        Some(format!("{}[已脱敏:Basic]", caps.get(1)?.as_str()))
    });
    text = next;
    count += c;

    let (next, c) = replace_with(&text, &p.url_password, screen_bytes, |caps, _, _| {
        Some(format!(
            "{}[已脱敏:URL密码]{}",
            caps.get(1)?.as_str(),
            caps.get(3)?.as_str()
        ))
    });
    text = next;
    count += c;

    let (next, c) = replace_with(&text, &p.url_creds, screen_bytes, |caps, _, _| {
        Some(format!(
            "{}[已脱敏:URL凭据]{}",
            caps.get(1)?.as_str(),
            caps.get(2)?.as_str()
        ))
    });
    text = next;
    count += c;

    let (next, c) = replace_with(&text, &p.assignment, screen_bytes, |caps, _, _| {
        let value = caps.get(3)?.as_str();
        if char_classes(value) >= 2 && shannon_entropy(value) >= 3.5 {
            let quote = caps.get(2)?.as_str();
            Some(format!(
                "{}{}[已脱敏:赋值密钥]{}",
                caps.get(1)?.as_str(),
                quote,
                quote
            ))
        } else {
            None
        }
    });
    text = next;
    count += c;

    let (next, c) = replace_with(&text, &p.account_pair, screen_bytes, |caps, _, _| {
        Some(format!("{}[已脱敏:账号密码]", caps.get(1)?.as_str()))
    });
    text = next;
    count += c;

    let (next, c) = replace_with(&text, &p.short_password, screen_bytes, |caps, _, _| {
        let value = caps.get(3)?.as_str();
        if char_classes(value) >= 2 || value.bytes().all(|b| b.is_ascii_digit()) {
            let quote = caps.get(2)?.as_str();
            Some(format!(
                "{}{}[已脱敏:密码]{}",
                caps.get(1)?.as_str(),
                quote,
                quote
            ))
        } else {
            None
        }
    });
    text = next;
    count += c;

    let (next, c) = replace_with(&text, &p.login_line, screen_bytes, |caps, _, _| {
        let value = caps.get(4)?.as_str();
        if char_classes(value) >= 3 {
            Some(format!(
                "{}{}{}[已脱敏:密码]",
                caps.get(1)?.as_str(),
                caps.get(2)?.as_str(),
                caps.get(3)?.as_str()
            ))
        } else {
            None
        }
    });
    text = next;
    count += c;

    let snapshot = text.clone();
    let (next, c) = replace_with(&text, &p.single_line, screen_bytes, |caps, start, end| {
        let value = caps.get(3)?.as_str();
        if !is_clipboard_password(value) {
            return None;
        }
        let nearby = slice_char_window(&snapshot, start, end);
        if p.login_context.is_match(nearby).unwrap_or(false) {
            Some(format!(
                "{}{}[已脱敏:密码]{}",
                caps.get(1)?.as_str(),
                caps.get(2)?.as_str(),
                caps.get(4)?.as_str()
            ))
        } else {
            None
        }
    });
    count += c;
    (next, count)
}

fn redact_json_value(value: &serde_json::Value, count: &mut u64) -> serde_json::Value {
    match value {
        serde_json::Value::String(s) => {
            let (clean, c) = redact_string(s);
            *count += c;
            serde_json::Value::String(clean)
        }
        serde_json::Value::Array(items) => serde_json::Value::Array(
            items
                .iter()
                .map(|v| redact_json_value(v, count))
                .collect(),
        ),
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), redact_json_value(v, count)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Redact all string fields of a Record before persistence or network upload.
pub fn redact_record(input: &Record) -> Record {
    let mut record = input.clone();
    let mut count = 0u64;

    let clip_password: Option<String> = if matches!(
        input.source.as_str(),
        "mac.clipboard" | "windows.clipboard"
    ) {
        let candidate = input.body.trim();
        if is_clipboard_password(candidate) {
            Some(candidate.to_string())
        } else {
            None
        }
    } else {
        None
    };

    fn redact_text(value: &str, count: &mut u64) -> String {
        let (clean, c) = redact_string(value);
        *count += c;
        clean
    }

    fn redact_main(value: &str, clip_password: Option<&str>, count: &mut u64) -> String {
        let (clean, c) = redact_string(value);
        *count += c;
        if let Some(pw) = clip_password {
            let parts: Vec<&str> = clean.split(pw).collect();
            if parts.len() > 1 {
                *count += (parts.len() - 1) as u64;
                return parts.join("[已脱敏:密码]");
            }
        }
        clean
    }

    let redacted_title = redact_main(&record.title, clip_password.as_deref(), &mut count);
    record.title = clamp_title(&redacted_title, MAX_TITLE_CHARS);
    debug_assert!(record.title.chars().count() <= MAX_TITLE_CHARS);
    // WeChat only sees the visible part of a bubble and can receive either end of a PEM block.
    if record.source == "windows.wechat" {
        let (clean, c) = redact_captured_string(&record.body);
        record.body = clean;
        count += c;
    } else {
        record.body = redact_main(&record.body, clip_password.as_deref(), &mut count);
    }

    if let Some(ctx) = &mut record.context {
        ctx.app = ctx.app.as_deref().map(|s| redact_text(s, &mut count));
        ctx.window = ctx.window.as_deref().map(|s| redact_text(s, &mut count));
        ctx.url = ctx.url.as_deref().map(|s| redact_text(s, &mut count));
        ctx.repo = ctx.repo.as_deref().map(|s| redact_text(s, &mut count));
        ctx.cwd = ctx.cwd.as_deref().map(|s| redact_text(s, &mut count));
        ctx.chat = ctx.chat.as_deref().map(|s| redact_text(s, &mut count));
        ctx.place = ctx.place.as_deref().map(|s| redact_text(s, &mut count));
        if let Some(extra) = &mut ctx.extra {
            for val in extra.values_mut() {
                *val = redact_json_value(val, &mut count);
            }
        }
    }

    if let Some(people) = &mut record.people {
        for person in people.iter_mut() {
            *person = redact_text(person, &mut count);
        }
    }

    if let Some(media) = &mut record.media {
        for item in media.iter_mut() {
            item.path = redact_text(&item.path, &mut count);
        }
    }

    record.source_ref = record
        .source_ref
        .as_deref()
        .map(|s| redact_text(s, &mut count));

    let total = record.redactions.unwrap_or(0) + count;
    if total > 0 || record.redactions.is_some() {
        record.redactions = Some(total);
    }
    if count > 0 && record.sensitivity == "normal" {
        record.sensitivity = "redacted".to_string();
    }
    record
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::{Capture, RecordContext};
    use serde::Deserialize;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    #[derive(Deserialize)]
    struct Example {
        input: String,
        text: String,
        count: u64,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        strings: Vec<Example>,
        proxy_credentials: Vec<Example>,
        clipboard: Vec<Example>,
    }

    #[test]
    fn matches_shared_redaction_fixture() {
        let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../schema/fixtures/redaction.json");
        let raw = std::fs::read_to_string(&fixture_path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", fixture_path.display()));
        let fixture: Fixture = serde_json::from_str(&raw).unwrap();

        for ex in fixture.strings.iter().chain(fixture.proxy_credentials.iter()) {
            let (text, count) = redact_string(&ex.input);
            assert_eq!(text, ex.text, "text mismatch for input: {:?}", ex.input);
            assert_eq!(count, ex.count, "count mismatch for input: {:?}", ex.input);
            // One source span covering the whole input, not the list of its byte offsets.
            #[allow(clippy::single_range_in_vec_init)]
            let (screen_text, bytes) = redact_screen_text(&ex.input, vec![0..ex.input.len()]);
            assert_eq!(screen_text, ex.text);
            assert_eq!(bytes.len(), screen_text.len());
            assert!(bytes.iter().all(|byte| byte.ocr));
            let mut starts = bytes
                .iter()
                .enumerate()
                .filter(|(_, byte)| byte.redaction_start);
            assert_eq!(starts.clone().count() as u64, ex.count);
            assert!(starts.all(|(index, _)| screen_text[index..].starts_with(PLACEHOLDER_PREFIX)));
        }

        for ex in &fixture.clipboard {
            let rec = Record::new(
                "win-test0001".to_string(),
                "mac.clipboard".to_string(),
                "event".to_string(),
                1_794_000_000_000,
                None,
                None,
                ex.input.clone(),
                ex.input.clone(),
                Capture {
                    method: "api".to_string(),
                    confidence: None,
                },
            );
            let clean = redact_record(&rec);
            assert_eq!(clean.body, ex.text, "clipboard body mismatch for {:?}", ex.input);
            assert_eq!(
                clean.redactions.unwrap_or(0),
                ex.count,
                "clipboard count mismatch for {:?}",
                ex.input
            );
        }
    }

    #[test]
    fn redacts_context_and_preserves_private_sensitivity() {
        let fake = format!("ghp_{}", "aB3".repeat(12));
        let mut extra = BTreeMap::new();
        extra.insert("secret".to_string(), serde_json::Value::String(fake.clone()));
        let mut rec = Record::new(
            "win-test0001".to_string(),
            "windows.screen".to_string(),
            "span".to_string(),
            1_794_000_000_000,
            Some(1_794_000_020_000),
            Some(RecordContext {
                app: Some("notepad.exe".to_string()),
                window: Some(fake.clone()),
                url: None,
                repo: None,
                cwd: None,
                chat: None,
                place: None,
                extra: Some(extra),
            }),
            fake.clone(),
            fake.clone(),
            Capture {
                method: "api".to_string(),
                confidence: None,
            },
        );
        rec.people = Some(vec![fake.clone()]);
        rec.sensitivity = "private".to_string();
        rec.redactions = Some(2);

        let clean = redact_record(&rec);
        assert_eq!(clean.redactions, Some(7));
        assert_eq!(clean.sensitivity, "private");
        assert_eq!(
            clean.context.as_ref().unwrap().window.as_deref(),
            Some("[已脱敏:GitHub]")
        );
        assert_eq!(
            clean.context.as_ref().unwrap().extra.as_ref().unwrap()["secret"],
            serde_json::Value::String("[已脱敏:GitHub]".to_string())
        );
        assert_eq!(rec.body, fake);
    }

    #[test]
    fn redacts_long_title_before_clamping_to_200_chars() {
        // Case 1: 199-char title containing a short password whose replacement expands length > 200.
        let prefix = "文".repeat(185);
        let expanding_title = format!("{prefix} password=1234");
        assert!(expanding_title.chars().count() <= MAX_TITLE_CHARS);
        let rec1 = Record::new(
            "win-test0001".to_string(),
            "windows.screen".to_string(),
            "span".to_string(),
            1_794_000_000_000,
            Some(1_794_000_020_000),
            None,
            expanding_title,
            String::new(),
            Capture {
                method: "api".to_string(),
                confidence: None,
            },
        );
        let clean1 = redact_record(&rec1);
        assert!(
            clean1.title.chars().count() <= MAX_TITLE_CHARS,
            "redacted title exceeded 200 chars: {}",
            clean1.title.chars().count()
        );
        assert!(!clean1.title.contains("1234"));
        assert_eq!(clean1.sensitivity, "redacted");
        assert_eq!(clean1.redactions, Some(1));

        // Case 2: >200-char title with a secret starting near char 195 must be redacted before clamping.
        let secret = format!("ghp_{}", "xY9".repeat(12));
        let long_title = format!("{} {secret}", "文".repeat(192));
        let rec2 = Record::new(
            "win-test0001".to_string(),
            "windows.screen".to_string(),
            "span".to_string(),
            1_794_000_000_000,
            Some(1_794_000_020_000),
            None,
            long_title,
            String::new(),
            Capture {
                method: "api".to_string(),
                confidence: None,
            },
        );
        let clean2 = redact_record(&rec2);
        assert!(clean2.title.chars().count() <= MAX_TITLE_CHARS);
        assert!(!clean2.title.contains("ghp_"));
        assert_eq!(clean2.redactions, Some(1));
    }
}
