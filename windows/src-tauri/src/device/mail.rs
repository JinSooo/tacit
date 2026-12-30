//! Requests that lie in the mailbox until the other computer answers (`docs/contracts.md` 6.12.4).
//!
//! That computer may be off for a night. A background request asked again every minute must not be put in again each time,
//! or it would find thousands of them in the morning: an identical request waits for the first one's answer instead.

use super::binding::{RelayCredentials, RelayMetadata};
use super::session::DeviceReply;
use crate::{config::atomic_write, outbox::{default_cipher, OutboxCipher}};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, io, path::PathBuf};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

/// An unanswered request is put in once more after this long.
const PATIENCE: Duration = Duration::from_secs(24 * 3600);
/// How long an answer nobody waited for is kept for the next identical request.
const KEPT_ANSWER: Duration = Duration::from_secs(300);
/// Unanswered background requests at the same time, without those left by `DeviceSession::post`.
const LIMIT: usize = 16;
/// How long a replaced mailbox is still read for the receipts of batches put into it.
const RETIREMENT: chrono::Duration = chrono::Duration::days(7);

#[derive(Clone)]
struct Letter {
    nonce: String,
    op: String,
    fingerprint: [u8; 32],
    sent: Instant,
    answer: Option<(DeviceReply, Instant)>,
    /// Its sender fetches the answer itself, however long that takes.
    owned: bool,
    /// Its sender gave up: an answer only tells whether this computer was removed.
    late: bool,
    batch: Option<PostedBatch>,
    /// The sealed message until the mailbox confirms it, so it goes in again under the same nonce.
    unsent: Option<Value>,
}

#[derive(Default)]
pub(super) struct Letters(Vec<Letter>, Option<PathBuf>);

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct PostedBatch {
    pub nonce: String,
    pub files: Vec<String>,
    pub count: usize,
    pub attempted_at: chrono::DateTime<chrono::Utc>,
    /// The mailbox took it. Batches saved before this was kept count as taken.
    #[serde(skip)]
    pub delivered: bool,
}

#[derive(Serialize, Deserialize)]
struct SavedLetter {
    batch: PostedBatch,
    answer: Option<DeviceReply>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unsent: Option<Value>,
}

const JOURNAL_LIMIT: u64 = 8 * 1024 * 1024;

fn invalid_journal() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid relay journal")
}

pub(super) enum Earlier {
    /// Nothing like it lies there: the place for this request is taken, and it has to be put in.
    None,
    /// The same request lies there already.
    Waiting(String),
    Answered(DeviceReply),
    /// The mailbox holds another one of this kind, or too many.
    Full,
}

pub(crate) enum Mail {
    Waiting,
    Answered(DeviceReply),
    /// Nobody knows this message any more, for example after the mailbox moved.
    Gone,
}

/// Background requests that may be answered once for several attempts. Everything else is sent as it is asked.
pub(super) fn repeatable(op: &str) -> bool {
    matches!(op, "ingest" | "sync" | "sync.ack" | "collector.status" | "records.get"
        | "conversation.relisten.members" | "conversation.relisten.set")
        || ["audio.", "projection.", "operations."].iter().any(|kind| op.starts_with(kind))
}

/// Only the newest of these is worth an answer, so one at a time is enough.
fn single(op: &str) -> bool {
    matches!(op, "sync" | "audio.sync" | "collector.status" | "operations.publish" | "operations.capabilities")
}

pub(super) fn fingerprint(op: &str, body: &Value) -> [u8; 32] {
    let mut body = body.clone();
    if let Some(fields) = body.as_object_mut() {
        fields.remove("operation_context");
    }
    // serde_json keeps object keys sorted, so equal bodies give equal text.
    Sha256::digest(format!("{op}\0{body}")).into()
}

impl Letters {
    pub(super) fn open(path: PathBuf) -> io::Result<Self> {
        let mut letters = Self(Vec::new(), Some(path.clone()));
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(letters),
            Err(error) => return Err(error),
        };
        if !meta.is_file() || crate::config::is_redirected(&meta) || meta.len() > JOURNAL_LIMIT {
            return Err(invalid_journal());
        }
        let plain = default_cipher().decrypt(&fs::read(path)?).map_err(|_| invalid_journal())?;
        let saved: Vec<SavedLetter> = serde_json::from_slice(&plain).map_err(|_| invalid_journal())?;
        let now = Instant::now();
        for SavedLetter { batch, answer, unsent } in saved {
            letters.0.push(Letter {
                nonce: batch.nonce.clone(), op: "ingest".into(), fingerprint: [0; 32], sent: now,
                answer: answer.map(|reply| (reply, now)), owned: true, late: false, batch: Some(batch), unsent,
            });
        }
        Ok(letters)
    }

    fn save(&self) -> io::Result<()> {
        let Some(path) = &self.1 else { return Err(invalid_journal()) };
        let saved: Vec<_> = self.0.iter().filter_map(|letter| Some(SavedLetter {
            batch: letter.batch.clone()?,
            answer: letter.answer.as_ref().map(|(reply, _)| reply.clone()),
            unsent: letter.unsent.clone(),
        })).collect();
        let wire = default_cipher().encrypt(&serde_json::to_vec(&saved)?).map_err(|_| invalid_journal())?;
        if wire.len() as u64 > JOURNAL_LIMIT {
            return Err(invalid_journal());
        }
        atomic_write(path, &wire)
    }

    pub(super) fn post(&mut self, batch: PostedBatch, envelope: Value) -> io::Result<()> {
        self.add(&batch.nonce, "ingest", [0; 32], true, Instant::now());
        let letter = self.0.last_mut().expect("letter was added");
        (letter.batch, letter.unsent) = (Some(batch), Some(envelope));
        if let Err(error) = self.save() {
            self.0.pop();
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn posted(&self) -> Vec<PostedBatch> {
        self.0.iter().filter_map(|letter| Some(PostedBatch { delivered: letter.unsent.is_none(), ..letter.batch.clone()? })).collect()
    }

    /// Batches the mailbox has not confirmed yet, oldest first.
    pub(super) fn unsent(&self) -> Vec<(String, Value)> {
        self.0.iter().filter_map(|letter| Some((letter.nonce.clone(), letter.unsent.clone()?))).collect()
    }

    /// The mailbox took it. Should the journal keep the old state, the same message is only put in once more.
    pub(super) fn delivered(&mut self, nonce: &str) {
        let Some(letter) = self.0.iter_mut().find(|letter| letter.nonce == nonce && letter.unsent.is_some()) else { return };
        (letter.unsent, letter.sent) = (None, Instant::now());
        let _ = self.save();
    }

    /// Forgets the batches that never reached this mailbox, so their records go out again elsewhere.
    fn forget_unsent(&mut self) {
        if self.0.iter().any(|letter| letter.unsent.is_some()) {
            self.0.retain(|letter| letter.unsent.is_none());
            let _ = self.save();
        }
    }

    fn waiting(&self) -> Vec<String> {
        self.0.iter().filter(|letter| letter.batch.is_some() && letter.unsent.is_none() && letter.answer.is_none())
            .map(|letter| letter.nonce.clone()).collect()
    }

    pub(super) fn posted_reply(&self, nonce: &str) -> Mail {
        match self.0.iter().find(|letter| letter.nonce == nonce && letter.batch.is_some()) {
            Some(letter) => letter.answer.as_ref().map_or(Mail::Waiting, |(reply, _)| Mail::Answered(reply.clone())),
            None => Mail::Gone,
        }
    }

    pub(super) fn save_posted_reply(&mut self, nonce: &str, reply: &DeviceReply) -> Option<io::Result<()>> {
        let index = self.0.iter().position(|letter| letter.nonce == nonce && letter.batch.is_some())?;
        let previous = self.0[index].answer.replace((reply.clone(), Instant::now()));
        let result = self.save();
        if result.is_err() {
            self.0[index].answer = previous;
        }
        Some(result)
    }

    pub(super) fn finish_post(&mut self, nonce: &str) -> io::Result<()> {
        let Some(index) = self.0.iter().position(|letter| letter.nonce == nonce && letter.batch.is_some()) else { return Ok(()) };
        let letter = self.0.remove(index);
        if let Err(error) = self.save() {
            self.0.insert(index, letter);
            return Err(error);
        }
        Ok(())
    }

    /// Looks for the same request and, when there is none, takes its place in the same step: two callers asking at
    /// once must not both put it in.
    pub(super) fn reserve(&mut self, op: &str, fingerprint: [u8; 32], nonce: &str, now: Instant) -> Earlier {
        self.0.retain(|letter| letter.owned || now.duration_since(letter.sent) < PATIENCE
            && letter.answer.as_ref().is_none_or(|(_, at)| now.duration_since(*at) < KEPT_ANSWER));
        if op == "projection.pull" {
            // Pulls are serialized. A superseded page must not occupy a slot
            // for 24 hours after the hub purges its reply. Still honor a late 401.
            self.0.retain_mut(|letter| {
                if letter.op != op || letter.fingerprint == fingerprint { return true; }
                letter.late = true;
                letter.answer.is_none()
            });
        }
        let same = self.0.iter().position(|letter| !letter.owned && !letter.late && letter.op == op && letter.fingerprint == fingerprint);
        if let Some(index) = same {
            return match self.0[index].answer {
                Some(_) => self.0.remove(index).answer.map_or(Earlier::None, |(reply, _)| Earlier::Answered(reply)),
                None => Earlier::Waiting(self.0[index].nonce.clone()),
            };
        }
        let mut open = self.0.iter().filter(|letter| !letter.owned && !letter.late && letter.answer.is_none());
        if open.clone().count() >= LIMIT || single(op) && open.any(|letter| letter.op == op) {
            return Earlier::Full;
        }
        self.add(nonce, op, fingerprint, false, now);
        Earlier::None
    }

    pub(super) fn add(&mut self, nonce: &str, op: &str, fingerprint: [u8; 32], owned: bool, now: Instant) {
        self.0.push(Letter {
            nonce: nonce.into(), op: op.into(), fingerprint, sent: now, answer: None, owned, late: false, batch: None, unsent: None,
        });
    }

    /// Nobody waits for this letter any more, but its answer may still say that this computer was removed.
    pub(super) fn abandon(&mut self, nonce: &str) {
        let now = Instant::now();
        self.0.retain(|letter| !letter.late || now.duration_since(letter.sent) < PATIENCE);
        if let Some(letter) = self.0.iter_mut().find(|letter| letter.nonce == nonce && letter.answer.is_none()) {
            letter.late = true;
        } else {
            self.remove(nonce);
        }
    }

    /// The kind of request this message answers, while it is known.
    pub(super) fn op(&self, nonce: &str) -> Option<String> {
        self.0.iter().find(|letter| letter.nonce == nonce).map(|letter| letter.op.clone())
    }

    /// Keeps an answer nobody is waiting for right now. True when its sender has to fetch it.
    pub(super) fn answer(&mut self, nonce: &str, reply: DeviceReply, now: Instant) -> bool {
        let Some(index) = self.0.iter().position(|letter| letter.nonce == nonce) else { return false };
        if self.0[index].late {
            self.0.remove(index);
            return false;
        }
        self.0[index].answer = Some((reply, now));
        self.0[index].owned
    }

    pub(super) fn take(&mut self, nonce: &str) -> Mail {
        let Some(index) = self.0.iter().position(|letter| letter.nonce == nonce) else { return Mail::Gone };
        if self.0[index].answer.is_none() {
            return Mail::Waiting;
        }
        self.0.remove(index).answer.map_or(Mail::Gone, |(reply, _)| Mail::Answered(reply))
    }

    pub(super) fn remove(&mut self, nonce: &str) {
        self.0.retain(|letter| letter.nonce != nonce);
    }

    /// Whether an answer may come any second: the other computer usually needs a few of them.
    pub(super) fn expecting(&self, now: Instant) -> bool {
        self.0.iter().any(|letter| letter.owned && letter.answer.is_none() && now.duration_since(letter.sent) < Duration::from_secs(30))
    }
}

#[derive(Serialize, Deserialize)]
struct SavedMailbox {
    hub_pk: String,
    device_id: String,
    relay: RelayCredentials,
    until: chrono::DateTime<chrono::Utc>,
}

pub(super) struct RetiredMailbox {
    pub relay: RelayCredentials,
    until: chrono::DateTime<chrono::Utc>,
    pub letters: Letters,
}

/// Mailboxes this computer no longer puts anything into, kept until the batches put there are answered or given up.
#[derive(Default)]
pub(super) struct Retired {
    boxes: Vec<RetiredMailbox>,
    path: Option<PathBuf>,
    owner: (String, String),
}

impl Retired {
    /// Reads the list and each mailbox's own journal. A list that cannot be read only costs records sent once more.
    pub(super) fn open(
        path: PathBuf, hub_pk: &str, device_id: &str, active: Option<&RelayMetadata>,
        journal: impl Fn(&RelayMetadata) -> io::Result<PathBuf>,
    ) -> Self {
        let mut retired = Self { boxes: Vec::new(), path: Some(path.clone()), owner: (hub_pk.into(), device_id.into()) };
        let read = || -> Option<Vec<SavedMailbox>> {
            let meta = fs::symlink_metadata(&path).ok()?;
            if !meta.is_file() || crate::config::is_redirected(&meta) || meta.len() > JOURNAL_LIMIT {
                return None;
            }
            serde_json::from_slice(&default_cipher().decrypt(&fs::read(&path).ok()?).ok()?).ok()
        };
        for saved in read().unwrap_or_default() {
            if saved.hub_pk != hub_pk || saved.device_id != device_id || Some(&saved.relay.metadata()) == active {
                continue;
            }
            let Ok(letters) = journal(&saved.relay.metadata()).and_then(Letters::open) else { continue };
            if !letters.posted().is_empty() {
                retired.boxes.push(RetiredMailbox { relay: saved.relay, until: saved.until, letters });
            }
        }
        retired
    }

    fn save(&self) -> io::Result<()> {
        let Some(path) = &self.path else { return Err(invalid_journal()) };
        let saved: Vec<_> = self.boxes.iter().map(|mailbox| SavedMailbox {
            hub_pk: self.owner.0.clone(), device_id: self.owner.1.clone(), relay: mailbox.relay.clone(), until: mailbox.until,
        }).collect();
        if saved.is_empty() {
            return match fs::remove_file(path) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            };
        }
        let wire = default_cipher().encrypt(&serde_json::to_vec(&saved)?).map_err(|_| invalid_journal())?;
        atomic_write(path, &wire)
    }

    /// Keeps the mailbox being replaced while batches put into it wait for a receipt, and stops treating `next` as
    /// retired. Fails without changing anything when the list cannot be saved.
    pub(super) fn retire(&mut self, relay: Option<RelayCredentials>, letters: &mut Letters, next: Option<&RelayMetadata>) -> io::Result<()> {
        let reused = self.boxes.iter().position(|mailbox| Some(&mailbox.relay.metadata()) == next);
        let mut kept = None;
        if let Some(relay) = relay.filter(|relay| Some(&relay.metadata()) != next) {
            letters.forget_unsent();
            if !letters.posted().is_empty() {
                let until = chrono::Utc::now() + RETIREMENT;
                self.boxes.retain(|mailbox| mailbox.relay.metadata() != relay.metadata());
                self.boxes.push(RetiredMailbox { relay, until, letters: std::mem::take(letters) });
                kept = Some(self.boxes.len() - 1);
            }
        }
        let reused = reused.map(|index| self.boxes.remove(index));
        if let Err(error) = self.save() {
            if let Some(index) = kept {
                *letters = self.boxes.remove(index).letters;
            }
            if let Some(mailbox) = reused {
                self.boxes.push(mailbox);
            }
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn posted(&self) -> Vec<PostedBatch> {
        self.boxes.iter().flat_map(|mailbox| mailbox.letters.posted()).collect()
    }

    pub(super) fn find(&mut self, nonce: &str) -> Option<&mut Letters> {
        self.boxes.iter_mut().map(|mailbox| &mut mailbox.letters)
            .find(|letters| letters.0.iter().any(|letter| letter.nonce == nonce && letter.batch.is_some()))
    }

    /// Drops a mailbox once nothing put into it waits any more.
    pub(super) fn finish_post(&mut self, nonce: &str) -> io::Result<()> {
        let Some(index) = self.boxes.iter().position(|mailbox| mailbox.letters.0.iter().any(|letter| letter.nonce == nonce)) else {
            return Ok(());
        };
        self.boxes[index].letters.finish_post(nonce)?;
        if self.boxes[index].letters.posted().is_empty() {
            let mailbox = self.boxes.remove(index);
            if let Err(error) = self.save() {
                self.boxes.insert(index, mailbox);
                return Err(error);
            }
        }
        Ok(())
    }

    /// Each mailbox still read, with the batches in it that wait for a receipt.
    pub(super) fn waiting(&self, now: chrono::DateTime<chrono::Utc>) -> Vec<(RelayCredentials, Vec<String>)> {
        self.boxes.iter().filter(|mailbox| now < mailbox.until)
            .map(|mailbox| (mailbox.relay.clone(), mailbox.letters.waiting()))
            .filter(|(_, nonces)| !nonces.is_empty()).collect()
    }
}

/// A mailbox with another computer behind it that may be off.
#[cfg(test)]
pub(crate) mod test_support {
    use crate::device::{
        binding::{RelayCredentials, RemoteDeviceLink},
        envelope::{open_request_bytes, seal_response_bytes, DeviceKeyPair, RequestEnvelope},
        session::DeviceSession,
    };
    use crate::operation_trace::test_support::serve;
    use serde_json::{json, Value};
    use std::{path::Path, sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex}};

    pub(crate) struct OtherComputer {
        keys: DeviceKeyPair,
        device: DeviceKeyPair,
        up: Arc<Mutex<Vec<(String, Value)>>>,
        down: Arc<Mutex<Vec<(String, Value)>>>,
        full: Arc<AtomicBool>,
        relay: tokio::task::JoinHandle<()>,
    }

    impl OtherComputer {
        pub(crate) async fn paired(dir: &Path) -> (Self, DeviceSession) {
            let (up, down) = (Arc::new(Mutex::new(Vec::<(String, Value)>::new())), Arc::new(Mutex::new(Vec::<(String, Value)>::new())));
            let (sent, answers) = (Arc::clone(&up), Arc::clone(&down));
            let full = Arc::new(AtomicBool::new(false));
            let space_full = Arc::clone(&full);
            let (port, relay) = serve(usize::MAX, move |headers, body| {
                let mut line = headers.split_whitespace();
                let (method, path) = (line.next().unwrap(), line.next().unwrap());
                let id = path.rsplit('/').next().unwrap().to_owned();
                let mut answers = answers.lock().unwrap();
                match method {
                    "PUT" if space_full.load(Ordering::SeqCst) => (507, json!({})),
                    "PUT" => {
                        sent.lock().unwrap().push((id, body));
                        (201, json!({}))
                    }
                    "DELETE" => {
                        answers.retain(|(nonce, _)| *nonce != id);
                        (200, json!({}))
                    }
                    _ if path.contains("/messages?") => (200, json!({ "messages": answers.iter().map(|(id, _)| json!({ "id": id, "size": 1 })).collect::<Vec<_>>() })),
                    _ => (200, answers.iter().find(|(nonce, _)| *nonce == id).unwrap().1.clone()),
                }
            })
            .await;
            let (keys, device) = (DeviceKeyPair::generate(), DeviceKeyPair::generate());
            let relay_link = RelayCredentials {
                sync: false,
                url: format!("http://127.0.0.1:{port}"), space: "space".into(), up: "up".into(), down: "down".into(), token: "fixture".into(),
            };
            let link = RemoteDeviceLink {
                hub_id: keys.hub_id(), hub_pk: keys.public_key_base64url(), hub_name: None, device_id: "win-fixture2".into(), role: "admin".into(),
                addrs: Vec::new(), manual_addr: None, last_direct_addr: None, relay: Some(relay_link.metadata()), frozen: false,
            };
            let own = DeviceKeyPair::from_raw_bytes(device.private_key_bytes());
            let session = DeviceSession::new(dir.into(), 1, link, own, Some("fixture".into())).unwrap();
            (Self { keys, device, up, down, full, relay }, session)
        }

        pub(crate) async fn restart(&self, dir: &Path, previous: &DeviceSession, generation: u64) -> DeviceSession {
            let own = DeviceKeyPair::from_raw_bytes(self.device.private_key_bytes());
            DeviceSession::new(dir.into(), generation, previous.link_snapshot().await, own, Some("fixture".into())).unwrap()
        }

        /// The mailbox space has no room left for another message.
        pub(crate) fn fill(&self, full: bool) {
            self.full.store(full, Ordering::SeqCst);
        }

        /// Every request put into the mailbox since the last call, opened.
        pub(crate) fn requests(&self) -> Vec<Value> {
            let sender = self.device.public_key_bytes();
            self.up.lock().unwrap().iter().map(|(_, envelope)| {
                let envelope: RequestEnvelope = serde_json::from_value(envelope.clone()).unwrap();
                serde_json::from_slice(&open_request_bytes(&envelope, &self.keys, Some(&sender)).unwrap()).unwrap()
            }).collect()
        }

        /// Switched on, it works through the mailbox and answers everything.
        pub(crate) fn answer(&self, mut reply: impl FnMut(&Value) -> (u16, Value)) {
            for request in self.requests() {
                let (status, body) = reply(&request);
                let nonce = request["nonce"].as_str().unwrap();
                let answer = seal_response_bytes(&self.keys, &self.device.public_key_bytes(), nonce,
                    json!({ "status": status, "body": body }).to_string().as_bytes(), None).unwrap();
                self.down.lock().unwrap().push((nonce.into(), serde_json::to_value(answer).unwrap()));
            }
            self.up.lock().unwrap().clear();
        }
    }

    impl Drop for OtherComputer {
        fn drop(&mut self) {
            self.relay.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::test_support::OtherComputer;
    use serde_json::json;

    fn reply(status: u16) -> DeviceReply {
        DeviceReply { status, body: json!({}), via_relay: true }
    }

    #[test]
    fn a_repeated_request_waits_for_the_answer_to_the_first_one() {
        let (mut letters, now) = (Letters::default(), Instant::now());
        let body = json!({ "records": [{ "id": "a" }], "operation_context": { "seq": 1 } });
        let first = fingerprint("ingest", &body);
        assert!(matches!(letters.reserve("ingest", first, "one", now), Earlier::None));

        // The attempt number changes with every try.
        let again = fingerprint("ingest", &json!({ "operation_context": { "seq": 5 }, "records": [{ "id": "a" }] }));
        let later = now + Duration::from_secs(3600);
        assert!(matches!(letters.reserve("ingest", again, "unused", later), Earlier::Waiting(nonce) if nonce == "one"));
        let other = fingerprint("ingest", &json!({ "records": [{ "id": "b" }] }));
        assert!(matches!(letters.reserve("ingest", other, "other", later), Earlier::None));

        // An answer that comes after everybody gave up is there for the next attempt, but not for ever.
        assert!(!letters.answer("one", reply(200), later));
        assert!(matches!(letters.reserve("ingest", again, "unused", later + Duration::from_secs(299)), Earlier::Answered(_)));
        assert!(matches!(letters.reserve("ingest", again, "two", later + Duration::from_secs(299)), Earlier::None));
        letters.answer("two", reply(200), later);
        assert!(matches!(letters.reserve("ingest", again, "three", later + Duration::from_secs(300)), Earlier::None));
    }

    #[tokio::test]
    async fn a_computer_that_was_off_for_a_night_finds_every_background_request_once() {
        let dir = tempfile::tempdir().unwrap();
        let (other, session) = OtherComputer::paired(dir.path()).await;
        let short = Duration::from_millis(50);
        for _ in 0..3 {
            assert!(session.send("records.get", json!({ "ids": ["a"] }), short).await.is_err());
            assert!(session.send("collector.status", json!({ "time": rand::random::<u32>() }), short).await.is_err());
        }
        // What somebody asks for in a window is asked anew.
        for _ in 0..2 {
            assert!(session.send_viewer("records.get", json!({ "ids": ["a"] }), short, true).await.is_err());
        }
        let asked: Vec<_> = other.requests().iter().map(|request| request["op"].as_str().unwrap().to_owned()).collect();
        assert_eq!(asked, ["records.get", "collector.status", "records.get", "records.get"]);

        // Its late answers serve the next attempt without another message.
        other.answer(|request| (200, json!({ "for": request["op"] })));
        assert!(session.poll_down_once().await);
        let reply = session.send("records.get", json!({ "ids": ["a"] }), short).await.unwrap();
        assert_eq!((reply.status, &reply.body["for"]), (200, &json!("records.get")));
        assert!(other.requests().is_empty());
    }

    #[tokio::test]
    async fn identical_background_requests_asked_at_once_share_one_letter_and_its_answer() {
        let dir = tempfile::tempdir().unwrap();
        let (other, session) = OtherComputer::paired(dir.path()).await;
        let session = std::sync::Arc::new(session);
        let ask = || {
            let session = std::sync::Arc::clone(&session);
            tokio::spawn(async move { session.send("audio.sync", json!({ "device": "win-fixture2" }), Duration::from_secs(10)).await })
        };
        let (first, second) = (ask(), ask());
        let deadline = Instant::now() + Duration::from_secs(5);
        while other.requests().is_empty() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Both callers are waiting by now; there is still one letter in the mailbox.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(other.requests().len(), 1);
        other.answer(|_| (200, json!({ "retention_days": 7 })));
        assert!(session.poll_down_once().await);
        for reply in [first.await.unwrap().unwrap(), second.await.unwrap().unwrap()] {
            assert_eq!((reply.status, &reply.body["retention_days"]), (200, &json!(7)));
        }
    }

    #[test]
    fn superseded_pulls_release_their_slot_without_displacing_a_write() {
        let (mut letters, now) = (Letters::default(), Instant::now());
        let ack = fingerprint("projection.ack", &json!({"epoch":3,"cursor":18}));
        assert!(matches!(letters.reserve("projection.ack", ack, "ack", now), Earlier::None));
        for page in 0..=LIMIT {
            let print = fingerprint("projection.pull", &json!({"epoch":3,"cursor":page}));
            assert!(matches!(letters.reserve("projection.pull", print, &page.to_string(), now), Earlier::None));
        }
        assert!(matches!(letters.reserve("projection.ack", ack, "other", now), Earlier::Waiting(id) if id == "ack"));
    }

    #[test]
    fn the_mailbox_holds_one_status_and_a_limited_number_of_requests() {
        let (mut letters, now) = (Letters::default(), Instant::now());
        letters.add("status", "collector.status", fingerprint("collector.status", &json!({ "time": 1 })), false, now);
        let next = fingerprint("collector.status", &json!({ "time": 2 }));
        assert!(matches!(letters.reserve("collector.status", next, "next", now + Duration::from_secs(60)), Earlier::Full));
        assert!(matches!(letters.reserve("collector.status", next, "next", now + PATIENCE), Earlier::None));
        for index in 0..LIMIT {
            letters.add(&index.to_string(), "records.get", fingerprint("records.get", &json!(index)), false, now);
        }
        assert!(matches!(letters.reserve("ingest", fingerprint("ingest", &json!({})), "over", now), Earlier::Full));
    }

    #[tokio::test]
    async fn a_batch_the_full_mailbox_refused_goes_in_again_under_the_same_nonce_after_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let (other, session) = OtherComputer::paired(dir.path()).await;
        other.fill(true);
        assert!(session.post_ingest(json!({ "records": [] }), vec!["first".into()], 1).await.is_err());
        // While the space is full, no further batch takes a place.
        assert!(session.post_ingest(json!({ "records": [] }), vec!["second".into()], 1).await.is_err());
        let posted = session.posted_batches();
        assert_eq!((posted.len(), posted[0].delivered), (1, false));

        let session = other.restart(dir.path(), &session, 1).await;
        assert!(!session.posted_batches()[0].delivered);
        other.fill(false);
        assert!(session.poll_down_once().await);
        let requests = other.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["nonce"], json!(posted[0].nonce));
        assert!(session.posted_batches()[0].delivered);
        assert!(session.poll_down_once().await);
        assert!(other.requests().len() == 1, "a confirmed batch is not put in again");
    }

    #[test]
    fn a_journal_saved_before_unsent_batches_were_kept_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("relay-journal.dpapi");
        let saved = json!([
            { "batch": { "nonce": "waiting", "files": ["a"], "count": 2, "attempted_at": "2026-12-01T08:00:00Z" }, "answer": null },
            { "batch": { "nonce": "answered", "files": ["b"], "count": 1, "attempted_at": "2026-12-01T08:00:00Z" },
              "answer": { "status": 200, "body": { "accepted": 1 }, "via_relay": true } },
        ]);
        fs::write(&path, default_cipher().encrypt(saved.to_string().as_bytes()).unwrap()).unwrap();
        let letters = Letters::open(path).unwrap();
        let posted = letters.posted();
        assert_eq!(posted.iter().map(|batch| (batch.nonce.as_str(), batch.delivered)).collect::<Vec<_>>(),
            [("waiting", true), ("answered", true)]);
        assert!(letters.unsent().is_empty(), "an older batch may be in the mailbox already");
        assert!(matches!(letters.posted_reply("answered"), Mail::Answered(reply) if reply.status == 200));
    }

    #[tokio::test]
    async fn a_late_401_freezes_the_link_unless_it_answers_a_diagnostic_request() {
        for (op, viewer, frozen) in [("operations.publish", true, false), ("records.create", true, true), ("sync", false, true)] {
            let dir = tempfile::tempdir().unwrap();
            let (other, session) = OtherComputer::paired(dir.path()).await;
            let short = Duration::from_millis(50);
            let sent = if viewer {
                session.send_viewer(op, json!({ "time": 1 }), short, true).await
            } else {
                session.send(op, json!({ "time": 1 }), short).await
            };
            assert!(sent.is_err());
            other.answer(|_| (401, json!({})));
            assert!(session.poll_down_once().await);
            assert_eq!(session.is_frozen().await, frozen, "{op}");
        }
    }

    #[test]
    fn a_posted_batch_keeps_its_answer_until_it_is_fetched() {
        let (mut letters, now) = (Letters::default(), Instant::now());
        let print = fingerprint("ingest", &json!({}));
        letters.add("batch", "ingest", print, true, now);
        assert!(letters.expecting(now) && !letters.expecting(now + Duration::from_secs(30)));
        assert!(matches!(letters.take("batch"), Mail::Waiting));
        assert!(letters.answer("batch", reply(200), now));
        assert!(matches!(letters.reserve("ingest", print, "fresh", now + PATIENCE * 2), Earlier::None), "it answers nobody else");
        assert!(matches!(letters.take("batch"), Mail::Answered(reply) if reply.status == 200));
        assert!(matches!(letters.take("batch"), Mail::Gone));
    }
}
