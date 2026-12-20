use super::{names, times::WeChatTimes, ChatView, Message};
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
/// Screens are read every few seconds, so a misreading follows the previous read of the same message closely.
const REPEAT_WINDOW_MS: i64 = 30_000;
const OWN_SENDER_KEY: &str = "\u{1}me";

fn sender_key(message: &Message) -> &str {
    if message.from_me {
        OWN_SENDER_KEY
    } else {
        message.sender.as_deref().unwrap_or_default()
    }
}

fn local_sender(is_group: bool, message: &Message) -> &str {
    // A direct chat's peer is fixed by its cluster. The winning display spelling may
    // change, so only the outgoing fingerprint should include that spelling.
    if is_group || message.from_me {
        sender_key(message)
    } else {
        ""
    }
}

type Hash = [u8; 12];

fn digest(chat: &str, sender: &str, text: &str, separator: &str) -> Hash {
    // Match WeChatLayout.fingerprint on Mac: UTF-8 parts separated by single NUL bytes.
    let payload = [chat, sender, &names::normalized(text), separator].join("\0");
    Sha256::digest(payload.as_bytes())[..12].try_into().unwrap()
}

/// Source reference shared with the Mac record format, including the `fp:` prefix.
/// `separator` is the message's resolved local separator in `yyyy-MM-dd HH:mm` form.
pub fn fingerprint(chat: &str, message: &Message, separator: &str) -> String {
    source_ref(digest(
        &names::key(chat),
        sender_key(message),
        &message.pass1_text,
        separator,
    ))
}

fn source_ref(hash: Hash) -> String {
    let mut result = String::from("fp:");
    for byte in hash {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}

/// Chat cluster, sender and owning separator.
type RecentGroup = (usize, String, String);

struct Recent {
    chat: String,
    local: Hash,
    text: String,
    last_seen: i64,
}

/// In-memory chat spelling votes, remembered separators, and deduplication for a single run.
#[derive(Default)]
pub struct RecordBuilder {
    names: names::ChatNameResolver,
    times: WeChatTimes,
    seen: HashSet<Hash>,
    seen_order: VecDeque<Hash>,
    recent: HashMap<RecentGroup, Vec<Recent>>,
}

impl RecordBuilder {
    /// Resolve the chat name, date and deduplicate visible messages, and produce redacted records.
    pub fn records<Tz: TimeZone>(
        &mut self,
        mut view: ChatView,
        device: &str,
        now: &DateTime<Tz>,
    ) -> Vec<Record> {
        let (chat, cluster) = self.names.resolve(&view);
        self.times.merge_absorbed(cluster, |id| self.names.root(id));
        let cluster_key = format!("#{cluster}");
        if !view.is_group && chat != view.chat {
            for message in &mut view.messages {
                if message.sender.as_deref() == Some(&view.chat) {
                    message.sender = Some(chat.clone());
                }
            }
        }
        let is_group = view.is_group;
        let selected = view.sidebar_name && chat == view.chat;
        let seen_at = now.timestamp_millis();
        let rows: Vec<_> = self
            .times
            .date(&view, cluster, now)
            .into_iter()
            .map(|dated| {
                let sender = local_sender(is_group, &dated.message);
                let text = &dated.message.pass1_text;
                let local = digest(&cluster_key, sender, text, &dated.separator);
                (dated, local)
            })
            .collect();
        // While the original is still on screen, a similar bubble beside it is another message, and one earlier
        // message explains at most one bubble of this screen.
        let mut used: HashSet<Hash> = rows.iter().map(|&(_, local)| local).collect();
        let mut records = Vec::new();
        for (dated, local) in rows {
            let message = dated.message;
            let text = &message.pass1_text;
            let written = digest(&names::key(&chat), sender_key(&message), text, &dated.separator);
            let group = (
                cluster,
                local_sender(is_group, &message).to_owned(),
                dated.separator.clone(),
            );
            let recent = self.recent.get_mut(&group);
            // Send the first verified spelling even if the message was seen under an older spelling.
            if self.seen.contains(&written) || (!selected && self.seen.contains(&local)) {
                if let Some(same) = recent.and_then(|recent| {
                    recent.iter_mut().rfind(|recent| recent.local == local)
                }) {
                    same.last_seen = seen_at;
                }
                continue;
            }
            let mut similar = recent.into_iter().flatten().filter(|recent| {
                !used.contains(&recent.local)
                    && (!selected || recent.chat == chat)
                    && (0..=REPEAT_WINDOW_MS).contains(&(seen_at - recent.last_seen))
                    && names::same_recent_text(&recent.text, text)
            });
            if let (Some(same), None) = (similar.next(), similar.next()) {
                same.last_seen = seen_at;
                used.insert(same.local);
                continue;
            }
            self.remember(local);
            self.remember(written);
            let recent = self.recent.entry(group).or_default();
            let next = Recent { chat: chat.clone(), local, text: text.clone(), last_seen: seen_at };
            if let Some(previous) = recent.iter_mut().find(|previous| previous.local == local) {
                *previous = next;
            } else {
                recent.push(next);
            }
            if self.recent.len() > RECENT_GROUP_LIMIT {
                self.recent.clear();
            }
            records.push(make_record(
                &chat,
                is_group,
                selected,
                message,
                source_ref(written),
                device,
                dated.at * 1000,
            ));
        }
        records
    }

    fn remember(&mut self, hash: Hash) {
        if !self.seen.insert(hash) {
            return;
        }
        self.seen_order.push_back(hash);
        if self.seen_order.len() > SEEN_LIMIT {
            for old in self.seen_order.drain(..SEEN_EVICT_COUNT) {
                self.seen.remove(&old);
            }
        }
    }
}

fn make_record(
    chat: &str,
    is_group: bool,
    selected: bool,
    message: Message,
    source_ref: String,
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
    if selected {
        extra.insert("chat_name_source".into(), json!("selected_row"));
    }
    if !message.shown_time.is_empty() {
        extra.insert("shown_time".into(), json!(message.shown_time));
    }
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
