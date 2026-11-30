//! HPKE RFC 9180 (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM) and Tacit device protocol v1 envelopes.
//! Verified bit-for-bit against `schema/fixtures/device-envelope.json`.

use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce, Tag};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use thiserror::Error;
use x25519_dalek::{PublicKey, StaticSecret};

pub const REQUEST_INFO: &[u8] = b"tacit-device-v1";
pub const RESPONSE_INFO: &[u8] = b"tacit-device-v1/response";
pub const MAX_ENVELOPE_BYTES: usize = 8 * 1024 * 1024;

// RFC 9180 cipher suite identifiers: DHKEM(X25519, HKDF-SHA256) = 0x0020, HKDF-SHA256 = 0x0001, AES-128-GCM = 0x0001.
const KEM_ID: [u8; 2] = [0x00, 0x20];
const KDF_ID: [u8; 2] = [0x00, 0x01];
const AEAD_ID: [u8; 2] = [0x00, 0x01];
const KEM_SUITE_ID: [u8; 5] = [b'K', b'E', b'M', 0x00, 0x20];
const HPKE_SUITE_ID: [u8; 10] = [b'H', b'P', b'K', b'E', 0x00, 0x20, 0x00, 0x01, 0x00, 0x01];
const HPKE_V1: &[u8] = b"HPKE-v1";
const MODE_BASE: u8 = 0x00;
const MODE_AUTH: u8 = 0x02;
const NK: usize = 16; // AES-128-GCM key size
const NN: usize = 12; // AES-128-GCM nonce size
const NH: usize = 32; // SHA-256 / HKDF-SHA256 hash size
const NSECRET: usize = 32;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum EnvelopeError {
    #[error("invalid key material")]
    InvalidKey,
    #[error("invalid envelope format")]
    InvalidEnvelope,
    #[error("invalid device id")]
    InvalidDeviceId,
    #[error("decryption failed")]
    DecryptFailed,
    #[error("encryption failed")]
    EncryptFailed,
    #[error("invalid json payload")]
    InvalidJson,
}

#[derive(Clone)]
pub struct DeviceKeyPair {
    secret: [u8; 32],
    public: [u8; 32],
}

impl std::fmt::Debug for DeviceKeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceKeyPair")
            .field("public_b64", &self.public_key_base64url())
            .finish()
    }
}

impl DeviceKeyPair {
    pub fn generate() -> Self {
        let mut raw = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut raw);
        Self::from_raw_bytes(raw)
    }

    pub fn from_raw_bytes(raw: [u8; 32]) -> Self {
        let secret = StaticSecret::from(raw);
        let public = PublicKey::from(&secret).to_bytes();
        Self {
            secret: raw,
            public,
        }
    }

    pub fn from_hex(hex: &str) -> Result<Self, EnvelopeError> {
        let bytes = decode_hex_32(hex)?;
        Ok(Self::from_raw_bytes(bytes))
    }

    pub fn private_key_hex(&self) -> String {
        encode_hex(&self.secret)
    }

    pub fn private_key_bytes(&self) -> [u8; 32] {
        self.secret
    }

    pub fn public_key_bytes(&self) -> [u8; 32] {
        self.public
    }

    pub fn public_key_base64url(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.public)
    }

    pub fn hub_id(&self) -> String {
        derive_hub_id(&self.public)
    }
}

/// Derive `hub_id` = RFC 4648 lowercase base32 without padding of `sha256(public_key)[..16]`.
pub fn derive_hub_id(public_key: &[u8; 32]) -> String {
    let digest = Sha256::digest(public_key);
    base32_lower(&digest[..16])
}

pub fn base32_lower(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut out = String::with_capacity((bytes.len() * 8).div_ceil(5));
    let mut bits: u32 = 0;
    let mut buffer: u32 = 0;
    for &byte in bytes {
        buffer = (buffer << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buffer >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((buffer << (5 - bits)) & 31) as usize] as char);
    }
    out
}

pub fn decode_base64url_exact<const N: usize>(value: &str) -> Result<[u8; N], EnvelopeError> {
    let bytes = decode_base64url(value)?;
    bytes.try_into().map_err(|_| EnvelopeError::InvalidKey)
}

pub fn decode_base64url(value: &str) -> Result<Vec<u8>, EnvelopeError> {
    if value.is_empty()
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| EnvelopeError::InvalidEnvelope)?;
    if URL_SAFE_NO_PAD.encode(&decoded) != value {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    Ok(decoded)
}

pub fn encode_base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn random_nonce_base64url() -> String {
    let mut bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn is_valid_device_id(value: &str) -> bool {
    let Some((prefix, suffix)) = value.split_once('-') else {
        return false;
    };
    matches!(prefix, "android" | "mac" | "win" | "agent")
        && suffix.len() == 8
        && suffix
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_valid_public_key(raw: &[u8; 32]) -> bool {
    // Reject low-order points: DH with a non-zero scalar yields all-zero shared secret.
    let probe = StaticSecret::from([7u8; 32]);
    let shared = probe.diffie_hellman(&PublicKey::from(*raw));
    shared.as_bytes().iter().any(|&b| b != 0)
}

pub fn decode_hex_32(hex: &str) -> Result<[u8; 32], EnvelopeError> {
    if hex.len() != 64 {
        return Err(EnvelopeError::InvalidKey);
    }
    let mut out = [0u8; 32];
    for (i, chunk) in hex.as_bytes().chunks_exact(2).enumerate() {
        let hi = hex_nibble(chunk[0]).ok_or(EnvelopeError::InvalidKey)?;
        let lo = hex_nibble(chunk[1]).ok_or(EnvelopeError::InvalidKey)?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RequestEnvelope {
    pub v: u32,
    pub device: Option<String>,
    pub enc: String,
    pub ct: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResponseEnvelope {
    pub v: u32,
    pub enc: String,
    pub ct: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RequestPlaintext {
    pub op: String,
    pub ts: String,
    pub nonce: String,
    pub body: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ResponsePlaintext {
    pub status: u16,
    pub body: Value,
}

// --- HMAC-SHA256 & HKDF-SHA256 (RFC 2104 / RFC 5869) ---

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; NH] {
    const BLOCK: usize = 64;
    let mut k_block = [0u8; BLOCK];
    if key.len() > BLOCK {
        let hashed = Sha256::digest(key);
        k_block[..NH].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let out = outer.finalize();
    let mut res = [0u8; NH];
    res.copy_from_slice(&out);
    res
}

fn labeled_extract(suite_id: &[u8], salt: &[u8], label: &[u8], ikm: &[u8]) -> [u8; NH] {
    let effective_salt = if salt.is_empty() { &[0u8; NH][..] } else { salt };
    let mut labeled_ikm = Vec::with_capacity(HPKE_V1.len() + suite_id.len() + label.len() + ikm.len());
    labeled_ikm.extend_from_slice(HPKE_V1);
    labeled_ikm.extend_from_slice(suite_id);
    labeled_ikm.extend_from_slice(label);
    labeled_ikm.extend_from_slice(ikm);
    hmac_sha256(effective_salt, &labeled_ikm)
}

fn labeled_expand(suite_id: &[u8], prk: &[u8; NH], label: &[u8], info: &[u8], len: usize) -> Vec<u8> {
    debug_assert!(len <= 255 * NH);
    let len_be = (len as u16).to_be_bytes();
    let mut labeled_info = Vec::with_capacity(2 + HPKE_V1.len() + suite_id.len() + label.len() + info.len());
    labeled_info.extend_from_slice(&len_be);
    labeled_info.extend_from_slice(HPKE_V1);
    labeled_info.extend_from_slice(suite_id);
    labeled_info.extend_from_slice(label);
    labeled_info.extend_from_slice(info);

    let mut okm = Vec::with_capacity(len);
    let mut prev: &[u8] = &[];
    let mut prev_buf: [u8; NH];
    let blocks = len.div_ceil(NH);
    for counter in 1..=blocks {
        let mut msg = Vec::with_capacity(prev.len() + labeled_info.len() + 1);
        msg.extend_from_slice(prev);
        msg.extend_from_slice(&labeled_info);
        msg.push(counter as u8);
        prev_buf = hmac_sha256(prk, &msg);
        prev = &prev_buf;
        let need = (len - okm.len()).min(NH);
        okm.extend_from_slice(&prev_buf[..need]);
    }
    okm
}

// --- RFC 9180 DHKEM(X25519, HKDF-SHA256) ---

fn derive_key_pair_dhkem(ikm: &[u8]) -> DeviceKeyPair {
    let dkp_prk = labeled_extract(&KEM_SUITE_ID, b"", b"dkp_prk", ikm);
    let sk_bytes = labeled_expand(&KEM_SUITE_ID, &dkp_prk, b"sk", b"", 32);
    let mut raw = [0u8; 32];
    raw.copy_from_slice(&sk_bytes);
    DeviceKeyPair::from_raw_bytes(raw)
}

fn extract_and_expand_dh(dh: &[u8], kem_context: &[u8]) -> [u8; NSECRET] {
    let eae_prk = labeled_extract(&KEM_SUITE_ID, b"", b"eae_prk", dh);
    let shared = labeled_expand(&KEM_SUITE_ID, &eae_prk, b"shared_secret", kem_context, NSECRET);
    let mut out = [0u8; NSECRET];
    out.copy_from_slice(&shared);
    out
}

fn dh_x25519(secret: &[u8; 32], public: &[u8; 32]) -> Result<[u8; 32], EnvelopeError> {
    let sk = StaticSecret::from(*secret);
    let pk = PublicKey::from(*public);
    let shared = sk.diffie_hellman(&pk);
    let bytes = *shared.as_bytes();
    if bytes.iter().all(|&b| b == 0) {
        return Err(EnvelopeError::InvalidKey);
    }
    Ok(bytes)
}

fn kem_encap(
    pk_r: &[u8; 32],
    sender: Option<&DeviceKeyPair>,
    ephemeral_ikm: Option<&[u8]>,
) -> Result<([u8; NSECRET], [u8; 32]), EnvelopeError> {
    let ephem = match ephemeral_ikm {
        Some(ikm) => derive_key_pair_dhkem(ikm),
        None => {
            let mut ikm = [0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut ikm);
            derive_key_pair_dhkem(&ikm)
        }
    };
    let enc = ephem.public_key_bytes();
    match sender {
        None => {
            let dh = dh_x25519(&ephem.secret, pk_r)?;
            let mut kem_ctx = [0u8; 64];
            kem_ctx[..32].copy_from_slice(&enc);
            kem_ctx[32..].copy_from_slice(pk_r);
            Ok((extract_and_expand_dh(&dh, &kem_ctx), enc))
        }
        Some(sk_s) => {
            let dh1 = dh_x25519(&ephem.secret, pk_r)?;
            let dh2 = dh_x25519(&sk_s.secret, pk_r)?;
            let mut dh = [0u8; 64];
            dh[..32].copy_from_slice(&dh1);
            dh[32..].copy_from_slice(&dh2);
            let mut kem_ctx = [0u8; 96];
            kem_ctx[..32].copy_from_slice(&enc);
            kem_ctx[32..64].copy_from_slice(pk_r);
            kem_ctx[64..].copy_from_slice(&sk_s.public);
            Ok((extract_and_expand_dh(&dh, &kem_ctx), enc))
        }
    }
}

fn kem_decap(
    enc: &[u8; 32],
    sk_r: &DeviceKeyPair,
    pk_s: Option<&[u8; 32]>,
) -> Result<[u8; NSECRET], EnvelopeError> {
    match pk_s {
        None => {
            let dh = dh_x25519(&sk_r.secret, enc)?;
            let mut kem_ctx = [0u8; 64];
            kem_ctx[..32].copy_from_slice(enc);
            kem_ctx[32..].copy_from_slice(&sk_r.public);
            Ok(extract_and_expand_dh(&dh, &kem_ctx))
        }
        Some(pk_s) => {
            let dh1 = dh_x25519(&sk_r.secret, enc)?;
            let dh2 = dh_x25519(&sk_r.secret, pk_s)?;
            let mut dh = [0u8; 64];
            dh[..32].copy_from_slice(&dh1);
            dh[32..].copy_from_slice(&dh2);
            let mut kem_ctx = [0u8; 96];
            kem_ctx[..32].copy_from_slice(enc);
            kem_ctx[32..64].copy_from_slice(&sk_r.public);
            kem_ctx[64..].copy_from_slice(pk_s);
            Ok(extract_and_expand_dh(&dh, &kem_ctx))
        }
    }
}

// --- RFC 9180 KeySchedule ---

fn key_schedule(mode: u8, shared_secret: &[u8; NSECRET], info: &[u8]) -> ([u8; NK], [u8; NN]) {
    let psk_id_hash = labeled_extract(&HPKE_SUITE_ID, b"", b"psk_id_hash", b"");
    let info_hash = labeled_extract(&HPKE_SUITE_ID, b"", b"info_hash", info);
    let mut ctx = Vec::with_capacity(1 + NH * 2);
    ctx.push(mode);
    ctx.extend_from_slice(&psk_id_hash);
    ctx.extend_from_slice(&info_hash);

    let secret = labeled_extract(&HPKE_SUITE_ID, shared_secret, b"secret", b"");
    let key_vec = labeled_expand(&HPKE_SUITE_ID, &secret, b"key", &ctx, NK);
    let nonce_vec = labeled_expand(&HPKE_SUITE_ID, &secret, b"base_nonce", &ctx, NN);

    let mut key = [0u8; NK];
    let mut nonce = [0u8; NN];
    key.copy_from_slice(&key_vec);
    nonce.copy_from_slice(&nonce_vec);
    let _ = (KEM_ID, KDF_ID, AEAD_ID);
    (key, nonce)
}

fn aead_seal(key: &[u8; NK], nonce: &[u8; NN], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, EnvelopeError> {
    let cipher = Aes128Gcm::new_from_slice(key).map_err(|_| EnvelopeError::EncryptFailed)?;
    let mut buf = plaintext.to_vec();
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(nonce), aad, &mut buf)
        .map_err(|_| EnvelopeError::EncryptFailed)?;
    buf.extend_from_slice(tag.as_slice());
    Ok(buf)
}

fn aead_open(key: &[u8; NK], nonce: &[u8; NN], aad: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, EnvelopeError> {
    if ciphertext.len() < 16 {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let cipher = Aes128Gcm::new_from_slice(key).map_err(|_| EnvelopeError::DecryptFailed)?;
    let split = ciphertext.len() - 16;
    let mut buf = ciphertext[..split].to_vec();
    let tag = Tag::from_slice(&ciphertext[split..]);
    cipher
        .decrypt_in_place_detached(Nonce::from_slice(nonce), aad, &mut buf, tag)
        .map_err(|_| EnvelopeError::DecryptFailed)?;
    Ok(buf)
}

// --- Public High-Level Tacit Envelope API ---

/// Seal a Tacit device request envelope (`v: 1`).
/// When `device_id` is `None` (pairing), uses Base mode with empty AAD `""`.
/// When `device_id` is `Some(id)`, uses Auth mode with `sender` keypair and AAD = `id`.
pub fn seal_request_bytes(
    hub_public_key: &[u8; 32],
    sender: Option<&DeviceKeyPair>,
    device_id: Option<&str>,
    plaintext_json: &[u8],
    ephemeral_ikm: Option<&[u8]>,
) -> Result<RequestEnvelope, EnvelopeError> {
    let (mode, auth_sender, aad) = match device_id {
        None => (MODE_BASE, None, b"" as &[u8]),
        Some(id) => {
            if !is_valid_device_id(id) {
                return Err(EnvelopeError::InvalidDeviceId);
            }
            let kp = sender.ok_or(EnvelopeError::InvalidKey)?;
            (MODE_AUTH, Some(kp), id.as_bytes())
        }
    };
    let (shared, enc) = kem_encap(hub_public_key, auth_sender, ephemeral_ikm)?;
    let (key, nonce) = key_schedule(mode, &shared, REQUEST_INFO);
    let ct = aead_seal(&key, &nonce, aad, plaintext_json)?;
    Ok(RequestEnvelope {
        v: 1,
        device: device_id.map(str::to_string),
        enc: encode_base64url(&enc),
        ct: encode_base64url(&ct),
    })
}

pub fn seal_request(
    hub_public_key: &[u8; 32],
    sender: Option<&DeviceKeyPair>,
    device_id: Option<&str>,
    plaintext: &RequestPlaintext,
) -> Result<RequestEnvelope, EnvelopeError> {
    let bytes = serde_json::to_vec(plaintext).map_err(|_| EnvelopeError::InvalidJson)?;
    seal_request_bytes(hub_public_key, sender, device_id, &bytes, None)
}

/// Open a Tacit device response (or hub-initiated relay push) envelope (`v: 1`).
/// Always uses HPKE Auth mode (`info = "tacit-device-v1/response"`, `aad = message_id / nonce`).
pub fn open_response_bytes(
    envelope: &ResponseEnvelope,
    device_keys: &DeviceKeyPair,
    hub_public_key: &[u8; 32],
    aad_nonce: &str,
) -> Result<Vec<u8>, EnvelopeError> {
    if envelope.v != 1 {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let enc = decode_base64url_exact::<32>(&envelope.enc)?;
    let ct = decode_base64url(&envelope.ct)?;
    let shared = kem_decap(&enc, device_keys, Some(hub_public_key))?;
    let (key, nonce) = key_schedule(MODE_AUTH, &shared, RESPONSE_INFO);
    aead_open(&key, &nonce, aad_nonce.as_bytes(), &ct)
}

pub fn open_response(
    envelope: &ResponseEnvelope,
    device_keys: &DeviceKeyPair,
    hub_public_key: &[u8; 32],
    aad_nonce: &str,
) -> Result<ResponsePlaintext, EnvelopeError> {
    let bytes = open_response_bytes(envelope, device_keys, hub_public_key, aad_nonce)?;
    serde_json::from_slice(&bytes).map_err(|_| EnvelopeError::InvalidJson)
}

pub fn open_response_value(
    envelope: &ResponseEnvelope,
    device_keys: &DeviceKeyPair,
    hub_public_key: &[u8; 32],
    aad_nonce: &str,
) -> Result<Value, EnvelopeError> {
    let bytes = open_response_bytes(envelope, device_keys, hub_public_key, aad_nonce)?;
    serde_json::from_slice(&bytes).map_err(|_| EnvelopeError::InvalidJson)
}

/// Server-side helpers used in tests to simulate Hub sealing/opening.
#[cfg(test)]
pub fn open_request_bytes(
    envelope: &RequestEnvelope,
    hub_keys: &DeviceKeyPair,
    sender_public_key: Option<&[u8; 32]>,
) -> Result<Vec<u8>, EnvelopeError> {
    if envelope.v != 1 {
        return Err(EnvelopeError::InvalidEnvelope);
    }
    let enc = decode_base64url_exact::<32>(&envelope.enc)?;
    let ct = decode_base64url(&envelope.ct)?;
    let (mode, aad) = match envelope.device.as_deref() {
        None => (MODE_BASE, b"" as &[u8]),
        Some(id) => (MODE_AUTH, id.as_bytes()),
    };
    let shared = kem_decap(&enc, hub_keys, sender_public_key)?;
    let (key, nonce) = key_schedule(mode, &shared, REQUEST_INFO);
    aead_open(&key, &nonce, aad, &ct)
}

#[cfg(test)]
pub fn seal_response_bytes(
    hub_keys: &DeviceKeyPair,
    device_public_key: &[u8; 32],
    aad_nonce: &str,
    plaintext_json: &[u8],
    ephemeral_ikm: Option<&[u8]>,
) -> Result<ResponseEnvelope, EnvelopeError> {
    let (shared, enc) = kem_encap(device_public_key, Some(hub_keys), ephemeral_ikm)?;
    let (key, nonce) = key_schedule(MODE_AUTH, &shared, RESPONSE_INFO);
    let ct = aead_seal(&key, &nonce, aad_nonce.as_bytes(), plaintext_json)?;
    Ok(ResponseEnvelope {
        v: 1,
        enc: encode_base64url(&enc),
        ct: encode_base64url(&ct),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fixture_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../schema/fixtures/device-envelope.json")
    }

    #[test]
    fn interop_matches_shared_device_envelope_fixture_bit_for_bit() {
        let raw = std::fs::read_to_string(fixture_path()).expect("read device-envelope.json");
        let fixture: Value = serde_json::from_str(&raw).expect("parse fixture");

        let hub = DeviceKeyPair::from_hex(fixture["hub"]["private_key_hex"].as_str().unwrap())
            .expect("hub key");
        assert_eq!(
            hub.public_key_base64url(),
            fixture["hub"]["public_key_base64url"].as_str().unwrap()
        );
        assert_eq!(hub.hub_id(), fixture["hub"]["hub_id"].as_str().unwrap());

        let device =
            DeviceKeyPair::from_hex(fixture["device"]["private_key_hex"].as_str().unwrap())
                .expect("device key");
        assert_eq!(
            device.public_key_base64url(),
            fixture["device"]["public_key_base64url"].as_str().unwrap()
        );
        let device_id = fixture["device"]["device_id"].as_str().unwrap();

        // 1. Pairing request (Base mode, aad="")
        let pair_req = &fixture["pairing"]["request"];
        let pair_req_env: RequestEnvelope =
            serde_json::from_value(pair_req["envelope"].clone()).unwrap();
        let pair_req_plain = pair_req["plaintext_json_utf8"].as_str().unwrap();
        let pair_req_ikm = decode_hex_32(pair_req["ephemeral_ikm_hex"].as_str().unwrap()).unwrap();
        let sealed_pair_req = seal_request_bytes(
            &hub.public_key_bytes(),
            None,
            None,
            pair_req_plain.as_bytes(),
            Some(&pair_req_ikm),
        )
        .unwrap();
        assert_eq!(sealed_pair_req, pair_req_env);
        let opened_pair_req = open_request_bytes(&pair_req_env, &hub, None).unwrap();
        assert_eq!(String::from_utf8(opened_pair_req).unwrap(), pair_req_plain);

        // 2. Pairing response (Auth mode, aad=nonce)
        let pair_res = &fixture["pairing"]["response"];
        let pair_res_env: ResponseEnvelope =
            serde_json::from_value(pair_res["envelope"].clone()).unwrap();
        let pair_res_plain = pair_res["plaintext_json_utf8"].as_str().unwrap();
        let pair_res_aad = pair_res["aad_utf8"].as_str().unwrap();
        let pair_res_ikm = decode_hex_32(pair_res["ephemeral_ikm_hex"].as_str().unwrap()).unwrap();
        let sealed_pair_res = seal_response_bytes(
            &hub,
            &device.public_key_bytes(),
            pair_res_aad,
            pair_res_plain.as_bytes(),
            Some(&pair_res_ikm),
        )
        .unwrap();
        assert_eq!(sealed_pair_res, pair_res_env);
        let opened_pair_res =
            open_response_bytes(&pair_res_env, &device, &hub.public_key_bytes(), pair_res_aad)
                .unwrap();
        assert_eq!(String::from_utf8(opened_pair_res).unwrap(), pair_res_plain);

        // 3. Sync request (Auth mode, aad=device_id)
        let sync_req = &fixture["sync"]["request"];
        let sync_req_env: RequestEnvelope =
            serde_json::from_value(sync_req["envelope"].clone()).unwrap();
        let sync_req_plain = sync_req["plaintext_json_utf8"].as_str().unwrap();
        let sync_req_ikm = decode_hex_32(sync_req["ephemeral_ikm_hex"].as_str().unwrap()).unwrap();
        let sealed_sync_req = seal_request_bytes(
            &hub.public_key_bytes(),
            Some(&device),
            Some(device_id),
            sync_req_plain.as_bytes(),
            Some(&sync_req_ikm),
        )
        .unwrap();
        assert_eq!(sealed_sync_req, sync_req_env);
        let opened_sync_req =
            open_request_bytes(&sync_req_env, &hub, Some(&device.public_key_bytes())).unwrap();
        assert_eq!(String::from_utf8(opened_sync_req).unwrap(), sync_req_plain);

        // 4. Sync response (Auth mode, aad=nonce)
        let sync_res = &fixture["sync"]["response"];
        let sync_res_env: ResponseEnvelope =
            serde_json::from_value(sync_res["envelope"].clone()).unwrap();
        let sync_res_plain = sync_res["plaintext_json_utf8"].as_str().unwrap();
        let sync_res_aad = sync_res["aad_utf8"].as_str().unwrap();
        let sync_res_ikm = decode_hex_32(sync_res["ephemeral_ikm_hex"].as_str().unwrap()).unwrap();
        let sealed_sync_res = seal_response_bytes(
            &hub,
            &device.public_key_bytes(),
            sync_res_aad,
            sync_res_plain.as_bytes(),
            Some(&sync_res_ikm),
        )
        .unwrap();
        assert_eq!(sealed_sync_res, sync_res_env);
        let opened_sync_res =
            open_response_bytes(&sync_res_env, &device, &hub.public_key_bytes(), sync_res_aad)
                .unwrap();
        assert_eq!(String::from_utf8(opened_sync_res).unwrap(), sync_res_plain);
    }

    #[test]
    fn device_id_accepts_win_mac_android_agent_and_rejects_invalid() {
        assert!(is_valid_device_id("win-abcdefgh"));
        assert!(is_valid_device_id("mac-234567ab"));
        assert!(is_valid_device_id("android-aebagbaf"));
        assert!(is_valid_device_id("agent-zzzzzzzz"));
        assert!(!is_valid_device_id("win-abc"));
        assert!(!is_valid_device_id("win-ABCDEFGH"));
        assert!(!is_valid_device_id("win-0189abcd"));
        assert!(!is_valid_device_id("linux-abcdefgh"));
    }

    #[test]
    fn tampered_aad_or_ciphertext_fails_decryption() {
        let hub = DeviceKeyPair::generate();
        let dev = DeviceKeyPair::generate();
        let env = seal_response_bytes(
            &hub,
            &dev.public_key_bytes(),
            "nonce-1",
            br#"{"status":200,"body":{}}"#,
            None,
        )
        .unwrap();
        assert!(open_response_bytes(&env, &dev, &hub.public_key_bytes(), "nonce-2").is_err());
        let other = DeviceKeyPair::generate();
        assert!(open_response_bytes(&env, &dev, &other.public_key_bytes(), "nonce-1").is_err());
    }
}
