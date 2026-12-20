use crate::{device::session::SessionChannel, hub_api, locale::Lang, AppState};
use reqwest::Method;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{sync::Notify, time::Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Target {
    generation: u64,
    local_port: Option<u16>,
    lang: Lang,
}

#[derive(Default)]
struct Progress {
    saved: Option<Target>,
    failed: Option<(Target, Instant)>,
}

impl Progress {
    fn due(&self, target: Target, now: Instant) -> bool {
        self.saved != Some(target) && !self.failed.is_some_and(|(previous, at)|
            target == previous && now.duration_since(at) < Duration::from_secs(60))
    }
}

pub(crate) static CHANGED: Notify = Notify::const_new();

pub(crate) async fn run(state: Arc<AppState>, app: tauri::AppHandle) {
    let mut shutdown = state.shutdown_tx.subscribe();
    let mut ready = state.hub.ready_port_rx();
    let mut progress = Progress::default();
    let mut lang = state.current_lang();
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = crate::hub_supervisor::wait_for_shutdown(&mut shutdown) => return,
            _ = CHANGED.notified() => {},
            _ = tick.tick() => {},
            changed = ready.changed() => if changed.is_err() { return; },
        }
        let current = state.current_lang();
        if lang != current {
            lang = current;
            crate::emit_status_changed(&app);
        }
        let local_port = *ready.borrow_and_update();
        let Some((generation, remote)) = state.remote.live_read_binding().await else { continue };
        let local_port = if remote {
            let Some(session) = state.remote.session().await else { continue };
            // This write is allowed only on the current admin's live, direct connection.
            if session.role().await != "admin" || session.is_frozen().await
                || !matches!(session.channel().await, SessionChannel::Direct { .. }) {
                continue;
            }
            None
        } else {
            let Some(port) = local_port else {
                progress.saved = None;
                continue;
            };
            Some(port)
        };
        let target = Target { generation, local_port, lang };
        if !progress.due(target, Instant::now()) { continue; }
        let request = hub_api::request(&state, Method::PUT, "/v1/settings/general",
            Some([("backend_generation".into(), generation.to_string())].into()), Some(json!({ "language": target.lang.code() })));
        let reply = tokio::select! {
            _ = crate::hub_supervisor::wait_for_shutdown(&mut shutdown) => return,
            reply = request => reply,
        };
        if reply.is_ok_and(|response| (200..300).contains(&response.status)) {
            progress.saved = Some(target);
            progress.failed = None;
        } else {
            progress.failed = Some((target, Instant::now()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_sync_resaves_for_a_new_backend_or_language_and_backs_off_failures() {
        let local = Target { generation: 0, local_port: Some(12345), lang: Lang::Zh };
        let remote = Target { generation: 1, local_port: None, ..local };
        let english = Target { lang: Lang::En, ..remote };
        let now = Instant::now();
        let mut progress = Progress { saved: Some(local), failed: Some((remote, now)) };
        assert!(!progress.due(local, now));
        assert!(!progress.due(remote, now));
        assert!(progress.due(english, now));
        assert!(progress.due(remote, now + Duration::from_secs(60)));
        progress.saved = Some(remote);
        assert!(!progress.due(remote, now + Duration::from_secs(60)));
        assert!(progress.due(local, now));
    }
}
