use super::*;

#[test]
fn a_page_can_only_advance_its_authenticated_role_device_and_next_cursor() {
    let entry: Entry = serde_json::from_value(json!({
        "op":"01J00000000000000000000002", "target":"win-test", "role":"viewer",
        "seq":3, "receipt":"test-receipt", "phase":"pending", "reset":true,
    })).unwrap();
    let link = Link {
        channel: Channel::Local { client: reqwest::Client::new(), base: String::new(), token: String::new() },
        hub: "test-hub".into(), device: "win-test".into(),
    };
    assert!(entry.matches(&link, "viewer", 2));
    assert!(!entry.matches(&link, "viewer", 1));
    assert!(!entry.matches(&link, "recorder", 2));
}

use crate::{
    audio::{codec, logic::{AudioSegment, AudioStatus, Track}, sync::Retention},
    transcribe::{logic::TranscriptLine, registration},
};

const ROOT: &str = "01J00000000000000000000001";
const OP: &str = "01J00000000000000000000002";
const NEXT_OP: &str = "01J00000000000000000000003";
const FIXTURE_PC: &str = "win-abcdefgh";
const START: i64 = 1_736_928_000_000_000;
const MARKER: i32 = 23456;
const BODY: &str = "[08:00:00] 我：纸板。
[08:00:01] 我：待删标记。
[08:00:02] 对方：棉线。
[08:00:03] 我：木架。";

fn recording(dir: &Path, device: &str) -> (AudioStore, AudioMetadata) {
    let store = AudioStore::with_key(dir, [71; 32]).unwrap();
    let start = START as f64 / 1e6;
    let mut meta = AudioMetadata::with_id(ROOT.into(), start);
    meta.t_start = "2025-01-15T08:00:00Z".into();
    meta.t_end = Some("2025-01-15T08:00:04Z".into());
    meta.status = AudioStatus::Done;
    meta.transcript_device = Some(device.into());
    meta.meeting_periods = Some(vec![]);
    let mic = AudioSegment::new("mic-0001.enc".into(), Track::Mic, start, start + 4.0, -16.0);
    let sys = AudioSegment::new("sys-0001.enc".into(), Track::Sys, start + 0.5, start + 2.5, -16.0);
    meta.segments = vec![mic.clone(), sys];
    store.write_metadata(&meta).unwrap();
    let mut mic_pcm = vec![6000; 64_000];
    mic_pcm[16_000..32_000].fill(MARKER);
    let mut sys_pcm = vec![9000; 32_000];
    sys_pcm[8_000..24_000].fill(MARKER);
    for (segment, pcm) in meta.segments.iter().zip([mic_pcm, sys_pcm]) {
        store.write_segment(&meta, &segment.file, &codec::encode_pcm(&pcm).unwrap()).unwrap();
    }
    let lines = (0..4).map(|i| {
        let mut line = TranscriptLine::new(mic.clone(), "", "纸板。");
        line.first_frame = i * 16_000;
        line.clip_seconds = Some(1.0);
        line
    }).collect::<Vec<_>>();
    assert!(registration::save(&store, &meta, device, BODY, &lines));
    (store, meta)
}

fn task(store: &AudioStore, meta: &AudioMetadata) -> Task {
    let registration = registration::segment_mapping(store, meta, FIXTURE_PC).unwrap();
    serde_json::from_value(json!({
        "root":ROOT,"revision":ROOT,"owner":FIXTURE_PC,"origin":ROOT,"manifest":registration["manifest"],"ticket":"fixture",
        "epoch":START.to_string(),"generation":0,"cut":[1_000_000,2_000_000],
        "removed":[{"line":1,"span":[1_000_000,2_000_000]}],"keep":[[0],[2,3]],
        "samples":[{"id":"mic-0","range":[16_000,32_000]},{"id":"sys-1","range":[8_000,24_000]}],
    })).unwrap()
}

fn row(proof: &str) -> Row {
    serde_json::from_value(json!({
        "root":ROOT, "versions":[ROOT], "origin":ROOT, "proof":proof, "epoch":START.to_string(), "generation":0,
        "fragments":[
            {"ordinal":0,"new_id":"01J00000000000000000000004","new_ref":"cut-01J00000000000000000000005","start_us":0,"end_us":1_000_000},
            {"ordinal":1,"new_id":"01J00000000000000000000006","new_ref":"cut-01J00000000000000000000007","start_us":2_000_000,"end_us":4_000_000},
        ],
    })).unwrap()
}

fn pcm(store: &AudioStore, meta: &AudioMetadata) -> Vec<Vec<i32>> {
    meta.segments.iter().map(|s| {
        let bytes = fs::read(store.directory(meta).unwrap().join(&s.file)).unwrap();
        codec::decode_pcm(&crate::audio::store::open(store.key(), &bytes, b"").unwrap()).unwrap()
    }).collect()
}

fn check_removed(store: &AudioStore, meta: &AudioMetadata, original: &[Vec<i32>]) {
    let mut replaced = original.to_vec();
    replaced[0][16_000..32_000].fill(0);
    replaced[1][8_000..24_000].fill(0);
    assert_eq!(pcm(store, meta), replaced);
    let entries = fs::read_dir(store.directory(meta).unwrap()).unwrap().map(|entry| entry.unwrap().file_name())
        .collect::<HashSet<_>>();
    assert_eq!(entries, ["meta.json", ".cut-state", "mic-0001.enc", "sys-0001.enc"].map(Into::into).into());
}

#[test]
fn fence_survives_a_restart_and_only_its_own_terminal_decision_unlocks() {
    let dir = tempfile::tempdir().unwrap();
    let (store, meta) = recording(dir.path(), FIXTURE_PC);
    crate::audio::retention::keep_fixture(&store, &meta, FIXTURE_PC);
    let original = pcm(&store, &meta);
    let mut current = state::load(&store, &meta).unwrap();
    let plan = task(&store, &meta);
    state::prepare(&store, &meta, &mut current, "hub-a", FIXTURE_PC, OP, &plan, || {
        assert!(matches!(store.read_segment(&meta, "mic-0001.enc"), Err(StoreError::Busy)));
    }, &mut || {}).unwrap();
    let reopened = AudioStore::with_key(dir.path(), [71; 32]).unwrap();
    let deleted = reopened.cleanup(START as f64 / 1e6 + 8.0, &Retention::keep(0), None, &[ROOT.into()]).unwrap();
    assert!(deleted.is_empty());
    assert!(matches!(reopened.recovery_segment(&meta, "mic-0001.enc"), Err(StoreError::Busy)));
    let mut saved = state::load(&reopened, &meta).unwrap();
    assert!(!state::recover(&reopened, &meta, &mut saved, &mut || {}).unwrap());
    assert!(state::abort(&reopened, &meta, &mut saved, "hub-b", FIXTURE_PC, OP).is_err());
    assert!(reopened.cut_fenced(&meta));
    state::abort(&reopened, &meta, &mut saved, "hub-a", FIXTURE_PC, OP).unwrap();
    assert!(!reopened.cut_fenced(&meta));
    assert!(reopened.read_private(&meta, crate::audio::retention::RECEIPT).unwrap().is_some());
    assert!(reopened.cleanup(START as f64 / 1e6 + 2.0 * 86_400.0, &Retention::keep(1), None, &[]).unwrap().is_empty());
    assert_eq!(pcm(&reopened, &meta), original);
}

#[test]
fn mismatched_plan_or_commit_cannot_replace_any_audio() {
    let dir = tempfile::tempdir().unwrap();
    let (store, meta) = recording(dir.path(), FIXTURE_PC);
    let original = pcm(&store, &meta);
    let mut current = state::load(&store, &meta).unwrap();
    let mut plan = task(&store, &meta);
    plan.cut[0] += 1;
    assert!(state::prepare(&store, &meta, &mut current, "hub", FIXTURE_PC, OP, &plan, || {}, &mut || {}).is_err());
    assert!(!store.cut_fenced(&meta));
    plan.cut[0] -= 1;
    let proof = state::prepare(&store, &meta, &mut current, "hub", FIXTURE_PC, OP, &plan, || {}, &mut || {}).unwrap();
    let mut committed = row(&proof);
    committed.proof.push('x');
    assert!(state::validate_commit(&current, &meta, "hub", FIXTURE_PC, OP, &committed, 1).is_err());
    assert!(store.cut_fenced(&meta));
    assert_eq!(pcm(&store, &meta), original);
}

#[test]
fn installed_fragments_are_fenced_until_ack_and_can_be_cut_again() {
    let dir = tempfile::tempdir().unwrap();
    let (store, meta) = recording(dir.path(), FIXTURE_PC);
    crate::audio::retention::keep_fixture(&store, &meta, FIXTURE_PC);
    let original = pcm(&store, &meta);
    let mut saved = state::load(&store, &meta).unwrap();
    let plan = task(&store, &meta);
    let proof = state::prepare(&store, &meta, &mut saved, "hub", FIXTURE_PC, OP, &plan, || {}, &mut || {}).unwrap();
    let commit = state::validate_commit(&saved, &meta, "hub", FIXTURE_PC, OP, &row(&proof), 1).unwrap();
    saved.pending.as_mut().unwrap().commit = Some(commit);
    state::save(&store, &meta, &saved).unwrap();
    assert!(state::recover(&store, &meta, &mut saved, &mut || {}).unwrap());
    assert!(store.read_private(&meta, crate::audio::retention::RECEIPT).unwrap().is_none());
    check_removed(&store, &meta, &original);
    let right_ref = "cut-01J00000000000000000000007";
    assert!(matches!(state::fragment(&store, right_ref), Err(StoreError::Busy)));
    saved.receipt = Some((OP.into(), 1, true));
    state::save(&store, &meta, &saved).unwrap();
    let (_, right) = state::fragment(&store, right_ref).unwrap().unwrap();
    let sync = crate::transcribe::worker::Sync { retention_days: 1, purge_before: None, delete_conversations: vec![],
        voiceprint: None, sample_requests: vec![], relisten: false };
    let held = store.recording_retention(&meta, FIXTURE_PC, &sync, None).unwrap().unwrap();
    assert!(held.kept);
    assert_eq!(held.remaining_end, meta.t_end);
    assert!(store.recording_retention(&meta, "other", &sync, None).is_err());
    assert!(store.cleanup(START as f64 / 1e6 + 2.0 * 86_400.0, &Retention::keep(1), None, &[]).unwrap().is_empty());
    assert_eq!(right.span, [START + 2_000_000, START + 4_000_000]);
    assert_eq!(right.locators[0].frames, [32_000, 48_000]);
    let second: Task = serde_json::from_value(json!({
        "root":right.record,"revision":right.record,"owner":FIXTURE_PC,"origin":ROOT,"manifest":plan.manifest,"ticket":"next",
        "epoch":START.to_string(),"generation":1,"cut":[3_000_000,4_000_000],
        "removed":[{"line":1,"span":[3_000_000,4_000_000]}],"keep":[[0]],
        "samples":[{"id":"mic-0","range":[48_000,64_000]}],
    })).unwrap();
    let proof = state::prepare(&store, &meta, &mut saved, "hub", FIXTURE_PC, NEXT_OP, &second, || {}, &mut || {}).unwrap();
    let second_row: Row = serde_json::from_value(json!({
        "root":right.record,"origin":ROOT,"epoch":START.to_string(),"generation":1,"proof":proof,"versions":[right.record],
        "fragments":[{"ordinal":0,"new_id":"01J00000000000000000000008","new_ref":"cut-01J00000000000000000000009","start_us":2_000_000,"end_us":3_000_000}],
    })).unwrap();
    saved.pending.as_mut().unwrap().commit = Some(state::validate_commit(&saved, &meta, "hub", FIXTURE_PC, NEXT_OP, &second_row, 2).unwrap());
    state::save(&store, &meta, &saved).unwrap();
    state::recover(&store, &meta, &mut saved, &mut || {}).unwrap();
    saved.receipt = Some((NEXT_OP.into(), 2, true));
    state::save(&store, &meta, &saved).unwrap();
    assert!(state::fragment(&store, right_ref).unwrap().is_none());
    let left = "cut-01J00000000000000000000005";
    let unknown = "cut-01J00000000000000000000010";
    // While the recording waits for the backend, nothing is known to be gone.
    let receipt = saved.receipt.replace((NEXT_OP.into(), 2, false));
    state::save(&store, &meta, &saved).unwrap();
    assert!(state::remove_fragments(&store, &[unknown.into(), left.into()], FIXTURE_PC).unwrap().is_empty());
    saved.receipt = receipt;
    state::save(&store, &meta, &saved).unwrap();
    // A write that fails part-way leaves the recording's other fragments unchecked: none of them is gone yet.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = store.directory(&meta).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
        let result = state::remove_fragments(&store, &[left.into(), "cut-01J00000000000000000000009".into()], FIXTURE_PC);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(result.unwrap().is_empty());
    }
    assert_eq!(state::remove_fragments(&store, &[unknown.into(), left.into()], FIXTURE_PC).unwrap(), [left, unknown]);
    assert_eq!(state::remove_fragments(&store, &[left.into()], FIXTURE_PC).unwrap(), [left]);
    let mut expected = original;
    expected[0][..32_000].fill(0);
    expected[0][48_000..].fill(0);
    expected[1][..24_000].fill(0);
    assert_eq!(pcm(&store, &meta), expected);
    // The earlier confirmation cannot release the audio after another cut.
    let old = crate::audio::retention::Change { version: held.version, keep: false };
    assert!(store.recording_retention(&meta, FIXTURE_PC, &sync, Some(old)).is_err());
    let current = store.recording_retention(&meta, FIXTURE_PC, &sync, None).unwrap().unwrap();
    assert!(current.kept);
    let release = crate::audio::retention::Change { version: current.version, keep: false };
    assert!(store.recording_retention(&meta, FIXTURE_PC, &sync, Some(release)).unwrap().is_none());
    assert!(store.recording_retention(&meta, FIXTURE_PC, &sync, None).unwrap().is_none());
    // Clearing space may take every file of the recording; the sound of its last fragment went with them.
    let rest = "cut-01J00000000000000000000009";
    for segment in &meta.segments { fs::remove_file(store.directory(&meta).unwrap().join(&segment.file)).unwrap(); }
    assert_eq!(state::remove_fragments(&store, &[rest.into()], FIXTURE_PC).unwrap(), [rest]);
    assert_eq!(state::remove_fragments(&store, &[rest.into()], FIXTURE_PC).unwrap(), [rest]);
    assert!(state::fragment(&store, rest).unwrap().is_none());
}

#[tokio::test]
async fn a_cleaned_replay_for_a_recording_that_is_gone_moves_on() {
    let dir = tempfile::tempdir().unwrap();
    let store = AudioStore::with_key(dir.path(), [71; 32]).unwrap();
    let (_tx, ready) = tokio::sync::watch::channel(None);
    let uploader = crate::uploader::Uploader::new(dir.path().into(), ready);
    let link = Link {
        channel: Channel::Local { client: reqwest::Client::new(), base: String::new(), token: String::new() },
        hub: "test-hub".into(), device: FIXTURE_PC.into(),
    };
    let entry = |phase: &str| -> Entry { serde_json::from_value(json!({
        "op":OP, "target":FIXTURE_PC, "role":"recorder", "seq":1, "receipt":"test-receipt", "phase":phase,
        "roots":[{"root":ROOT,"versions":[ROOT],"origin":ROOT,"proof":"p","epoch":START.to_string(),"generation":0,"fragments":[]}],
    })).unwrap() };
    assert!(apply(dir.path(), &uploader, &link, &store, &mut entry("cleaned"), |_, _| {}).await.is_some());
    // Work this computer has not finished still waits for its recording.
    assert!(apply(dir.path(), &uploader, &link, &store, &mut entry("switched"), |_, _| {}).await.is_none());
}

#[tokio::test]
async fn local_viewer_withdraws_and_persists_the_cursor_once_the_hub_confirms() {
    use crate::operation_trace::test_support::{assert_local, serve};
    let dir = tempfile::tempdir().unwrap();
    let mut step = 0;
    let (port, server) = serve(4, move |headers, body| {
        assert_eq!(body["role"], "viewer");
        assert_eq!(body["capability"], "audio_cut_v1");
        step += 1;
        if step == 1 {
            assert_local(headers, "POST /v1/audio/cut/pull ");
            assert_eq!(body["after"], 0);
            return (200, json!({"head":1, "entry":{
                "op":OP,"seq":1,"phase":"pending","target":FIXTURE_PC,"role":"viewer","reset":true,"receipt":"fixture",
            }}));
        }
        assert_local(headers, "POST /v1/audio/cut/progress ");
        let phase = ["blocked", "switched", "cleaned"][step - 2];
        assert_eq!(body["phase"], phase);
        assert_eq!(body["receipt"], "fixture");
        (200, json!({"op":OP,"seq":1,"phase":phase}))
    }).await;
    let link = Link { hub: "fixture-hub".into(), device: FIXTURE_PC.into(), channel: Channel::Local {
        client: reqwest::Client::builder().no_proxy().timeout(TIMEOUT).build().unwrap(),
        base: format!("http://127.0.0.1:{port}"), token: "synthetic-fixture-token".into(),
    }};
    let key = format!("{}|{}", link.hub, link.device);
    let mut cursors = Cursors::new();
    let mut withdrawn = 0;
    sync_viewer(dir.path(), &link, &mut cursors, &key, || {
        let withdrawn = &mut withdrawn;
        std::future::ready({ *withdrawn += 1; true })
    }).await;
    assert_eq!(withdrawn, 1);
    assert_eq!(cursors[&key].viewer, 1);
    let persisted: Cursors = serde_json::from_slice(&fs::read(dir.path().join(SYNC_FILE)).unwrap()).unwrap();
    assert_eq!(persisted[&key].viewer, 1);
    server.await.unwrap();
}

#[tokio::test]
async fn a_viewer_withdrawal_failure_stays_blocked_until_a_retry_confirms() {
    use crate::operation_trace::test_support::{assert_local, serve};
    let dir = tempfile::tempdir().unwrap();
    let mut step = 0;
    let (port, server) = serve(6, move |headers, body| {
        step += 1;
        if step == 1 || step == 4 {
            assert_local(headers, "POST /v1/audio/cut/pull ");
            assert_eq!(body["after"], 0);
            let phase = if step == 1 { "pending" } else { "blocked" };
            return (200, json!({"head":1, "entry":{
                "op":OP,"seq":1,"phase":phase,"target":FIXTURE_PC,"role":"viewer","reset":true,"receipt":"fixture",
            }}));
        }
        assert_local(headers, "POST /v1/audio/cut/progress ");
        let phase = match step { 2 | 3 => "blocked", 5 => "switched", 6 => "cleaned", _ => unreachable!() };
        assert_eq!(body["phase"], phase);
        assert_eq!(body.get("error_code").and_then(Value::as_str), (step == 3).then_some("storage"));
        (200, json!({"op":OP,"seq":1,"phase":phase}))
    }).await;
    let link = Link { hub: "fixture-hub".into(), device: FIXTURE_PC.into(), channel: Channel::Local {
        client: reqwest::Client::builder().no_proxy().timeout(TIMEOUT).build().unwrap(),
        base: format!("http://127.0.0.1:{port}"), token: "synthetic-fixture-token".into(),
    }};
    let key = format!("{}|{}", link.hub, link.device);
    let mut cursors = Cursors::new();
    sync_viewer(dir.path(), &link, &mut cursors, &key, || std::future::ready(false)).await;
    assert_eq!(cursors[&key].viewer, 0);
    assert!(!dir.path().join(SYNC_FILE).exists());
    sync_viewer(dir.path(), &link, &mut cursors, &key, || std::future::ready(true)).await;
    assert_eq!(cursors[&key].viewer, 1);
    server.await.unwrap();
}

async fn backend_round_trip(local: bool, local_viewer: bool) {
    use crate::device::{
        binding::RemoteDeviceLink,
        pairing::{pair_with_invitation, parse_invitation},
    };
    use reqwest::Method;
    use std::process::Stdio;
    use tokio::{io::{AsyncBufReadExt, BufReader}, process::Command};

    let dir = tempfile::tempdir().unwrap();
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/segment_cut/runtime/hub-fixture.ts");
    let mut hub = Command::new("bun").arg(path).arg(dir.path().join("hub")).arg(if local || local_viewer { "local" } else { "remote" })
        .kill_on_drop(true).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut output = BufReader::new(hub.stdout.take().unwrap()).lines();
    let info = tokio::time::timeout(TIMEOUT, async {
        while let Some(line) = output.next_line().await.unwrap() {
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                if value.get("uri").is_some() { return value; }
            }
        }
        panic!("fixture exited before startup");
    }).await.unwrap();
    let base = info["base"].as_str().unwrap().to_owned();
    let token = info["token"].as_str().unwrap().to_owned();
    let origin = info["origin"].as_str().unwrap();
    let client = reqwest::Client::builder().no_proxy().timeout(TIMEOUT).build().unwrap();
    let hello: Value = client.get(format!("{base}/v1/device/hello")).send().await.unwrap().json().await.unwrap();
    let hub_id = hello["hub_id"].as_str().unwrap().to_owned();
    let channel = if local {
        Channel::Local { client: client.clone(), base: base.clone(), token: token.clone() }
    } else {
        let invitation = parse_invitation(info["uri"].as_str().unwrap()).unwrap();
        let target = pair_with_invitation(&invitation, Some(origin), None, "Cut fixture PC").await.unwrap();
        assert_eq!(target.hub_id, hub_id);
        let binding = RemoteDeviceLink {
            hub_id: target.hub_id, hub_pk: target.hub_pk, device_id: target.device_id, hub_name: Some(target.hub_name),
            role: target.role, addrs: target.addrs, manual_addr: target.manual_addr, last_direct_addr: Some(origin.into()),
            relay: None, frozen: false,
        };
        Channel::Remote(Arc::new(DeviceSession::new(dir.path().into(), 0, binding, target.device_keys, None).unwrap()))
    };
    let device = match &channel { Channel::Local { .. } => FIXTURE_PC.into(), Channel::Remote(session) => session.device_id().await };
    let link = Link { channel, hub: hub_id, device };
    let (store, meta) = recording(dir.path(), &link.device);
    let original = pcm(&store, &meta);
    let request = |method: Method, path: &str| client.request(method, format!("{base}{path}")).bearer_auth(&token);
    let ingest = json!({"device":link.device,"records":[{
        "schema":1,"id":meta.id,"source":"windows.audio","source_ref":meta.id,"device":link.device,
        "kind":"span","t_start":meta.t_start,"t_end":meta.t_end,"title":"虚构录音","body":BODY,
        "capture":{"method":"asr"},"sensitivity":"normal",
    }]});
    let local_viewer = if local_viewer {
        let viewer = crate::device::envelope::DeviceKeyPair::generate();
        let response = request(Method::POST, "/v1/settings/devices/local-windows").json(&json!({
            "device_id":FIXTURE_PC, "windows_pk":viewer.public_key_base64url(),
        })).send().await.unwrap();
        assert_eq!(response.status(), 200);
        Some(Link {
            channel: Channel::Local { client: client.clone(), base: base.clone(), token: token.clone() },
            hub: link.hub.clone(), device: FIXTURE_PC.into(),
        })
    } else { None };
    let map = registration::segment_mapping(&store, &meta, &link.device).unwrap();
    let (accepted, registered) = if let Channel::Remote(session) = &link.channel {
        (session.send("ingest", json!({"records":ingest["records"]}), TIMEOUT).await.unwrap().body,
            session.send("audio.cut.register", map, TIMEOUT).await.unwrap().body)
    } else {
        (request(Method::POST, "/v1/ingest").json(&ingest).send().await.unwrap().json().await.unwrap(),
            request(Method::POST, "/v1/audio/cut/register").json(&map).send().await.unwrap().json().await.unwrap())
    };
    assert_eq!(accepted["accepted"], 1, "{accepted}");
    assert_eq!(registered, json!({"registered":true}));
    let plan_call = |name: &str, body: Value| {
        let uri = format!("/v1/audio/cut/{name}");
        request(Method::POST, &uri).json(&body).send()
    };
    // The hub chooses the transcript's real draft membership for this date.
    let day: Value = request(Method::GET, "/v1/days/2025-01-15").send().await.unwrap().json().await.unwrap();
    let draft = day["drafts"].as_array().and_then(|drafts| drafts.iter().find(|draft| {
        draft["record_ids"].as_array().is_some_and(|ids| ids.contains(&json!(ROOT)))
    })).unwrap_or_else(|| panic!("the fixture recording has no draft: {day}"));
    let point = json!({"line":1,"root":ROOT,"revision":ROOT});
    let cut_request = json!({
        "op":OP,"scope":"shared","date":"2025-01-15","segment":draft["id"],"start":draft["t_start"],
        "members":draft["record_ids"],"first":point,"last":point,
    });
    let preview: Value = plan_call("preview", json!({"v":1,"request":cut_request})).await.unwrap().json().await.unwrap();
    assert_eq!(preview["state"], "preview", "{preview}");
    let decision = link.pull("recorder", 0, None).await.unwrap().decision.unwrap();
    let [task] = decision.prepare.as_slice() else { panic!("expected a single recorder task") };
    let mut saved = state::load(&store, &meta).unwrap();
    let proof = state::prepare(&store, &meta, &mut saved, &link.hub, &link.device, &decision.op, task, || {}, &mut || {}).unwrap();
    let prepared = link.send("audio.cut.progress", "/v1/audio/cut/progress", "recorder", json!({
        "op":decision.op,"phase":"prepared","ticket":task.ticket,
        "proofs":[{"root":task.root,"manifest":task.manifest,"generation":task.generation,"proof":proof}],
    })).await.unwrap();
    assert_eq!(prepared["phase"], "prepared");
    let result: Value = plan_call("commit", json!({"v":1,"request":cut_request,"planMac":preview["planMac"],"cut":preview["cut"]}))
        .await.unwrap().json().await.unwrap();
    assert_eq!(result["state"], "committed", "{result}");
    let mut entry = link.pull("recorder", 0, Some(OP)).await.unwrap().entry.unwrap();
    assert!(entry.matches(&link, "recorder", 0));
    let (_tx, ready) = tokio::sync::watch::channel(None);
    let uploader = crate::uploader::Uploader::new(dir.path().into(), ready);
    let installed = std::sync::Mutex::new(false);
    apply(dir.path(), &uploader, &link, &store, &mut entry, |roots, origin| {
        assert_eq!(roots, [ROOT]);
        assert_eq!(origin, ROOT);
        assert!(store.cut_fenced(&meta));
        *installed.lock().unwrap() = true;
    }).await.unwrap();
    assert!(*installed.lock().unwrap());
    assert!(!store.cut_fenced(&meta));
    check_removed(&store, &meta, &original);
    assert!(link.pull("recorder", 1, None).await.unwrap().entry.is_none());
    if let Some(viewer) = local_viewer {
        assert!(preview["copies"].as_array().unwrap().iter().any(|copy| copy["target"] == FIXTURE_PC && copy["role"] == "viewer"));
        let reply = request(Method::POST, "/v1/audio/cut/pull").json(&json!({
            "v":1,"capability":"audio_cut_v1","role":"viewer","after":0,
        })).send().await.unwrap();
        assert_eq!(reply.status(), 200, "the local Hub must authorize the PC's own viewer role");
        let pending: Page = reply.json().await.unwrap();
        assert_eq!(pending.entry.unwrap().phase, Phase::Pending);
        let mut cursors = Cursors::new();
        let key = format!("{}|{}", viewer.hub, viewer.device);
        let mut withdrew = false;
        sync_viewer(dir.path(), &viewer, &mut cursors, &key, || {
            withdrew = true;
            std::future::ready(true)
        }).await;
        assert!(withdrew);
        assert_eq!(cursors[&key].viewer, 1);
        assert_eq!(viewer.pull("viewer", 0, None).await.unwrap().entry.unwrap().phase, Phase::Cleaned);
    }
    assert_eq!(request(Method::GET, &format!("/v1/records/{ROOT}")).send().await.unwrap().status(), 404);
    let left = result["fragments"][0]["new_id"].as_str().unwrap();
    let left_ref = result["fragments"][0]["new_ref"].as_str().unwrap();
    let right = result["fragments"][1]["new_id"].as_str().unwrap();
    let refinement: Value = if let Channel::Remote(session) = &link.channel {
        session.send("conversation.relisten.members", json!({"record_id":right}), TIMEOUT).await.unwrap().body
    } else {
        request(Method::POST, "/v1/audio/conversation-relisten/members").json(&json!({"record_id":right}))
            .send().await.unwrap().json().await.unwrap()
    };
    assert_eq!(refinement["eligible"], true);
    let (_, part) = state::fragment(&store, result["fragments"][1]["new_ref"].as_str().unwrap()).unwrap().unwrap();
    assert!(crate::transcribe::relisten::fragment_index(&part, &serde_json::from_value(refinement).unwrap()).is_some());
    let reply: Value = request(Method::DELETE, "/v1/records").json(&json!({"ids":[left]})).send().await.unwrap().json().await.unwrap();
    assert_eq!(reply["deleted"], 1);
    let sync: Value = if let Channel::Remote(session) = &link.channel {
        session.send("audio.sync", json!({}), TIMEOUT).await.unwrap().body
    } else {
        request(Method::GET, &format!("/v1/audio/sync?device={}", link.device)).send().await.unwrap().json().await.unwrap()
    };
    let reply = crate::audio::sync::parse_reply(&sync).unwrap();
    assert!(reply.delete_conversations.contains(&left_ref.to_owned()), "{sync}");
    let deleted = state::remove_fragments(&store, &reply.delete_conversations, &link.device).unwrap();
    assert_eq!(deleted, [left_ref]);
    let body = crate::audio::sync::ack_body(&link.device, &reply, &deleted).unwrap();
    if let Channel::Remote(session) = &link.channel {
        assert_eq!(session.send("audio.sync.ack", body, TIMEOUT).await.unwrap().status, 200);
    } else {
        assert_eq!(request(Method::POST, "/v1/audio/sync/ack").json(&body).send().await.unwrap().status(), 200);
    }
    assert_eq!(request(Method::GET, &format!("/v1/records/{right}")).send().await.unwrap().status(), 200);
    assert!(pcm(&store, &meta)[0][..32_000].iter().all(|&frame| frame == 0));
    assert_eq!(&pcm(&store, &meta)[0][32_000..], &original[0][32_000..]);
    drop(hub.stdin.take());
    assert!(hub.wait().await.unwrap().success());
}

#[tokio::test(flavor = "multi_thread")]
async fn local_and_paired_recorders_replace_audio_and_ack_a_whole_fragment_on_a_real_hub() {
    backend_round_trip(true, false).await;
    backend_round_trip(false, false).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paired_recorders_cut_withdraws_the_local_windows_viewer_and_marks_delivery_cleaned() {
    backend_round_trip(false, true).await;
}

#[test]
#[ignore = "kills an isolated recorder at each durable runtime step"]
fn interrupted_runtime_recovers() {
    const DIR: &str = "TACIT_TEST_CUT_RUNTIME_DIR";
    const STEP: &str = "TACIT_TEST_CUT_RUNTIME_STEP";
    const NAME: &str = "segment_cut::runtime::tests::interrupted_runtime_recovers";

    fn finish(store: &AudioStore, meta: &AudioMetadata, checkpoint: &mut impl FnMut()) {
        let mut saved = state::load(store, meta).unwrap();
        if saved.pending.as_ref().is_none_or(|p| p.commit.is_none()) && saved.receipt.is_none() {
            let proof = state::prepare(store, meta, &mut saved, "hub", FIXTURE_PC, OP, &task(store, meta),
                || {}, checkpoint).unwrap();
            saved.pending.as_mut().unwrap().commit = Some(state::validate_commit(&saved, meta, "hub", FIXTURE_PC, OP, &row(&proof), 1).unwrap());
            state::save(store, meta, &saved).unwrap();
            checkpoint();
        }
        state::recover(store, meta, &mut saved, checkpoint).unwrap();
    }

    if let Some(base) = std::env::var_os(DIR) {
        let base = Path::new(&base);
        let _guard = WorkerLock::try_acquire(base).unwrap().unwrap();
        let store = AudioStore::with_key(base, [71; 32]).unwrap();
        let meta = store.conversations().unwrap().conversations.remove(0);
        let stop = std::env::var(STEP).unwrap().parse::<usize>().unwrap();
        let mut step = 0;
        finish(&store, &meta, &mut || {
            step += 1;
            if step == stop {
                fs::write(base.join("checkpoint"), []).unwrap();
                loop { std::thread::park(); }
            }
        });
        panic!("checkpoint {stop} was skipped");
    }
    for stop in 1..=14 {
        let base = tempfile::tempdir().unwrap();
        let (store, meta) = recording(base.path(), FIXTURE_PC);
        let original = pcm(&store, &meta);
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--ignored","--exact",NAME]).env(DIR, base.path()).env(STEP, stop.to_string()).spawn().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !base.path().join("checkpoint").exists() {
            assert!(child.try_wait().unwrap().is_none(), "child exited before checkpoint {stop}");
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("checkpoint {stop} was not reached");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        child.kill().unwrap();
        child.wait().unwrap();
        let _guard = WorkerLock::try_acquire(base.path()).unwrap().unwrap();
        let reopened = AudioStore::with_key(base.path(), [71; 32]).unwrap();
        assert!(reopened.cut_fenced(&meta));
        if stop <= 6 { assert_eq!(pcm(&reopened, &meta), original); }
        finish(&reopened, &meta, &mut || {});
        check_removed(&reopened, &meta, &original);
        assert!(reopened.cut_fenced(&meta));
        assert_eq!(state::load(&reopened, &meta).unwrap().receipt, Some((OP.into(), 1, false)));
    }
}
