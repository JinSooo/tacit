//! End-to-end cross-process interop test between the Rust Windows Device Protocol v1 client
//! (`tacit_lib::device::*`) and the real TypeScript Bun Hub (`hub/src/cli.ts`).
//!
//! Uses an isolated temporary data directory and `RA_MODE=server` with a temporary master key
//! file outside `RA_DATA_DIR`, so it never touches OS keychains or user data on macOS or Windows.

use serde_json::json;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tacit_lib::device::binding::{
    load_device_key, read_hub_binding, read_remote_link, save_device_key, write_hub_binding,
    write_remote_link, HubBinding, RemoteDeviceLink,
};
use tacit_lib::device::envelope::DeviceKeyPair;
use tacit_lib::device::pairing::{pair_with_invitation, parse_invitation, PairedChannel};
use tacit_lib::device::projection::ProjectionCache;
use tacit_lib::device::session::{DeviceSession, SessionChannel};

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

    // Ingest a fictional windows.screen record and a fictional private windows.wechat record.
    let rec_public_id = "01J00000000000000000001001";
    let rec_private_id = "01J00000000000000000001002";
    let t_now = chrono::Utc::now().to_rfc3339();
    let ingest_reply = session
        .send(
            "ingest",
            json!({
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

    // Pull projections via ProjectionCache and verify encrypted cache persists cleanly.
    let proj = ProjectionCache::open(client_dir.path(), &paired.hub_id);
    proj.sync_once(&session).await.expect("projection.pull sync");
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
            json!({ "session_id": session_id }),
            Duration::from_secs(10),
        )
        .await
        .expect("history.import.finish");
    assert_eq!(finish_reply.status, 200, "finish body: {}", finish_reply.body);
}
