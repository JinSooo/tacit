use super::*;
use crate::config::AppPaths;
use crate::device::binding::{write_hub_binding, write_remote_link, HubBinding, RemoteDeviceLink};
use crate::device::envelope::DeviceKeyPair;
use crate::device::mail::test_support::OtherComputer;
use crate::device::switch::tests::serve_device;
use std::fs;
use std::sync::atomic::AtomicUsize;
use tempfile::TempDir;

#[cfg(test)]
fn sample() -> Value {
    serde_json::from_str(include_str!(
        "../../../../schema/fixtures/drive-transfer.json"
    ))
    .unwrap()
}

#[cfg(test)]
fn archive_sample() -> Value {
    serde_json::from_str(include_str!(
        "../../../../schema/fixtures/linked-recording-archive.json"
    ))
    .unwrap()
}

fn no_copy(_: String) -> Result<(), String> {
    panic!("unexpected clipboard request")
}

// Only this synthetic runtime gets a CLI. It checks the actual invocation and
// reads the real pipe. No app installation, user directory or clipboard.
struct Fixture {
    _dir: TempDir,
    remote: Arc<RemoteCoordinator>,
    session: Arc<DeviceSession>,
}

impl Fixture {
    async fn new(origin: Option<String>, hub: &DeviceKeyPair, device: DeviceKeyPair) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let link = RemoteDeviceLink {
            hub_id: hub.hub_id(),
            hub_pk: hub.public_key_base64url(),
            hub_name: None,
            device_id: "win-fixture2".into(),
            role: "admin".into(),
            addrs: Vec::new(),
            manual_addr: None,
            last_direct_addr: origin,
            relay: None,
            frozen: false,
        };
        let session = DeviceSession::new(dir.path().into(), 7, link, device, None).unwrap();
        Self::install(dir, session).await
    }

    async fn offline() -> Self {
        Self::new(None, &DeviceKeyPair::generate(), DeviceKeyPair::generate()).await
    }

    async fn silent_hub() -> (Self, tokio::net::TcpListener) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let fixture = Self::new(
            Some(origin),
            &DeviceKeyPair::generate(),
            DeviceKeyPair::generate(),
        )
        .await;
        (fixture, listener)
    }

    async fn install(dir: TempDir, session: DeviceSession) -> Self {
        let link = session.link_snapshot().await;
        let paths = AppPaths {
            data_dir: dir.path().into(),
            runtime_dir: dir.path().join("test runtime"),
            bun_exe: "bun".into(),
        };
        fs::create_dir_all(paths.hub_cli().parent().unwrap()).unwrap();
        write_remote_link(dir.path(), &link).unwrap();
        write_hub_binding(
            dir.path(),
            &HubBinding::remote_committed(session.generation(), link.hub_id, link.hub_pk),
        )
        .unwrap();
        let remote = Arc::new(RemoteCoordinator::new(paths));
        let session = Arc::new(session);
        *remote.session.write().await = Some(session.clone());
        Self {
            _dir: dir,
            remote,
            session,
        }
    }

    fn cli(&self, program: &str) {
        let source = r#"
            import { existsSync, readFileSync, writeFileSync } from "node:fs";
            import { join } from "node:path";
            import { createInterface } from "node:readline";
            const check = ok => { if (!ok) process.exit(71); };
            const lines = createInterface({input:process.stdin, crlfDelay:Infinity})[Symbol.asyncIterator]();
            const read = async () => JSON.parse((await lines.next()).value);
            const emit = value => process.stdout.write(JSON.stringify(value) + "\n");
            const args = process.argv.slice(2);
            check(args.length === 4 && args.slice(0, 3).join(" ") === "backup linked --data-dir");
            const dir = args[3];
            const bind = JSON.parse(readFileSync(join(dir, "hub-binding.json")));
            const link = JSON.parse(readFileSync(join(dir, bind.remote.dir, "collector-link.json")));
            const first = await read();
            check(first.generation === bind.generation && first.device_id === link.device_id &&
                  first.hub_id === bind.remote.hub_id &&
                  Object.keys(first).length === (first.archive_session ? 6 : first.slot ? 5 : 4));
            const empty = {enabled:false, available:true};
        "#;
        fs::write(self.remote.paths.hub_cli(), format!("{source}\n{program}")).unwrap();
    }

    fn args(&self, action: &str) -> Value {
        let mut args = json!({"action":action, "generation":self.session.generation()});
        if action == "archive-enable" {
            let archive = archive_sample();
            args["slot"] = archive["enable"]["slot"].clone();
            args["archive_session"] = archive["enable"]["archive_session"].clone();
        }
        if matches!(action, "prepare" | "enable") {
            args["slot"] = sample()["join"]["slot"].take();
        }
        args
    }

    async fn invoke(&self, action: &str) -> Result<Value, &'static str> {
        self.remote
            .settings_linked_recordings(self.args(action), no_copy)
            .await
    }

    fn start(&self, action: &str) -> tokio::task::JoinHandle<Result<Value, &'static str>> {
        let remote = self.remote.clone();
        let args = self.args(action);
        tokio::spawn(async move { remote.settings_linked_recordings(args, no_copy).await })
    }
}

#[tokio::test]
async fn direct_exchange_uses_the_active_identity_and_only_returns_the_public_result() {
    let hub = DeviceKeyPair::generate();
    let device = DeviceKeyPair::generate();
    let sample = sample();
    let slot = sample["join"]["slot"].clone();
    let actions = ["status", "proof", "begin", "chunk", "finish", "abort"];
    let mut index = 0;
    let (origin, server) = serve_device(
        actions.len() + 1,
        hub.clone(),
        device.public_key_bytes(),
        move |op, body| {
            assert_eq!(op, "backup.transfer");
            assert_eq!(body["action"], actions[index]);
            assert_eq!(body["slot"], slot);
            assert_eq!(body["extra"], json!({"keep":[1,true]}));
            if body["action"] == "chunk" {
                assert_eq!(body["data"].as_str().unwrap().len(), 700_000);
            }
            index += 1;
            (
                if index == 6 { 409 } else { 200 },
                json!({"n":index,"nested":{"keep":false}}),
            )
        },
    )
    .await;
    let f = Fixture::new(Some(origin), &hub, device).await;
    f.cli(r#"
        check(first.action === 'prepare' && !!first.slot);
        let n = 0;
        for (const action of ['status','proof','begin','chunk','finish','abort']) {
            const send = {action,slot:first.slot,extra:{keep:[1,true]}};
            if (action === 'chunk') send.data = 'A'.repeat(700000);
            emit({send});
            const reply = await read();
            check(reply.status === (++n === 6 ? 409 : 200) && reply.body.n === n &&
                reply.body.nested.keep === false && Object.keys(reply).length === 2);
        }
        emit({result:{...empty,slot:first.slot,secret:'synthetic local value',recordings:12,pending:1}});
    "#);
    let mut copied = false;
    let value = f
        .remote
        .settings_linked_recordings(f.args("prepare"), |key| {
            copied = key == "synthetic local value";
            Ok(())
        })
        .await
        .unwrap();
    assert!(copied);
    assert_eq!(
        value,
        json!({"enabled":false,"available":true,"slot":sample["join"]["slot"],
                             "recordings":12,"pending":1,"copied":true})
    );
    server.await.unwrap();
    f.cli(
        "check(first.action === 'enable' && !!first.slot); emit({result:{...empty,enabled:true}});",
    );
    assert_eq!(f.invoke("enable").await.unwrap()["enabled"], true);
}

#[tokio::test]
async fn both_archive_consent_and_all_direct_frames_use_the_linked_contract() {
    let archive = archive_sample();
    let ops = archive["operations"]["direct"].as_array().unwrap().clone();
    let hub = DeviceKeyPair::generate();
    let device = DeviceKeyPair::generate();
    let mut n = 0;
    let (origin, server) = serve_device(
        ops.len() + 1,
        hub.clone(),
        device.public_key_bytes(),
        move |op, body| {
            assert_eq!(op, "backup.transfer");
            assert_eq!(body["action"], ops[n]);
            n += 1;
            (200, json!({}))
        },
    )
    .await;
    let f = Fixture::new(Some(origin), &hub, device).await;
    f.cli(&format!(
        r#"
        const sample = {archive};
        check(first.action === sample.enable.action && first.slot === sample.enable.slot &&
              first.archive_session === sample.enable.archive_session);
        for (const action of sample.operations.direct) {{
            emit({{send:{{action,slot:first.slot}}}});
            check((await read()).status === 200);
        }}
        emit({{result:sample.result}});
    "#
    ));
    assert_eq!(f.invoke("archive-enable").await.unwrap(), archive["result"]);
    server.await.unwrap();
}

#[tokio::test]
async fn unavailable_direct_route_returns_503_without_posting_to_a_live_mailbox() {
    let dir = tempfile::tempdir().unwrap();
    let (mailbox, session) = OtherComputer::paired(dir.path()).await;
    let f = Fixture::install(dir, session).await;
    f.cli(
        r#"
        check(first.action === 'status' && !('slot' in first));
        emit({send:{action:'status'}});
        const reply = await read();
        check(reply.status === 503 && Object.keys(reply.body).length === 0);
        emit({result:{enabled:true,available:false,issue:'waiting'}});
    "#,
    );
    let result = timeout(Duration::from_secs(5), f.invoke("status"))
        .await
        .unwrap();
    assert!(mailbox.requests().is_empty());
    assert_eq!(result.unwrap()["issue"], "waiting");
}

#[test]
fn only_status_can_return_a_scoped_library_receipt() {
    let mut status = json!({"enabled":false,"available":false,"library_backup":{
        "target":"drive","last":"2026-12-28T10:00:00.000Z","records":23
    }});
    assert!(checked_result(status.clone(), Action::Status).is_ok());
    assert!(checked_result(status.clone(), Action::Prepare).is_err());
    status["library_backup"]["account"] = json!("not public");
    assert!(checked_result(status, Action::Status).is_err());
}

#[test]
fn only_ui_actions_and_lowercase_v4_slots_are_accepted() {
    for args in [
        json!({"action":"scheduled","generation":7}),
        json!({"action":"send","generation":7}),
        json!({"action":"status","generation":7,"hub_id":"wrong"}),
        json!({"action":"run","generation":7,"device_id":"wrong"}),
        json!({"action":"stop","generation":7,"path":"wrong"}),
        json!({"action":"prepare","generation":7}),
        json!({"action":"enable","generation":7}),
        json!({"action":"archive-enable","generation":7}),
        json!({"action":"archive-read","generation":7}),
        json!({"action":"archive-disable","generation":7,"slot":sample()["join"]["slot"]}),
        json!({"action":"archive-enable","generation":7,"slot":sample()["join"]["slot"],"archive_session":"bad"}),
        json!({"action":"status"}),
        json!({"action":"run","generation":-1}),
    ] {
        assert!(Request::from_ui(args).is_err());
    }
    let slot = sample()["join"]["slot"].as_str().unwrap().to_owned();
    for invalid in [
        &slot[1..],
        &slot.to_uppercase(),
        &slot.replace("-4", "-3"),
        &slot.replace("-8fab", "-7fab"),
    ] {
        assert!(
            Request::from_ui(json!({"action":"prepare","generation":7,"slot":invalid})).is_err()
        );
    }
}

#[tokio::test]
async fn failed_partial_or_unrecognised_output_cannot_copy_or_return_sensitive_data() {
    let f = Fixture::offline().await;
    let copies = AtomicUsize::new(0);
    for program in [
        "emit({unknown:'private test error'});",
        "emit({send:{action:'delete'}});",
        "emit({send:{action:'status',secret:'unexpected'}});",
        "emit({result:{enabled:true}});",
        "emit({result:{...empty,extra:'unexpected'}});",
        "emit({result:{...empty,copied:true}});",
        "emit({result:{...empty,issue:'other'}});",
        "emit({result:{...empty,pending:-1}});",
        "emit({result:{...empty,archive_session:'bad'}});",
        "emit({result:{...empty,archive_count:-1}});",
        "emit({result:{...empty,archive_last:'bad'}});",
        "emit({result:{...empty,archive_enabled:'yes'}});",
        "emit({result:{...empty,secret:null}});",
        "emit({result:{...empty,secret:'test'},send:{action:'status'}});",
        "emit({result:{...empty,secret:'test'}}); emit({result:empty});",
        "emit({result:{...empty,secret:'test'}}); console.error('private test error'); process.exitCode = 7;",
        "process.stdout.write(JSON.stringify({result:{...empty,secret:'test'}})); process.stdin.destroy();",
        "process.stdout.write(' '.repeat(8*1024*1024) + JSON.stringify({result:empty}) + '\\n');",
    ] {
        f.cli(program);
        let reply = timeout(Duration::from_secs(8), f.remote.settings_linked_recordings(f.args("prepare"), |_| {
            copies.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })).await.unwrap();
        assert_eq!(reply, Err(FAILED), "{program}");
    }
    assert_eq!(copies.load(Ordering::SeqCst), 0);
    f.cli("emit({result:{...empty,secret:'test'}});");
    for action in [
        "status",
        "enable",
        "run",
        "stop",
        "archive-enable",
        "archive-disable",
    ] {
        assert_eq!(f.invoke(action).await, Err(FAILED));
    }
    assert_eq!(
        f.remote
            .settings_linked_recordings(f.args("prepare"), |_| {
                Err("private clipboard detail".into())
            })
            .await,
        Err(FAILED)
    );
}

#[tokio::test]
async fn only_a_committed_current_view_or_admin_can_start_the_cli() {
    let f = Fixture::offline().await;
    f.cli("emit({result:empty});");
    let remote = &f.remote;
    let dir = &remote.paths.data_dir;
    let saved = read_hub_binding(dir).unwrap();
    let link = f.session.link_snapshot().await;
    let stale = json!({"action":"run", "generation":saved.generation - 1});
    assert_eq!(
        remote.settings_linked_recordings(stale, no_copy).await,
        Err(UNAVAILABLE)
    );
    remote.switching.store(true, Ordering::SeqCst);
    assert_eq!(f.invoke("status").await, Err(UNAVAILABLE));
    remote.switching.store(false, Ordering::SeqCst);
    for binding in [
        HubBinding::local(saved.generation),
        HubBinding::remote_switching_back(
            saved.generation,
            link.hub_id.clone(),
            link.hub_pk.clone(),
        ),
        HubBinding::remote_committed(
            saved.generation + 1,
            link.hub_id.clone(),
            link.hub_pk.clone(),
        ),
    ] {
        write_hub_binding(dir, &binding).unwrap();
        assert_eq!(f.invoke("run").await, Err(UNAVAILABLE));
    }
    write_hub_binding(dir, &saved).unwrap();
    for changed in [
        RemoteDeviceLink {
            device_id: "win-replacex".into(),
            ..link.clone()
        },
        RemoteDeviceLink {
            role: "collect".into(),
            ..link.clone()
        },
        RemoteDeviceLink {
            frozen: true,
            ..link.clone()
        },
    ] {
        write_remote_link(dir, &changed).unwrap();
        assert_eq!(f.invoke("run").await, Err(UNAVAILABLE));
    }
    write_remote_link(dir, &link).unwrap();
    for role in ["collect", "view"] {
        let changed = RemoteDeviceLink {
            role: role.into(),
            ..link.clone()
        };
        let session = DeviceSession::new(
            dir.clone(),
            saved.generation,
            changed,
            DeviceKeyPair::generate(),
            None,
        )
        .unwrap();
        *remote.session.write().await = Some(Arc::new(session));
        assert_eq!(f.invoke("status").await.is_ok(), role == "view");
    }
    *remote.binding.write().await = HubBinding::local(saved.generation);
    assert_eq!(f.invoke("status").await, Err(UNAVAILABLE));
}

#[tokio::test]
async fn authorization_failure_never_becomes_an_offline_reply_or_a_success() {
    for status in [401, 403] {
        let hub = DeviceKeyPair::generate();
        let device = DeviceKeyPair::generate();
        let (origin, server) =
            serve_device(1, hub.clone(), device.public_key_bytes(), move |op, _| {
                assert_eq!(op, "backup.transfer");
                (status, json!({"error":"private detail"}))
            })
            .await;
        let f = Fixture::new(Some(origin), &hub, device).await;
        f.cli("emit({send:{action:'status'}}); await read(); emit({result:empty});");
        assert!(matches!(f.invoke("run").await, Err(UNAVAILABLE | FAILED)));
        assert_eq!(f.session.is_frozen().await, status == 401);
        server.await.unwrap();
    }
}

// The stand-in keeps a loopback listener open even if stdin is closed. Rebinding
// the port proves the child has exited, independently of the Rust task's return.
const STALL: &str = r#"
    if (first.action === 'archive-disable') {
        emit({result:{...empty, enabled:true, archive_enabled:false}});
    } else if (first.action === 'stop') {
        emit({result:empty});
    } else {
        const listener = Bun.listen({hostname:'127.0.0.1',port:0,socket:{data(){}}});
        writeFileSync(join(dir, 'started'), String(listener.port));
        await Bun.sleep(30000);
    }
"#;

async fn started(f: &Fixture) -> u16 {
    let marker = f.remote.paths.data_dir.join("started");
    timeout(Duration::from_secs(10), async {
        loop {
            if let Some(port) = fs::read_to_string(&marker)
                .ok()
                .and_then(|s| s.parse().ok())
            {
                return port;
            }
            time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("the fixture did not start")
}

fn assert_reaped(port: u16) {
    std::net::TcpListener::bind(("127.0.0.1", port)).expect("the child is still listening");
}

#[tokio::test]
async fn stop_interrupts_a_blocked_cli_but_a_stale_stop_cannot_cancel_the_current_job() {
    let f = Fixture::offline().await;
    f.cli(STALL);
    let run = f.start("run");
    let port = started(&f).await;
    assert_eq!(f.invoke("run").await, Err(BUSY));
    assert_eq!(
        f.remote
            .settings_linked_recordings(json!({"action":"stop","generation":1}), no_copy)
            .await,
        Err(UNAVAILABLE)
    );
    assert!(!run.is_finished());
    let stop = timeout(Duration::from_secs(4), f.invoke("stop"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stop["enabled"], false);
    assert_reaped(port);
    assert_eq!(run.await.unwrap(), Err(UNAVAILABLE));
}

#[tokio::test]
async fn disable_interrupts_archive_transfer_and_keeps_daily_backup_enabled() {
    let f = Fixture::offline().await;
    f.cli(STALL);
    let run = f.start("archive-enable");
    let port = started(&f).await;
    let stopped = timeout(Duration::from_secs(4), f.invoke("archive-disable"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stopped["enabled"], true);
    assert_eq!(stopped["archive_enabled"], false);
    assert_reaped(port);
    assert_eq!(run.await.unwrap(), Err(UNAVAILABLE));
}

#[tokio::test]
async fn losing_the_cli_during_a_request_does_not_wait_for_the_network_timeout() {
    let (f, listener) = Fixture::silent_hub().await;
    f.cli(
        r#"
        emit({send:{action:'status'}});
        while (!existsSync(join(dir,'crash'))) await Bun.sleep(20);
        process.exit(27);
    "#,
    );
    let run = f.start("run");
    let (_socket, _) = timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    fs::write(f.remote.paths.data_dir.join("crash"), b"").unwrap();
    assert_eq!(
        timeout(Duration::from_secs(2), run).await.unwrap().unwrap(),
        Err(FAILED)
    );
}

#[tokio::test]
async fn a_switch_cancels_an_in_flight_direct_request_before_handoff() {
    let (f, listener) = Fixture::silent_hub().await;
    f.cli(&format!(
        "emit({{send:{{action:'chunk',data:'sample'}}}}); {STALL}"
    ));
    let run = f.start("run");
    let port = started(&f).await;
    let (_socket, _) = timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    timeout(
        Duration::from_secs(4),
        f.remote.exclusively(async {
            assert_reaped(port);
            assert_eq!(f.invoke("status").await, Err(UNAVAILABLE));
            Err("fixture".into())
        }),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(run.await.unwrap(), Err(UNAVAILABLE));
}

#[tokio::test]
async fn revoke_replace_or_shutdown_reaps_a_silent_child_without_waiting_for_another_line() {
    for change in ["revoked", "replaced", "shutdown"] {
        let f = Fixture::offline().await;
        f.cli(&format!(
            "emit({{result:{{...empty,secret:'not confirmed'}}}}); {STALL}"
        ));
        let run = f.start("prepare");
        let port = started(&f).await;
        let dir = &f.remote.paths.data_dir;
        let mut link = f.session.link_snapshot().await;
        match change {
            "revoked" => {
                link.role = "collect".into();
                write_remote_link(dir, &link).unwrap();
            }
            "replaced" => {
                let new = DeviceSession::new(
                    dir.clone(),
                    f.session.generation(),
                    link,
                    DeviceKeyPair::generate(),
                    None,
                )
                .unwrap();
                *f.remote.session.write().await = Some(Arc::new(new));
            }
            _ => f.remote.shutdown().await,
        }
        assert_eq!(
            timeout(Duration::from_secs(4), run).await.unwrap().unwrap(),
            Err(UNAVAILABLE)
        );
        assert_reaped(port);
    }
}

#[tokio::test]
async fn scheduled_work_needs_a_local_profile_and_direct_session_and_shares_the_ui_gate() {
    let hub = DeviceKeyPair::generate();
    let device = DeviceKeyPair::generate();
    let (origin, server) = serve_device(2, hub.clone(), device.public_key_bytes(), |op, _| {
        assert_eq!(op, "status.get");
        (200, json!({}))
    })
    .await;
    let f = Fixture::new(None, &hub, device).await;
    let config = f.remote.paths.data_dir.join("linked-audio-backup.json");
    fs::write(&config, "{}").unwrap();
    // There is no CLI yet. Launching one while offline or unconfigured would fail.
    f.remote.schedule_if_configured(&f.session).await.unwrap();
    fs::remove_file(&config).unwrap();
    f.session.set_manual_addr(Some(origin)).await;
    let mut direct = f.session.direct_connections();
    let (shutdown, receiver) = watch::channel(false);
    *f.remote.bg_shutdown.lock().await = Some(shutdown);
    let scheduler = tokio::spawn(
        f.remote
            .clone()
            .run_linked_recordings(f.session.clone(), receiver),
    );
    f.session
        .send_direct_only("status.get", json!({}), Duration::from_secs(3))
        .await
        .unwrap();
    server.await.unwrap();
    assert!(direct.has_changed().unwrap());
    direct.borrow_and_update();
    f.remote.schedule_if_configured(&f.session).await.unwrap();
    f.cli(&format!(
        "check(first.action === 'scheduled' || first.action === 'stop'); {STALL}"
    ));
    fs::write(config, "{}").unwrap();
    let port = started(&f).await;
    assert_eq!(f.invoke("run").await, Err(BUSY));
    assert_eq!(f.invoke("stop").await.unwrap()["enabled"], false);
    assert_reaped(port);
    f.remote.shutdown().await;
    timeout(Duration::from_secs(2), scheduler)
        .await
        .unwrap()
        .unwrap();
}
