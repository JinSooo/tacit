//! Tacit Device Protocol v1 client, remote backend binding, relay transport,
//! encrypted projection cache, and remote switch / history import coordinator.

pub mod binding;
pub mod envelope;
pub(crate) mod mail;
pub mod pairing;
pub mod projection;
pub mod session;
pub mod switch;
mod switch_checkpoint;
mod sync_text;
#[cfg(test)]
mod interop_tests;

pub(crate) mod discovery;
pub(crate) mod firewall;

use crate::AppState;
use std::sync::Arc;
use tauri::State;

#[tauri::command]
pub(crate) fn refresh_device_discovery() {
    #[cfg(windows)]
    discovery::refresh();
}

#[tauri::command]
pub(crate) async fn device_firewall(
    state: State<'_, Arc<AppState>>,
) -> Result<firewall::FirewallStatus, String> {
    #[cfg(windows)]
    return firewall::check(&state).await;
    #[cfg(not(windows))]
    {
        let _ = state;
        Ok(firewall::FirewallStatus::Unknown)
    }
}

#[tauri::command]
pub(crate) async fn allow_device_port(
    state: State<'_, Arc<AppState>>,
) -> Result<firewall::FirewallStatus, String> {
    #[cfg(windows)]
    return firewall::allow(&state).await;
    #[cfg(not(windows))]
    {
        let _ = state;
        Err("firewall_unavailable".into())
    }
}

#[tauri::command]
pub(crate) fn offline_hub_port(state: State<'_, Arc<AppState>>) -> serde_json::Value {
    serde_json::json!({
        "port": crate::config::resolve_port(&state.paths.data_dir, std::env::var("RA_PORT").ok().as_deref()),
        "locked": std::env::var_os("RA_PORT").is_some()
    })
}

#[tauri::command]
pub(crate) async fn set_offline_hub_port(
    state: State<'_, Arc<AppState>>,
    port: u16,
) -> Result<(), String> {
    state.hub.set_offline_port(port).await
}

#[tauri::command]
pub(crate) async fn waiting_records(state: State<'_, Arc<AppState>>) -> Result<usize, String> {
    Ok(state.uploader.status().await.waiting)
}
