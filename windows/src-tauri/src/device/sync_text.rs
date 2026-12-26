//! Temporary Android transcript copies. These never enter the Hub or agent APIs.
use super::binding::RelayMetadata;
use super::envelope::{
    decode_base64url_exact, is_valid_device_id, is_valid_public_key, open_response_value,
    DeviceKeyPair, ResponseEnvelope,
};
use chrono::DateTime;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        handshake::client::Request,
        protocol::WebSocketConfig,
        Error as SocketError, Message as Frame,
    },
};

pub(super) const WEEK_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub(super) const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
pub(super) const WATCH_HEADER: &str = "X-Tacit-Sync-Watch";
const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
const MAX_CACHE_BODY_BYTES: usize = 50 * 1024 * 1024;
const MAX_IDENTITIES: usize = 10_000;
const MAX_DELIVERIES: usize = 64;

fn identifier(value: &str) -> bool {
    value.len() == 22 && decode_base64url_exact::<16>(value).is_ok()
}

fn ulid(value: &str) -> bool {
    value.len() == 26
        && value.as_bytes()[0] <= b'7'
        && value
            .bytes()
            .all(|byte| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&byte))
}

pub(super) fn mailbox_url(relay: &RelayMetadata) -> Option<String> {
    if !relay.sync || !identifier(&relay.space) || !identifier(&relay.down) {
        return None;
    }
    let url = reqwest::Url::parse(&relay.url).ok()?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if (url.scheme() != "https" && !(url.scheme() == "http" && local))
        || super::pairing::normalize_origin(&relay.url, false).as_deref() != Some(&relay.url)
    {
        return None;
    }
    Some(format!("{}/v1/spaces/{}/sync", relay.url, relay.space))
}

fn watch_request(
    relay: &RelayMetadata,
    token: &str,
    generation: &str,
) -> Result<Request, SocketError> {
    let url = mailbox_url(relay)
        .filter(|_| identifier(generation))
        .ok_or(SocketError::ConnectionClosed)?;
    let mut request =
        format!("ws{}/watch?generation={generation}", &url[4..]).into_client_request()?;
    let mut auth = format!("Bearer {token}")
        .parse::<tokio_tungstenite::tungstenite::http::HeaderValue>()
        .map_err(|_| SocketError::ConnectionClosed)?;
    auth.set_sensitive(true);
    request.headers_mut().insert("authorization", auth);
    Ok(request)
}

// One hint per subscription. Only a subsequent authenticated GET can
// change the cache. No application heartbeat keeps the server awake.
pub(super) async fn wait_for_change(
    relay: &RelayMetadata,
    token: &str,
    generation: &str,
) -> Result<(), SocketError> {
    let request = watch_request(relay, token, generation)?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(64))
        .max_frame_size(Some(64));
    let (mut socket, initial) = tokio::time::timeout(Duration::from_secs(10), async {
        let (mut socket, _) = connect_async_with_config(request, Some(config), false).await?;
        let first = socket.next().await.ok_or(SocketError::ConnectionClosed)??;
        Ok::<_, SocketError>((socket, first))
    })
    .await
    .map_err(|_| SocketError::ConnectionClosed)??;
    match initial {
        Frame::Text(text) if text == "sync" => return Ok(()),
        Frame::Text(text) if text == "ready" => {}
        _ => return Err(SocketError::ConnectionClosed),
    }
    while let Some(frame) = socket.next().await {
        match frame? {
            Frame::Text(text) if text == "sync" => return Ok(()),
            Frame::Ping(_) | Frame::Pong(_) => continue,
            _ => break,
        }
    }
    Err(SocketError::ConnectionClosed)
}

#[derive(Deserialize)]
struct Delivery {
    #[serde(default)]
    watch: bool,
    epoch: u64,
    generation: String,
    grant: ResponseEnvelope,
    messages: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Peer {
    device: String,
    #[serde(rename = "box")]
    mailbox: String,
    key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Grant {
    kind: String,
    space: String,
    epoch: u64,
    generation: String,
    device: String,
    #[serde(rename = "box")]
    mailbox: String,
    expires: i64,
    peers: Vec<Peer>,
}

#[derive(Deserialize)]
struct Message {
    from: String,
    slot: String,
    rev: u64,
    deleted: bool,
    envelope: ResponseEnvelope,
}

#[derive(Serialize)]
pub(super) struct Receipt {
    from: String,
    slot: String,
    rev: u64,
}

struct Copy {
    receipt: Receipt,
    deleted: bool,
    id: String,
    row: Option<Value>,
    bytes: usize,
}

pub(super) struct Page {
    pub(super) watch: bool,
    grant: Grant,
    copies: Vec<Copy>,
}

impl Page {
    pub(super) fn open(
        wire: &[u8],
        relay: &RelayMetadata,
        device: &str,
        keys: &DeviceKeyPair,
        hub_key: &[u8; 32],
        now: i64,
    ) -> Option<Self> {
        let wire: Delivery = serde_json::from_slice(wire).ok()?;
        if !identifier(&wire.generation)
            || wire.epoch == 0
            || wire.epoch > (1 << 53) - 1
            || wire.messages.len() > MAX_DELIVERIES
        {
            return None;
        }
        let grant: Grant = serde_json::from_value(
            open_response_value(&wire.grant, keys, hub_key, &wire.generation).ok()?,
        )
        .ok()?;
        if grant.kind != "sync.grant"
            || grant.device != device
            || grant.mailbox != relay.down
            || grant.space != relay.space
            || grant.epoch != wire.epoch
            || grant.generation != wire.generation
            || grant.peers.len() > 100
            || grant.expires <= now
            || grant.expires > now + WEEK_MS
        {
            return None;
        }
        let mut peers = HashMap::new();
        let mut devices = HashSet::new();
        for peer in &grant.peers {
            let key = decode_base64url_exact::<32>(&peer.key).ok()?;
            if !peer.device.starts_with("android-")
                || !is_valid_device_id(&peer.device)
                || !identifier(&peer.mailbox)
                || peer.mailbox == relay.down
                || !is_valid_public_key(&key)
                || !devices.insert(&peer.device)
                || peers.insert(&peer.mailbox, (&peer.device, key)).is_some()
            {
                return None;
            }
        }
        let mut copies: Vec<_> = wire
            .messages
            .into_iter()
            // An unreadable item might withdraw a previously received record.
            // Reject the entire page so the caller clears the temporary layer.
            .map(|wire| {
                let message = serde_json::from_value(wire).ok()?;
                Copy::open(message, &grant, &peers, keys)
            })
            .collect::<Option<Vec<_>>>()?;
        copies.sort_by_key(|copy| !copy.deleted);
        Some(Self {
            watch: wire.watch && copies.is_empty(),
            grant,
            copies,
        })
    }

    pub(super) fn generation(&self) -> &str {
        &self.grant.generation
    }
}

impl Copy {
    fn open(
        message: Message,
        grant: &Grant,
        peers: &HashMap<&String, (&String, [u8; 32])>,
        keys: &DeviceKeyPair,
    ) -> Option<Self> {
        let (device, key) = peers.get(&message.from)?;
        if !identifier(&message.slot)
            || message.rev == 0
            || message.rev > (1 << 53) - 1
            || serde_json::to_vec(&message.envelope).ok()?.len() > MAX_MESSAGE_BYTES
        {
            return None;
        }
        let mut plain = open_response_value(&message.envelope, keys, key, &message.slot).ok()?;
        if plain["kind"] != "sync.text"
            || plain["space"] != grant.space
            || plain["generation"] != grant.generation
            || plain["from"] != message.from
            || plain["to"] != grant.mailbox
            || plain["slot"] != message.slot
            || plain["rev"].as_u64() != Some(message.rev)
            || plain["deleted"].as_bool() != Some(message.deleted)
        {
            return None;
        }
        let mut record = plain["record"].take();
        let id = record["id"].as_str().filter(|id| ulid(id))?.to_owned();
        let fields = record.as_object()?;
        if message.deleted {
            if fields.len() != 1 {
                return None;
            }
        } else {
            if fields.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "id" | "version_id"
                        | "device"
                        | "source"
                        | "kind"
                        | "sensitivity"
                        | "title"
                        | "body"
                        | "t_start"
                        | "t_end"
                )
            }) || !record["version_id"].as_str().is_some_and(ulid)
                || record["device"].as_str() != Some(device.as_str())
                || record["source"] != "android.audio"
                || record["kind"] != "event"
                || record["sensitivity"] != "normal"
                || !record["title"].is_string()
                || !record["body"].is_string()
            {
                return None;
            }
            let start = DateTime::parse_from_rfc3339(record["t_start"].as_str()?).ok()?;
            if let Some(end) = record.get("t_end").filter(|end| !end.is_null()) {
                if DateTime::parse_from_rfc3339(end.as_str()?).ok()? < start {
                    return None;
                }
            }
            record["sync_copy"] = Value::Bool(true);
        }
        let bytes = serde_json::to_vec(&record).ok()?.len();
        Some(Self {
            receipt: Receipt {
                from: message.from,
                slot: message.slot,
                rev: message.rev,
            },
            deleted: message.deleted,
            id,
            row: (!message.deleted).then_some(record),
            bytes,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Slot {
    id: String,
    rev: u64,
    deleted: bool,
    expires: i64,
    bytes: usize,
    row: Option<Value>,
}

impl Slot {
    fn clear(&mut self) -> bool {
        self.bytes = 0;
        self.row.take().is_some()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(super) struct SyncText {
    scope: Option<[u8; 32]>,
    grant: Option<Grant>,
    revoked: bool,
    slots: HashMap<String, Slot>,
    #[serde(default)]
    formal: HashSet<String>,
}

impl SyncText {
    pub(super) fn has_state(&self) -> bool {
        self.grant.is_some() || !self.formal.is_empty()
    }

    pub(super) fn configure(&mut self, scope: Option<[u8; 32]>) -> bool {
        if scope.is_none() {
            return self.revoke();
        }
        if self.scope == scope {
            return false;
        }
        *self = Self {
            scope,
            ..Self::default()
        };
        true
    }

    pub(super) fn generation(&self, now: i64) -> Option<String> {
        self.grant
            .as_ref()
            .filter(|grant| !self.revoked && grant.expires > now)
            .map(|grant| grant.generation.clone())
    }

    pub(super) fn next_expiry(&self) -> Option<i64> {
        if self.revoked {
            return None;
        }
        let grant = self.grant.as_ref()?;
        self.slots
            .values()
            .filter(|slot| slot.row.is_some())
            .map(|slot| slot.expires.min(grant.expires))
            .min()
    }

    pub(super) fn revoke(&mut self) -> bool {
        let changed = !self.revoked && self.grant.is_some();
        self.revoked |= changed;
        self.clear() || changed
    }

    pub(super) fn clear(&mut self) -> bool {
        self.slots
            .values_mut()
            .fold(false, |changed, slot| slot.clear() || changed)
    }

    pub(super) fn prune(&mut self, now: i64) -> bool {
        if self.generation(now).is_none() {
            return self.clear();
        }
        self.slots
            .values_mut()
            .filter(|slot| slot.expires <= now)
            .fold(false, |changed, slot| slot.clear() || changed)
    }

    pub(super) fn suppress(&mut self, ids: &HashSet<&str>) -> bool {
        if ids.is_empty() { return false; }
        self.slots
            .values_mut()
            .filter(|slot| {
                ids.contains(slot.id.as_str()) || slot.row.as_ref().and_then(|row| row["version_id"].as_str())
                    .is_some_and(|id| ids.contains(id))
            })
            .fold(false, |changed, slot| slot.clear() || changed)
    }

    /// Remember roots already seen through the Hub before a delayed mailbox delivery arrives.
    pub(super) fn observe_formal<'a>(
        &mut self,
        records: impl IntoIterator<Item = &'a Value>,
    ) -> (bool, bool) {
        if self.scope.is_none() {
            return (false, false);
        }
        let mut changed = false;
        let mut confirmed = HashSet::new();
        for record in records {
            if record["source"] != "android.audio" {
                continue;
            }
            let Some(id) = record["id"].as_str().filter(|id| ulid(id)) else {
                continue;
            };
            confirmed.insert(id);
            if self.formal.len() < MAX_IDENTITIES {
                changed |= self.formal.insert(id.to_owned());
            }
        }
        let withdrew = self.suppress(&confirmed);
        (changed || withdrew, withdrew)
    }

    pub(super) fn knows(&self, id: &str) -> bool {
        self.slots.values().any(|slot| slot.id == id)
    }

    pub(super) fn rows(&self, now: i64) -> impl Iterator<Item = &Value> {
        let authorized = self
            .grant
            .as_ref()
            .is_some_and(|grant| !self.revoked && grant.expires > now);
        self.slots
            .values()
            .filter(move |slot| authorized && slot.expires > now)
            .filter_map(|slot| slot.row.as_ref())
    }

    /// A missing receipt keeps the message at the relay. Only authenticated messages enter the cache.
    pub(super) fn apply(
        &mut self,
        page: Page,
        now: i64,
        formal: impl Fn(&str) -> bool,
        discard_rows: bool,
    ) -> (Vec<Receipt>, bool, bool, bool) {
        let mut withdrew = self.prune(now);
        if let Some(old) = &self.grant {
            let new = &page.grant;
            if new.epoch < old.epoch
                || (new.epoch > old.epoch && new.generation == old.generation)
                || (new.epoch == old.epoch
                    && (self.revoked
                        || new.generation != old.generation
                        || new.peers != old.peers
                        || new.expires < old.expires))
            {
                withdrew |= self.clear();
                return (Vec::new(), withdrew, false, withdrew);
            }
            if new.epoch > old.epoch {
                withdrew |= self.clear();
                self.slots.clear();
            }
        }
        self.revoked = false;
        let mut bytes: usize = self.slots.values().map(|slot| slot.bytes).sum();
        let mut ack = Vec::new();
        let mut changed = false;
        for copy in page.copies {
            let key = format!("{}/{}", copy.receipt.from, copy.receipt.slot);
            let existing = self.slots.get(&key);
            if let Some(slot) = existing {
                if slot.id != copy.id {
                    continue;
                }
                if slot.rev >= copy.receipt.rev || (slot.deleted && !copy.deleted) {
                    ack.push(copy.receipt);
                    continue;
                }
            } else if self.slots.len() >= MAX_IDENTITIES {
                if copy.deleted {
                    // The server cannot hold more identities in one generation. Fail closed if it does.
                    withdrew |= self.revoke();
                    return (Vec::new(), withdrew, false, true);
                }
                continue;
            }

            // A second slot for this root cannot undo a withdrawal, cache clear, or Hub arrival.
            let keep = !copy.deleted
                && !discard_rows
                && !self.formal.contains(&copy.id)
                && !formal(&copy.id)
                && !self.slots.iter().any(|(other, slot)| {
                    slot.id == copy.id && (other != &key || slot.row.is_none())
                });
            let previous_bytes = existing.map_or(0, |slot| slot.bytes);
            let next_bytes = if keep { copy.bytes } else { 0 };
            if bytes - previous_bytes + next_bytes > MAX_CACHE_BODY_BYTES {
                continue;
            }
            bytes = bytes - previous_bytes + next_bytes;
            let expires = existing.map_or(now + WEEK_MS, |slot| slot.expires);
            withdrew |= existing.is_some_and(|slot| slot.row.is_some());
            if copy.deleted {
                for slot in self.slots.values_mut().filter(|slot| slot.id == copy.id) {
                    if slot.clear() {
                        withdrew = true;
                    }
                }
                bytes = self.slots.values().map(|slot| slot.bytes).sum();
            }
            changed |= keep;
            self.slots.insert(
                key,
                Slot {
                    id: copy.id,
                    rev: copy.receipt.rev,
                    deleted: copy.deleted,
                    expires,
                    bytes: next_bytes,
                    row: if keep { copy.row } else { None },
                },
            );
            ack.push(copy.receipt);
        }
        let dirty = withdrew || self.grant.as_ref() != Some(&page.grant);
        self.grant = Some(page.grant);
        (ack, withdrew, changed, dirty)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::envelope::seal_response_bytes;
    use serde_json::json;

    const FIXTURE: &str = include_str!("../../../../schema/fixtures/sync-text.json");

    struct Fixture {
        data: Value,
        relay: RelayMetadata,
        device: String,
        hub: DeviceKeyPair,
        windows: DeviceKeyPair,
        now: i64,
    }

    impl Fixture {
        fn new() -> Self {
            let data: Value = serde_json::from_str(FIXTURE).unwrap();
            let relay = RelayMetadata {
                sync: true,
                url: "https://sync.example.test".into(),
                space: data["space"].as_str().unwrap().into(),
                up: data["hub"]["box"].as_str().unwrap().into(),
                down: data["windows"]["box"].as_str().unwrap().into(),
            };
            let keys = |name: &str| {
                DeviceKeyPair::from_hex(data[name]["private_key_hex"].as_str().unwrap()).unwrap()
            };
            Self {
                relay,
                hub: keys("hub"),
                windows: keys("windows"),
                device: data["windows"]["device"].as_str().unwrap().into(),
                now: data["now"].as_i64().unwrap(),
                data,
            }
        }

        fn wire(&self, messages: &[&str]) -> Value {
            let mut wire = self.data["windows"]["grant"]["wire"].clone();
            wire["messages"] = json!(messages
                .iter()
                .map(|name| &self.data["windows"][name]["message"])
                .collect::<Vec<_>>());
            wire
        }

        fn open(&self, wire: Value, now: i64) -> Option<Page> {
            Page::open(
                &serde_json::to_vec(&wire).unwrap(),
                &self.relay,
                &self.device,
                &self.windows,
                &self.hub.public_key_bytes(),
                now,
            )
        }

        fn page(&self, messages: &[&str]) -> Page {
            self.open(self.wire(messages), self.now).unwrap()
        }
    }

    #[test]
    fn shared_sync_text_fixture_authenticates_corrections_and_withdrawal() {
        let f = Fixture::new();
        let id = f.data["windows"]["create"]["plain"]["record"]["id"]
            .as_str()
            .unwrap();
        let mut cache = SyncText::default();
        let (ack, _, _, _) = cache.apply(f.page(&["create"]), f.now, |_| false, false);
        assert_eq!(ack.len(), 1);
        assert_eq!(cache.rows(f.now).next().unwrap()["body"], "风铃放在东门。");
        cache = serde_json::from_value(serde_json::to_value(cache).unwrap()).unwrap();
        cache.apply(f.page(&["correct", "create"]), f.now, |_| false, false);
        assert_eq!(cache.rows(f.now).next().unwrap()["body"], "风铃移到北门。");
        let (ack, withdrew, _, _) =
            cache.apply(f.page(&["correct", "withdraw"]), f.now, |_| false, false);
        assert_eq!(ack.len(), 2);
        assert!(withdrew);
        cache.apply(f.page(&["create", "correct"]), f.now, |_| false, false);
        assert!(cache.knows(id));
        assert_eq!(cache.rows(f.now).count(), 0);
    }

    #[test]
    fn only_validated_routes_and_grants_can_start_a_sync_watch() {
        let f = Fixture::new();
        let watch = &f.data["watch"];
        let generation = f.data["generation"].as_str().unwrap();
        let request = watch_request(&f.relay, "test-scope", generation).unwrap();
        assert_eq!(request.uri().scheme_str(), Some("wss"));
        assert_eq!(request.uri().path_and_query().unwrap().as_str(), watch["path"]);
        assert_eq!(request.headers()["authorization"], "Bearer test-scope");
        assert_eq!(WATCH_HEADER, watch["header"]);
        assert!(watch_request(&f.relay, "test-scope", "?token").is_err());
        let mut disabled = f.relay.clone();
        disabled.sync = false;
        assert!(watch_request(&disabled, "test-scope", generation).is_err());
        assert!(!f.page(&[]).watch);
        for messages in [&[][..], &["create"][..]] {
            let mut wire = f.wire(messages);
            wire["watch"] = json!(true);
            assert_eq!(f.open(wire, f.now).unwrap().watch, messages.is_empty());
        }
    }

    #[tokio::test]
    async fn sync_watch_accepts_a_pending_delivery_or_wakes_from_idle() {
        use futures_util::SinkExt;
        use tokio::net::TcpListener;
        let mut f = Fixture::new();
        let watch = &f.data["watch"];
        for idle in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            f.relay.url = format!("http://{}", listener.local_addr().unwrap());
            let send = async {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                if idle {
                    socket.send(Frame::text(watch["ready"].as_str().unwrap())).await.unwrap();
                }
                socket.send(Frame::text(watch["changed"].as_str().unwrap())).await.unwrap();
            };
            let wait = wait_for_change(&f.relay, "test-scope", f.data["generation"].as_str().unwrap());
            let (_, result) = tokio::join!(send, wait);
            result.unwrap();
        }
    }

    #[test]
    fn sync_text_rejects_other_recipient_epoch_and_message_context() {
        let f = Fixture::new();
        for case in f.data["clockCases"].as_array().unwrap() {
            let at = case["at"].as_i64().unwrap();
            assert_eq!(
                f.open(f.wire(&[]), at).is_some(),
                case["valid"].as_bool().unwrap(),
                "grant at {at}"
            );
        }
        assert!(f
            .open(f.data["mac"]["grant"]["wire"].clone(), f.now)
            .is_none());
        assert!(f.open(f.wire(&[]), f.now + WEEK_MS).is_none());
        for (key, value) in [
            ("from", json!(f.relay.down)),
            ("slot", json!(f.relay.space)),
            ("rev", json!(4)),
            ("deleted", json!(true)),
            (
                "envelope",
                f.data["mac"]["create"]["message"]["envelope"].clone(),
            ),
        ] {
            let mut wire = f.wire(&["create"]);
            wire["messages"][0][key] = value;
            assert!(
                f.open(wire, f.now).is_none(),
                "accepted changed {key}"
            );
        }

        let mut broken = f.wire(&["create", "withdraw"]);
        broken["messages"][1]["envelope"]["ct"] = json!("corrupted");
        assert!(f.open(broken, f.now).is_none());

        let mut cache = SyncText::default();
        cache.apply(f.page(&["create"]), f.now, |_| false, false);
        let mut grant = f.data["windows"]["grant"]["plain"].clone();
        grant["epoch"] = json!(2);
        grant["generation"] = json!(f.relay.space);
        let seal = seal_response_bytes(
            &f.hub,
            &f.windows.public_key_bytes(),
            &f.relay.space,
            &serde_json::to_vec(&grant).unwrap(),
            None,
        )
        .unwrap();
        let page = f
            .open(
                json!({"epoch": 2, "generation": f.relay.space, "grant": seal, "messages": []}),
                f.now,
            )
            .unwrap();
        let (_, withdrew, _, _) = cache.apply(page, f.now, |_| false, false);
        assert!(withdrew);
        let (ack, _, _, _) = cache.apply(f.page(&["create"]), f.now, |_| false, false);
        assert!(ack.is_empty());
        assert_eq!(cache.rows(f.now).count(), 0);
    }

    #[test]
    fn cleared_expired_and_formal_copies_do_not_reappear() {
        let f = Fixture::new();
        let mut cache = SyncText::default();
        cache.apply(f.page(&["create"]), f.now, |_| false, true);
        cache.apply(f.page(&["correct"]), f.now, |_| false, false);
        assert_eq!(cache.rows(f.now).count(), 0);

        let mut cache = SyncText::default();
        cache.configure(Some([1; 32]));
        assert!(
            cache
                .observe_formal([&f.data["windows"]["create"]["plain"]["record"]])
                .0
        );
        cache.apply(f.page(&["create"]), f.now, |_| false, false);
        cache.apply(f.page(&["correct"]), f.now, |_| false, false);
        assert_eq!(cache.rows(f.now).count(), 0);

        let mut cache = SyncText::default();
        cache.apply(f.page(&["create"]), f.now, |_| false, false);
        assert_eq!(cache.rows(f.now + WEEK_MS).count(), 0);
        assert!(cache.prune(f.now + WEEK_MS));
        cache.apply(f.page(&["correct"]), f.now, |_| false, false);
        assert_eq!(cache.rows(f.now).count(), 0);

        let mut cache = SyncText::default();
        cache.apply(f.page(&["create"]), f.now, |_| false, false);
        assert!(cache.revoke());
        assert!(cache
            .apply(f.page(&["correct"]), f.now, |_| false, false)
            .0
            .is_empty());
        assert_eq!(cache.rows(f.now).count(), 0);
    }

    #[test]
    fn old_mailbox_configs_do_not_enable_sync() {
        let config: RelayMetadata = serde_json::from_value(json!({
            "url": "https://sync.tacit.jinso.top", "space": "CgoKCgoKCgoKCgoKCgoKCg",
            "up": "AQEBAQEBAQEBAQEBAQEBAQ", "down": "BAQEBAQEBAQEBAQEBAQEBA"
        }))
        .unwrap();
        assert!(mailbox_url(&config).is_none());
        assert!(serde_json::to_value(config).unwrap().get("sync").is_none());
        let f = Fixture::new();
        let restored = serde_json::from_value(serde_json::to_value(&f.relay).unwrap()).unwrap();
        assert_eq!(
            mailbox_url(&restored).unwrap(),
            format!("{}/v1/spaces/{}/sync", f.relay.url, f.relay.space)
        );
    }
}
