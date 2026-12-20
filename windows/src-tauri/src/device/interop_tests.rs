//! End-to-end cross-process interop test between the Rust Windows Device Protocol v1 client
//! (`crate::device::*`) and the real TypeScript Bun Hub (`hub/src/cli.ts`).
//!
//! Uses an isolated temporary data directory and `RA_MODE=server` with a temporary master key
//! file outside `RA_DATA_DIR`, so it never touches OS keychains or user data on macOS or Windows.

use serde_json::json;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use crate::device::binding::{
    load_device_key, read_hub_binding, read_remote_link, save_device_key, write_hub_binding,
    write_remote_link, HubBinding, RemoteDeviceLink,
};
use crate::device::envelope::DeviceKeyPair;
use crate::device::pairing::{pair_with_invitation, parse_invitation, PairedChannel};
use crate::device::projection::ProjectionCache;
use crate::device::session::{DeviceSession, SessionChannel};

struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .unwrap()
        .port()
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn bun_executable() -> String {
    if let Ok(path) = std::env::var("BUN_BIN") {
        if !path.trim().is_empty() {
            return path;
        }
    }
    "bun".to_string()
}

fn write_master_key(path: &Path) {
    // 64 hex chars = 32-byte master key (fictional test key).
    std::fs::write(
        path,
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n",
    )
    .expect("write master key");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
}

#[tokio::test]
async fn rust_windows_client_interoperates_with_real_bun_hub() {
    let bun = bun_executable();
    let cli = repo_root().join("hub").join("src").join("cli.ts");
    assert!(cli.exists(), "hub cli.ts must exist at {}", cli.display());

    // Isolated hub data dir and master key outside data dir.
    let key_dir = tempfile::tempdir().unwrap();
    let master_key = key_dir.path().join("master.key");
    write_master_key(&master_key);

    let hub_dir = tempfile::tempdir().unwrap();
    let client_dir = tempfile::tempdir().unwrap();
    let lan_port = free_port();
    let diag_port = free_port();
    let origin = format!("http://127.0.0.1:{lan_port}");

    // 1) Generate a real admin invitation via `bun hub/src/cli.ts pair --role admin`.
    let pair_out = Command::new(&bun)
        .arg(&cli)
        .args(["pair", "--role", "admin", "--address", &origin])
        .env("RA_HUB_MODE", "server")
        .env("RA_SECRET_BACKEND", "sealed-file")
        .env("RA_DATA_DIR", hub_dir.path())
        .env("RA_MASTER_KEY_FILE", &master_key)
        .env("RA_LAN_PORT", lan_port.to_string())
        .output()
        .expect("run bun hub pair");
    assert!(
        pair_out.status.success(),
        "cli pair failed: stdout={} stderr={}",
        String::from_utf8_lossy(&pair_out.stdout),
        String::from_utf8_lossy(&pair_out.stderr)
    );
    let pair_stdout = String::from_utf8_lossy(&pair_out.stdout);
    let invite_uri = pair_stdout
        .split_whitespace()
        .find(|tok| tok.starts_with("tacit://pair?d="))
        .expect("pair output must contain tacit://pair?d= URI")
        .to_string();

    // 2) Start the real Bun Hub in server mode.
    let child = Command::new(&bun)
        .arg(&cli)
        .args(["serve", "--local-status-port", &diag_port.to_string()])
        .env("RA_HUB_MODE", "server")
        .env("RA_SECRET_BACKEND", "sealed-file")
        .env("RA_DATA_DIR", hub_dir.path())
        .env("RA_MASTER_KEY_FILE", &master_key)
        .env("RA_LAN_PORT", lan_port.to_string())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn bun hub serve");
    let _guard = ChildGuard(child);

    // Wait for /v1/device/hello to come up.
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut ready = false;
    for _ in 0..80 {
        if let Ok(resp) = http.get(format!("{origin}/v1/device/hello")).send().await {
            if resp.status().is_success() {
                ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ready, "hub did not start listening on {origin} in time");

    // 3) Parse invitation and pair with our Rust HPKE implementation.
    let parsed = parse_invitation(&invite_uri).expect("parse invitation");
    assert_eq!(parsed.role, "admin");
    let paired = pair_with_invitation(&parsed, None, None, "Example-Win-PC")
        .await
        .expect("pair with real Hub");
    assert!(
        paired.device_id.starts_with("win-"),
        "expected win-* device ID, got {}",
        paired.device_id
    );
    assert_eq!(paired.role, "admin");
    let direct_origin = match &paired.channel {
        PairedChannel::Direct { origin } => Some(origin.clone()),
        PairedChannel::Relay => None,
    };
    assert!(direct_origin.is_some());

    // 4) Persist binding, remote link, and DPAPI/protected device key, then reload from disk.
    save_device_key(client_dir.path(), &paired.hub_id, &paired.device_keys).unwrap();
    let link = RemoteDeviceLink {
        hub_id: paired.hub_id.clone(),
        hub_pk: paired.hub_pk.clone(),
        hub_name: Some(paired.hub_name.clone()),
        device_id: paired.device_id.clone(),
        role: paired.role.clone(),
        addrs: paired.addrs.clone(),
        manual_addr: paired.manual_addr.clone(),
        last_direct_addr: direct_origin,
        relay: None,
        frozen: false,
    };
    write_remote_link(client_dir.path(), &link).unwrap();
    let binding = HubBinding::remote_committed(1, paired.hub_id.clone(), paired.hub_pk.clone());
    write_hub_binding(client_dir.path(), &binding).unwrap();

    let reloaded_binding = read_hub_binding(client_dir.path()).unwrap();
    assert_eq!(reloaded_binding.active_remote().unwrap().hub_id, paired.hub_id);
    let reloaded_link = read_remote_link(client_dir.path(), &paired.hub_id).unwrap();
    let reloaded_keys = load_device_key(client_dir.path(), &paired.hub_id).unwrap();
    assert_eq!(
        reloaded_keys.public_key_base64url(),
        paired.device_keys.public_key_base64url()
    );

    // 5) Open DeviceSession and verify devices.list, status.get, ingest, projection.pull, records.get, agent.enroll, history.import.
    let session = DeviceSession::new(
        client_dir.path().to_path_buf(),
        1,
        reloaded_link,
        reloaded_keys,
        None,
    )
    .expect("create DeviceSession");

    let boundary = chrono::Utc::now() - chrono::TimeDelta::minutes(10);
    let event = json!({
        "operation": "capture.state", "seq": 1, "trace_key": "c3".repeat(16),
        "at_ms": boundary.timestamp_millis() - 1000, "phase": "result", "outcome": "succeeded",
        "attrs": {"control": "source", "target": "screen", "value": "disabled"}
    });
    let timeout = Duration::from_secs(10);
    let receipt = session.send("operations.publish", json!({"events": [event]}), timeout).await.unwrap();
    assert_eq!(receipt.body, json!({"accepted": 1, "gaps": 0}));
    let range = json!({"category":"capture", "from":boundary.to_rfc3339(), "to":chrono::Utc::now().to_rfc3339()});
    let ticket = session.send("diagnostic.case.create", range, timeout).await.unwrap();
    assert_eq!(ticket.status, 201);
    let report = session.send("diagnostic.case.get", json!({"id": ticket.body["id"]}), timeout).await.unwrap();
    assert_eq!(report.body["capture_history"]["before"][0]["device"], paired.device_id);
    assert_eq!(report.body["capture_history"]["before"][0]["value"], "disabled");
    assert_eq!(report.body["capture_history"]["during"], json!([]));

    let list_reply = session
        .send("devices.list", json!({}), Duration::from_secs(10))
        .await
        .expect("devices.list");
    assert_eq!(list_reply.status, 200);
    assert_eq!(
        list_reply.body["current_device_id"].as_str(),
        Some(paired.device_id.as_str())
    );
    assert!(matches!(session.channel().await, SessionChannel::Direct { .. }));

    let renamed = session
        .send("devices.rename", json!({"id": paired.device_id, "name": "  工作站  "}), timeout)
        .await
        .expect("rename this Windows computer");
    assert_eq!(renamed.status, 200);
    let names = session.send("devices.list", json!({}), timeout).await.unwrap();
    assert!(names.body["devices"].as_array().unwrap().iter().any(|row|
        row["id"] == paired.device_id && row["name"] == "工作站" && row["role"] == "admin"
    ));

    // Ingest a fictional windows.screen record and a fictional private windows.wechat record.
    let rec_public_id = "01J00000000000000000001001";
    let rec_private_id = "01J00000000000000000001002";
    let t_now = chrono::Utc::now().to_rfc3339();
    let ingest_reply = session
        .send(
            "ingest",
            json!({
                "operation_context": {"trace_key": "c4".repeat(16), "operation": "sync.upload", "seq": 3},
                "records": [
                    {
                        "schema": 1,
                        "id": rec_public_id,
                        "source": "windows.screen",
                        "source_ref": "win-interop-screen-1",
                        "device": paired.device_id,
                        "kind": "span",
                        "t_start": t_now,
                        "t_end": t_now,
                        "title": "Fictional Garden Notes",
                        "body": "Spring seed catalog review",
                        "context": { "app": "notepad.exe" },
                        "capture": { "method": "ax" },
                        "sensitivity": "normal"
                    },
                    {
                        "schema": 1,
                        "id": rec_private_id,
                        "source": "windows.wechat",
                        "source_ref": "win-interop-wechat-1",
                        "device": paired.device_id,
                        "kind": "span",
                        "t_start": t_now,
                        "t_end": t_now,
                        "title": "Private Journal",
                        "body": "Keep this record private only",
                        "capture": { "method": "ocr" },
                        "sensitivity": "private"
                    }
                ]
            }),
            Duration::from_secs(10),
        )
        .await
        .expect("ingest windows.* records");
    assert_eq!(ingest_reply.status, 200, "ingest body: {}", ingest_reply.body);
    assert_eq!(
        ingest_reply.body["accepted"], 2,
        "ingest body: {}",
        ingest_reply.body
    );

    let at = chrono::Utc::now().timestamp_millis() - 10;
    let events: Vec<_> = ["intent","accepted","attempt","result"].iter().enumerate().map(|(i, phase)| json!({
        "trace_key": "c4".repeat(16), "operation": "sync.upload", "seq": i+1,
        "at_ms": at+i as i64, "phase": phase, "outcome": if i==3 { "succeeded" } else { "running" }
    })).collect();
    let receipt = session.send("operations.publish", json!({"events":events}),Duration::from_secs(10)).await.unwrap();
    assert_eq!(receipt.body,json!({"accepted":4,"gaps":0}));
    let runs = session.send("operations.list",json!({"operation":"sync.upload"}),Duration::from_secs(10)).await.unwrap();
    let report = session.send("operations.trace",json!({"trace_id":runs.body["runs"][0]["trace_id"]}),Duration::from_secs(10)).await.unwrap();
    assert_eq!(report.body["incomplete"],false);
    assert!(report.body["events"].as_array().unwrap().iter().any(|e| e["operation"]=="ingest" && e["attrs"]["origin_seq"]==3));
    assert!(!report.body.to_string().contains("Fictional Garden Notes"));

    // Pull projections via ProjectionCache and verify encrypted cache persists cleanly.
    let proj = ProjectionCache::open(client_dir.path(), &paired.hub_id);
    proj.bind_history(&paired.device_id).await;
    proj.sync_once(&session).await.expect("projection.pull sync");
    assert_eq!(proj.write_guard().await, Some(true));
    let cold = ProjectionCache::open(client_dir.path(), &paired.hub_id);
    cold.bind_history(&paired.device_id).await;
    let cached = cold.offline_read(&paired.device_id, "records.get", &json!({"id":rec_public_id}), vec![]).await.unwrap();
    assert_eq!(cached["title"], "Fictional Garden Notes");
    assert!(cached.get("body").is_none());
    assert!(cold.offline_read(&paired.device_id, "records.get", &json!({"id":rec_private_id}), vec![]).await.is_none());
    let projects = proj.list_projects().await;
    assert!(projects["projects"].is_array());

    // Fetch public and private record directly as admin.
    let pub_reply = session
        .send(
            "records.get",
            json!({ "ids": [rec_public_id], "include_corrections": true }),
            Duration::from_secs(10),
        )
        .await
        .expect("records.get public");
    assert_eq!(pub_reply.status, 200);
    assert_eq!(pub_reply.body["records"][0]["id"], rec_public_id);

    let priv_reply = session
        .send(
            "records.get",
            json!({ "ids": [rec_private_id], "include_private": true }),
            Duration::from_secs(10),
        )
        .await
        .expect("records.get private");
    assert_eq!(priv_reply.status, 200);
    assert_eq!(
        priv_reply.body["records"][0]["body"],
        "Keep this record private only"
    );

    // Enroll a remote AI agent identity from the Windows admin device.
    let agent_keys = DeviceKeyPair::generate();
    let enroll_reply = session
        .send(
            "agent.enroll",
            json!({ "agent_pk": agent_keys.public_key_base64url() }),
            Duration::from_secs(10),
        )
        .await
        .expect("agent.enroll");
    assert_eq!(enroll_reply.status, 200, "enroll body: {}", enroll_reply.body);
    assert!(enroll_reply.body["device_id"]
        .as_str()
        .unwrap_or("")
        .starts_with("agent-"));

    // Run a complete history.import begin -> batch -> finish cycle with a historical Windows record.
    let begin_reply = session
        .send(
            "history.import.begin",
            json!({
                "hub_id": paired.hub_id,
                "snapshot_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "identities": [{
                    "device": "win-old22222",
                    "kind": "windows",
                    "sources": ["windows.browser"]
                }]
            }),
            Duration::from_secs(10),
        )
        .await
        .expect("history.import.begin");
    assert_eq!(begin_reply.status, 200, "begin body: {}", begin_reply.body);
    let session_id = begin_reply.body["session_id"].as_str().unwrap().to_string();

    let hist_id = "01J00000000000000000001099";
    let batch_reply = session
        .send(
            "history.import.batch",
            json!({
                "session_id": session_id,
                "batch_number": 1,
                "records": [{
                    "schema": 1,
                    "id": hist_id,
                    "source": "windows.browser",
                    "source_ref": "win-hist-browser-1",
                    "distill_excluded": true,
                    "device": "win-old22222",
                    "kind": "span",
                    "t_start": "2026-11-28T09:00:00Z",
                    "t_end": "2026-11-28T09:05:00Z",
                    "title": "Fictional Seed Library",
                    "body": "Visited the community seed catalog",
                    "capture": { "method": "api" },
                    "sensitivity": "normal"
                }]
            }),
            Duration::from_secs(10),
        )
        .await
        .expect("history.import.batch");
    assert_eq!(batch_reply.status, 200, "batch body: {}", batch_reply.body);
    assert_eq!(batch_reply.body["counts"]["added"], 1);

    let finish_reply = session
        .send(
            "history.import.finish",
            json!({ "session_id": session_id, "distill_exclusions": true }),
            Duration::from_secs(10),
        )
        .await
        .expect("history.import.finish");
    assert_eq!(finish_reply.status, 200, "finish body: {}", finish_reply.body);
    assert_eq!(finish_reply.body["queued_days"], 0);
    let changes = session
        .send(
            "history.import.changes",
            json!({ "session_id": session_id, "after": 0, "distill_exclusions": true }),
            Duration::from_secs(10),
        )
        .await
        .expect("history.import.changes");
    assert_eq!(changes.status, 200, "changes body: {}", changes.body);
    assert_eq!(changes.body["changes"], json!([{ "id": hist_id, "kind": "excluded" }]));
    let original = session
        .send("records.get", json!({ "ids": [hist_id] }), Duration::from_secs(10))
        .await
        .expect("public original after exclusion");
    assert_eq!(original.status, 200);
    assert!(original.body.to_string().contains("Visited the community seed catalog"));
}

/// The Hub of this computer, secured by DPAPI. Closing its input stops it cleanly.
#[cfg(windows)]
async fn start_local_hub(bun: &str, cli: &Path, dir: &Path) -> (Child, u16) {
    let port = free_port();
    let child = Command::new(bun)
        .arg(cli)
        .arg("serve")
        .env("RA_DATA_DIR", dir)
        .env("RA_PORT", port.to_string())
        .env("RA_LAN_PORT", free_port().to_string())
        .env("TACIT_SUPERVISED_STDIN", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn local windows hub");
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    for _ in 0..80 {
        if http.get(format!("http://127.0.0.1:{port}/v1/health")).send().await.is_ok_and(|reply| reply.status().is_success()) {
            return (child, port);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("local windows hub did not start");
}

#[cfg(windows)]
#[tokio::test]
async fn remote_coordinator_full_switch_import_reconcile_and_switch_back() {
    use std::sync::Arc;
    use crate::config::AppPaths;
    use crate::device::switch::RemoteCoordinator;
    use crate::hub_supervisor::{HubState, HubSupervisor};
    use crate::locale::Lang;

    let bun = bun_executable();
    let root = repo_root();
    let cli = root.join("hub").join("src").join("cli.ts");

    // 1) Spin up a real remote Hub (simulating a Mac/server Hub).
    let key_dir = tempfile::tempdir().unwrap();
    let master_key = key_dir.path().join("master.key");
    write_master_key(&master_key);
    let remote_dir = tempfile::tempdir().unwrap();
    let remote_lan_port = free_port();
    let remote_diag_port = free_port();
    let remote_origin = format!("http://127.0.0.1:{remote_lan_port}");

    let pair_out = Command::new(&bun)
        .arg(&cli)
        .args(["pair", "--role", "admin", "--address", &remote_origin])
        .env("RA_HUB_MODE", "server")
        .env("RA_SECRET_BACKEND", "sealed-file")
        .env("RA_DATA_DIR", remote_dir.path())
        .env("RA_MASTER_KEY_FILE", &master_key)
        .env("RA_LAN_PORT", remote_lan_port.to_string())
        .output()
        .expect("remote pair");
    assert!(pair_out.status.success());
    let invite_uri = String::from_utf8_lossy(&pair_out.stdout)
        .split_whitespace()
        .find(|tok| tok.starts_with("tacit://pair?d="))
        .expect("invite URI")
        .to_string();

    let remote_child = Command::new(&bun)
        .arg(&cli)
        .args(["serve", "--local-status-port", &remote_diag_port.to_string()])
        .env("RA_HUB_MODE", "server")
        .env("RA_SECRET_BACKEND", "sealed-file")
        .env("RA_DATA_DIR", remote_dir.path())
        .env("RA_MASTER_KEY_FILE", &master_key)
        .env("RA_LAN_PORT", remote_lan_port.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn remote hub");
    let _remote_guard = ChildGuard(remote_child);

    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut remote_ready = false;
    for _ in 0..80 {
        if let Ok(r) = http.get(format!("{remote_origin}/v1/device/hello")).send().await {
            if r.status().is_success() {
                remote_ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(remote_ready, "remote hub did not come up");

    // 2) Seed public and private records in a local Windows Hub secured by DPAPI.
    let local_dir = tempfile::tempdir().unwrap();
    std::fs::write(
        local_dir.path().join("windows-device.json"),
        r#"{"device":"win-loc22222"}"#,
    )
    .unwrap();
    let (mut local_child, local_port) = start_local_hub(&bun, &cli, local_dir.path()).await;

    let token = std::fs::read_to_string(local_dir.path().join("token"))
        .unwrap()
        .trim()
        .to_string();
    let pub_id = "01J00000000000000000002001";
    let priv_id = "01J00000000000000000002002";
    let kept_id = "01J00000000000000000002003";
    let mut kept_note = json!({
        "schema": 1, "id": kept_id, "device": "win-loc22222", "source": "manual.note",
        "source_ref": "win-local-kept", "kind": "event", "t_start": "2026-11-28T12:00:00Z",
        "title": "Fictional workshop", "body": "Keep the copper sample for the next workshop.",
        "capture": { "method": "manual" }, "sensitivity": "normal"
    });
    let t_now = chrono::Utc::now().to_rfc3339();
    let ing_resp = http
        .post(format!("http://127.0.0.1:{local_port}/v1/ingest"))
        .bearer_auth(&token)
        .json(&json!({
            "device": "win-loc22222",
            "records": [
                {
                    "schema": 1,
                    "id": pub_id,
                    "source": "windows.screen",
                    "source_ref": "win-local-pub-1",
                    "device": "win-loc22222",
                    "kind": "span",
                    "t_start": t_now,
                    "t_end": t_now,
                    "title": "Fictional Local Public Note",
                    "body": "Public note that should import to remote",
                    "context": { "app": "notepad.exe" },
                    "capture": { "method": "ax" },
                    "sensitivity": "normal"
                },
                {
                    "schema": 1,
                    "id": priv_id,
                    "source": "windows.wechat",
                    "source_ref": "win-local-priv-1",
                    "device": "win-loc22222",
                    "kind": "span",
                    "t_start": t_now,
                    "t_end": t_now,
                    "title": "Fictional Local Private Chat",
                    "body": "Private note that must stay local",
                    "capture": { "method": "ocr" },
                    "sensitivity": "private"
                },
                kept_note
            ]
        }))
        .send()
        .await
        .expect("seed local records");
    assert_eq!(ing_resp.status(), 200);

    // 3) Drive RemoteCoordinator: parse -> check_connection -> switch_preview -> commit_switch.
    let paths = AppPaths {
        data_dir: local_dir.path().to_path_buf(),
        runtime_dir: root.clone(),
        bun_exe: PathBuf::from(&bun),
    };
    let hub_sup = Arc::new(HubSupervisor::new(paths.clone(), Lang::En));
    let coord = Arc::new(RemoteCoordinator::new(paths));

    let parsed = coord.parse_invite(&invite_uri).expect("parse invite");
    assert_eq!(parsed.role, "admin");
    let checked = coord
        .check_connection(&invite_uri, None, false)
        .await
        .expect("check connection");
    assert!(checked.device_id.starts_with("win-"));

    let preview = coord.switch_preview(Some(local_port)).await.expect("switch preview");
    assert_eq!(preview.total, 2, "only public records should be queued for import");
    assert_eq!(preview.private_count, 1, "private record stays local");

    // Stands in for the supervisor, which closes the library cleanly before the switch.
    drop(local_child.stdin.take());
    let _ = local_child.wait();
    hub_sup.assume_local_stopped();
    let snap = coord
        .commit_switch(&hub_sup)
        .await
        .expect("commit switch");
    assert_eq!(snap.mode, "remote");
    assert_eq!(snap.generation, 1);

    // Wait for background history import to finish.
    let mut finished = false;
    for _ in 0..80 {
        let cur = coord.snapshot().await;
        if let Some(imp) = cur.import {
            if imp.finished {
                assert_eq!(imp.confirmed, 2, "import snapshot: {imp:?}");
                assert_eq!(imp.counts.added, 2);
                finished = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(finished, "background history import did not finish in time");

    // Verify remote Hub has public record, NOT private record, and enrolled remote agent link exists.
    let session = coord.session().await.expect("active remote session");
    let remote_pub = session
        .send("records.get", json!({ "ids": [pub_id] }), Duration::from_secs(10))
        .await
        .unwrap();
    assert_eq!(remote_pub.status, 200);
    assert_eq!(remote_pub.body["records"][0]["id"], pub_id);

    let remote_priv = session
        .send(
            "records.get",
            json!({ "ids": [priv_id], "include_private": true }),
            Duration::from_secs(10),
        )
        .await
        .unwrap();
    assert_eq!(remote_priv.body["records"].as_array().unwrap().len(), 0);
    assert!(
        local_dir
            .path()
            .join(format!("remote-{}", checked.hub_id))
            .join("agent-link.json")
            .is_file(),
        "remote agent-link.json should be written after enroll"
    );

    // 4) A later import of the same note carries a withdrawal to the remote Hub.
    let timeout = Duration::from_secs(10);
    let begin = session
        .send("history.import.begin", json!({
            "hub_id": checked.hub_id, "snapshot_id": "b".repeat(64),
            "identities": [{ "device": "win-loc22222", "kind": "windows", "sources": ["manual.note"] }]
        }), timeout)
        .await
        .expect("begin later import");
    assert_eq!(begin.status, 200, "{}", begin.body);
    kept_note["distill_excluded"] = json!(true);
    let batch = session
        .send("history.import.batch", json!({
            "session_id": begin.body["session_id"], "batch_number": 1, "records": [kept_note]
        }), timeout)
        .await
        .expect("apply withdrawal to the remote note");
    assert_eq!(batch.status, 200, "{}", batch.body);
    assert_eq!(batch.body["counts"]["exists"], 1, "{}", batch.body);

    // Delete the other public record. Switch-back must apply both changes to the frozen local DB.
    let rejected = session.send("delete", json!({ "ids": [pub_id] }), timeout).await.unwrap();
    assert_eq!(rejected.status, 428);
    let stale = session.send("delete", json!({ "ids": [pub_id], "expected_version_id": kept_note["id"] }), timeout).await.unwrap();
    assert_eq!(stale.status, 409);
    let del_reply = session
        .send("delete", json!({ "ids": [pub_id], "expected_version_id": pub_id }), Duration::from_secs(10))
        .await
        .unwrap();
    assert_eq!(del_reply.status, 200, "remote delete: {}", del_reply.body);

    // The local Hub starts only after the remote changes reached its library.
    let starting = tokio::spawn({
        let (hub, bun, cli, dir) = (Arc::clone(&hub_sup), bun.clone(), cli.clone(), local_dir.path().to_path_buf());
        async move {
            while !hub.runs_locally() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            let (child, port) = start_local_hub(&bun, &cli, &dir).await;
            hub.pretend(HubState::Running, Some(port)).await;
            (child, port)
        }
    });
    let back_snap = coord
        .return_to_local(&hub_sup, false)
        .await
        .expect("switch back to local with reconciliation");
    let (mut local_child, local_port) = starting.await.unwrap();
    assert_eq!(back_snap.mode, "local");
    assert_eq!(back_snap.retained.len(), 1);
    assert_eq!(back_snap.retained[0].hub_id, checked.hub_id);

    let post_preview = coord.switch_preview(Some(local_port)).await.expect("post-reconcile preview");
    assert_eq!(post_preview.total, 1, "only the withdrawn public original remains");
    assert_eq!(post_preview.private_count, 1, "local private record must stay intact");
    drop(local_child.stdin.take());
    let _ = local_child.wait();
    hub_sup.assume_local_stopped();
    let exported = Command::new(&bun)
        .arg(&cli)
        .args(["history-export", "--data-dir"])
        .arg(local_dir.path())
        .output()
        .expect("read the switched-back local database");
    assert!(exported.status.success(), "{}", String::from_utf8_lossy(&exported.stderr));
    let page: serde_json::Value = serde_json::from_slice(&exported.stdout).unwrap();
    let originals = page["records"].as_array().unwrap();
    assert_eq!(originals.len(), 1);
    assert_eq!(originals[0]["id"], kept_id);
    assert_eq!(originals[0]["body"], kept_note["body"]);
    assert_eq!(originals[0]["sensitivity"], "normal");
    assert_eq!(originals[0]["distill_excluded"], true);

    // 5) Reconnect to the retained remote with the identity that is still here.
    let target = coord.reconnect_retained(&checked.hub_id, None).await.expect("check retained remote");
    assert_eq!((target.hub_id.as_str(), target.device_id.as_str()), (checked.hub_id.as_str(), checked.device_id.as_str()));
    let again = coord.commit_switch(&hub_sup).await.expect("reconnect retained remote");
    assert_eq!(again.mode, "remote");
    assert_eq!(again.hub_id.as_deref(), Some(checked.hub_id.as_str()));

    coord.shutdown().await;
}
