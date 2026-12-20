use super::{forward_format as format, records, ChatView};
use crate::{
    config::{atomic_write, read_device_id},
    locale::Lang,
    outbox::{default_cipher, stage_name, DiskOutbox, OutboxCipher, PlatformCipher},
    record::{Capture, Record, RecordContext},
    redaction::{redact_record, redact_string},
};
use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    fs,
    path::Path,
    sync::Mutex,
};

#[path = "forward_session.rs"]
pub(crate) mod session;

#[derive(Default)]
pub struct ObservedRecordBuilder(records::RecordBuilder);

static RECENT: Mutex<VecDeque<Read>> = Mutex::new(VecDeque::new());

impl ObservedRecordBuilder {
    pub fn records<Tz: TimeZone>(
        &mut self,
        view: ChatView,
        device: &str,
        now: &DateTime<Tz>,
    ) -> Vec<Record> {
        let records = self.0.records(view, device, now);
        let mut reads = RECENT.lock().unwrap();
        for record in &records {
            if let Some(read) = Read::from_record(record) {
                reads.push_back(read);
            }
        }
        let excess = reads.len().saturating_sub(2000);
        reads.drain(..excess);
        records
    }
}

struct Read {
    chat: String,
    key: String,
    from_me: bool,
}

impl Read {
    fn from_record(record: &Record) -> Option<Self> {
        if record.sensitivity != "normal" {
            return None;
        }
        let context = record.context.as_ref()?;
        let from_me = context.extra.as_ref()?.get("from_me")?.as_u64()? == 1;
        let key = hint_key(&record.body);
        (key.chars().count() >= 4).then_some(Self {
            chat: context.chat.clone()?,
            key,
            from_me,
        })
    }
}

fn hint_key(text: &str) -> String {
    text.chars().filter(|c| c.is_alphanumeric()).collect()
}

#[derive(Default)]
struct Hint {
    chat: Option<String>,
    owner: Option<usize>,
}

impl Hint {
    fn find(batch: &Batch, reads: &VecDeque<Read>) -> Self {
        let mut by_key: HashMap<&str, Vec<&Read>> = HashMap::new();
        for read in reads {
            by_key.entry(&read.key).or_default().push(read);
        }
        let mut votes = HashMap::<&str, usize>::new();
        let mut mine = HashSet::new();
        let mut theirs = HashSet::new();
        for message in batch.text_messages() {
            let Some(matches) = by_key.get(hint_key(&message.body).as_str()) else {
                continue;
            };
            let chats: HashSet<_> = matches.iter().map(|read| read.chat.as_str()).collect();
            for chat in chats {
                *votes.entry(chat).or_default() += 1;
            }
            if matches.iter().any(|read| read.from_me) {
                mine.insert(&message.sender);
            }
            if matches.iter().any(|read| !read.from_me) {
                theirs.insert(&message.sender);
            }
        }
        let top = votes.values().max().copied().unwrap_or(0);
        let mut leaders = votes
            .into_iter()
            .filter_map(|(chat, count)| (count == top).then_some(chat));
        let chat = leaders
            .next()
            .filter(|_| leaders.next().is_none())
            .map(str::to_owned);
        let owner = if mine.len() == 1 {
            mine.iter()
                .next()
                .filter(|name| !theirs.contains(*name))
                .and_then(|name| batch.speakers.iter().position(|speaker| speaker == *name))
        } else {
            None
        };
        Self { chat, owner }
    }
}

struct Batch {
    messages: Vec<format::Message>,
    speakers: Vec<String>,
    text: Vec<usize>,
    identity: String,
}

impl Batch {
    fn new(messages: Vec<format::Message>) -> Self {
        let mut counts = HashMap::new();
        for (index, message) in messages.iter().enumerate() {
            counts.entry(&message.sender).or_insert((0usize, index)).0 += 1;
        }
        let mut order: Vec<_> = counts.into_iter().collect();
        order.sort_unstable_by_key(|(_, (count, index))| (std::cmp::Reverse(*count), *index));
        let speakers = order
            .into_iter()
            .map(|(sender, _)| sender.clone())
            .collect();
        let text = messages
            .iter()
            .enumerate()
            .filter_map(|(index, message)| (!format::skips_media(&message.body)).then_some(index))
            .collect();
        let identity = format::batch_key(&messages);
        Self {
            messages,
            speakers,
            text,
            identity,
        }
    }

    fn text_messages(&self) -> impl Iterator<Item = &format::Message> {
        self.text.iter().map(|&index| &self.messages[index])
    }

    fn skipped(&self) -> usize {
        self.messages.len() - self.text.len()
    }

    fn records(
        &self,
        chat: &str,
        owners: &HashSet<String>,
        group: bool,
        device: &str,
    ) -> Vec<Record> {
        let mut occurrences = HashMap::new();
        self.text_messages()
            .map(|message| {
                let occurrence = occurrences
                    .entry((&message.sender, &message.minute, &message.body))
                    .or_insert(0);
                let from_me = owners.contains(&format::speaker_key(&message.sender));
                let who = if from_me { "我" } else { &message.sender };
                let mut record = Record::new(
                    device.into(),
                    "windows.wechat".into(),
                    "event".into(),
                    message.time,
                    None,
                    Some(RecordContext {
                        app: Some("com.tencent.xinWeChat".into()),
                        window: None,
                        url: None,
                        repo: None,
                        cwd: None,
                        place: None,
                        chat: Some(chat.into()),
                        extra: Some(BTreeMap::from([
                            ("sender".into(), json!(who)),
                            ("from_me".into(), json!(u8::from(from_me))),
                            ("group".into(), json!(u8::from(group))),
                            ("import".into(), json!("forward")),
                        ])),
                    }),
                    format!("微信 · {chat} · {who}"),
                    message.body.clone(),
                    Capture {
                        method: "file".into(),
                        confidence: None,
                    },
                );
                record.source_ref = Some(format::source_ref(
                    chat,
                    &message.sender,
                    from_me,
                    &message.minute,
                    &message.body,
                    *occurrence,
                ));
                *occurrence += 1;
                redact_record(&record)
            })
            .collect()
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Memory {
    owners: HashSet<String>,
    others: HashSet<String>,
    chats: Vec<Chat>,
    source_refs: Vec<String>,
    batches: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_outbox: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_route: Option<OutboxRoute>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum OutboxRoute {
    Local,
    Remote(String),
}

impl OutboxRoute {
    fn from_hub(hub: Option<String>) -> Self {
        hub.map_or(Self::Local, Self::Remote)
    }

    fn hub(&self) -> std::io::Result<Option<&str>> {
        match self {
            Self::Local => Ok(None),
            Self::Remote(hub) if is_hub_id(hub) => Ok(Some(hub)),
            Self::Remote(_) => Err(std::io::ErrorKind::InvalidData.into()),
        }
    }
}

fn is_hub_id(hub: &str) -> bool {
    hub.len() == 26 && hub.bytes().all(|byte| matches!(byte, b'a'..=b'z' | b'2'..=b'7'))
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Chat {
    speaker_keys: HashSet<String>,
    name: String,
    used_at: i64,
}

impl Memory {
    fn asks_who(&self, speakers: &[String]) -> bool {
        let keys = speaker_keys(speakers);
        keys.is_disjoint(&self.owners) && !keys.is_subset(&self.others)
    }

    fn choose(&mut self, speakers: &[String], choice: Option<usize>) {
        let Some(choice) = choice else { return };
        for (index, name) in speakers.iter().enumerate() {
            let key = format::speaker_key(name);
            if index == choice {
                self.others.remove(&key);
                self.owners.insert(key);
            } else {
                self.owners.remove(&key);
                self.others.insert(key);
            }
        }
    }

    fn matching_chat(&self, keys: &HashSet<String>) -> Option<usize> {
        self.chats
            .iter()
            .enumerate()
            .filter_map(|(index, chat)| {
                let common = chat.speaker_keys.intersection(keys).count();
                let matches = if keys.len() == 1 {
                    &chat.speaker_keys == keys
                } else {
                    common >= 2 && common * 2 >= keys.len()
                };
                matches.then_some((common, chat.used_at, index))
            })
            .max()
            .map(|(_, _, index)| index)
    }

    fn remember(
        &mut self,
        matched: Option<usize>,
        mut keys: HashSet<String>,
        chat: &str,
        records: &[Record],
        batch: &str,
    ) {
        if let Some(index) = matched {
            keys.extend(self.chats.remove(index).speaker_keys);
        }
        self.chats.push(Chat {
            speaker_keys: keys,
            name: redact_string(chat).0,
            used_at: Utc::now().timestamp_millis(),
        });
        self.source_refs.extend(
            records
                .iter()
                .filter_map(|record| record.source_ref.clone()),
        );
        self.batches.push(batch.to_owned());
        self.source_refs
            .drain(..self.source_refs.len().saturating_sub(20_000));
        self.batches
            .drain(..self.batches.len().saturating_sub(20_000));
    }
}

fn speaker_keys(speakers: &[String]) -> HashSet<String> {
    speakers
        .iter()
        .map(|name| format::speaker_key(name))
        .collect()
}

struct Form {
    batch: Batch,
    asks_who: bool,
    choice: Option<usize>,
    hint: Hint,
}

struct Resolution {
    other_keys: HashSet<String>,
    matched: Option<usize>,
    suggested: String,
    memory: Memory,
}

impl Form {
    fn new(batch: Batch, memory: &Memory, reads: &VecDeque<Read>) -> Self {
        let asks_who = memory.asks_who(&batch.speakers);
        let hint = Hint::find(&batch, reads);
        Self {
            batch,
            asks_who,
            choice: if asks_who { hint.owner } else { None },
            hint,
        }
    }

    fn resolve(&self, memory: &Memory, lang: Lang) -> Option<Resolution> {
        if self.asks_who && self.choice.is_none() {
            return None;
        }
        let mut memory = memory.clone();
        memory.choose(&self.batch.speakers, self.choice);
        let others: Vec<_> = self
            .batch
            .speakers
            .iter()
            .filter(|name| !memory.owners.contains(&format::speaker_key(name)))
            .cloned()
            .collect();
        let other_keys = speaker_keys(&others);
        let matched = memory.matching_chat(&other_keys);
        let names = if others.is_empty() {
            &self.batch.speakers
        } else {
            &others
        };
        let leading = names[..names.len().min(3)].join(lang.pick("、", ", "));
        let suggested = self
            .hint
            .chat
            .clone()
            .unwrap_or_else(|| match (names.len(), lang) {
                (count, Lang::Zh) if count > 3 => format!("{leading}等 {count} 人"),
                (count, Lang::En) if count > 3 => format!("{leading} and others ({count} people)"),
                _ => leading,
            });
        Some(Resolution {
            other_keys,
            matched,
            suggested,
            memory,
        })
    }
}

const MEMORY_FILE: &str = "wechat-import.enc";
const OUTBOX: &str = "outbox-windows";

fn load_memory(dir: &Path) -> Memory {
    fs::read(dir.join(MEMORY_FILE))
        .ok()
        .and_then(|sealed| default_cipher().decrypt(&sealed).ok())
        .and_then(|plain| serde_json::from_slice(&plain).ok())
        .unwrap_or_default()
}

fn publish_staged(queue: &DiskOutbox<PlatformCipher>, memory: &Memory) -> std::io::Result<bool> {
    let Some(name) = &memory.pending_outbox else {
        return Ok(false);
    };
    // The name was generated here and is kept inside the protected memory file.
    if Path::new(name).file_name().and_then(|part| part.to_str()) != Some(name)
        || !name.ends_with(".bin")
    {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    queue.publish_staged(name)
}

fn commit(
    dir: &Path,
    queue: &DiskOutbox<PlatformCipher>,
    route: OutboxRoute,
    memory: &mut Memory,
    records: &[Record],
) -> Result<(), Box<dyn std::error::Error>> {
    let cipher = default_cipher();
    let staged = if records.is_empty() {
        memory.pending_outbox = None;
        memory.pending_route = None;
        None
    } else {
        let payload = cipher.encrypt(&serde_json::to_vec(records)?)?;
        let timestamp = Utc::now().timestamp_millis();
        let nonce: u64 = rand::random();
        let name = format!("{timestamp:016}-wechat-{nonce:016x}.bin");
        let path = queue.save_staged(&name, &payload)?;
        memory.pending_outbox = Some(name);
        memory.pending_route = Some(route);
        Some(path)
    };
    // Once the memory is durable, the next launch can publish its encrypted batch.
    let result = (|| {
        let sealed = cipher.encrypt(&serde_json::to_vec(memory)?)?;
        atomic_write(&dir.join(MEMORY_FILE), &sealed)?;
        Ok(())
    })();
    if result.is_err() {
        if let Some(path) = staged {
            let _ = fs::remove_file(path);
        }
    }
    result
}

fn clean_uncommitted_stages(queue: &Path, committed_file: Option<&str>) {
    let committed = committed_file.map(stage_name);
    for entry in fs::read_dir(queue)
        .into_iter()
        .flatten()
        .flatten()
    {
        let name = entry.file_name();
        if let Some(name) = name.to_str() {
            if name.starts_with('.')
                && name.ends_with(".bin.wechat-pending")
                && committed.as_deref() != Some(name)
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn import_device(dir: &Path) -> String {
    read_device_id(dir).unwrap_or_default()
}
