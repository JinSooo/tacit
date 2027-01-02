use crate::record::{clamp_title, Record, MAX_TITLE_CHARS};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use fancy_regex::{Captures, Regex};
use std::collections::HashMap;
use std::ops::Range;
use std::sync::OnceLock;

const PLACEHOLDER_PREFIX: &str = "[已脱敏:";
pub(crate) const PRIVATE_KEY_PLACEHOLDER: &str = "[已脱敏:私钥]";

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

pub(crate) fn read_has_private_key<'a>(mut texts: impl Iterator<Item = &'a str>) -> bool {
    texts.any(|text| {
        text.contains("PRIVATE KEY-----") && private_key_markers().is_match(text).unwrap_or(false)
    })
}

fn is_private_key_body(text: &str) -> bool {
    text.len() >= 16
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

fn push_masked_words(output: &mut String, text: &str) {
    for part in text.split_inclusive(char::is_whitespace) {
        let word = part.trim_end();
        output.push_str(if is_private_key_body(word) {
            PRIVATE_KEY_PLACEHOLDER
        } else {
            word
        });
        output.push_str(&part[word.len()..]);
    }
}

/// Apply only after a boundary has been found anywhere in this read.
pub(crate) fn mask_private_key_text(text: &str) -> String {
    static ADJACENT_MARKERS: OnceLock<Regex> = OnceLock::new();
    let adjacent_markers = ADJACENT_MARKERS.get_or_init(|| {
        Regex::new(r"\[已脱敏:私钥\](?:\p{White_Space}*\[已脱敏:私钥\])+").expect("static regex")
    });
    let text = text.replace("\r\n", "\n");
    let mut output = String::new();
    let mut previous_marker = false;
    let mut first_line = true;
    for line in text.split('\n') {
        let mut masked = String::new();
        let mut cursor = 0;
        for marker in private_key_markers().find_iter(line).flatten() {
            push_masked_words(&mut masked, &line[cursor..marker.start()]);
            masked.push_str(PRIVATE_KEY_PLACEHOLDER);
            cursor = marker.end();
        }
        push_masked_words(&mut masked, &line[cursor..]);
        let masked = adjacent_markers.replace_all(&masked, PRIVATE_KEY_PLACEHOLDER);
        let pure_marker = masked.trim() == PRIVATE_KEY_PLACEHOLDER;
        if pure_marker && previous_marker {
            continue;
        }
        if !first_line {
            output.push('\n');
        }
        first_line = false;
        previous_marker = pure_marker;
        output.push_str(if pure_marker { PRIVATE_KEY_PLACEHOLDER } else { &masked });
    }
    output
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
    wrapped_login_url: Regex,
    list_marker: Regex,
    single_line: Regex,
    login_context: Regex,
    clip_exclusions: Vec<Regex>,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let re = |p: &str| Regex::new(p).unwrap_or_else(|e| panic!("invalid regex {p}: {e}"));
        Patterns {
            auth_basic: re(r"(?i)((?<!(?-i:[A-Za-z0-9_]))(?:Proxy-)?Authorization:[ \t]*Basic[ \t]+)[A-Za-z0-9+/]+=*"),
            // ASCII word boundaries allow credentials immediately beside Han text.
            simple: vec![
                ("私钥", re(r"-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----")),
                ("AWS", re(r"(?<![A-Za-z0-9_])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9_])")),
                ("Tacit MCP", re(r"tacit_mcp_[A-Za-z0-9_-]{16,}")),
                ("GitHub", re(r"(?<![A-Za-z0-9_])(?:gh[pors]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_])")),
                ("Anthropic", re(r"(?<![A-Za-z0-9_])sk-ant-[A-Za-z0-9_-]{16,}")),
                ("OpenAI", re(r"(?<![A-Za-z0-9_])sk-(?!ant-)[A-Za-z0-9_-]{16,}")),
                ("Slack", re(r"(?<![A-Za-z0-9_])xox[a-z]-[A-Za-z0-9-]{10,}")),
                ("Stripe", re(r"(?<![A-Za-z0-9_])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}")),
                ("Google", re(r"(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{35}")),
                ("GitLab", re(r"(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,}")),
                ("HuggingFace", re(r"(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9_])")),
                ("JWT", re(r"(?<![A-Za-z0-9_])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_])")),
            ],
            map_key: re(r"(?i)([?&](?:amp;)?tk=)[a-f0-9]{32}(?![a-f0-9])"),
            bearer: re(r"(?i)((?<!(?-i:[A-Za-z0-9_]))(?:Bearer|Token)\s+)[A-Za-z0-9._~+/\-]{16,}=*"),
            standalone_basic: re(r"((?<![A-Za-z0-9_])Basic[ \t]+)([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])"),
            url_password: re(r"(?i)((?<!(?-i:[A-Za-z0-9_]))[a-z][a-z0-9+.-]*://[^\s/@:]+:)([^\s/@]+)(@)"),
            url_creds: re(r"(?i)((?<!(?-i:[A-Za-z0-9_]))(?:https?|wss?|socks(?:4a?|5h?)?)://)[^\s/@:?#]+(@)(?=[^\s/@?#])"),
            assignment: re(
                r#"(?i)((?:["']?)(?:password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|secret|client_secret)["']?\s*[:=]\s*)(["']?)([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{16,})\2"#,
            ),
            account_pair: re(
                r"(?i)((?:账号|帐号|账户|用户名|(?<!(?-i:[A-Za-z0-9_]))(?:username|account))[ \t]*(?:[/／][ \t]*)?(?:密码|口令|password|passwd|pwd)[ \t]*(?:是|为)?[ \t]*[:：=][ \t\r\n]*)([^\s/／:：=]{1,128}(?:[ \t]*[/／][ \t]*|[ \t]+|\r?\n[ \t]*))([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{1,128})",
            ),
            short_password: re(
                r#"(?i)((?:(?<!(?-i:[A-Za-z0-9_]))(?:password|passwd|pwd)(?!(?-i:[A-Za-z0-9_]))|密码|口令)["']?[ \t]*([:：=]|[为是][:：]?|\r?\n)[ \t]*)(["']?)([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{4,128})(?=([㐀-鿿]?))\3"#,
            ),
            login_line: re(
                r#"(?i)([(<"']?https?\\?[ \t\r\n]*:[ \t\r\n]*//[^\s]+[ \t\r\n]+)((?!https?://)[^\s㐀-鿿]{1,64})([ \t\r\n]+)((?!https?://)[A-Za-z0-9_+/.=~%!@#$^&*?:\-]{8,128})"#,
            ),
            wrapped_login_url: re(r#"^(?:\([\s\S]+\)|<[\s\S]+>|"[\s\S]+"|'[\s\S]+')[ \t\r\n]+$"#),
            list_marker: re(r"^(?:[-*+•]|[0-9]{1,9}[.)])$"),
            single_line: re(r"(^|\n)([ \t]*)([^\s\n]+)([ \t]*)(?=\r?\n|$)"),
            login_context: re(r"(?i)账号|帐号|用户名|密码|口令|(?<!(?-i:[A-Za-z0-9_]))(?:password|login|sign in)(?!(?-i:[A-Za-z0-9_]))"),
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

/// One English word, with optional hyphenated parts and a sentence-ending period.
fn is_plain_english_word(value: &str) -> bool {
    let value = value.strip_suffix('.').unwrap_or(value);
    let mut first = true;
    value.split('-').all(|part| {
        let mut chars = part.chars();
        let ok = match chars.next() {
            Some(c) if first && c.is_ascii_uppercase() => chars.all(|c| c.is_ascii_lowercase()) && part.len() > 1,
            Some(c) => c.is_ascii_lowercase() && chars.all(|c| c.is_ascii_lowercase()),
            None => false,
        };
        first = false;
        ok
    })
}

// Each rule sees the complete input from the previous pass. Build a new buffer only
// after the first accepted replacement and commit the text and source offsets together.
fn replace_with<F>(
    input: &mut String,
    regex: &Regex,
    screen_bytes: &mut Option<Vec<ScreenTextByte>>,
    mut transform: F,
) -> u64
where
    F: FnMut(&Captures<'_>, &str) -> Option<String>,
{
    let mut output = String::new();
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

        if let Some(replacement) = transform(&next, input) {
            if count == 0 {
                output.reserve(input.len());
            }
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

    if count == 0 {
        return 0;
    }
    output.push_str(&input[last..]);
    if let Some(mut updated) = updated_bytes {
        updated.extend_from_slice(&screen_bytes.as_ref().unwrap()[last..]);
        *screen_bytes = Some(updated);
    }
    *input = output;
    count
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
    let mut text = input.to_owned();
    let mut count = replace_with(&mut text, &p.auth_basic, screen_bytes, |caps, _| {
        Some(format!("{}[已脱敏:Basic]", caps.get(1)?.as_str()))
    });

    // 一个密钥紧贴着另一个时，前一个遮掉后后一个才露出边界；重复到不再变化。
    loop {
        let mut changed = false;
        for (label, regex) in &p.simple {
            let c = replace_with(&mut text, regex, screen_bytes, |_, _| {
                Some(format!("[已脱敏:{label}]"))
            });
            count += c;
            changed |= c > 0;
        }
        if !changed {
            break;
        }
    }

    count += replace_with(&mut text, &p.map_key, screen_bytes, |caps, _| {
        Some(format!("{}[已脱敏:地图密钥]", caps.get(1)?.as_str()))
    });

    count += replace_with(&mut text, &p.bearer, screen_bytes, |caps, _| {
        // 只有一个普通英文单词（the token responsibilities）是叙述，不是凭据。
        let prefix = caps.get(1)?;
        let whole = caps.get(0)?;
        if is_plain_english_word(&whole.as_str()[prefix.end() - whole.start()..]) {
            return None;
        }
        Some(format!("{}[已脱敏:Bearer]", prefix.as_str()))
    });

    count += replace_with(&mut text, &p.standalone_basic, screen_bytes, |caps, _| {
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

    count += replace_with(&mut text, &p.url_password, screen_bytes, |caps, _| {
        Some(format!(
            "{}[已脱敏:URL密码]{}",
            caps.get(1)?.as_str(),
            caps.get(3)?.as_str()
        ))
    });

    count += replace_with(&mut text, &p.url_creds, screen_bytes, |caps, _| {
        Some(format!(
            "{}[已脱敏:URL凭据]{}",
            caps.get(1)?.as_str(),
            caps.get(2)?.as_str()
        ))
    });

    count += replace_with(&mut text, &p.assignment, screen_bytes, |caps, _| {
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

    count += replace_with(&mut text, &p.account_pair, screen_bytes, |caps, _| {
        Some(format!("{}[已脱敏:账号密码]", caps.get(1)?.as_str()))
    });

    count += replace_with(&mut text, &p.short_password, screen_bytes, |caps, _| {
        let separator = caps.get(2)?.as_str();
        let following_han = caps.get(5)?.as_str();
        if matches!(separator, "是" | "为") && !following_han.is_empty() {
            return None;
        }
        let value = caps.get(4)?.as_str();
        if char_classes(value) >= 2 || value.bytes().all(|b| b.is_ascii_digit()) {
            let quote = caps.get(3)?.as_str();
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

    count += replace_with(&mut text, &p.login_line, screen_bytes, |caps, _| {
        let url = caps.get(1)?.as_str();
        let user = caps.get(2)?.as_str();
        let value = caps.get(4)?.as_str();
        if p.wrapped_login_url.is_match(url).unwrap_or(false)
            || p.list_marker.is_match(user).unwrap_or(false)
            || char_classes(value) < 3
        {
            return None;
        }
        Some(format!("{url}{user}{}[已脱敏:密码]", caps.get(3)?.as_str()))
    });

    count += replace_with(&mut text, &p.single_line, screen_bytes, |caps, input| {
        let value = caps.get(3)?.as_str();
        if !is_clipboard_password(value) {
            return None;
        }
        let whole = caps.get(0)?;
        let nearby = slice_char_window(input, whole.start(), whole.end());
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
    (text, count)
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
    record.body = redact_main(&record.body, clip_password.as_deref(), &mut count);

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
    struct ScreenRead {
        name: String,
        input: Vec<Vec<String>>,
        rows: Vec<Vec<String>>,
        count: usize,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        strings: Vec<Example>,
        proxy_credentials: Vec<Example>,
        ascii_boundaries: Vec<Example>,
        url_adjacent_passwords: Vec<Example>,
        clipboard: Vec<Example>,
        screen_reads: Vec<ScreenRead>,
    }

    #[test]
    fn skipped_matches_and_later_replacements_preserve_mixed_screen_sources() {
        let intro = "token responsibilities\n密码：garden\n登录密码：";
        let first = "1234";
        let second = "Exhibit!42";
        let input = format!("{intro}{first}\n{second}\n展厅");
        let marker = "[已脱敏:密码]";
        let expected = format!("{intro}{marker}\n{marker}\n展厅");
        let tail = input.find("展厅").unwrap();
        let (text, bytes) = redact_screen_text(&input, vec![intro.len()..intro.len() + 1, tail..input.len()]);
        assert_eq!(redact_string(&input), (expected.clone(), 2));
        assert_eq!(text, expected);
        assert_eq!(bytes.len(), text.len());
        let first = intro.len();
        let second = first + marker.len() + 1;
        let tail = second + marker.len() + 1;
        for (at, byte) in bytes.iter().enumerate() {
            assert_eq!(byte.ocr, (first..first + marker.len()).contains(&at) || at >= tail);
            assert_eq!(byte.redaction_start, at == first || at == second);
        }
    }

    #[test]
    fn matches_shared_redaction_fixture() {
        let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../schema/fixtures/redaction.json");
        let raw = std::fs::read_to_string(&fixture_path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", fixture_path.display()));
        let fixture: Fixture = serde_json::from_str(&raw).unwrap();

        for ex in fixture
            .strings
            .iter()
            .chain(&fixture.proxy_credentials)
            .chain(&fixture.ascii_boundaries)
            .chain(&fixture.url_adjacent_passwords)
        {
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

        for ex in &fixture.screen_reads {
            let rows = if read_has_private_key(ex.input.iter().flatten().map(String::as_str)) {
                ex.input
                    .iter()
                    .map(|field| {
                        if field.is_empty() {
                            return Vec::new();
                        }
                        mask_private_key_text(&field.join("\n"))
                            .split('\n')
                            .map(str::to_owned)
                            .collect()
                    })
                    .collect::<Vec<_>>()
            } else {
                ex.input.clone()
            };
            let count: usize = rows
                .iter()
                .flatten()
                .map(|row| row.matches(PRIVATE_KEY_PLACEHOLDER).count())
                .sum();
            assert_eq!(rows, ex.rows, "{}", ex.name);
            assert_eq!(count, ex.count, "{}", ex.name);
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
