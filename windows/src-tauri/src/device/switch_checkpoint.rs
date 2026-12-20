use std::{fs, io, path::Path};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::binding::{
    read_remote_link, read_switch_secret, remote_dir, save_device_key, save_relay_token, write_remote_link,
    write_switch_secret, BindingPhase, HubBinding, RemoteDeviceLink, AGENT_LINK_FILE, COLLECTOR_LINK_FILE,
    DEVICE_KEY_FILE, RELAY_TOKEN_FILE,
};
use super::envelope::DeviceKeyPair;
use super::pairing::{PairedChannel, PairedTarget};

const CHECKPOINT: &str = "remote-switch.dpapi";
const PREPARED: &str = "remote-pairing.dpapi";
const REQUEST: &str = "remote-pairing-request.dpapi";
const UNFINISHED: &str = "remote-pairing-unfinished";
/// The identity an install replaced, kept until the switch is published (the Mac's retained transaction).
const SET_ASIDE: &str = "replaced-identity";
/// In the set-aside folder: the device that replaced it.
const SET_ASIDE_FOR: &str = "replaced-by";
const IDENTITY_FILES: [&str; 4] = [COLLECTOR_LINK_FILE, DEVICE_KEY_FILE, RELAY_TOKEN_FILE, AGENT_LINK_FILE];

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct PairRequest {
    fingerprint: [u8; 32],
    key: [u8; 32],
    expires_at: DateTime<Utc>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct PreparedPairing {
    pub link: RemoteDeviceLink,
    pub channel: PairedChannel,
    pub key: [u8; 32],
    pub token: Option<String>,
    pub repairing: bool,
    /// The identity of an earlier connection. Its files stay as they are, and cancelling keeps it.
    pub retained: bool,
    /// Set while pairing again: the replaced identity can only be confirmed as long as the invitation is valid.
    pub expires_at: Option<DateTime<Utc>>,
}

impl PreparedPairing {
    pub fn expired(&self) -> bool {
        self.expires_at.is_some_and(|at| at <= Utc::now())
    }

    pub fn new(target: PairedTarget, repairing: bool, expires_at: DateTime<Utc>) -> Self {
        Self {
            link: RemoteDeviceLink {
                hub_id: target.hub_id,
                hub_pk: target.hub_pk,
                device_id: target.device_id,
                hub_name: Some(target.hub_name),
                role: target.role,
                addrs: target.addrs,
                manual_addr: target.manual_addr,
                last_direct_addr: match &target.channel {
                    PairedChannel::Direct { origin } => Some(origin.clone()),
                    PairedChannel::Relay => None,
                },
                relay: target.relay.as_ref().map(|relay| relay.metadata()),
                frozen: false,
            },
            channel: target.channel,
            key: target.device_keys.private_key_bytes(),
            token: target.relay.map(|relay| relay.token),
            repairing,
            retained: false,
            expires_at: repairing.then_some(expires_at),
        }
    }

    pub fn load(dir: &Path) -> Result<Option<Self>, String> {
        read_switch_secret(&dir.join(PREPARED)).map_err(|_| "pairing_recovery_failed".into())
    }

    pub fn save(&self, dir: &Path) -> Result<(), String> {
        write_switch_secret(&dir.join(PREPARED), self).map_err(|_| "save_remote_link_failed".into())
    }

    pub fn clear(dir: &Path) -> Result<(), String> {
        remove(&dir.join(PREPARED))
    }

    /// Installs this identity. One already here is set aside first, so a switch that is never published can put it
    /// back. Repeating this after an interruption keeps what was set aside the first time.
    pub fn install(&self, dir: &Path) -> Result<(), String> {
        self.link.validate().map_err(|_| "save_remote_link_failed")?;
        let hub = &self.link.hub_id;
        self.set_aside(dir).map_err(|_| "save_remote_link_failed")?;
        save_device_key(dir, hub, &DeviceKeyPair::from_raw_bytes(self.key)).map_err(|_| "save_device_key_failed")?;
        save_relay_token(dir, hub, self.token.as_deref()).map_err(|_| "save_relay_token_failed")?;
        write_remote_link(dir, &self.link).map_err(|_| "save_remote_link_failed")?;
        remove(&remote_dir(dir, hub).join(AGENT_LINK_FILE))
    }

    fn set_aside(&self, dir: &Path) -> io::Result<()> {
        let remote = remote_dir(dir, &self.link.hub_id);
        let aside = remote.join(SET_ASIDE);
        match fs::read_to_string(aside.join(SET_ASIDE_FOR)) {
            Ok(owner) if owner == self.link.device_id => return Ok(()),
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            // Left by another pairing that was published or given up.
            _ if aside.exists() => fs::remove_dir_all(&aside)?,
            _ => {}
        }
        // Only another device's identity is kept, not the files this pairing wrote before an interruption.
        if read_remote_link(dir, &self.link.hub_id).map_or(true, |link| link.device_id == self.link.device_id) {
            return Ok(());
        }
        let present: Vec<_> = IDENTITY_FILES.into_iter().filter(|name| remote.join(name).is_file()).collect();
        let staging = remote.join(format!("{SET_ASIDE}.partial"));
        if staging.exists() {
            fs::remove_dir_all(&staging)?;
        }
        fs::create_dir_all(&staging)?;
        for name in present {
            crate::config::atomic_write(&staging.join(name), &fs::read(remote.join(name))?)?;
        }
        crate::config::atomic_write(&staging.join(SET_ASIDE_FOR), self.link.device_id.as_bytes())?;
        fs::rename(&staging, &aside)
    }

    /// Takes this identity back after a switch that was never published, as the Mac restores its retained
    /// transaction: the identity set aside returns, or, when there was none, the files this pairing wrote go. The
    /// pairing itself stays, so it can be confirmed again or cancelled; the queue and other files stay too.
    pub fn uninstall(&self, dir: &Path) -> Result<(), String> {
        let remote = remote_dir(dir, &self.link.hub_id);
        let aside = remote.join(SET_ASIDE);
        let undone = match fs::read_to_string(aside.join(SET_ASIDE_FOR)) {
            Ok(owner) if owner == self.link.device_id => IDENTITY_FILES.into_iter().try_for_each(|name| {
                match fs::read(aside.join(name)) {
                    Ok(saved) => crate::config::atomic_write(&remote.join(name), &saved),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => remove_file(&remote.join(name)),
                    Err(error) => Err(error),
                }
            }).and_then(|()| fs::remove_dir_all(&aside)),
            Ok(_) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if read_remote_link(dir, &self.link.hub_id).is_ok_and(|link| link.device_id == self.link.device_id) {
                    IDENTITY_FILES.into_iter().try_for_each(|name| remove_file(&remote.join(name)))
                } else {
                    Ok(())
                }
            }
            Err(error) => Err(error),
        };
        undone.map_err(|_| "switch_recovery_failed".into())
    }

    /// The replaced identity is no longer needed once the switch is published.
    pub fn discard_set_aside(dir: &Path, hub: &str) -> io::Result<()> {
        let aside = remote_dir(dir, hub).join(SET_ASIDE);
        match fs::remove_dir_all(&aside) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }
}

fn remove_file(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

impl PairRequest {
    /// A reply that got lost is asked for again with the same key, as long as the invitation is valid.
    pub fn key_for(dir: &Path, fingerprint: [u8; 32], expires_at: DateTime<Utc>) -> Result<DeviceKeyPair, String> {
        let path = dir.join(REQUEST);
        let saved: Option<Self> = read_switch_secret(&path).map_err(|_| "pairing_recovery_failed")?;
        if let Some(saved) = saved.filter(|saved| saved.fingerprint == fingerprint) {
            return Ok(DeviceKeyPair::from_raw_bytes(saved.key));
        }
        let key = DeviceKeyPair::generate();
        write_switch_secret(&path, &Self { fingerprint, key: key.private_key_bytes(), expires_at })
            .map_err(|_| "save_device_key_failed")?;
        Ok(key)
    }

    pub fn clear(dir: &Path) -> Result<(), String> {
        remove(&dir.join(REQUEST))
    }

    pub fn clear_expired(dir: &Path) {
        let saved = read_switch_secret::<Self>(&dir.join(REQUEST));
        if !matches!(saved, Ok(Some(saved)) if saved.expires_at > Utc::now()) {
            let _ = Self::clear(dir);
        }
    }
}

/// The remote computer may still list a pairing that was given up here.
pub(super) struct UnfinishedPairing;

impl UnfinishedPairing {
    pub fn exists(dir: &Path) -> bool {
        dir.join(UNFINISHED).is_file()
    }

    pub fn note(dir: &Path) {
        let _ = crate::config::atomic_write(&dir.join(UNFINISHED), b"");
    }

    pub fn dismiss(dir: &Path) -> Result<(), String> {
        remove(&dir.join(UNFINISHED))
    }
}

#[derive(Deserialize, Serialize)]
pub(super) struct SwitchCheckpoint {
    pub previous: HubBinding,
    pub next: HubBinding,
    pub pairing: Option<PreparedPairing>,
    #[serde(default)]
    pub installing: bool,
}

impl SwitchCheckpoint {
    pub fn exists(dir: &Path) -> bool {
        !matches!(fs::symlink_metadata(dir.join(CHECKPOINT)), Err(error) if error.kind() == io::ErrorKind::NotFound)
    }

    pub fn load(dir: &Path) -> Result<Option<Self>, String> {
        let checkpoint: Option<Self> = read_switch_secret(&dir.join(CHECKPOINT))
            .map_err(|_| "switch_checkpoint_invalid")?;
        if let Some(saved) = &checkpoint {
            saved.previous.validate().map_err(|_| "switch_checkpoint_invalid")?;
            saved.next.validate().map_err(|_| "switch_checkpoint_invalid")?;
            let remote = saved.next.active_remote().ok_or("switch_checkpoint_invalid")?;
            if saved.next.phase != BindingPhase::Committed
                || saved.previous.generation.checked_add(1) != Some(saved.next.generation)
                || saved.pairing.as_ref().is_some_and(|pair| pair.link.hub_id != remote.hub_id || pair.link.hub_pk != remote.hub_pk)
            {
                return Err("switch_checkpoint_invalid".into());
            }
        }
        Ok(checkpoint)
    }

    pub fn save(&self, dir: &Path) -> Result<(), String> {
        write_switch_secret(&dir.join(CHECKPOINT), self).map_err(|_| "save_checkpoint_failed".into())
    }

    pub fn clear(dir: &Path) -> Result<(), String> {
        remove(&dir.join(CHECKPOINT))
    }
}

fn remove(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("switch_recovery_failed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::binding::{load_device_key, load_relay_token, read_hub_binding, read_remote_link, remote_dir, write_hub_binding};
    use crate::device::envelope::derive_hub_id;
    use crate::device::switch::RemoteCoordinator;

    fn replacement(previous: HubBinding, hub: &DeviceKeyPair) -> SwitchCheckpoint {
        let hub_id = derive_hub_id(&hub.public_key_bytes());
        let hub_pk = hub.public_key_base64url();
        let next = HubBinding::remote_committed(previous.generation + 1, hub_id.clone(), hub_pk.clone());
        let pairing = PreparedPairing {
            link: RemoteDeviceLink {
                hub_id, hub_pk, device_id: "win-dddd5555".into(), hub_name: Some("Fixture hub".into()), role: "admin".into(),
                addrs: vec![], manual_addr: None, last_direct_addr: None, relay: None, frozen: false,
            },
            channel: PairedChannel::Relay,
            key: DeviceKeyPair::generate().private_key_bytes(), token: Some("fixture-token".into()),
            repairing: previous.active_remote().is_some(), retained: false, expires_at: None,
        };
        SwitchCheckpoint { previous, next, pairing: Some(pairing), installing: false }
    }

    #[test]
    fn incomplete_identity_install_can_be_replayed_at_every_file_boundary() {
        for repairing in [false, true] {
            for blocked in ["device-key.dpapi", "relay-token.dpapi", "collector-link.json", "agent-link.json", "hub-binding.json", ""] {
                let data = tempfile::tempdir().unwrap();
                let dir = data.path();
                let hub = DeviceKeyPair::generate();
                let hub_id = derive_hub_id(&hub.public_key_bytes());
                let previous = if repairing {
                    HubBinding::remote_committed(2, hub_id.clone(), hub.public_key_base64url())
                } else {
                    HubBinding::local(0)
                };
                write_hub_binding(dir, &previous).unwrap();
                let mut saved = replacement(previous.clone(), &hub);
                saved.pairing.as_ref().unwrap().save(dir).unwrap();
                assert_eq!(RemoteCoordinator::is_remote_on_disk(dir), repairing);
                saved.save(dir).unwrap();
                assert!(RemoteCoordinator::is_remote_on_disk(dir));
                saved.installing = true;
                saved.save(dir).unwrap();

                let credentials = remote_dir(dir, &hub_id);
                fs::create_dir_all(&credentials).unwrap();
                if blocked == "hub-binding.json" {
                    saved.pairing.as_ref().unwrap().install(dir).unwrap();
                    fs::remove_file(dir.join(blocked)).unwrap();
                    fs::create_dir(dir.join(blocked)).unwrap();
                    assert!(write_hub_binding(dir, &saved.next).is_err());
                    fs::remove_dir(dir.join(blocked)).unwrap();
                    write_hub_binding(dir, &previous).unwrap();
                } else if !blocked.is_empty() {
                    fs::create_dir(credentials.join(blocked)).unwrap();
                    assert!(saved.pairing.as_ref().unwrap().install(dir).is_err(), "{blocked}");
                    assert_eq!(read_hub_binding(dir).unwrap(), previous);
                    fs::remove_dir(credentials.join(blocked)).unwrap();
                } else {
                    saved.pairing.as_ref().unwrap().install(dir).unwrap();
                    write_hub_binding(dir, &saved.next).unwrap();
                }

                let rebooted = SwitchCheckpoint::load(dir).unwrap().unwrap();
                let pairing = rebooted.pairing.unwrap();
                if read_hub_binding(dir).unwrap() == rebooted.previous {
                    pairing.install(dir).unwrap();
                    write_hub_binding(dir, &rebooted.next).unwrap();
                }
                assert_eq!(read_hub_binding(dir).unwrap(), rebooted.next);
                assert_eq!(load_device_key(dir, &hub_id).unwrap().private_key_bytes(), pairing.key);
                assert_eq!(load_relay_token(dir, &hub_id).unwrap(), pairing.token);
                assert_eq!(read_remote_link(dir, &hub_id).unwrap(), pairing.link);
                SwitchCheckpoint::clear(dir).unwrap();
                assert!(RemoteCoordinator::is_remote_on_disk(dir));
            }
        }
    }

    // Review finding D3-14 (2026-12-18): installing a new pairing overwrote the identity of an earlier connection, and
    // going back after a failed publish did not restore it. The Mac keeps the replaced files until publication.
    #[test]
    fn an_install_that_is_taken_back_restores_the_identity_it_replaced() {
        let data = tempfile::tempdir().unwrap();
        let dir = data.path();
        let hub = DeviceKeyPair::generate();
        let earlier = RemoteDeviceLink {
            hub_id: derive_hub_id(&hub.public_key_bytes()), hub_pk: hub.public_key_base64url(), device_id: "win-aaaa3333".into(),
            hub_name: None, role: "admin".into(), addrs: vec![], manual_addr: None, last_direct_addr: None, relay: None,
            frozen: false,
        };
        let hub_id = earlier.hub_id.clone();
        let remote = remote_dir(dir, &hub_id);
        let earlier_key = DeviceKeyPair::generate().private_key_bytes();
        let write_earlier = || {
            write_remote_link(dir, &earlier).unwrap();
            save_device_key(dir, &hub_id, &DeviceKeyPair::from_raw_bytes(earlier_key)).unwrap();
            fs::write(remote.join(AGENT_LINK_FILE), b"{}").unwrap();
        };
        write_earlier();
        let queued = remote.join("outbox-windows").join("0000000000000001-00000000-1.bin");
        fs::create_dir_all(queued.parent().unwrap()).unwrap();
        fs::write(&queued, b"fixture batch").unwrap();
        let pairing = PreparedPairing {
            link: RemoteDeviceLink { device_id: "win-bbbb2222".into(), ..earlier.clone() }, channel: PairedChannel::Relay,
            key: DeviceKeyPair::generate().private_key_bytes(), token: Some("fixture-token".into()), repairing: false,
            retained: false, expires_at: None,
        };
        pairing.install(dir).unwrap();
        pairing.install(dir).unwrap(); // Replayed after an interruption.
        assert_eq!(read_remote_link(dir, &hub_id).unwrap().device_id, "win-bbbb2222");
        pairing.uninstall(dir).unwrap();
        assert_eq!(read_remote_link(dir, &hub_id).unwrap(), earlier);
        assert_eq!(load_device_key(dir, &hub_id).unwrap().private_key_bytes(), earlier_key);
        assert_eq!(load_relay_token(dir, &hub_id).unwrap(), None);
        assert!(remote.join(AGENT_LINK_FILE).is_file() && !remote.join(SET_ASIDE).exists());

        // With no earlier identity, only the files this pairing wrote go; the queue stays.
        for name in IDENTITY_FILES {
            remove_file(&remote.join(name)).unwrap();
        }
        pairing.install(dir).unwrap();
        pairing.uninstall(dir).unwrap();
        assert!(IDENTITY_FILES.iter().all(|name| !remote.join(name).exists()));
        assert!(queued.is_file());

        // Once the switch is published, the replaced identity goes.
        write_earlier();
        pairing.install(dir).unwrap();
        PreparedPairing::discard_set_aside(dir, &hub_id).unwrap();
        assert!(!remote.join(SET_ASIDE).exists());
        assert_eq!(read_remote_link(dir, &hub_id).unwrap(), pairing.link);
    }

    #[test]
    fn reboot_after_lost_pairing_reply_reuses_the_same_key_for_the_same_invitation() {
        let dir = tempfile::tempdir().unwrap();
        let valid = Utc::now() + chrono::Duration::minutes(5);
        let first = PairRequest::key_for(dir.path(), [1; 32], valid).unwrap();
        PairRequest::clear_expired(dir.path());
        let resumed = PairRequest::key_for(dir.path(), [1; 32], valid).unwrap();
        let other = PairRequest::key_for(dir.path(), [2; 32], Utc::now()).unwrap();
        assert_eq!(first.public_key_bytes(), resumed.public_key_bytes());
        assert_ne!(first.public_key_bytes(), other.public_key_bytes());
        PairRequest::clear_expired(dir.path());
        assert!(!dir.path().join(REQUEST).exists(), "the key of an expired invitation is gone");
    }
}
