use super::{names, time, ChatView, Message};
use crate::record::{Capture, Record, RecordContext};
use crate::redaction::{redact_private_key_read, redact_record, PrivateKeyChunk};
use chrono::{DateTime, TimeZone};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt::Write;

const SOURCE: &str = "windows.wechat";
const APP: &str = "com.tencent.xinWeChat";
const SEEN_LIMIT: usize = 5000;
const SEEN_EVICT_COUNT: usize = 1000;
const RECENT_GROUP_LIMIT: usize = 2000;
const OWN_SENDER_KEY: &str = "\u{1}me";

fn sender_key(message: &Message) -> &str {
    if message.from_me {
        OWN_SENDER_KEY
    } else {
        message.sender.as_deref().unwrap_or_default()
    }
}

fn digest(chat: &str, sender: &str, text: &str, shown_time: &str) -> [u8; 12] {
    // Match WeChatLayout.fingerprint on Mac: UTF-8 parts separated by single NUL bytes.
    let payload = [chat, sender, &names::normalized(text), shown_time].join("\0");
    Sha256::digest(payload.as_bytes())[..12].try_into().unwrap()
}

/// Source reference shared with the Mac record format, including the `fp:` prefix.
pub fn fingerprint(chat: &str, message: &Message) -> String {
    let hash = digest(
        &names::key(chat),
        sender_key(message),
        &message.text,
        &message.shown_time,
    );
    let mut result = String::from("fp:");
    for byte in hash {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}

type RecentGroup = (usize, String, String);

/// In-memory chat spelling votes and deduplication for a single collector run.
#[derive(Default)]
pub struct RecordBuilder {
    names: names::ChatNameResolver,
    seen: HashSet<[u8; 12]>,
    seen_order: VecDeque<[u8; 12]>,
    recent: HashMap<RecentGroup, Vec<String>>,
}

impl RecordBuilder {
    /// Resolve the chat name, deduplicate the visible messages, and produce redacted records.
    /// Use the supplied local observation time when the separator cannot be resolved.
    pub fn records<Tz: TimeZone>(
        &mut self,
        mut view: ChatView,
        device: &str,
        now: &DateTime<Tz>,
    ) -> Vec<Record> {
        let mut scrubbed = view
            .messages
            .iter()
            .any(|message| message.text.contains("PRIVATE KEY-----"))
            .then(|| redact_private_key_read(view.messages.iter().map(|message| &message.text)))
            .flatten()
            .map(|read| read.chunks.into_iter());
        let (chat, cluster) = self.names.resolve(&view);
        let cluster_key = format!("#{cluster}");
        if !view.is_group && chat != view.chat {
            for message in &mut view.messages {
                if message.sender.as_deref() == Some(&view.chat) {
                    message.sender = Some(chat.clone());
                }
            }
        }

        let mut records = Vec::new();
        for message in view.messages {
            let redacted = scrubbed
                .as_mut()
                .and_then(Iterator::next)
                .filter(|chunk| chunk.text != message.text);
            // A direct chat's peer is fixed by its cluster. The winning display spelling may
            // change, so only the outgoing fingerprint should include that spelling.
            let sender = if view.is_group || message.from_me {
                sender_key(&message)
            } else {
                ""
            };
            let local = digest(&cluster_key, sender, &message.text, &message.shown_time);
            if !self.remember(local) {
                continue;
            }
            if let Some(chunk) = &redacted {
                if chunk.text.trim().is_empty() {
                    continue;
                }
            } else {
                let group = (cluster, sender.to_owned(), message.shown_time.clone());
                let recent = self.recent.entry(group).or_default();
                if recent.iter().any(|text| names::same_text(text, &message.text)) {
                    continue;
                }
                recent.push(message.text.clone());
                if self.recent.len() > RECENT_GROUP_LIMIT {
                    self.recent.clear();
                }
            }
            records.push(make_record(&chat, view.is_group, message, device, now, redacted));
        }
        records
    }

    fn remember(&mut self, hash: [u8; 12]) -> bool {
        if !self.seen.insert(hash) {
            return false;
        }
        self.seen_order.push_back(hash);
        if self.seen_order.len() > SEEN_LIMIT {
            for old in self.seen_order.drain(..SEEN_EVICT_COUNT) {
                self.seen.remove(&old);
            }
        }
        true
    }
}

fn make_record<Tz: TimeZone>(
    chat: &str,
    is_group: bool,
    message: Message,
    device: &str,
    now: &DateTime<Tz>,
    redacted: Option<PrivateKeyChunk>,
) -> Record {
    let sender = if message.from_me {
        "我"
    } else {
        message.sender.as_deref().unwrap_or_default()
    };
    let mut extra = BTreeMap::from([
        ("sender".into(), json!(sender)),
        ("from_me".into(), json!(u8::from(message.from_me))),
        ("group".into(), json!(u8::from(is_group))),
    ]);
    if !message.shown_time.is_empty() {
        extra.insert("shown_time".into(), json!(message.shown_time));
    }
    let start = time::resolve(&message.shown_time, now)
        .map_or_else(|| now.timestamp_millis(), |at| at.timestamp_millis());
    // Use the original message identity for compatibility with the Mac source.
    let source_ref = fingerprint(chat, &message);
    let (body, redactions) = redacted.map_or((message.text, 0), |chunk| (chunk.text, chunk.redactions));
    let mut record = Record::new(
        device.to_owned(),
        SOURCE.to_owned(),
        "event".to_owned(),
        start,
        None,
        Some(RecordContext {
            app: Some(APP.to_owned()),
            window: None,
            url: None,
            repo: None,
            cwd: None,
            chat: Some(chat.to_owned()),
            place: None,
            extra: Some(extra),
        }),
        format!("微信 · {chat} · {sender}"),
        body,
        Capture {
            method: "ocr".to_owned(),
            confidence: Some(0.7),
        },
    );
    record.source_ref = Some(source_ref);
    if redactions > 0 {
        record.redactions = Some(redactions);
        record.sensitivity = "redacted".into();
    }
    redact_record(&record)
}
