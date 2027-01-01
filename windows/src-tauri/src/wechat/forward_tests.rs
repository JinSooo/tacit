use super::*;
use crate::{
    device::{
        binding::{remote_dir, write_hub_binding, HubBinding},
        envelope::DeviceKeyPair,
    },
    outbox::{default_cipher, DiskOutbox, OutboxCipher, OutboxError, DEFAULT_OUTBOX_MAX_BYTES},
};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::{fs, io::Write, time::Duration};

use super::super::super::forward_archive;
use super::super::{format, Hint, Read};

const PLAIN: &str = "·小松\n2026/12/11 10:21\n周六上午九点在北门集合\n";
const GROUP: &str = "·小松\n2026/12/11 10:21\n周六上午九点在北门集合\n\n·小桥\n2026/12/11 10:22\n我带一张地图\n\n·小河\n2026/12/11 10:23\n[Photo] sample.jpg\n";

fn field(row: &Value, key: &str) -> String {
    row[key].as_str().unwrap().to_owned()
}

fn iso(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[test]
fn every_shared_forward_example() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../schema/fixtures/wechat-forward.json"
    ))
    .unwrap();
    for row in fixtures["parse"].as_array().unwrap() {
        let zone: chrono_tz::Tz = field(row, "zone").parse().unwrap();
        let parsed = format::parse(&field(row, "text"), &zone);
        if row.get("error").is_some() {
            assert!(parsed.is_none(), "{row}");
            continue;
        }
        let messages: Vec<_> = parsed.unwrap().iter().map(|message| {
            serde_json::json!({ "sender": message.sender, "body": message.body, "instant": iso(message.time) })
        }).collect();
        assert_eq!(messages, *row["messages"].as_array().unwrap(), "{row}");
    }
    for row in fixtures["skip"].as_array().unwrap() {
        assert_eq!(
            format::skips_media(&field(row, "body")),
            row["skip"].as_bool().unwrap(),
            "{row}"
        );
    }
    for row in fixtures["source_ref"].as_array().unwrap() {
        assert_eq!(
            format::source_ref(
                &field(row, "chat"),
                &field(row, "sender"),
                row["from_me"] == 1,
                &field(row, "minute"),
                &field(row, "body"),
                row["occurrence"].as_u64().unwrap() as usize
            ),
            field(row, "expected")
        );
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("聊天记录 春游.zip");
    for name in fixtures["archive_transcript_names"].as_array().unwrap() {
        let transcript = format!("nested/{}", name.as_str().unwrap());
        let attachment = format!("{PLAIN}\n{GROUP}");
        fs::write(
            &path,
            zip(&[
                ZipEntry::stored(b"attachment.txt", attachment.as_bytes()),
                ZipEntry::stored(transcript.as_bytes(), PLAIN.as_bytes()),
            ]),
        )
        .unwrap();
        assert_eq!(forward_archive::read(&path, &Utc).unwrap().len(), 1);
    }
}

#[test]
fn resolves_missing_and_repeated_daylight_saving_minutes() {
    let zone = chrono_tz::America::Los_Angeles;
    let messages = format::parse(
        "·A\n2026-3-8 02:30\nSpring\n·A\n2026-11-1 01:30\nFall\n",
        &zone,
    )
    .unwrap();
    assert_eq!(iso(messages[0].time), "2026-03-08T10:30:00Z");
    assert_eq!(iso(messages[1].time), "2026-11-01T08:30:00Z");
}

#[test]
fn rejects_damaged_oversized_and_encrypted_exact_transcripts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("example.zip");
    let good = ZipEntry::stored(b"Chat History.txt", PLAIN.as_bytes());
    let fallback = ZipEntry::stored(b"notes.txt", PLAIN.as_bytes());
    let unsupported = [
        ZipEntry { crc: 1, ..good },
        ZipEntry {
            size: 16 * 1024 * 1024 + 1,
            ..good
        },
        ZipEntry {
            flags: 0x0801,
            ..good
        },
        ZipEntry { method: 8, ..good },
    ];
    for entry in unsupported {
        fs::write(&path, zip(&[entry, fallback])).unwrap();
        assert!(forward_archive::read(&path, &Utc).is_none());
    }
    fs::write(&path, b"not a zip").unwrap();
    assert!(forward_archive::read(&path, &Utc).is_none());
}

#[test]
fn reads_deflated_and_legacy_transcripts_without_opening_other_members() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("example.zip");
    let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
    encoder.write_all(PLAIN.as_bytes()).unwrap();
    let deflated = encoder.finish().unwrap();
    let text = ZipEntry {
        packed: &deflated,
        method: 8,
        flags: 0x0808,
        ..ZipEntry::stored(b"Chat History.txt", PLAIN.as_bytes())
    };
    let attachment = ZipEntry {
        packed: &[0xff],
        method: 8,
        ..ZipEntry::stored(b"nested/image.png", &[])
    };
    fs::write(&path, zip(&[attachment, text])).unwrap();
    assert_eq!(
        forward_archive::read(&path, &Utc).unwrap()[0].sender,
        "小松"
    );

    use base64::{engine::general_purpose::STANDARD, Engine};
    let name = STANDARD.decode("wcTM7LzHwrwudHh0").unwrap();
    let bytes = STANDARD
        .decode("oaTQocvJCjIwMjYtMTItMSAxMDoyMQrR+cD91f3OxAo=")
        .unwrap();
    let transcript = ZipEntry {
        flags: 0,
        ..ZipEntry::stored(&name, &bytes)
    };
    fs::write(
        &path,
        zip(&[transcript, ZipEntry::stored(b"notes.txt", GROUP.as_bytes())]),
    )
    .unwrap();
    assert_eq!(
        forward_archive::read(&path, &Utc).unwrap()[0].body,
        "样例正文"
    );
}

#[test]
fn hints_need_unambiguous_long_messages() {
    let group = batch(GROUP);
    let mut reads = VecDeque::from([
        Read {
            chat: "周末步道".into(),
            key: "周六上午九点在北门集合".into(),
            from_me: true,
        },
        Read {
            chat: "周末步道".into(),
            key: "我带一张地图".into(),
            from_me: false,
        },
    ]);
    let hint = Hint::find(&group, &reads);
    assert_eq!(hint.chat.as_deref(), Some("周末步道"));
    assert_eq!(group.speakers[hint.owner.unwrap()], "小松");
    let form = Form::new(group, &Memory::default(), &reads);
    assert!(
        form.asks_who,
        "a preselected answer still requires confirmation"
    );

    reads.push_back(Read {
        chat: "其他聊天".into(),
        key: "周六上午九点在北门集合".into(),
        from_me: false,
    });
    let one = batch(PLAIN);
    let hint = Hint::find(&one, &reads);
    assert!(hint.chat.is_none());
    assert!(hint.owner.is_none());
}

#[test]
fn queues_two_files_and_remembers_none_and_the_group_across_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let first = dir.join("聊天记录 一.zip");
    let next = dir.join("聊天记录 二.ZIP");
    let changed = GROUP.replace("我带一张地图", "我带两张地图");
    for (path, text) in [(&first, GROUP), (&next, changed.as_str())] {
        fs::write(
            path,
            zip(&[ZipEntry::stored(b"Chat History.txt", text.as_bytes())]),
        )
        .unwrap();
    }
    let mut queue = test_queue(dir);
    for path in paths(
        [
            first.file_name().unwrap().to_owned(),
            next.file_name().unwrap().to_owned(),
        ],
        dir,
    ) {
        queue
            .pending
            .push_back(forward_archive::read(&path, &Utc).map(Batch::new));
    }
    let display = queue.next(Lang::Zh).unwrap();
    assert!(matches!(
        display.view,
        View::Form {
            can_save: false,
            suggested: None,
            ..
        }
    ));
    let selected = queue
        .action(Lang::Zh, display.ticket, Action::Choose { choice: 3 })
        .unwrap();
    assert!(matches!(
        selected.view,
        View::Form {
            can_save: true,
            suggested: Some(_),
            ..
        }
    ));
    let saved = queue
        .action(
            Lang::Zh,
            display.ticket,
            Action::Save {
                name: Some("周末步道".into()),
            },
        )
        .unwrap();
    assert!(matches!(
        saved.view,
        View::Saved {
            saved: 2,
            skipped: 1,
            previous: 0
        }
    ));
    let following = queue
        .action(Lang::Zh, display.ticket, Action::Close)
        .unwrap();
    assert!(matches!(
        following.view,
        View::Saved {
            saved: 1,
            skipped: 1,
            previous: 1
        }
    ));
    assert!(first.exists() && next.exists());
    let memory = test_queue(dir).memory;
    assert_eq!(memory.chats[0].name, "周末步道");
    assert!(!memory.asks_who(&["小松".into(), "小桥".into(), "小河".into()]));
    let pending = outbox(dir).peek_oldest().unwrap().unwrap();
    assert!(pending.records.iter().all(|record| record
        .context
        .as_ref()
        .unwrap()
        .extra
        .as_ref()
        .unwrap()["from_me"]
        == 0));
}

#[test]
fn forward_import_at_capacity_keeps_pending_batches_and_retries_after_upload() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let live_queue = outbox(dir);
    let batch = batch(PLAIN);
    let mut older = batch.records("Fictional older chat", &Default::default(), false, "win-example01").remove(0);
    older.body = "Fictional backlog message. ".repeat(100);
    let mut newer = older.clone();
    newer.body.push_str("Newer batch.");
    let first = live_queue.save_batch(&[older]).unwrap();
    let oldest = live_queue.dir().join("0000000000000001-00000000-1.bin");
    fs::rename(first, &oldest).unwrap();
    let newest = live_queue.save_batch(&[newer]).unwrap();
    let capacity = live_queue.bytes();

    let mut queue = queue_with_capacity(dir, None, capacity);
    queue.pending.push_back(Some(batch));
    let form = queue.next(Lang::En).unwrap();
    queue.action(Lang::En, form.ticket, Action::Choose { choice: 1 }).unwrap();
    assert!(!queue.published);
    let blocked = queue.action(Lang::En, form.ticket, Action::Save { name: None }).unwrap();
    assert!(matches!(blocked.view, View::Retry { remaining: 1 }));
    assert!(!queue.published);
    assert!(oldest.exists() && newest.exists());
    assert_eq!(live_queue.bytes(), capacity);
    assert_eq!(live_queue.dropped_records(), 0);

    // Simulate delivery of the oldest batch. The retry must publish the original import once.
    live_queue.remove(&oldest).unwrap();
    let saved = queue.action(Lang::En, blocked.ticket, Action::Retry).unwrap();
    assert!(matches!(saved.view, View::Saved { saved: 1, previous: 0, .. }));
    assert!(std::mem::take(&mut queue.published));
    assert!(!oldest.exists());
    assert!(newest.exists());
    let stats = live_queue.stats(&Default::default());
    assert_eq!(stats.files, 2);
    assert_eq!(stats.dropped_records, 0);
    assert!(stats.bytes <= capacity);
    queue.publish_pending().unwrap();
    assert!(!queue.published, "a batch already published must not request another upload");
}

#[test]
fn capture_cannot_spend_space_reserved_for_a_staged_forward() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let records = batch(PLAIN).records("Fictional chat", &Default::default(), false, "win-example01");
    let sealed = default_cipher().encrypt(&serde_json::to_vec(&records).unwrap()).unwrap();
    let capacity = sealed.len() as u64;
    let capture = DiskOutbox::new(dir.join(OUTBOX), capacity, default_cipher());
    let import = DiskOutbox::new(dir.join(OUTBOX), capacity, default_cipher());

    let mut memory = Memory::default();
    commit(dir, &import, OutboxRoute::Local, &mut memory, &records).unwrap();
    assert!(capture.peek_oldest().unwrap().is_none());
    assert!(matches!(capture.save_batch(&records), Err(OutboxError::Full)));
    assert!(publish_staged(&import, &memory).unwrap());
    assert_eq!(capture.peek_oldest().unwrap().unwrap().records[0].id, records[0].id);
    assert!(capture.bytes() <= capacity);
}

#[test]
fn repeat_after_deletion_does_not_enqueue_anything_again() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    save_first(&mut test_queue(dir), GROUP);
    let outbox = outbox(dir);
    let batch_file = outbox.peek_oldest().unwrap().unwrap();
    assert_eq!(batch_file.records.len(), 2);
    outbox.remove(&batch_file.path).unwrap();
    // After the receiver acknowledges the batch, deleting records does not remove this computer's import memory.
    let mut restart = test_queue(dir);
    restart.pending.push_back(Some(batch(GROUP)));
    let repeated = restart.next(Lang::En).unwrap();
    assert!(matches!(
        repeated.view,
        View::Saved {
            saved: 0,
            skipped: 1,
            previous: 2
        }
    ));
    assert_eq!(outbox.stats(&Default::default()).files, 0);
}

#[tokio::test]
async fn import_queued_for_an_offline_remote_is_not_sent_to_the_local_backend_after_switching_back() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let hub = DeviceKeyPair::generate();
    let binding = HubBinding::remote_committed(1, hub.hub_id(), hub.public_key_base64url());
    write_hub_binding(dir, &binding).unwrap();
    let mut remote_queue = test_queue(dir);
    let text = PLAIN.replace(
        "周六上午九点在北门集合",
        "https://sample:fixture-secret@example.org/",
    );
    save_first(&mut remote_queue, &text);
    remote_queue.uploader.flush().await;
    let remote_outbox = outbox(&remote_dir(dir, &hub.hub_id()));
    let pending = remote_outbox.peek_oldest().unwrap().unwrap();
    assert_eq!(pending.records.len(), 1);
    assert!(!pending.records[0].body.contains("fixture-secret"));
    assert_eq!(pending.records[0].source, "windows.wechat");
    assert_eq!(pending.records[0].capture.method, "file");
    assert!(outbox(dir).peek_oldest().unwrap().is_none());

    write_hub_binding(dir, &HubBinding::local(2)).unwrap();
    fs::write(dir.join("token"), "fixture").unwrap();
    fs::write(dir.join("windows-device.json"), r#"{"device":"fixture-local"}"#).unwrap();
    let (port, server) = crate::operation_trace::test_support::serve(1, |headers, body| {
        assert!(headers.starts_with("POST /v1/ingest "));
        let records = body["records"].as_array().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["body"], "Fictional local record");
        (200, serde_json::json!({ "accepted": 1, "duplicates": 0, "rejected": [] }))
    }).await;
    let local = queue_with_capacity(dir, Some(port), DEFAULT_OUTBOX_MAX_BYTES);
    let mut records = batch(PLAIN).records("Fictional chat", &Default::default(), false, "fixture-local");
    records[0].body = "Fictional local record".into();
    local.uploader.enqueue(records).await;
    tokio::time::timeout(Duration::from_secs(5), local.uploader.flush()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
    assert_eq!(local.uploader.status().await.waiting, 0);
    assert_eq!(remote_outbox.peek_oldest().unwrap().unwrap().records[0].id, pending.records[0].id);
}

fn test_queue(dir: &Path) -> Queue {
    queue_with_capacity(dir, None, DEFAULT_OUTBOX_MAX_BYTES)
}

fn queue_with_capacity(dir: &Path, port: Option<u16>, capacity: u64) -> Queue {
    let remote = Arc::new(RemoteCoordinator::new(crate::config::AppPaths {
        data_dir: dir.to_owned(),
        runtime_dir: dir.join("runtime"),
        bun_exe: dir.join("bun"),
    }));
    let (_port, receiver) = tokio::sync::watch::channel(port);
    let uploader = Arc::new(Uploader::with_outbox_max_bytes(dir.to_owned(), receiver, capacity).with_remote(Arc::clone(&remote)));
    Queue::new(dir, remote, uploader)
}

fn save_first(queue: &mut Queue, text: &str) {
    queue.pending.push_back(Some(batch(text)));
    let display = queue.next(Lang::En).unwrap();
    queue.action(Lang::En, display.ticket, Action::Choose { choice: 0 });
    let saved = queue
        .action(
            Lang::En,
            display.ticket,
            Action::Save {
                name: Some("Weekend walk".into()),
            },
        )
        .unwrap();
    assert!(matches!(saved.view, View::Saved { .. }));
}

fn batch(text: &str) -> Batch {
    Batch::new(format::parse(text, &Utc).unwrap())
}

fn outbox(dir: &Path) -> DiskOutbox<crate::outbox::PlatformCipher> {
    DiskOutbox::new(
        dir.join(OUTBOX),
        DEFAULT_OUTBOX_MAX_BYTES,
        default_cipher(),
    )
}

#[derive(Clone, Copy)]
struct ZipEntry<'a> {
    name: &'a [u8],
    packed: &'a [u8],
    flags: u16,
    method: u16,
    crc: u32,
    size: u32,
}

impl<'a> ZipEntry<'a> {
    fn stored(name: &'a [u8], bytes: &'a [u8]) -> Self {
        Self {
            name,
            packed: bytes,
            flags: 0x0800,
            method: 0,
            crc: crc32fast::hash(bytes),
            size: bytes.len() as u32,
        }
    }
}

fn zip(entries: &[ZipEntry<'_>]) -> Vec<u8> {
    let mut local = Vec::new();
    let mut directory = Vec::new();
    for entry in entries {
        let offset = local.len() as u32;
        let packed = entry.packed.len() as u32;
        add32(&mut local, &[0x04034b50]);
        add16(&mut local, &[20, entry.flags, entry.method, 0, 0]);
        let descriptor = entry.flags & 8 != 0;
        add32(
            &mut local,
            &if descriptor {
                [0; 3]
            } else {
                [entry.crc, packed, entry.size]
            },
        );
        add16(&mut local, &[entry.name.len() as u16, 0]);
        local.extend(entry.name);
        local.extend(entry.packed);
        if descriptor {
            add32(&mut local, &[0x08074b50, entry.crc, packed, entry.size]);
        }
        add32(&mut directory, &[0x02014b50]);
        add16(&mut directory, &[20, 20, entry.flags, entry.method, 0, 0]);
        add32(&mut directory, &[entry.crc, packed, entry.size]);
        add16(&mut directory, &[entry.name.len() as u16, 0, 0, 0, 0]);
        add32(&mut directory, &[0, offset]);
        directory.extend(entry.name);
    }
    let offset = local.len() as u32;
    let dir_size = directory.len() as u32;
    local.extend(directory);
    add32(&mut local, &[0x06054b50]);
    add16(
        &mut local,
        &[0, 0, entries.len() as u16, entries.len() as u16],
    );
    add32(&mut local, &[dir_size, offset]);
    add16(&mut local, &[0]);
    local
}

fn add16(bytes: &mut Vec<u8>, fields: &[u16]) {
    bytes.extend(fields.iter().flat_map(|field| field.to_le_bytes()));
}

fn add32(bytes: &mut Vec<u8>, fields: &[u32]) {
    bytes.extend(fields.iter().flat_map(|field| field.to_le_bytes()));
}

#[test]
fn reopens_committed_staging_without_publishing_an_uncommitted_archive() {
    use super::super::stage_name;
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let batch = batch(PLAIN);
    let mut memory = Memory::default();
    let records = batch.records("Weekend walk", &Default::default(), false, "win-example01");
    memory.remember(
        None,
        Default::default(),
        "Weekend walk",
        &records,
        &batch.identity,
    );
    commit(dir, &outbox(dir), OutboxRoute::Local, &mut memory, &records).unwrap();
    let stray = dir
        .join("outbox-windows")
        .join(stage_name("fictional-uncommitted.bin"));
    fs::write(&stray, b"incomplete encrypted batch").unwrap();
    assert_eq!(outbox(dir).stats(&Default::default()).files, 0);

    let mut recovered = test_queue(dir);
    recovered.recover().unwrap();
    assert!(std::mem::take(&mut recovered.published));
    recovered.recover().unwrap();
    assert!(!recovered.published);
    assert!(!stray.exists());
    assert_eq!(outbox(dir).stats(&Default::default()).files, 1);
    assert_eq!(
        outbox(dir).peek_oldest().unwrap().unwrap().records[0].id,
        records[0].id
    );
}

#[test]
fn restart_publishes_staged_import_for_its_original_backend_after_switching_back() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let hub = DeviceKeyPair::generate();
    let hub_id = hub.hub_id();
    write_hub_binding(dir, &HubBinding::remote_committed(1, hub_id.clone(), hub.public_key_base64url())).unwrap();
    let records = batch(PLAIN).records("Fictional chat", &Default::default(), false, "win-example01");
    let original = test_queue(dir);
    let route = OutboxRoute::from_hub(original.uploader.active_outbox_hub().unwrap());
    let destination = original.uploader.outbox_for(route.hub().unwrap());
    commit(dir, &destination, route, &mut Memory::default(), &records).unwrap();
    assert!(destination.peek_oldest().unwrap().is_none());
    drop(original);

    write_hub_binding(dir, &HubBinding::local(2)).unwrap();
    let mut restarted = test_queue(dir);
    restarted.recover().unwrap();
    assert!(restarted.published);
    assert!(outbox(dir).peek_oldest().unwrap().is_none());
    assert_eq!(destination.peek_oldest().unwrap().unwrap().records[0].id, records[0].id);
}

#[tokio::test]
async fn saving_and_publishing_are_retryable_while_the_switch_holds_the_write_gate() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut queue = test_queue(dir);
    let remote = Arc::clone(&queue.remote);
    queue.pending.push_back(Some(batch(PLAIN)));
    let form = queue.next(Lang::En).unwrap();
    queue.action(Lang::En, form.ticket, Action::Choose { choice: 0 }).unwrap();

    let handoff = remote.settle_local_workers().await.unwrap();
    let blocked = queue.action(Lang::En, form.ticket, Action::Save { name: None }).unwrap();
    assert!(matches!(blocked.view, View::Retry { remaining: 1 }));
    assert_eq!(outbox(dir).bytes(), 0);
    assert!(load_memory(dir).batches.is_empty());
    assert!(!queue.published);
    let hub = DeviceKeyPair::generate();
    write_hub_binding(dir, &HubBinding::remote_committed(1, hub.hub_id(), hub.public_key_base64url())).unwrap();
    drop(handoff);

    let saved = queue.action(Lang::En, form.ticket, Action::Retry).unwrap();
    assert!(matches!(saved.view, View::Saved { saved: 1, .. }));
    let destination = outbox(&remote_dir(dir, &hub.hub_id()));
    assert!(destination.peek_oldest().unwrap().is_some());
    assert_eq!(outbox(dir).bytes(), 0);

    // Make publishing fail after a successful stage, leaving the UI in its publication retry state.
    let published = destination.dir().join(queue.memory.pending_outbox.as_ref().unwrap());
    let staged = destination.dir().join(super::super::stage_name(queue.memory.pending_outbox.as_ref().unwrap()));
    fs::rename(&published, &staged).unwrap();
    fs::create_dir(&published).unwrap();
    queue.active = Some(queue.publish(saved.view));
    fs::remove_dir(&published).unwrap();
    let handoff = remote.settle_local_workers().await.unwrap();
    let blocked = queue.action(Lang::En, form.ticket, Action::Retry).unwrap();
    assert!(matches!(blocked.view, View::Retry { remaining: 1 }));
    assert!(staged.is_file() && !published.exists());
    drop(handoff);

    let saved = queue.action(Lang::En, form.ticket, Action::Retry).unwrap();
    assert!(matches!(saved.view, View::Saved { saved: 1, .. }));
    assert!(!staged.exists() && published.is_file());
}

#[test]
fn legacy_pending_name_recovers_in_the_queue_chosen_at_upgrade() {
    use super::super::MEMORY_FILE;
    for upgrade_while_remote in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let hub = DeviceKeyPair::generate();
        let remote = HubBinding::remote_committed(1, hub.hub_id(), hub.public_key_base64url());
        let local = HubBinding::local(0);
        write_hub_binding(dir, if upgrade_while_remote { &remote } else { &local }).unwrap();
        let records = batch(PLAIN).records("Fictional chat", &Default::default(), false, "win-example01");
        let cipher = default_cipher();
        let name = "0000000000000001-wechat-0000000000000001.bin";
        let memory = Memory { pending_outbox: Some(name.into()), ..Memory::default() };
        let sealed = cipher.encrypt(&serde_json::to_vec(&memory).unwrap()).unwrap();
        fs::write(dir.join(MEMORY_FILE), sealed).unwrap();
        outbox(dir).save_staged(name, &cipher.encrypt(&serde_json::to_vec(&records).unwrap()).unwrap()).unwrap();

        Uploader::assign_legacy_outbox(dir).unwrap();
        write_hub_binding(dir, if upgrade_while_remote { &local } else { &remote }).unwrap();
        let mut restarted = test_queue(dir);
        restarted.recover().unwrap();

        let remote_root = remote_dir(dir, &hub.hub_id());
        let (expected, other) = if upgrade_while_remote { (remote_root.as_path(), dir) } else { (dir, remote_root.as_path()) };
        assert!(outbox(other).peek_oldest().unwrap().is_none());
        assert_eq!(outbox(expected).peek_oldest().unwrap().unwrap().records[0].id, records[0].id);
    }
}

#[tokio::test]
async fn sends_forwarded_records_to_the_paired_hub_and_keeps_deleted_messages_gone() {
    use crate::device::{
        binding::{save_device_key, write_remote_link, RemoteDeviceLink},
        pairing::{pair_with_invitation, parse_invitation},
    };
    use serde_json::json;
    use std::process::Stdio;
    use tokio::{
        io::{AsyncBufReadExt, BufReader},
        process::Command,
        time::timeout,
    };

    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/wechat-forward-hub.ts");
    let limit = Duration::from_secs(10);
    let mut hub = Command::new("bun")
        .arg(fixture)
        .env("TMPDIR", dir)
        .env("TEMP", dir)
        .env("TMP", dir)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(hub.stdout.take().unwrap()).lines();
    let info = timeout(limit, async {
        while let Some(line) = lines.next_line().await.unwrap() {
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                if value.get("uri").is_some() {
                    return value;
                }
            }
        }
        panic!("fixture exited before pairing");
    })
    .await
    .unwrap();
    let origin = field(&info, "origin");
    let invitation = parse_invitation(&field(&info, "uri")).unwrap();
    let device = pair_with_invitation(&invitation, Some(&origin), None, "Fixture PC")
        .await
        .unwrap();
    let link = RemoteDeviceLink {
        hub_id: device.hub_id,
        hub_pk: device.hub_pk,
        device_id: device.device_id,
        hub_name: Some(device.hub_name),
        role: device.role,
        addrs: device.addrs,
        manual_addr: device.manual_addr,
        last_direct_addr: Some(origin),
        relay: None,
        frozen: false,
    };
    write_hub_binding(
        dir,
        &HubBinding::remote_committed(1, link.hub_id.clone(), link.hub_pk.clone()),
    )
    .unwrap();
    write_remote_link(dir, &link).unwrap();
    save_device_key(dir, &link.hub_id, &device.device_keys).unwrap();
    let remote = Arc::new(RemoteCoordinator::new(crate::config::AppPaths {
        data_dir: dir.to_owned(),
        runtime_dir: dir.join("runtime"),
        bun_exe: dir.join("bun"),
    }));
    remote.start_if_remote().await;
    let session = remote.session().await.unwrap();
    let (_port, receiver) = tokio::sync::watch::channel(None);
    let uploader = Arc::new(Uploader::new(dir.to_owned(), receiver).with_remote(Arc::clone(&remote)));
    let mut imports = Queue::new(dir, Arc::clone(&remote), Arc::clone(&uploader));
    save_first(&mut imports, GROUP);
    let remote_outbox = outbox(&remote_dir(dir, &link.hub_id));
    let before_upload = remote_outbox.peek_oldest().unwrap().unwrap();
    let ids: Vec<_> = before_upload
        .records
        .iter()
        .map(|record| record.id.clone())
        .collect();
    uploader.flush().await;
    assert_eq!(remote_outbox.stats(&Default::default()).files, 0);
    let uploaded = session
        .send("records.get", json!({ "ids": ids }), limit)
        .await
        .unwrap();
    assert_eq!(uploaded.status, 200, "{}", uploaded.body);
    let records = uploaded.body["records"].as_array().unwrap();
    assert_eq!(records.len(), 2, "{}", uploaded.body);
    for record in records {
        assert_eq!(record["device"], link.device_id);
        assert_eq!(record["source"], "windows.wechat");
        assert_eq!(record["context"]["app"], "com.tencent.xinWeChat");
        assert_eq!(record["context"]["extra"]["import"], "forward");
    }

    let unversioned = session
        .send("delete", json!({ "ids": [&ids[0]] }), limit)
        .await
        .unwrap();
    assert_eq!(unversioned.status, 428, "{}", unversioned.body);
    let seen = records.iter().find(|r| r["id"] == ids[0]).unwrap();
    let deleted = session
        .send("delete", json!({ "ids": [&ids[0]], "expected_version_id": seen["id"] }), limit)
        .await
        .unwrap();
    assert_eq!(deleted.status, 200, "{}", deleted.body);
    assert_eq!(deleted.body["deleted"], 1);
    let mut restart = Queue::new(dir, Arc::clone(&remote), Arc::clone(&uploader));
    restart.pending.push_back(Some(batch(GROUP)));
    assert!(matches!(
        restart.next(Lang::En).unwrap().view,
        View::Saved {
            saved: 0,
            previous: 2,
            ..
        }
    ));
    uploader.flush().await;
    let after = session
        .send("records.get", json!({ "ids": ids }), limit)
        .await
        .unwrap();
    let records = after.body["records"].as_array().unwrap();
    assert_eq!(records.len(), 1, "{}", after.body);
    assert_eq!(records[0]["id"], ids[1]);

    remote.shutdown().await;
    drop(hub.stdin.take());
    assert!(timeout(limit, hub.wait()).await.unwrap().unwrap().success());
}

#[cfg(windows)]
#[test]
fn native_drop_decodes_local_archives_and_ignores_links() {
    let files = super::dropped_archives(vec![
        "https://example.test/history.zip".into(),
        "file://example.test/share/history.zip".into(),
        "file:///C:/Example/Chat%20History.zip".into(),
        "file:///C:/Example/transcript.txt".into(),
        "file:///C:/Example/%E6%B5%8B%E8%AF%95.ZIP".into(),
    ]);
    assert_eq!(
        files,
        [
            std::path::PathBuf::from(r"C:\Example\Chat History.zip"),
            std::path::PathBuf::from(r"C:\Example\测试.ZIP"),
        ]
    );
}
