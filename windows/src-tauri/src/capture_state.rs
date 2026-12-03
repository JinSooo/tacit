//! Local observations of capture controls, sent through the collector's operation journal.

use crate::config::CollectorSettings;
use crate::extension_sources::{installed, installed_ids};
use crate::operation_trace::Scope;
use crate::AppState;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::sync::Notify;

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Control {
    Pause,
    Source,
    Permission,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Target {
    Collector,
    Screen,
    Ocr,
    Audio,
    Wechat,
    AgentSessions,
    Browser,
    Extension,
}

impl Target {
    pub(crate) fn builtin(source: &str) -> Option<Self> {
        match source {
            "screen" => Some(Self::Screen),
            "ocr" => Some(Self::Ocr),
            "audio" => Some(Self::Audio),
            "wechat" => Some(Self::Wechat),
            "agent-sessions" => Some(Self::AgentSessions),
            "browser" => Some(Self::Browser),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StateValue {
    Paused,
    Resumed,
    Enabled,
    Disabled,
    Granted,
    Denied,
    Undetermined,
    NotRequired,
    Unknown,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CaptureAttrs {
    control: Control,
    target: Target,
    pub value: StateValue,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_ref: Option<String>,
}

impl CaptureAttrs {
    pub(crate) fn same_control(&self, other: &Self) -> bool {
        self.control == other.control
            && self.target == other.target
            && self.source_ref == other.source_ref
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Observation<'a> {
    Pause(bool),
    Source(Target, bool),
    Permission(Target, StateValue),
    ExtensionSource(&'a str, bool),
    ExtensionPermission(&'a str),
}

impl Observation<'_> {
    pub(crate) fn attrs(self, salt: &mut Option<[u8; 32]>) -> CaptureAttrs {
        use StateValue::*;
        let source = |enabled| if enabled { Enabled } else { Disabled };
        let (control, target, value, extension) = match self {
            Self::Pause(paused) => (
                Control::Pause,
                Target::Collector,
                if paused { Paused } else { Resumed },
                None,
            ),
            Self::Source(target, enabled) => (Control::Source, target, source(enabled), None),
            Self::Permission(target, value) => (Control::Permission, target, value, None),
            Self::ExtensionSource(id, enabled) => (
                Control::Source,
                Target::Extension,
                source(enabled),
                Some(id),
            ),
            Self::ExtensionPermission(id) => {
                (Control::Permission, Target::Extension, Unknown, Some(id))
            }
        };
        let source_ref = extension.map(|id| {
            // The secret lives in the encrypted journal and is replaced when the binding changes.
            let salt = salt.get_or_insert_with(rand::random);
            let mut hash = Sha256::new();
            hash.update(b"tacit.windows.capture.source-ref.v1\0");
            hash.update(salt);
            hash.update(id.as_bytes());
            let digest = hash.finalize();
            format!(
                "{:032x}",
                u128::from_be_bytes(digest[..16].try_into().unwrap())
            )
        });
        CaptureAttrs {
            control,
            target,
            value,
            source_ref,
        }
    }
}

fn source_switches(settings: &CollectorSettings) -> [(Target, bool); 6] {
    [
        (Target::Screen, settings.screen),
        (Target::Ocr, settings.ocr),
        (Target::Audio, settings.audio),
        (Target::Wechat, settings.wechat),
        (Target::AgentSessions, settings.agent_sessions),
        (Target::Browser, settings.browser),
    ]
}

#[cfg(windows)]
fn microphone_permission() -> StateValue {
    use windows::Security::Authorization::AppCapabilityAccess::{
        AppCapability, AppCapabilityAccessStatus as Access,
    };
    use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};
    use windows_core::HSTRING;

    // The recorder itself also honors this privacy gate.
    if crate::audio::consent::microphone_blocked() {
        return StateValue::Denied;
    }
    if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
        return StateValue::Unknown;
    }
    // CheckAccess only queries consent and can return UserPromptRequired without prompting.
    let access =
        AppCapability::Create(&HSTRING::from("microphone")).and_then(|cap| cap.CheckAccess());
    unsafe { RoUninitialize() };
    match access {
        Ok(Access::Allowed) => StateValue::Granted,
        Ok(Access::DeniedBySystem | Access::DeniedByUser) => StateValue::Denied,
        Ok(Access::UserPromptRequired) => StateValue::Undetermined,
        _ => StateValue::Unknown,
    }
}

#[cfg(not(windows))]
fn microphone_permission() -> StateValue {
    StateValue::Unknown
}

async fn sample(state: &AppState) {
    if state.initial_history_choice.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let dir = &state.paths.data_dir;
    let Some(scope) = Scope::current(dir) else {
        return;
    };
    let journal = &state.uploader.journal;
    let (permission_at, audio_permission) = tokio::task::spawn_blocking(|| {
        let permission = microphone_permission();
        (Utc::now().timestamp_millis(), permission)
    })
    .await
    .unwrap_or_else(|_| (Utc::now().timestamp_millis(), StateValue::Unknown));
    {
        let _serial = state.settings_write_lock.lock().await;
        let settings = state.settings.read().await;
        state.recording_pause.observe(|paused| {
            let at_ms = Utc::now().timestamp_millis();
            let builtins = source_switches(&settings)
                .into_iter()
                .flat_map(|(target, enabled)| {
                    let source = std::iter::once((at_ms, Observation::Source(target, enabled)));
                    // The remaining built-ins have no distinct Windows consent gate.
                    let permission = (target != Target::Audio).then_some((
                        at_ms,
                        Observation::Permission(target, StateValue::NotRequired),
                    ));
                    source.chain(permission)
                });
            journal.observe_capture(
                &scope,
                [
                    (at_ms, Observation::Pause(paused)),
                    (
                        permission_at,
                        Observation::Permission(Target::Audio, audio_permission),
                    ),
                ]
                .into_iter()
                .chain(builtins),
            );
        });
    }
    // A management command reports its own committed change. A slow command should not delay
    // the built-in source and permission observations.
    if let Ok(_management) = state.plugins.extension_management.try_lock() {
        let mut extensions = Vec::new();
        for id in installed_ids(dir).await {
            if let Some(plugin) = installed(dir, &id).await {
                extensions.push((id, plugin.enabled, Utc::now().timestamp_millis()));
            }
        }
        if !extensions.is_empty() {
            journal.observe_capture(
                &scope,
                extensions.iter().flat_map(|(id, enabled, at_ms)| {
                    [
                        (*at_ms, Observation::ExtensionSource(id, *enabled)),
                        (*at_ms, Observation::ExtensionPermission(id)),
                    ]
                }),
            );
        }
    }
}

pub(crate) async fn run_sampler(state: Arc<AppState>, binding_changed: Arc<Notify>) {
    let mut ready = state.uploader.ready_port_rx();
    let mut shutdown = state.shutdown_tx.subscribe();
    let mut timer = tokio::time::interval(Duration::from_secs(15));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        if *shutdown.borrow() {
            return;
        }
        tokio::select! {
            _ = crate::hub_supervisor::wait_for_shutdown(&mut shutdown) => return,
            _ = timer.tick() => {},
            _ = binding_changed.notified() => {},
            change = ready.changed() => if change.is_err() { return; },
        }
        sample(&state).await;
    }
}
