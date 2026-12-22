use crate::{
    audio::recorder::AudioSnapshot,
    change_recording_pause,
    config::atomic_write,
    device::{session::SessionChannel, switch::RemoteBackendSnapshot},
    diagnostic_log,
    hub_supervisor::HubState,
    recording_pause::{PauseAction, PauseResult},
    uploader::UploadStatus,
    window::{open_or_focus_window, open_window_target, WindowTarget, WINDOW_LABEL},
    AppState,
};
use chrono::{NaiveDate, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    sync::{atomic::Ordering, Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Manager};

const CONTROL: &str = "--agent-command=";
const OPEN: &str = "--agent-open=";
const RANGES: [u16; 3] = [15, 60, 180];

#[derive(Clone, Copy, Debug, PartialEq)]
enum Action {
    Report,
    Hour,
    Tomorrow,
    Resume,
    Forget,
}

#[derive(Debug, PartialEq)]
struct Request {
    action: Action,
    id: u64,
    nonce: u128,
    deadline: i64,
}

impl Request {
    fn parse(value: &str) -> Option<Self> {
        let mut fields = value.split(':');
        let action = match fields.next()? {
            "1" => Action::Report,
            "2" => Action::Hour,
            "3" => Action::Tomorrow,
            "4" => Action::Resume,
            "5" => Action::Forget,
            _ => return None,
        };
        let id = fields.next()?.parse().ok()?;
        let token = fields.next()?;
        let nonce = u128::from_str_radix(token, 16).ok()?;
        let deadline = fields.next()?.parse().ok()?;
        (id > 0 && id < 1 << 47 && token.len() == 32 && fields.next().is_none()).then_some(Self {
            action,
            id,
            nonce,
            deadline,
        })
    }

    fn current(&self, nonce: u128, now: i64) -> bool {
        self.nonce == nonce && (1..=10_000).contains(&self.deadline.saturating_sub(now))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Answer {
    Done,
    Refused,
    NotReady,
    Unavailable,
}

#[derive(Clone, Copy, Serialize)]
struct Receipt {
    id: u64,
    result: Answer,
    #[serde(skip_serializing_if = "Option::is_none")]
    minutes: Option<[u16; 3]>,
}

#[derive(Default)]
pub(crate) struct AgentControl {
    nonce: u128,
    // The timer and requests publish through the same writer.
    last: tokio::sync::Mutex<Option<Receipt>>,
}

impl AgentControl {
    pub(crate) fn new() -> Self {
        Self {
            nonce: rand::random(),
            ..Self::default()
        }
    }
}

pub(crate) fn control_arg(args: &[String]) -> Option<&str> {
    args.get(1)?.strip_prefix(CONTROL)
}

#[cfg(windows)]
pub(crate) fn require_running_instance(identifier: &str) {
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_FILE_NOT_FOUND},
        System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE},
    };
    let mutex = format!("{identifier}-sim")
        .encode_utf16()
        .chain([0])
        .collect::<Vec<_>>();
    // Keep the handle until process exit. If Tacit quits before forwarding, this process still
    // cannot claim the single-instance slot and start the collector.
    let handle = unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, mutex.as_ptr()) };
    if handle.is_null() {
        std::process::exit(if unsafe { GetLastError() } == ERROR_FILE_NOT_FOUND {
            3
        } else {
            1
        });
    }
}

#[cfg(windows)]
pub(crate) fn remember_install_location() {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegSetValueExW, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_SZ,
    };
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(root) = exe.parent() else {
        return;
    };
    if !root.join("bin").join("tacit.exe").is_file()
        || !root.join("runtime").join("bun.exe").is_file()
    {
        return;
    }
    let product = if cfg!(feature = "test-update-base") {
        "TacitE2E"
    } else {
        "Tacit"
    };
    let key = format!(r"Software\{product}\Command")
        .encode_utf16()
        .chain([0])
        .collect::<Vec<_>>();
    let name = "InstallDir".encode_utf16().chain([0]).collect::<Vec<_>>();
    let path = root
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let mut handle = std::ptr::null_mut();
    unsafe {
        // Only relocate the per-user entry that the installer created.
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            0,
            KEY_SET_VALUE,
            &mut handle,
        ) == 0
        {
            RegSetValueExW(
                handle,
                name.as_ptr(),
                0,
                REG_SZ,
                path.as_ptr().cast(),
                (path.len() * 2) as u32,
            );
            RegCloseKey(handle);
        }
    }
}

pub(crate) fn receive_control(app: &AppHandle, payload: &str) {
    let Some(request) = Request::parse(payload) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<Arc<AppState>>() else {
            return;
        };
        let mut last = state.agent_control.last.lock().await;
        if state.quitting.load(Ordering::SeqCst)
            || !request.current(state.agent_control.nonce, Utc::now().timestamp_millis())
        {
            return;
        }
        if last.is_some_and(|receipt| receipt.id == request.id) {
            return;
        }
        let result = answer(&app, &state, &request).await;
        let receipt = Receipt {
            id: request.id,
            result,
            minutes: (request.action == Action::Forget).then_some(RANGES),
        };
        *last = Some(receipt);
        write_status(&state, *last).await;
    });
}

async fn answer(app: &AppHandle, state: &AppState, request: &Request) -> Answer {
    let action = request.action;
    if action == Action::Report {
        return Answer::Done;
    }
    if state.initial_history_choice.load(Ordering::SeqCst) {
        return Answer::NotReady;
    }
    let pause = match action {
        Action::Hour => PauseAction::CommandHour,
        Action::Tomorrow => PauseAction::CommandTomorrow,
        Action::Resume => PauseAction::CommandResume,
        Action::Forget => {
            let budget = Duration::from_millis(request.deadline.saturating_sub(Utc::now().timestamp_millis()).saturating_sub(250).max(0) as u64);
            let Ok(Some(generation)) = tokio::time::timeout(budget, confirm_recent_deletion(state)).await else {
                return Answer::Unavailable;
            };
            if state.quitting.load(Ordering::SeqCst)
                || !request.current(state.agent_control.nonce, Utc::now().timestamp_millis())
            {
                return Answer::Unavailable;
            }
            open_window_target(app, Some(WindowTarget::RecentDeletion { generation }));
            return Answer::Done;
        }
        Action::Report => unreachable!(),
    };
    pause_answer(change_recording_pause(app, state, pause))
}

fn stable_backend(remote: &RemoteBackendSnapshot) -> bool {
    remote.binding_error.is_none() && !remote.frozen && remote.recovery.is_none() && !remote.switching
}

pub(crate) fn recent_deletion_available(status: &crate::StatusSnapshot) -> bool {
    let remote = &status.remote;
    !status.initial_history_choice && matches!(status.hub, HubState::Running) && stable_backend(remote)
        && (remote.mode != "remote" || (remote.role.as_deref() == Some("admin")
            && matches!(remote.channel, Some(SessionChannel::Direct { .. }))))
}

pub(crate) async fn confirm_recent_deletion(state: &AppState) -> Option<u64> {
    if state.initial_history_choice.load(Ordering::SeqCst) {
        return None;
    }
    let binding = state.remote.live_read_binding().await?;
    let remote = state.remote.snapshot().await;
    if remote.generation != binding.0 || !stable_backend(&remote) {
        return None;
    }
    // This admin-only read proves both access and reachability before we open the sheet.
    // Deletion and its preview are direct-only, so a relay reply cannot establish access.
    let status = if binding.1 {
        let session = state.remote.session().await?;
        session.send_direct_only("settings.security-events.list", json!({}), Duration::from_secs(5)).await.ok()?.status
    } else {
        let query = [("backend_generation".into(), binding.0.to_string())].into();
        crate::hub_api::request(state, reqwest::Method::GET, "/v1/settings/security-events", Some(query), None)
            .await.ok()?.status
    };
    if status != 200 || state.remote.live_read_binding().await != Some(binding) {
        return None;
    }
    let snap = state.snapshot().await;
    (snap.remote.generation == binding.0 && recent_deletion_available(&snap)).then_some(binding.0)
}

fn pause_answer(result: PauseResult) -> Answer {
    match result {
        PauseResult::Changed | PauseResult::Unchanged => Answer::Done,
        PauseResult::SaveFailed => Answer::Unavailable,
        PauseResult::Refused => Answer::Refused,
        PauseResult::NotReady => Answer::NotReady,
    }
}

pub(crate) async fn report_status(state: Arc<AppState>) {
    let mut shutdown = state.shutdown_tx.subscribe();
    let mut ticker = tokio::time::interval(Duration::from_secs(30));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    while !*shutdown.borrow() {
        tokio::select! {
            _ = shutdown.changed() => break,
            _ = ticker.tick() => {
                let last = state.agent_control.last.lock().await;
                write_status(&state, *last).await;
            }
        }
    }
}

/// `null` says that recording is off, which is different from nothing to transcribe.
fn transcription(enabled: bool, audio: &AudioSnapshot) -> Value {
    if enabled { json!({ "pending": audio.pending, "failed": audio.failed }) } else { Value::Null }
}

/// What a linked backend shows about this computer (`collector.status`).
pub(crate) fn collector_report(enabled: bool, audio: &AudioSnapshot, upload: &UploadStatus) -> Value {
    json!({
        "time": crate::record::format_local_iso(Utc::now().timestamp_millis()),
        "transcription": transcription(enabled, audio),
        "outbox_bytes": upload.outbox_bytes, "outbox_dropped": upload.outbox_dropped,
        "outbox_degraded": upload.outbox_degraded,
        "hub_busy": upload.hub_busy, "queue_peak": upload.queue_peak,
    })
}

fn audio_capture(audio: &AudioSnapshot) -> Value {
    // A shared failure may prevent either input from opening, before it has its own error.
    let common = match audio.failure.as_deref() {
        Some("storage") => Some("processing"),
        Some(_) if audio.state == "failed" => Some("unavailable"),
        _ => None,
    };
    let track = |failure: Option<&str>| match failure {
        Some("stalled") => Some("stalled"),
        Some("behind") => Some("overloaded"),
        Some(_) => Some("unavailable"),
        None => common,
    };
    let mic = audio.mic_issue.as_deref().filter(|issue| matches!(*issue, "blocked" | "silent"))
        .or_else(|| track(audio.mic_failure.as_deref()));
    json!({ "mic": { "state": mic }, "sys": { "state": track(audio.sys_failure.as_deref()) } })
}

async fn write_status(state: &AppState, receipt: Option<Receipt>) {
    let settings = state.settings.read().await;
    let until = state.recording_pause.current();
    let audio = state.audio.snapshot();
    let upload = state.uploader.status().await;
    let paused = state.paused.load(Ordering::SeqCst);
    let status = json!({
        "time": Utc::now().to_rfc3339(), "pid": std::process::id(),
        "commandNonce": format!("{:032x}", state.agent_control.nonce),
        "paused": paused,
        "pausedUntil": until.map(|pause| pause.until),
        "pausedByCommand": until.is_some_and(|pause| pause.by_command),
        "sources": { "agent-sessions": settings.agent_sessions, "browser": settings.browser,
            "screen": settings.screen, "ocr": settings.ocr, "audio": settings.audio, "wechat": settings.wechat },
        "audioCapture": (settings.audio && !paused).then(|| audio_capture(&audio)),
        "lastCommand": receipt,
        "transcription": transcription(settings.audio, &audio),
        "outboxBytes": upload.outbox_bytes, "outboxDropped": upload.outbox_dropped,
        "outboxDegraded": upload.outbox_degraded, "outboxQuarantined": upload.outbox_quarantined,
        "queue": upload.waiting, "hubBusy": upload.hub_busy, "queuePeak": upload.queue_peak,
    });
    if atomic_write(&state.paths.data_dir.join("collector-status.json"), status.to_string().as_bytes()).is_err() {
        diagnostic_log::record(&state.paths.data_dir, diagnostic_log::Event::StatusWriteFailed);
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "page", rename_all = "camelCase")]
pub(crate) enum Link {
    Day {
        date: String,
        record: Option<String>,
    },
    Task {
        id: String,
    },
    Project {
        id: String,
    },
    Record {
        id: String,
    },
}

impl Link {
    fn parse(link: &str) -> Option<Self> {
        let (page, query) = link.strip_prefix("tacit://")?.split_once('?')?;
        let valid_id = |s: &str| {
            (1..=128).contains(&s.len())
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        };
        let mut values = std::collections::BTreeMap::new();
        for (key, value) in url_query(query)? {
            if values.insert(key, value).is_some() {
                return None;
            }
        }
        let link = match page {
            "timeline" => {
                let date = values.remove("date")?;
                let parsed = NaiveDate::parse_from_str(&date, "%Y-%m-%d").ok()?;
                if date.len() != 10 || date.starts_with("0000") || parsed.format("%Y-%m-%d").to_string() != date {
                    return None;
                }
                let record = values.remove("record");
                if record.as_deref().is_some_and(|id| !valid_id(id)) {
                    return None;
                }
                Self::Day { date, record }
            }
            "task" | "record" | "project" => {
                let id = values.remove("id").filter(|id| valid_id(id))?;
                match page {
                    "task" => Self::Task { id },
                    "project" => Self::Project { id },
                    _ => Self::Record { id },
                }
            }
            _ => return None,
        };
        values.is_empty().then_some(link)
    }
}

fn url_query(query: &str) -> Option<Vec<(String, String)>> {
    fn decode(value: &str) -> Option<String> {
        let mut bytes = value.bytes();
        let mut decoded = Vec::new();
        while let Some(byte) = bytes.next() {
            decoded.push(if byte == b'%' {
                let nibble = |byte: u8| (byte as char).to_digit(16).map(|n| n as u8);
                (nibble(bytes.next()?)? << 4) | nibble(bytes.next()?)?
            } else {
                byte
            });
        }
        String::from_utf8(decoded).ok()
    }
    query
        .split('&')
        .map(|pair| {
            let (key, value) = pair.split_once('=')?;
            Some((decode(key)?, decode(value)?))
        })
        .collect()
}

static LINK: Mutex<Option<Link>> = Mutex::new(None);

pub(crate) fn is_open_arg(args: &[String]) -> bool {
    args.get(1).is_some_and(|arg| arg.starts_with(OPEN))
}

fn launch_link(args: &[String], today: NaiveDate) -> Option<Link> {
    if args.len() != 2 { return None; }
    let link = Link::parse(args[1].strip_prefix(OPEN)?)?;
    if let Link::Day { date, .. } = &link {
        if NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()? > today { return None; }
    }
    Some(link)
}

pub(crate) fn open_arg(app: &AppHandle, args: &[String]) -> bool {
    if !is_open_arg(args) { return false; }
    if let Some(link) = launch_link(args, chrono::Local::now().date_naive()) {
        *LINK.lock().unwrap() = Some(link);
        open_or_focus_window(app);
    }
    true
}

#[tauri::command]
pub(crate) fn take_agent_link(window: tauri::WebviewWindow) -> Option<Link> {
    (window.label() == WINDOW_LABEL)
        .then(|| LINK.lock().unwrap().take())
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_status_reports_shared_recording_failures_and_preserves_specific_input_errors() {
        let mut audio = AudioSnapshot { state: "failed".into(), failure: Some("model_failed".into()), ..Default::default() };
        assert_eq!(audio_capture(&audio), json!({"mic":{"state":"unavailable"}, "sys":{"state":"unavailable"}}));
        audio.failure = Some("storage".into());
        audio.mic_issue = Some("blocked".into());
        assert_eq!(audio_capture(&audio), json!({"mic":{"state":"blocked"}, "sys":{"state":"processing"}}));
        audio = AudioSnapshot { state: "preparing".into(), failure: Some("model_downloading".into()), ..Default::default() };
        assert_eq!(audio_capture(&audio), json!({"mic":{"state":null}, "sys":{"state":null}}));
        audio = AudioSnapshot { state: "recording".into(), mic_failure: Some("behind".into()), ..Default::default() };
        assert_eq!(audio_capture(&audio), json!({"mic":{"state":"overloaded"}, "sys":{"state":null}}));
    }

    #[test]
    fn protocol_launch_accepts_read_only_links_and_ignores_future_days_and_extra_arguments() {
        let today = NaiveDate::from_ymd_opt(2026, 2, 3).unwrap();
        let args = |link: &str| vec!["Tacit.exe".into(), format!("{OPEN}{link}")];
        assert_eq!(launch_link(&args("tacit://timeline?date=2026-02-03"), today),
            Some(Link::Day { date: "2026-02-03".into(), record: None }));
        assert!(launch_link(&args("tacit://timeline?date=2026-02-04"), today).is_none());
        assert!(launch_link(&args("tacit://task?id=a#settings"), today).is_none());
        assert!(launch_link(&args("tacit://timeline?date=0000-01-01"), today).is_none());
        let mut extra = args("tacit://project?id=p1");
        extra.push("--quit".into());
        assert!(is_open_arg(&extra));
        assert!(launch_link(&extra, today).is_none());
    }

    #[test]
    fn private_commands_only_accept_current_requests_for_this_instance() {
        for (number, action) in [
            Action::Report,
            Action::Hour,
            Action::Tomorrow,
            Action::Resume,
            Action::Forget,
        ]
        .into_iter()
        .enumerate()
        {
            let flag = format!("{CONTROL}{}:42:{:032x}:2000", number + 1, 21);
            let args = ["Tacit.exe".into(), flag];
            let request = Request::parse(control_arg(&args).unwrap()).unwrap();
            assert_eq!(request.action, action);
            assert!(request.current(21, 1900));
            assert!(!request.current(22, 1900));
            assert!(!request.current(21, 2000));
        }
        for bad in [
            "6:42",
            "1:0:00000000000000000000000000000001:2000",
            "1:3:abcd:2000",
        ] {
            assert!(Request::parse(bad).is_none());
        }
        assert!(control_arg(&["Tacit.exe".into(), "tacit://pause".into()]).is_none());
    }

    #[test]
    fn receipts_preserve_each_answer_and_only_forget_names_the_sheet_ranges() {
        for (answer, code) in [
            (Answer::Done, "done"),
            (Answer::Refused, "refused"),
            (Answer::NotReady, "not_ready"),
            (Answer::Unavailable, "unavailable"),
        ] {
            assert_eq!(
                json!(Receipt {
                    id: 42,
                    result: answer,
                    minutes: None
                }),
                json!({"id":42,"result":code})
            );
        }
        let ranges = json!(Receipt {
            id: 42,
            result: Answer::Done,
            minutes: Some(RANGES)
        });
        assert_eq!(ranges["minutes"], json!([15, 60, 180]));
        let dialog = include_str!("../../src/RecentDeletionDialog.tsx");
        assert!(dialog.contains(&format!("const ranges = {RANGES:?};")));
    }

    #[test]
    fn accepts_the_mac_link_shapes_without_allowing_actions_or_extra_fields() {
        assert_eq!(
            Link::parse("tacit://timeline?record=abc&date=2026-12-17"),
            Some(Link::Day {
                date: "2026-12-17".into(),
                record: Some("abc".into())
            })
        );
        assert_eq!(
            Link::parse("tacit://task?id=task%2D1"),
            Some(Link::Task {
                id: "task-1".into()
            })
        );
        assert_eq!(
            Link::parse("tacit://project?id=p1"),
            Some(Link::Project { id: "p1".into() })
        );
        assert_eq!(
            Link::parse("tacit://record?id=r1"),
            Some(Link::Record { id: "r1".into() })
        );
        for bad in [
            "https://record?id=r1",
            "tacit://forget?id=r1",
            "tacit://task?id=r1&id=r2",
            "tacit://task?id=a#fragment",
            "tacit://task/?id=a",
            "tacit://timeline?date=2026-02-29",
        ] {
            assert!(Link::parse(bad).is_none(), "{bad}");
        }
    }
}
