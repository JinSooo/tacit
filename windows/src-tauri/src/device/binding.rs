//! Persistent hub binding (`hub-binding.json`), remote device links (`remote-<hub_id>/collector-link.json`),
//! remote agent links (`remote-<hub_id>/agent-link.json`), and DPAPI-protected per-remote secrets.
//!
//! File format of `hub-binding.json` matches `hub/src/hub-binding.ts` and Mac `HubBinding.swift`
//! so `hub/src/agent-cli` (MCP for Claude Code / Codex / other tools) reads the exact same binding.

use crate::config::atomic_write;
use crate::device::envelope::{
    decode_base64url_exact, derive_hub_id, is_valid_device_id, DeviceKeyPair,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;

pub const BINDING_FILE: &str = "hub-binding.json";
pub const COLLECTOR_LINK_FILE: &str = "collector-link.json";
pub const AGENT_LINK_FILE: &str = "agent-link.json";
const DEVICE_KEY_FILE: &str = "device-key.dpapi";
const RELAY_TOKEN_FILE: &str = "relay-token.dpapi";
const MAX_BINDING_BYTES: u64 = 64 * 1024;

#[derive(Debug, Error)]
pub enum BindingError {
    #[error("binding file is invalid or unsafe")]
    InvalidBinding,
    #[error("remote link is missing or invalid")]
    InvalidLink,
    #[error("secret storage failed: {0}")]
    Secret(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BindingTarget {
    Local,
    Remote,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BindingPhase {
    Local,
    Preparing,
    Committed,
    SwitchingBack,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RemoteRef {
    pub hub_id: String,
    pub hub_pk: String,
    pub dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HubBinding {
    pub version: u32,
    pub generation: u64,
    pub target: BindingTarget,
    pub phase: BindingPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<RemoteRef>,
}

impl HubBinding {
    pub fn local(generation: u64) -> Self {
        Self {
            version: 1,
            generation,
            target: BindingTarget::Local,
            phase: BindingPhase::Local,
            remote: None,
        }
    }

    pub fn remote_committed(generation: u64, hub_id: String, hub_pk: String) -> Self {
        let dir = format!("remote-{hub_id}");
        Self {
            version: 1,
            generation,
            target: BindingTarget::Remote,
            phase: BindingPhase::Committed,
            remote: Some(RemoteRef {
                hub_id,
                hub_pk,
                dir,
            }),
        }
    }

    pub fn remote_switching_back(generation: u64, hub_id: String, hub_pk: String) -> Self {
        let dir = format!("remote-{hub_id}");
        Self {
            version: 1,
            generation,
            target: BindingTarget::Remote,
            phase: BindingPhase::SwitchingBack,
            remote: Some(RemoteRef {
                hub_id,
                hub_pk,
                dir,
            }),
        }
    }

    /// True when the active backend is remote (`committed` or `switching_back`).
    /// `preparing` stays on local until the atomic commit point.
    pub fn active_remote(&self) -> Option<&RemoteRef> {
        match (&self.target, &self.phase) {
            (BindingTarget::Remote, BindingPhase::Committed | BindingPhase::SwitchingBack) => {
                self.remote.as_ref()
            }
            _ => None,
        }
    }

    pub fn validate(&self) -> Result<(), BindingError> {
        if self.version != 1 {
            return Err(BindingError::InvalidBinding);
        }
        match (&self.target, &self.phase) {
            (BindingTarget::Local, BindingPhase::Local) => {
                if self.remote.is_some() {
                    return Err(BindingError::InvalidBinding);
                }
                Ok(())
            }
            (
                BindingTarget::Remote,
                BindingPhase::Preparing | BindingPhase::Committed | BindingPhase::SwitchingBack,
            ) => {
                if self.phase != BindingPhase::Preparing && self.generation == 0 {
                    return Err(BindingError::InvalidBinding);
                }
                let remote = self.remote.as_ref().ok_or(BindingError::InvalidBinding)?;
                validate_remote_ref(remote)
            }
            _ => Err(BindingError::InvalidBinding),
        }
    }
}

pub fn validate_remote_ref(remote: &RemoteRef) -> Result<(), BindingError> {
    let pk = decode_base64url_exact::<32>(&remote.hub_pk).map_err(|_| BindingError::InvalidBinding)?;
    let expected_id = derive_hub_id(&pk);
    if remote.hub_id != expected_id || remote.dir != format!("remote-{expected_id}") {
        return Err(BindingError::InvalidBinding);
    }
    Ok(())
}

/// Fail-closed read of `<data_dir>/hub-binding.json`.
/// Missing file means local mode (generation 0). Any malformed or symlinked file returns an error
/// rather than silently reverting to local.
pub fn read_hub_binding(data_dir: &Path) -> Result<HubBinding, BindingError> {
    let path = data_dir.join(BINDING_FILE);
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(HubBinding::local(0)),
        Err(_) => return Err(BindingError::InvalidBinding),
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_BINDING_BYTES {
        return Err(BindingError::InvalidBinding);
    }
    let text = fs::read_to_string(&path).map_err(|_| BindingError::InvalidBinding)?;
    let binding: HubBinding =
        serde_json::from_str(&text).map_err(|_| BindingError::InvalidBinding)?;
    binding.validate()?;
    Ok(binding)
}

pub fn write_hub_binding(data_dir: &Path, binding: &HubBinding) -> Result<(), BindingError> {
    binding.validate()?;
    let bytes = serde_json::to_vec_pretty(binding).map_err(|_| BindingError::InvalidBinding)?;
    atomic_write(&data_dir.join(BINDING_FILE), &bytes)?;
    Ok(())
}

/// Relay mailbox metadata stored in `collector-link.json` (WITHOUT the bearer token).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelayMetadata {
    pub url: String,
    pub space: String,
    pub up: String,
    pub down: String,
}

/// Full relay credentials including bearer token (kept only in memory or DPAPI storage).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelayCredentials {
    pub url: String,
    pub space: String,
    pub up: String,
    pub down: String,
    pub token: String,
}

impl RelayCredentials {
    pub fn metadata(&self) -> RelayMetadata {
        RelayMetadata {
            url: self.url.clone(),
            space: self.space.clone(),
            up: self.up.clone(),
            down: self.down.clone(),
        }
    }
}

/// Public connection metadata for a paired remote backend (`<data_dir>/remote-<hub_id>/collector-link.json`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RemoteDeviceLink {
    pub hub_id: String,
    pub hub_pk: String,
    pub device_id: String,
    #[serde(default)]
    pub hub_name: Option<String>,
    #[serde(default = "default_role")]
    pub role: String,
    #[serde(default)]
    pub addrs: Vec<String>,
    #[serde(default)]
    pub manual_addr: Option<String>,
    #[serde(default)]
    pub last_direct_addr: Option<String>,
    #[serde(default)]
    pub relay: Option<RelayMetadata>,
    #[serde(default)]
    pub frozen: bool,
}

fn default_role() -> String {
    "admin".to_string()
}

impl RemoteDeviceLink {
    pub fn validate(&self) -> Result<[u8; 32], BindingError> {
        let pk = decode_base64url_exact::<32>(&self.hub_pk).map_err(|_| BindingError::InvalidLink)?;
        if derive_hub_id(&pk) != self.hub_id || !is_valid_device_id(&self.device_id) {
            return Err(BindingError::InvalidLink);
        }
        Ok(pk)
    }

    pub fn candidate_direct_addrs(&self) -> Vec<String> {
        let mut out = Vec::new();
        for addr in self
            .last_direct_addr
            .iter()
            .chain(self.manual_addr.iter())
            .chain(self.addrs.iter())
        {
            if !addr.is_empty() && !out.contains(addr) {
                out.push(addr.clone());
            }
        }
        out
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentLink {
    pub hub_id: String,
    pub hub_pk: String,
    pub device_id: String,
    pub address: String,
}

pub fn remote_dir(data_dir: &Path, hub_id: &str) -> PathBuf {
    data_dir.join(format!("remote-{hub_id}"))
}

pub fn read_remote_link(data_dir: &Path, hub_id: &str) -> Result<RemoteDeviceLink, BindingError> {
    let path = remote_dir(data_dir, hub_id).join(COLLECTOR_LINK_FILE);
    let text = fs::read_to_string(&path).map_err(|_| BindingError::InvalidLink)?;
    let link: RemoteDeviceLink =
        serde_json::from_str(&text).map_err(|_| BindingError::InvalidLink)?;
    if link.hub_id != hub_id {
        return Err(BindingError::InvalidLink);
    }
    link.validate()?;
    Ok(link)
}

pub fn write_remote_link(data_dir: &Path, link: &RemoteDeviceLink) -> Result<(), BindingError> {
    link.validate()?;
    let dir = remote_dir(data_dir, &link.hub_id);
    fs::create_dir_all(&dir)?;
    let bytes = serde_json::to_vec_pretty(link).map_err(|_| BindingError::InvalidLink)?;
    atomic_write(&dir.join(COLLECTOR_LINK_FILE), &bytes)?;
    Ok(())
}

pub fn write_agent_link(data_dir: &Path, link: &AgentLink) -> Result<(), BindingError> {
    let dir = remote_dir(data_dir, &link.hub_id);
    fs::create_dir_all(&dir)?;
    let bytes = serde_json::to_vec(link).map_err(|_| BindingError::InvalidLink)?;
    let mut with_nl = bytes;
    with_nl.push(b'\n');
    atomic_write(&dir.join(AGENT_LINK_FILE), &with_nl)?;
    Ok(())
}

pub fn list_retained_remotes(data_dir: &Path, exclude_hub_id: Option<&str>) -> Vec<RemoteDeviceLink> {
    let Ok(entries) = fs::read_dir(data_dir) else {
        return Vec::new();
    };
    let mut links = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(hub_id) = name.strip_prefix("remote-") else {
            continue;
        };
        if exclude_hub_id == Some(hub_id) {
            continue;
        }
        if let Ok(link) = read_remote_link(data_dir, hub_id) {
            links.push(link);
        }
    }
    links.sort_by(|a, b| a.hub_id.cmp(&b.hub_id));
    links
}

// --- Per-remote DPAPI secret storage (device private key & relay bearer token) ---

const DEVICE_KEY_ENTROPY: &[u8] = b"tacit-windows-device-key-v1";
const RELAY_TOKEN_ENTROPY: &[u8] = b"tacit-windows-relay-token-v1";

#[cfg(windows)]
fn dpapi_protect(plain: &[u8], entropy_bytes: &[u8]) -> Result<Vec<u8>, BindingError> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: entropy_bytes.len() as u32,
        pbData: entropy_bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(
            &input,
            None,
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    }
    .map_err(|e| BindingError::Secret(format!("CryptProtectData: {e}")))?;
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        let _ = LocalFree(HLOCAL(output.pbData as *mut _));
    }
    Ok(bytes)
}

#[cfg(windows)]
fn dpapi_unprotect(cipher: &[u8], entropy_bytes: &[u8]) -> Result<Vec<u8>, BindingError> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: cipher.len() as u32,
        pbData: cipher.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: entropy_bytes.len() as u32,
        pbData: entropy_bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(
            &input,
            None,
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    }
    .map_err(|e| BindingError::Secret(format!("CryptUnprotectData: {e}")))?;
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        let _ = LocalFree(HLOCAL(output.pbData as *mut _));
    }
    Ok(bytes)
}

#[cfg(not(windows))]
fn dpapi_protect(plain: &[u8], entropy_bytes: &[u8]) -> Result<Vec<u8>, BindingError> {
    let mut out = Vec::with_capacity(entropy_bytes.len() + 1 + plain.len());
    out.extend_from_slice(entropy_bytes);
    out.push(0);
    out.extend_from_slice(plain);
    Ok(out)
}

#[cfg(not(windows))]
fn dpapi_unprotect(cipher: &[u8], entropy_bytes: &[u8]) -> Result<Vec<u8>, BindingError> {
    let prefix_len = entropy_bytes.len() + 1;
    if cipher.len() < prefix_len
        || &cipher[..entropy_bytes.len()] != entropy_bytes
        || cipher[entropy_bytes.len()] != 0
    {
        return Err(BindingError::Secret("unprotect_mismatch".into()));
    }
    Ok(cipher[prefix_len..].to_vec())
}

pub fn save_device_key(
    data_dir: &Path,
    hub_id: &str,
    keys: &DeviceKeyPair,
) -> Result<(), BindingError> {
    let dir = remote_dir(data_dir, hub_id);
    fs::create_dir_all(&dir)?;
    let sealed = dpapi_protect(&keys.private_key_bytes(), DEVICE_KEY_ENTROPY)?;
    atomic_write(&dir.join(DEVICE_KEY_FILE), &sealed)?;
    Ok(())
}

pub fn load_device_key(data_dir: &Path, hub_id: &str) -> Result<DeviceKeyPair, BindingError> {
    let path = remote_dir(data_dir, hub_id).join(DEVICE_KEY_FILE);
    let sealed = fs::read(&path).map_err(|_| BindingError::Secret("device_key_missing".into()))?;
    let raw = dpapi_unprotect(&sealed, DEVICE_KEY_ENTROPY)?;
    let arr: [u8; 32] = raw
        .try_into()
        .map_err(|_| BindingError::Secret("device_key_corrupt".into()))?;
    Ok(DeviceKeyPair::from_raw_bytes(arr))
}

pub fn save_relay_token(
    data_dir: &Path,
    hub_id: &str,
    token: Option<&str>,
) -> Result<(), BindingError> {
    let dir = remote_dir(data_dir, hub_id);
    let path = dir.join(RELAY_TOKEN_FILE);
    match token {
        Some(t) if !t.is_empty() => {
            fs::create_dir_all(&dir)?;
            let sealed = dpapi_protect(t.as_bytes(), RELAY_TOKEN_ENTROPY)?;
            atomic_write(&path, &sealed)?;
        }
        _ => {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}

pub fn load_relay_token(data_dir: &Path, hub_id: &str) -> Result<Option<String>, BindingError> {
    let path = remote_dir(data_dir, hub_id).join(RELAY_TOKEN_FILE);
    let sealed = match fs::read(&path) {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(BindingError::Io(err)),
    };
    let raw = dpapi_unprotect(&sealed, RELAY_TOKEN_ENTROPY)?;
    let token = String::from_utf8(raw).map_err(|_| BindingError::Secret("relay_token_utf8".into()))?;
    Ok(if token.is_empty() { None } else { Some(token) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn binding_roundtrip_and_fail_closed_validation() {
        let dir = tempdir().unwrap();
        assert_eq!(read_hub_binding(dir.path()).unwrap(), HubBinding::local(0));

        let hub = DeviceKeyPair::generate();
        let committed =
            HubBinding::remote_committed(1, hub.hub_id(), hub.public_key_base64url());
        write_hub_binding(dir.path(), &committed).unwrap();
        let loaded = read_hub_binding(dir.path()).unwrap();
        assert_eq!(loaded, committed);
        assert_eq!(loaded.active_remote().unwrap().hub_id, hub.hub_id());

        // Corrupt binding fails closed rather than reverting to local.
        fs::write(dir.path().join(BINDING_FILE), b"not-json").unwrap();
        assert!(read_hub_binding(dir.path()).is_err());

        // Mismatched hub_id / hub_pk fails closed.
        let bad = serde_json::json!({
            "version": 1, "generation": 1, "target": "remote", "phase": "committed",
            "remote": { "hub_id": "wrong", "hub_pk": hub.public_key_base64url(), "dir": "remote-wrong" }
        });
        fs::write(dir.path().join(BINDING_FILE), bad.to_string()).unwrap();
        assert!(read_hub_binding(dir.path()).is_err());
    }

    #[test]
    fn remote_link_and_dpapi_secrets_roundtrip() {
        let dir = tempdir().unwrap();
        let hub = DeviceKeyPair::generate();
        let dev = DeviceKeyPair::generate();
        let link = RemoteDeviceLink {
            hub_id: hub.hub_id(),
            hub_pk: hub.public_key_base64url(),
            device_id: "win-abcdefgh".into(),
            hub_name: Some("Studio Mac".into()),
            role: "admin".into(),
            addrs: vec!["http://192.168.1.5:47824".into()],
            manual_addr: None,
            last_direct_addr: Some("http://192.168.1.5:47824".into()),
            relay: None,
            frozen: false,
        };
        write_remote_link(dir.path(), &link).unwrap();
        save_device_key(dir.path(), &hub.hub_id(), &dev).unwrap();
        save_relay_token(dir.path(), &hub.hub_id(), Some("secret-token-123")).unwrap();

        assert_eq!(read_remote_link(dir.path(), &hub.hub_id()).unwrap(), link);
        assert_eq!(
            load_device_key(dir.path(), &hub.hub_id())
                .unwrap()
                .private_key_bytes(),
            dev.private_key_bytes()
        );
        assert_eq!(
            load_relay_token(dir.path(), &hub.hub_id()).unwrap().as_deref(),
            Some("secret-token-123")
        );
        assert_eq!(list_retained_remotes(dir.path(), None).len(), 1);
        assert_eq!(list_retained_remotes(dir.path(), Some(&hub.hub_id())).len(), 0);
    }
}
