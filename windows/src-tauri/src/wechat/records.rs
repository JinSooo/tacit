use super::{names, time, ChatView, Message};
use crate::record::{Capture, Record, RecordContext};
use crate::redaction::{redact_record, PRIVATE_KEY_PLACEHOLDER};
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
        &message.pass1_text,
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
    /// Wait for a usable separator before adding a message to either deduplication cache.
    pub fn records<Tz: TimeZone>(
        &mut self,
        mut view: ChatView,
        device: &str,
        now: &DateTime<Tz>,
    ) -> Vec<Record> {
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
        let mut latest = None;
        let mut dated = Vec::new();
        for message in view.messages.into_iter().rev() {
            let Some(at) = time::resolve(&message.shown_time, now) else { continue };
            let start = at.timestamp_millis();
            if latest.is_some_and(|later| start > later) { continue; }
            latest = Some(start);
            dated.push((message, start));
        }
        for (message, start) in dated.into_iter().rev() {
            // A direct chat's peer is fixed by its cluster. The winning display spelling may
            // change, so only the outgoing fingerprint should include that spelling.
            let sender = if view.is_group || message.from_me {
                sender_key(&message)
            } else {
                ""
            };
            let local = digest(&cluster_key, sender, &message.pass1_text, &message.shown_time);
            if !self.remember(local) {
                continue;
            }
            let group = (cluster, sender.to_owned(), message.shown_time.clone());
            let recent = self.recent.entry(group).or_default();
            if recent
                .iter()
                .any(|text| names::same_text(text, &message.pass1_text))
            {
                continue;
            }
            recent.push(message.pass1_text.clone());
            if self.recent.len() > RECENT_GROUP_LIMIT {
                self.recent.clear();
            }
            records.push(make_record(&chat, view.is_group, message, device, start));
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

fn make_record(
    chat: &str,
    is_group: bool,
    message: Message,
    device: &str,
    start: i64,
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
    let source_ref = fingerprint(chat, &message);
    let redactions = message.text.matches(PRIVATE_KEY_PLACEHOLDER).count() as u64;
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
        message.text,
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
