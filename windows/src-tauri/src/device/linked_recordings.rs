//! The local backup CLI owns the encrypted files and key. Only its transfer
//! frames cross the pinned device session. Never log either side of the pipe.
use super::{BindingPhase, DeviceError, DeviceSession, RemoteCoordinator, SwitchCheckpoint};
use crate::device::binding::{read_hub_binding, read_remote_link, RemoteDeviceLink};
use crate::hub_supervisor::{configure_no_window, wait_for_shutdown};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::{atomic::Ordering, Arc, LazyLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::watch;
use tokio::time::{self, timeout};

const FAILED: &str = "backup_failed";
const UNAVAILABLE: &str = "background_unavailable";
const BUSY: &str = "backup_busy";
const LINE_LIMIT: usize = 8 * 1024 * 1024;
const PERIOD: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Status,
    Prepare,
    Enable,
    #[serde(rename = "archive-enable")]
    ArchiveEnable,
    #[serde(rename = "archive-disable")]
    ArchiveDisable,
    Run,
    Stop,
    #[serde(skip_deserializing)]
    Scheduled,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    action: Action,
    generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    archive_session: Option<String>,
}

fn valid_session(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_slot(slot: &str) -> bool {
    static SLOT: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
            .unwrap()
    });
    SLOT.is_match(slot)
}

impl Request {
    fn from_ui(args: Value) -> Result<Self, &'static str> {
        let request: Self = serde_json::from_value(args).map_err(|_| FAILED)?;
        if request.slot.as_deref().is_some_and(|s| !valid_slot(s))
            || request
                .archive_session
                .as_deref()
                .is_some_and(|s| request.action != Action::ArchiveEnable || !valid_session(s))
            || matches!(
                request.action,
                Action::Prepare | Action::Enable | Action::ArchiveEnable
            ) != request.slot.is_some()
        {
            return Err(FAILED);
        }
        Ok(request)
    }
}

impl RemoteCoordinator {
    pub(crate) async fn settings_linked_recordings(
        &self,
        args: Value,
        copy: impl FnOnce(String) -> Result<(), String>,
    ) -> Result<Value, &'static str> {
        let request = Request::from_ui(args)?;
        let session = self.session().await.ok_or(UNAVAILABLE)?;
        self.linked_job(&session, request, copy).await
    }

    // The only receiver belongs to the running CLI, until it has been reaped.
    // Lock admission only. A stop or switch can interrupt even a blocked pipe
    // or a direct request without holding any capture, sync or audio lock.
    pub(super) async fn cancel_linked_recordings(&self) {
        let gate = self.linked_recordings.lock().await;
        gate.send_replace(());
        gate.closed().await;
    }

    async fn linked_job(
        &self,
        session: &Arc<DeviceSession>,
        request: Request,
        copy: impl FnOnce(String) -> Result<(), String>,
    ) -> Result<Value, &'static str> {
        let link = session.link_snapshot().await;
        let job = Job {
            remote: self,
            session,
            request,
            hub_id: link.hub_id,
            device_id: link.device_id,
            role: link.role,
        };
        let mut cancelled = {
            let gate = self.linked_recordings.lock().await;
            job.check().await?;
            if job.request.action == Action::Scheduled && !session.is_direct().await {
                return Err(UNAVAILABLE);
            }
            if matches!(job.request.action, Action::Stop | Action::ArchiveDisable) {
                gate.send_replace(());
                gate.closed().await;
                job.check().await?;
            } else if gate.receiver_count() != 0 {
                return Err(BUSY);
            }
            gate.subscribe()
        };

        let paths = &self.paths;
        let mut command = Command::new(&paths.bun_exe);
        configure_no_window(&mut command);
        let mut child = command
            .arg("--no-install")
            .arg(paths.hub_cli())
            .args(["backup", "linked", "--data-dir"])
            .arg(&paths.data_dir)
            .current_dir(&paths.runtime_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| FAILED)?;

        let result = tokio::select! {
            biased;
            _ = cancelled.changed() => Err(UNAVAILABLE),
            _ = job.invalidated() => Err(UNAVAILABLE),
            result = job.exchange(&mut child) => result,
        };
        if result.is_err() {
            let _ = timeout(Duration::from_secs(2), child.kill()).await;
        }
        let (mut report, secret) = result?;
        job.check().await?;
        if cancelled.has_changed().unwrap_or(true) {
            return Err(UNAVAILABLE);
        }
        if let Some(secret) = secret {
            copy(secret).map_err(|_| FAILED)?;
            report["copied"] = Value::Bool(true);
        }
        Ok(report)
    }

    pub(super) async fn run_linked_recordings(
        self: Arc<Self>,
        session: Arc<DeviceSession>,
        mut shutdown: watch::Receiver<bool>,
    ) {
        let mut direct = session.direct_connections();
        let mut ticks = time::interval_at(time::Instant::now() + Duration::from_secs(5), PERIOD);
        ticks.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = wait_for_shutdown(&mut shutdown) => return,
                _ = direct.changed() => ticks.reset_after(Duration::from_secs(2)),
                _ = ticks.tick() => {
                    if self.schedule_if_configured(&session).await == Err(BUSY) {
                        ticks.reset_after(Duration::from_secs(30));
                    } else {
                        ticks.reset();
                    }
                }
            }
        }
    }

    async fn schedule_if_configured(
        &self,
        session: &Arc<DeviceSession>,
    ) -> Result<(), &'static str> {
        let config = self.paths.data_dir.join("linked-audio-backup.json");
        if !session.is_direct().await
            || !tokio::fs::symlink_metadata(config)
                .await
                .is_ok_and(|m| m.is_file() && !crate::config::is_redirected(&m))
        {
            return Ok(());
        }
        let request = Request {
            action: Action::Scheduled,
            generation: session.generation(),
            slot: None,
            archive_session: None,
        };
        self.linked_job(session, request, |_| Err(FAILED.into()))
            .await
            .map(drop)
    }
}

struct Job<'a> {
    remote: &'a RemoteCoordinator,
    session: &'a Arc<DeviceSession>,
    request: Request,
    hub_id: String,
    device_id: String,
    role: String,
}

impl Job<'_> {
    // Never look up a replacement session to finish a transfer. Compare both
    // the live credentials and the binding the CLI sees on disk.
    async fn check(&self) -> Result<(), &'static str> {
        let remote = self.remote;
        let dir = remote.paths.data_dir.clone();
        let (binding, saved) = tokio::task::spawn_blocking(move || {
            if SwitchCheckpoint::exists(&dir) {
                return None;
            }
            let binding = read_hub_binding(&dir).ok()?;
            let link = read_remote_link(&dir, &binding.active_remote()?.hub_id).ok()?;
            Some((binding, link))
        })
        .await
        .ok()
        .flatten()
        .ok_or(UNAVAILABLE)?;
        let hub = binding.active_remote().ok_or(UNAVAILABLE)?;
        let permitted = |link: &RemoteDeviceLink| {
            link.hub_id == self.hub_id
                && link.hub_pk == hub.hub_pk
                && link.device_id == self.device_id
                && !link.frozen
                && matches!(link.role.as_str(), "view" | "admin")
        };
        let current = self.session.link_snapshot().await;
        if remote.switching.load(Ordering::SeqCst)
            || remote.binding_error.read().await.is_some()
            || binding.phase != BindingPhase::Committed
            || binding.generation != self.request.generation
            || self.session.generation() != binding.generation
            || binding != *remote.binding.read().await
            || !permitted(&saved)
            || !permitted(&current)
            || current.role != self.role
            || (!matches!(
                self.request.action,
                Action::Status | Action::Stop | Action::ArchiveDisable
            ) && saved.role != self.role)
            || !remote
                .session
                .read()
                .await
                .as_ref()
                .is_some_and(|s| Arc::ptr_eq(s, self.session))
        {
            return Err(UNAVAILABLE);
        }
        Ok(())
    }

    async fn invalidated(&self) {
        loop {
            time::sleep(Duration::from_millis(500)).await;
            if self.check().await.is_err() {
                return;
            }
        }
    }

    async fn transfer(&self, body: Value) -> Result<Receipt, &'static str> {
        if matches!(self.request.action, Action::Stop | Action::ArchiveDisable)
            || !matches!(
                body["action"].as_str(),
                Some(
                    "status"
                        | "proof"
                        | "begin"
                        | "chunk"
                        | "finish"
                        | "abort"
                        | "archive-read"
                        | "archive-begin"
                        | "archive-chunk"
                        | "archive-finish"
                        | "archive-abort"
                )
            )
            || body.get("secret").is_some()
        {
            return Err(FAILED);
        }
        self.check().await?;
        let response = self
            .session
            .send_direct_only("backup.transfer", body, Duration::from_secs(45))
            .await;
        self.check().await?;
        match response {
            Err(DeviceError::Offline | DeviceError::TimedOut) => Ok(Receipt {
                status: 503,
                body: json!({}),
            }),
            Ok(reply)
                if !reply.via_relay
                    && !matches!(reply.status, 401 | 403)
                    && reply.body.is_object() =>
            {
                Ok(Receipt {
                    status: reply.status,
                    body: reply.body,
                })
            }
            _ => Err(FAILED),
        }
    }

    async fn exchange(&self, child: &mut Child) -> Result<(Value, Option<String>), &'static str> {
        let mut input = child.stdin.take().ok_or(FAILED)?;
        let mut output = BufReader::with_capacity(128 * 1024, child.stdout.take().ok_or(FAILED)?);
        let mut first = serde_json::to_value(&self.request).map_err(|_| FAILED)?;
        first["hub_id"] = json!(self.hub_id);
        first["device_id"] = json!(self.device_id);
        write_line(&mut input, &first).await?;

        // Bound each line before allocating it. Reuse the allocation for long
        // recordings and bound inactivity, not the duration of a whole upload.
        let mut line = Vec::new();
        loop {
            line.clear();
            let mut limited = (&mut output).take(LINE_LIMIT as u64 + 1);
            timeout(
                Duration::from_secs(600),
                limited.read_until(b'\n', &mut line),
            )
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)?;
            if line.pop() != Some(b'\n') {
                return Err(FAILED);
            }
            let frame: Frame = serde_json::from_slice(&line).map_err(|_| FAILED)?;
            match frame {
                Frame::Send(body) => {
                    // An exited CLI cannot consume a receipt. Release the
                    // transfer slot even if the peer never answers.
                    let reply = tokio::select! {
                        biased;
                        _ = child.wait() => return Err(FAILED),
                        response = self.transfer(body) => response?,
                    };
                    write_line(&mut input, &reply).await?;
                }
                Frame::Result(report) => {
                    line.fill(0);
                    drop(input);
                    let result = checked_result(report, self.request.action)?;
                    // Do not copy a key until the CLI has exited successfully
                    // and we have excluded a second result or trailing output.
                    return timeout(Duration::from_secs(5), async {
                        if !output.fill_buf().await.map_err(|_| FAILED)?.is_empty()
                            || !child.wait().await.map_err(|_| FAILED)?.success()
                        {
                            return Err(FAILED);
                        }
                        Ok(result)
                    })
                    .await
                    .map_err(|_| FAILED)?;
                }
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Frame {
    Send(Value),
    Result(Value),
}

#[derive(Serialize)]
struct Receipt {
    status: u16,
    body: Value,
}

async fn write_line(input: &mut ChildStdin, value: &impl Serialize) -> Result<(), &'static str> {
    let mut bytes = serde_json::to_vec(value).map_err(|_| FAILED)?;
    if bytes.len() > LINE_LIMIT {
        return Err(FAILED);
    }
    bytes.push(b'\n');
    timeout(Duration::from_secs(15), async {
        input.write_all(&bytes).await?;
        input.flush().await
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(|_| FAILED)
}

fn checked_result(
    mut result: Value,
    action: Action,
) -> Result<(Value, Option<String>), &'static str> {
    let fields = result.as_object_mut().ok_or(FAILED)?;
    let secret = match fields.remove("secret") {
        None => None,
        Some(Value::String(key))
            if action == Action::Prepare && !key.trim().is_empty() && !key.contains('\0') =>
        {
            Some(key)
        }
        _ => return Err(FAILED),
    };
    if !fields.contains_key("enabled")
        || !fields.contains_key("available")
        || !fields.iter().all(|(key, value)| match key.as_str() {
            "enabled" | "available" | "archive_enabled" | "archive_available" => value.is_boolean(),
            "library_backup" if action == Action::Status => value.as_object().is_some_and(|row| {
                matches!(
                    value["target"].as_str(),
                    Some("off" | "drive" | "cloud" | "folder")
                ) && row.iter().all(|(field, item)| match field.as_str() {
                    "target" => true,
                    "last" => item.as_str().is_some_and(|time| time.len() == 24),
                    "records" => item.is_u64(),
                    "problem" => item.as_bool() == Some(true),
                    _ => false,
                })
            }),
            "slot" => value.as_str().is_some_and(valid_slot),
            "archive_session" => value.as_str().is_some_and(valid_session),
            "last" | "file" => value.is_string(),
            "archive_last" => value.as_str().is_some_and(|time| {
                time.len() == 24
                    && time.ends_with('Z')
                    && chrono::DateTime::parse_from_rfc3339(time).is_ok()
            }),
            "recordings" | "pending" | "archive_count" => value.is_u64(),
            "issue" | "archive_issue" => matches!(
                value.as_str(),
                Some("waiting" | "changed" | "empty" | "failed" | "busy")
            ),
            _ => false,
        })
    {
        return Err(FAILED);
    }
    Ok((result, secret))
}

#[cfg(test)]
#[path = "linked_recordings_tests.rs"]
mod tests;
