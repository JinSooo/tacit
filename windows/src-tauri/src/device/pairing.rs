//! Invitation parsing (`tacit://pair?d=...`), direct `/v1/device/hello` probing,
//! and HPKE pairing over direct HTTP or temporary relay mailbox (`docs/contracts.md` 6.4, 6.8.7, 6.12.1).

use crate::device::binding::RelayCredentials;
use crate::device::envelope::{
    decode_base64url, decode_base64url_exact, derive_hub_id, is_valid_device_id,
    is_valid_public_key, open_response, random_nonce_base64url, seal_request, DeviceKeyPair,
    RequestPlaintext, ResponseEnvelope,
};
use chrono::{DateTime, Utc};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use thiserror::Error;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum PairingError {
    #[error("invalid_invite")]
    InvalidInvite,
    #[error("invite_expired")]
    InviteExpired,
    #[error("requires_admin_invite")]
    RequiresAdminInvite,
    #[error("hub_mismatch")]
    HubMismatch,
    #[error("invalid_manual_address")]
    InvalidManualAddress,
    #[error("unreachable")]
    Unreachable,
    #[error("invite_rejected")]
    InviteRejected,
    #[error("invalid_receipt")]
    InvalidReceipt,
    #[error("relay_timeout")]
    RelayTimeout,
    #[error("transport_failed")]
    TransportFailed,
}

impl PairingError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidInvite => "invalid_invite",
            Self::InviteExpired => "invite_expired",
            Self::RequiresAdminInvite => "requires_admin_invite",
            Self::HubMismatch => "hub_mismatch",
            Self::InvalidManualAddress => "invalid_manual_address",
            Self::Unreachable => "unreachable",
            Self::InviteRejected => "invite_rejected",
            Self::InvalidReceipt => "invalid_receipt",
            Self::RelayTimeout => "relay_timeout",
            Self::TransportFailed => "transport_failed",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ParsedInvitation {
    pub hub_id: String,
    pub hub_name: String,
    pub hub_pk: String,
    #[serde(skip)]
    pub hub_pk_bytes: [u8; 32],
    #[serde(skip_serializing)]
    pub code: String,
    pub addrs: Vec<String>,
    pub expires_at: String,
    pub role: String,
    pub has_relay: bool,
    #[serde(skip_serializing)]
    pub relay: Option<RelayCredentials>,
}

#[derive(Deserialize)]
struct RawInvitation {
    v: u32,
    hub_id: String,
    name: String,
    pk: String,
    code: String,
    addrs: Vec<String>,
    expires_at: String,
    #[serde(default = "default_collect")]
    role: String,
    #[serde(default)]
    relay: Option<RelayCredentials>,
}

fn default_collect() -> String {
    "collect".to_string()
}

/// Normalize an invitation or user-entered address to an `http(s)://host[:port]` origin.
/// Rejects credentials, paths, query strings, and fragments (`docs/contracts.md` 6.12.1).
pub fn normalize_origin(raw: &str, allow_bare_host_port: bool) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else if allow_bare_host_port && !trimmed.contains("://") {
        format!("http://{trimmed}")
    } else {
        return None;
    };
    let url = Url::parse(&candidate).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || (url.path() != "/" && !url.path().is_empty())
        || url.host_str().is_none()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

pub fn parse_invitation(uri: &str) -> Result<ParsedInvitation, PairingError> {
    let trimmed = uri.trim();
    let url = Url::parse(trimmed).map_err(|_| PairingError::InvalidInvite)?;
    if url.scheme() != "tacit"
        || url.host_str() != Some("pair")
        || (!url.path().is_empty() && url.path() != "/")
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(PairingError::InvalidInvite);
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    if pairs.len() != 1 || pairs[0].0 != "d" {
        return Err(PairingError::InvalidInvite);
    }
    let payload_bytes = decode_base64url(&pairs[0].1).map_err(|_| PairingError::InvalidInvite)?;
    let raw: RawInvitation =
        serde_json::from_slice(&payload_bytes).map_err(|_| PairingError::InvalidInvite)?;
    if raw.v != 1 || raw.name.trim().is_empty() {
        return Err(PairingError::InvalidInvite);
    }
    let pk_bytes =
        decode_base64url_exact::<32>(&raw.pk).map_err(|_| PairingError::InvalidInvite)?;
    if !is_valid_public_key(&pk_bytes) || derive_hub_id(&pk_bytes) != raw.hub_id {
        return Err(PairingError::InvalidInvite);
    }
    decode_base64url_exact::<16>(&raw.code).map_err(|_| PairingError::InvalidInvite)?;
    let expires =
        DateTime::parse_from_rfc3339(&raw.expires_at).map_err(|_| PairingError::InvalidInvite)?;
    if expires.with_timezone(&Utc) <= Utc::now() {
        return Err(PairingError::InviteExpired);
    }
    if !matches!(raw.role.as_str(), "collect" | "view" | "admin") {
        return Err(PairingError::InvalidInvite);
    }
    let mut addrs = Vec::new();
    for addr in &raw.addrs {
        if let Some(origin) = normalize_origin(addr, true) {
            if !addrs.contains(&origin) {
                addrs.push(origin);
            }
        }
    }
    let relay = match raw.relay {
        Some(mut r) => {
            let Some(relay_origin) = normalize_origin(&r.url, false) else {
                return Err(PairingError::InvalidInvite);
            };
            if r.space.is_empty() || r.up.is_empty() || r.down.is_empty() || r.token.is_empty() {
                return Err(PairingError::InvalidInvite);
            }
            r.url = relay_origin;
            Some(r)
        }
        None => None,
    };
    Ok(ParsedInvitation {
        hub_id: raw.hub_id,
        hub_name: raw.name.trim().to_string(),
        hub_pk: raw.pk,
        hub_pk_bytes: pk_bytes,
        code: raw.code,
        addrs,
        expires_at: raw.expires_at,
        role: raw.role,
        has_relay: relay.is_some(),
        relay,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PairedChannel {
    Direct { origin: String },
    Relay,
}

#[derive(Debug, Clone)]
pub struct PairedTarget {
    pub hub_id: String,
    pub hub_pk: String,
    pub hub_name: String,
    pub device_id: String,
    pub role: String,
    pub channel: PairedChannel,
    pub addrs: Vec<String>,
    pub manual_addr: Option<String>,
    pub relay: Option<RelayCredentials>,
    pub device_keys: DeviceKeyPair,
}

pub fn build_http_client(timeout: Duration) -> Result<Client, PairingError> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(4))
        .timeout(timeout)
        .build()
        .map_err(|_| PairingError::TransportFailed)
}

pub fn build_direct_client(origin: &str, timeout: Duration) -> Result<Client, PairingError> {
    let mut builder = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(4))
        .timeout(timeout);
    if is_local_or_private_origin(origin) {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|_| PairingError::TransportFailed)
}

pub fn is_local_or_private_origin(origin: &str) -> bool {
    let Ok(url) = Url::parse(origin) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") || host.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64) // CGNAT / Tailscale 100.64/10
            }
            std::net::IpAddr::V6(v6) => v6.is_loopback(),
        };
    }
    false
}

/// Probe `GET <origin>/v1/device/hello` and verify `{ v: 1, hub_id == expected_hub_id }`.
pub async fn probe_hello(origin: &str, expected_hub_id: &str) -> bool {
    let Ok(client) = build_direct_client(origin, Duration::from_secs(4)) else {
        return false;
    };
    let Ok(resp) = client
        .get(format!("{origin}/v1/device/hello"))
        .send()
        .await
    else {
        return false;
    };
    if resp.status().as_u16() != 200 {
        return false;
    }
    let Ok(body) = resp.json::<Value>().await else {
        return false;
    };
    body.get("v").and_then(Value::as_u64) == Some(1)
        && body.get("hub_id").and_then(Value::as_str) == Some(expected_hub_id)
}

pub fn computer_name() -> String {
    for var in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(v) = std::env::var(var) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return trimmed.chars().take(100).collect();
            }
        }
    }
    "Windows PC".to_string()
}

/// Execute pairing against a remote Hub (`admin` invite required for whole-machine switch).
/// Tries direct candidates first, then falls back to
/// temporary `invitation.relay` mailbox when no direct address is reachable.
pub async fn pair_with_invitation(
    invitation: &ParsedInvitation,
    manual_addr: Option<&str>,
    expected_hub_id: Option<&str>,
    device_name: &str,
) -> Result<PairedTarget, PairingError> {
    pair_with_key(invitation, manual_addr, None, expected_hub_id, device_name, DeviceKeyPair::generate(), || {}).await
}

pub(super) async fn pair_with_key(
    invitation: &ParsedInvitation,
    manual_addr: Option<&str>,
    last_origin: Option<&str>,
    expected_hub_id: Option<&str>,
    device_name: &str,
    device_keys: DeviceKeyPair,
    mailbox_delivered: impl FnOnce(),
) -> Result<PairedTarget, PairingError> {
    if invitation.role != "admin" {
        return Err(PairingError::RequiresAdminInvite);
    }
    if let Some(expected) = expected_hub_id {
        if invitation.hub_id != expected {
            return Err(PairingError::HubMismatch);
        }
    }
    let normalized_manual = match manual_addr.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(normalize_origin(raw, false).ok_or(PairingError::InvalidManualAddress)?),
        None => None,
    };

    let nonce = random_nonce_base64url();
    let plaintext = RequestPlaintext {
        op: "pair".into(),
        ts: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        nonce: nonce.clone(),
        body: json!({
            "code": invitation.code,
            "device_pk": device_keys.public_key_base64url(),
            "name": device_name,
            "platform": "windows",
        }),
    };
    let envelope = seal_request(&invitation.hub_pk_bytes, None, None, &plaintext)
        .map_err(|_| PairingError::TransportFailed)?;

    let mut candidates = Vec::new();
    let discovered = super::discovery::browse(&invitation.hub_id).await;
    let addresses = last_origin.into_iter().chain(invitation.addrs.iter().map(String::as_str))
        .chain(discovered.iter().map(String::as_str)).chain(normalized_manual.as_deref());
    for address in addresses {
        if !candidates.contains(&address) {
            candidates.push(address);
        }
    }

    // 1. Direct candidates first.
    for origin in candidates {
        if !probe_hello(origin, &invitation.hub_id).await {
            continue;
        }
        let Ok(client) = build_direct_client(origin, Duration::from_secs(15)) else {
            continue;
        };
        let Ok(resp) = client
            .post(format!("{origin}/v1/device"))
            .json(&envelope)
            .send()
            .await
        else {
            continue;
        };
        if resp.status().as_u16() != 200 {
            continue;
        }
        let Ok(resp_env) = resp.json::<ResponseEnvelope>().await else {
            continue;
        };
        let opened = open_response(&resp_env, &device_keys, &invitation.hub_pk_bytes, &nonce)
            .map_err(|_| PairingError::InvalidReceipt)?;
        return parse_pair_receipt(
            opened.status,
            &opened.body,
            invitation,
            PairedChannel::Direct {
                origin: origin.to_owned(),
            },
            normalized_manual,
            device_keys,
        );
    }

    // 2. Temporary relay mailbox fallback.
    let Some(ref relay) = invitation.relay else {
        return Err(PairingError::Unreachable);
    };
    let client = build_http_client(Duration::from_secs(15))?;
    let put_url = format!(
        "{}/v1/spaces/{}/boxes/{}/messages/{}",
        relay.url, relay.space, relay.up, nonce
    );
    let put_resp = client
        .put(&put_url)
        .bearer_auth(&relay.token)
        .json(&envelope)
        .send()
        .await
        .map_err(|_| PairingError::Unreachable)?;
    if !matches!(put_resp.status().as_u16(), 200 | 201) {
        return Err(PairingError::Unreachable);
    }

    mailbox_delivered();
    // Poll pair-down for the encrypted reply matching `nonce`.
    let down_url = format!(
        "{}/v1/spaces/{}/boxes/{}/messages/{}",
        relay.url, relay.space, relay.down, nonce
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
    loop {
        if tokio::time::Instant::now() >= deadline {
            return Err(PairingError::RelayTimeout);
        }
        if let Ok(resp) = client
            .get(&down_url)
            .bearer_auth(&relay.token)
            .send()
            .await
        {
            if resp.status().as_u16() == 200 {
                let resp_env = resp
                    .json::<ResponseEnvelope>()
                    .await
                    .map_err(|_| PairingError::InvalidReceipt)?;
                let opened =
                    open_response(&resp_env, &device_keys, &invitation.hub_pk_bytes, &nonce)
                        .map_err(|_| PairingError::InvalidReceipt)?;
                let _ = client.delete(&down_url).bearer_auth(&relay.token).send().await;
                return parse_pair_receipt(
                    opened.status,
                    &opened.body,
                    invitation,
                    PairedChannel::Relay,
                    normalized_manual,
                    device_keys,
                );
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

fn parse_pair_receipt(
    status: u16,
    body: &Value,
    invitation: &ParsedInvitation,
    channel: PairedChannel,
    manual_addr: Option<String>,
    device_keys: DeviceKeyPair,
) -> Result<PairedTarget, PairingError> {
    if status == 403 {
        return Err(PairingError::InviteRejected);
    }
    if status != 200 {
        return Err(PairingError::InvalidReceipt);
    }
    let hub_id = body
        .get("hub_id")
        .and_then(Value::as_str)
        .ok_or(PairingError::InvalidReceipt)?;
    let device_id = body
        .get("device_id")
        .and_then(Value::as_str)
        .ok_or(PairingError::InvalidReceipt)?;
    let role = body
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or(&invitation.role);
    if hub_id != invitation.hub_id
        || !device_id.starts_with("win-")
        || !is_valid_device_id(device_id)
        || role != "admin"
    {
        return Err(PairingError::InvalidReceipt);
    }
    let hub_name = body
        .get("hub_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&invitation.hub_name)
        .to_string();
    let relay = body
        .get("relay")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<RelayCredentials>(v.clone()).ok())
        .and_then(|mut r| {
            r.url = normalize_origin(&r.url, false)?;
            (!r.space.is_empty() && !r.up.is_empty() && !r.down.is_empty() && !r.token.is_empty())
                .then_some(r)
        });
    Ok(PairedTarget {
        hub_id: hub_id.to_string(),
        hub_pk: invitation.hub_pk.clone(),
        hub_name,
        device_id: device_id.to_string(),
        role: role.to_string(),
        channel,
        addrs: invitation.addrs.clone(),
        manual_addr,
        relay,
        device_keys,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::envelope::encode_base64url;

    fn make_invite(role: &str, expires_offset_secs: i64) -> (DeviceKeyPair, String) {
        let hub = DeviceKeyPair::generate();
        let expires = (Utc::now() + chrono::Duration::seconds(expires_offset_secs))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let payload = json!({
            "v": 1,
            "hub_id": hub.hub_id(),
            "name": "Studio Mac",
            "pk": hub.public_key_base64url(),
            "code": encode_base64url(&[0x42u8; 16]),
            "addrs": ["192.168.1.50:47824", "https://hub.example.test"],
            "expires_at": expires,
            "role": role,
        });
        let encoded = encode_base64url(payload.to_string().as_bytes());
        (hub, format!("tacit://pair?d={encoded}"))
    }

    #[test]
    fn parses_valid_invite_and_normalizes_addrs() {
        let (hub, uri) = make_invite("admin", 300);
        let parsed = parse_invitation(&uri).unwrap();
        assert_eq!(parsed.hub_id, hub.hub_id());
        assert_eq!(parsed.hub_name, "Studio Mac");
        assert_eq!(parsed.role, "admin");
        assert_eq!(
            parsed.addrs,
            vec!["http://192.168.1.50:47824", "https://hub.example.test"]
        );
    }

    #[test]
    fn rejects_expired_or_tampered_invites() {
        let (_, expired) = make_invite("admin", -60);
        assert_eq!(parse_invitation(&expired), Err(PairingError::InviteExpired));
        assert_eq!(
            parse_invitation("https://example.com/?d=abc"),
            Err(PairingError::InvalidInvite)
        );
    }

    #[test]
    fn normalize_origin_rejects_paths_and_credentials() {
        assert_eq!(
            normalize_origin("https://tacit.example.com/", false).as_deref(),
            Some("https://tacit.example.com")
        );
        assert_eq!(normalize_origin("https://user:pass@tacit.example.com", false), None);
        assert_eq!(normalize_origin("https://tacit.example.com/path", false), None);
        assert_eq!(normalize_origin("192.168.1.10:47824", false), None);
        assert_eq!(
            normalize_origin("192.168.1.10:47824", true).as_deref(),
            Some("http://192.168.1.10:47824")
        );
    }
}
