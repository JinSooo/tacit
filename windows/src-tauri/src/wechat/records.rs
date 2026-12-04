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
const REMEMBERED_PER_CHAT_LIMIT: usize = 200;
const REMEMBERED_CHAT_LIMIT: usize = 200;
const LIVE_READ_WINDOW_SECS: i64 = 30;
const LIVE_SEPARATOR_WINDOW_SECS: i64 = 300;
const MIN_ANCHOR_GRAPHEMES: usize = 4;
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

fn digest(chat: &str, sender: &str, text: &str, separator: &str) -> [u8; 12] {
    // Match WeChatLayout.fingerprint on Mac: UTF-8 parts separated by single NUL bytes.
    let payload = [chat, sender, &names::normalized(text), separator].join("\0");
    Sha256::digest(payload.as_bytes())[..12].try_into().unwrap()
}

/// Source reference shared with the Mac record format, including the `fp:` prefix.
/// `separator` is the message's resolved local separator in `yyyy-MM-dd HH:mm` form.
pub fn fingerprint(chat: &str, message: &Message, separator: &str) -> String {
    let hash = digest(
        &names::key(chat),
        sender_key(message),
        &message.pass1_text,
        separator,
    );
    let mut result = String::from("fp:");
    for byte in hash {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}

type RecentGroup = (usize, String, String);

#[derive(Clone)]
struct ResolvedSeparator {
    key: String,
    shown_time: String,
    sec: i64,
}

#[derive(Clone)]
struct RememberedMessage {
    from_me: bool,
    sender: String,
    pass1_text: String,
    sep: ResolvedSeparator,
    start_sec: i64,
    group_order: usize,
}

impl RememberedMessage {
    fn matches(&self, is_group: bool, message: &Message) -> bool {
        self.from_me == message.from_me
            && self.sender == local_sender(is_group, message)
            && names::same_text(&self.pass1_text, &message.pass1_text)
    }
}

#[derive(Clone)]
struct TailRef {
    from_me: bool,
    sender: String,
    pass1_text: String,
    sep_key: String,
    sep_sec: i64,
}

impl TailRef {
    fn matches(&self, is_group: bool, message: &Message, sep_key: &str) -> bool {
        self.sep_key == sep_key
            && self.from_me == message.from_me
            && self.sender == local_sender(is_group, message)
            && names::same_text(&self.pass1_text, &message.pass1_text)
    }
}

#[derive(Default)]
struct ChatHistory {
    messages: VecDeque<RememberedMessage>,
    last_read_sec: Option<i64>,
    last_tail: Option<TailRef>,
}

impl ChatHistory {
    fn push(&mut self, message: RememberedMessage) {
        self.messages.push_back(message);
        if self.messages.len() > REMEMBERED_PER_CHAT_LIMIT {
            self.messages.pop_front();
        }
    }

    fn absorb(&mut self, other: Self) {
        if other.last_read_sec > self.last_read_sec {
            self.last_read_sec = other.last_read_sec;
            self.last_tail = other.last_tail;
        }
        for message in other.messages {
            let exists = self.messages.iter().any(|existing| {
                existing.sep.key == message.sep.key
                    && existing.from_me == message.from_me
                    && existing.sender == message.sender
                    && names::same_text(&existing.pass1_text, &message.pass1_text)
            });
            if !exists {
                self.push(message);
            }
        }
    }
}

/// In-memory chat spelling votes, remembered separators, and deduplication for a single run.
#[derive(Default)]
pub struct RecordBuilder {
    names: names::ChatNameResolver,
    seen: HashSet<[u8; 12]>,
    seen_order: VecDeque<[u8; 12]>,
    recent: HashMap<RecentGroup, Vec<String>>,
    chats: HashMap<usize, ChatHistory>,
}

impl RecordBuilder {
    /// Resolve the chat name, date and deduplicate visible messages, and produce redacted records.
    /// Messages without a visible separator inherit the remembered separator only when they
    /// connect unambiguously to prior reads of the same chat.
    pub fn records<Tz: TimeZone>(
        &mut self,
        mut view: ChatView,
        device: &str,
        now: &DateTime<Tz>,
    ) -> Vec<Record> {
        let (chat, cluster) = self.names.resolve(&view);
        self.merge_absorbed_chats(cluster);
        let cluster_key = format!("#{cluster}");
        if !view.is_group && chat != view.chat {
            for message in &mut view.messages {
                if message.sender.as_deref() == Some(&view.chat) {
                    message.sender = Some(chat.clone());
                }
            }
        }

        let now_sec = now.timestamp();
        let prefix_len = view
            .messages
            .iter()
            .position(|message| !message.shown_time.is_empty())
            .unwrap_or(view.messages.len());

        let mut seps: Vec<Option<ResolvedSeparator>> = vec![None; view.messages.len()];
        let mut earliest_below_sec = None;
        for i in (prefix_len..view.messages.len()).rev() {
            let shown = &view.messages[i].shown_time;
            if shown.is_empty() {
                continue;
            }
            let Some(at) = time::resolve(shown, now) else {
                continue;
            };
            let sec = at.timestamp();
            if earliest_below_sec.is_some_and(|below| sec > below) {
                continue;
            }
            earliest_below_sec = Some(sec);
            seps[i] = Some(ResolvedSeparator {
                key: at.naive_local().format("%Y-%m-%d %H:%M").to_string(),
                shown_time: shown.clone(),
                sec,
            });
        }

        if prefix_len > 0 {
            if let Some(history) = self.chats.get(&cluster) {
                let anchors = find_prefix_anchors(
                    &view.messages[..prefix_len],
                    view.is_group,
                    &history.messages,
                );
                if let Some(first) = anchors.iter().position(Option::is_some) {
                    let mut active = history.messages[anchors[first].unwrap()].sep.clone();
                    for i in 0..prefix_len {
                        if let Some(j) = anchors[i] {
                            active = history.messages[j].sep.clone();
                        }
                        seps[i] = Some(active.clone());
                    }
                    for i in (0..prefix_len).rev() {
                        if let Some(sep) = &seps[i] {
                            if earliest_below_sec.is_some_and(|below| sep.sec > below) {
                                seps[i] = None;
                            } else {
                                earliest_below_sec = Some(sep.sec);
                            }
                        }
                    }
                }
            }
        }

        let dated_indices: Vec<usize> = seps
            .iter()
            .enumerate()
            .filter_map(|(i, sep)| sep.is_some().then_some(i))
            .collect();
        if dated_indices.is_empty() {
            return Vec::new();
        }

        let count = dated_indices.len();
        let mut known: Vec<Option<(i64, usize)>> = vec![None; count];
        let mut after_last_tail = vec![false; count];
        if let Some(history) = self.chats.get(&cluster) {
            let mut claimed = HashSet::new();
            for (pos, &i) in dated_indices.iter().enumerate() {
                let sep = seps[i].as_ref().unwrap();
                if let Some((j, rem)) = history
                    .messages
                    .iter()
                    .enumerate()
                    .find(|(j, rem)| {
                        !claimed.contains(j)
                            && rem.sep.key == sep.key
                            && rem.matches(view.is_group, &view.messages[i])
                    })
                {
                    claimed.insert(j);
                    known[pos] = Some((rem.start_sec, rem.group_order));
                }
            }

            let within_live_window = history.last_read_sec.is_some_and(|last| {
                now_sec >= last && now_sec - last <= LIVE_READ_WINDOW_SECS
            });
            if within_live_window {
                if let Some(tail) = history.last_tail.as_ref() {
                    let tail_pos = dated_indices.iter().rposition(|&i| {
                        let sep = seps[i].as_ref().unwrap();
                        tail.matches(view.is_group, &view.messages[i], &sep.key)
                    });
                    for (pos, &i) in dated_indices.iter().enumerate() {
                        let sep = seps[i].as_ref().unwrap();
                        after_last_tail[pos] = match tail_pos {
                            Some(tp) => pos > tp,
                            None => sep.sec > tail.sep_sec,
                        };
                    }
                }
            }
        }

        let is_live: Vec<bool> = dated_indices
            .iter()
            .enumerate()
            .map(|(pos, &i)| {
                let sep = seps[i].as_ref().unwrap();
                known[pos].is_none()
                    && after_last_tail[pos]
                    && now_sec >= sep.sec
                    && now_sec - sep.sec <= LIVE_SEPARATOR_WINDOW_SECS
            })
            .collect();

        let mut group_order = vec![0usize; count];
        for pos in 0..count {
            let sep = seps[dated_indices[pos]].as_ref().unwrap();
            let same_prev_sep =
                pos > 0 && seps[dated_indices[pos - 1]].as_ref().unwrap().key == sep.key;
            group_order[pos] = match known[pos] {
                Some((_, ord)) if same_prev_sep => ord.max(group_order[pos - 1] + 1),
                Some((_, ord)) => ord,
                None if same_prev_sep => group_order[pos - 1] + 1,
                None => 0,
            };
        }

        let mut ceil_sec = vec![now_sec; count];
        let mut next_diff_sep_sec: Option<i64> = None;
        let mut next_known_sec: Option<i64> = None;
        for pos in (0..count).rev() {
            let sep = seps[dated_indices[pos]].as_ref().unwrap();
            if pos + 1 < count {
                let below = seps[dated_indices[pos + 1]].as_ref().unwrap();
                if below.key != sep.key {
                    next_diff_sep_sec = Some(below.sec);
                }
            }
            let sep_cap = next_diff_sep_sec.map(|s| if s > sep.sec { s - 1 } else { s });
            let known_cap = if known[pos].is_none() {
                next_known_sec.map(|s| (s - 1).max(sep.sec))
            } else {
                None
            };
            ceil_sec[pos] = now_sec
                .min(sep_cap.unwrap_or(i64::MAX))
                .min(known_cap.unwrap_or(i64::MAX));
            if let Some((k_sec, _)) = known[pos] {
                next_known_sec = Some(k_sec);
            }
        }

        let mut assigned_sec = vec![0i64; count];
        let mut prev_sec: Option<i64> = None;
        let mut pos = 0;
        while pos < count {
            if let Some((known_sec, _)) = known[pos] {
                assigned_sec[pos] = known_sec;
                prev_sec = Some(prev_sec.map_or(known_sec, |p| p.max(known_sec)));
                pos += 1;
            } else if is_live[pos] {
                let sep = seps[dated_indices[pos]].as_ref().unwrap();
                let mut end = pos + 1;
                while end < count
                    && is_live[end]
                    && seps[dated_indices[end]].as_ref().unwrap().key == sep.key
                {
                    end += 1;
                }
                let run_len = (end - pos) as i64;
                let run_ceil = ceil_sec[end - 1];
                let floor_next = prev_sec.map_or(sep.sec, |p| (p + 1).max(sep.sec));
                let run_start = (run_ceil - (run_len - 1)).max(floor_next);
                for offset in 0..run_len {
                    let t = (run_start + offset).min(run_ceil);
                    assigned_sec[pos + offset as usize] = t;
                    prev_sec = Some(t);
                }
                pos = end;
            } else {
                let sep = seps[dated_indices[pos]].as_ref().unwrap();
                let base = sep.sec + group_order[pos] as i64;
                let t = prev_sec.map_or(base, |p| base.max(p + 1)).min(ceil_sec[pos]);
                assigned_sec[pos] = t;
                prev_sec = Some(t);
                pos += 1;
            }
        }

        let mut records = Vec::new();
        for (pos, &i) in dated_indices.iter().enumerate() {
            let sep = seps[i].as_ref().unwrap();
            let had_visible_sep = !view.messages[i].shown_time.is_empty();
            if !had_visible_sep {
                view.messages[i].shown_time = sep.shown_time.clone();
            }
            let message = &view.messages[i];
            let sender = local_sender(view.is_group, message);
            let start_sec = assigned_sec[pos];

            let history = self.chats.entry(cluster).or_default();
            if let Some(existing) = history
                .messages
                .iter_mut()
                .find(|rem| rem.sep.key == sep.key && rem.matches(view.is_group, message))
            {
                if had_visible_sep {
                    existing.sep.shown_time = sep.shown_time.clone();
                }
            } else {
                history.push(RememberedMessage {
                    from_me: message.from_me,
                    sender: sender.to_owned(),
                    pass1_text: message.pass1_text.clone(),
                    sep: sep.clone(),
                    start_sec,
                    group_order: group_order[pos],
                });
            }

            let local = digest(&cluster_key, sender, &message.pass1_text, &sep.key);
            if !self.remember(local) {
                continue;
            }
            let group = (cluster, sender.to_owned(), sep.key.clone());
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
            records.push(make_record(
                &chat,
                view.is_group,
                message.clone(),
                &sep.key,
                device,
                start_sec * 1000,
            ));
        }

        let last_i = *dated_indices.last().unwrap();
        let last_sep = seps[last_i].as_ref().unwrap();
        let last_msg = &view.messages[last_i];
        let history = self.chats.entry(cluster).or_default();
        history.last_read_sec = Some(now_sec);
        history.last_tail = Some(TailRef {
            from_me: last_msg.from_me,
            sender: local_sender(view.is_group, last_msg).to_owned(),
            pass1_text: last_msg.pass1_text.clone(),
            sep_key: last_sep.key.clone(),
            sep_sec: last_sep.sec,
        });
        self.evict_excess_chats(cluster);
        records
    }

    fn merge_absorbed_chats(&mut self, cluster: usize) {
        let absorbed: Vec<usize> = self
            .chats
            .keys()
            .copied()
            .filter(|&id| id != cluster && self.names.root(id) == cluster)
            .collect();
        for old in absorbed {
            if let Some(old_chat) = self.chats.remove(&old) {
                self.chats.entry(cluster).or_default().absorb(old_chat);
            }
        }
    }

    fn evict_excess_chats(&mut self, keep: usize) {
        while self.chats.len() > REMEMBERED_CHAT_LIMIT {
            let Some(&oldest) = self
                .chats
                .iter()
                .filter(|&(&id, _)| id != keep)
                .min_by_key(|&(_, chat)| chat.last_read_sec.unwrap_or(i64::MIN))
                .map(|(id, _)| id)
            else {
                break;
            };
            self.chats.remove(&oldest);
        }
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

fn find_prefix_anchors(
    prefix: &[Message],
    is_group: bool,
    remembered: &VecDeque<RememberedMessage>,
) -> Vec<Option<usize>> {
    let matches: Vec<Vec<usize>> = prefix
        .iter()
        .map(|message| {
            remembered
                .iter()
                .enumerate()
                .filter_map(|(j, rem)| rem.matches(is_group, message).then_some(j))
                .collect()
        })
        .collect();

    let mut anchors = vec![None; prefix.len()];
    for (i, message) in prefix.iter().enumerate() {
        if matches[i].len() == 1
            && names::grapheme_count(&names::normalized(&message.pass1_text))
                >= MIN_ANCHOR_GRAPHEMES
        {
            anchors[i] = Some(matches[i][0]);
        }
    }
    for i in 0..prefix.len().saturating_sub(1) {
        let pair_js: Vec<usize> = matches[i]
            .iter()
            .copied()
            .filter(|&j| {
                matches[i + 1].binary_search(&(j + 1)).is_ok()
                    && remembered[j].sep.key == remembered[j + 1].sep.key
            })
            .collect();
        if let Some(&last_j) = pair_js.last() {
            let sep_key = &remembered[last_j].sep.key;
            let unambiguous = pair_js.iter().all(|&j| &remembered[j].sep.key == sep_key);
            if unambiguous {
                anchors[i].get_or_insert(last_j);
                anchors[i + 1].get_or_insert(last_j + 1);
            }
        }
    }
    anchors
}

fn make_record(
    chat: &str,
    is_group: bool,
    message: Message,
    separator: &str,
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
    let source_ref = fingerprint(chat, &message, separator);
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
