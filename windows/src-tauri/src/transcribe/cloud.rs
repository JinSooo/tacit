//! Only the chosen speech clip goes to the provider. Request contents and credentials stay out of errors.
use super::quality::{Mode, Settings};
use crate::outbox::{default_cipher, OutboxCipher};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, Request, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Clone, Copy, Deserialize)]
enum Protocol {
    #[serde(rename = "chat-input-audio")]
    Chat,
    #[serde(rename = "openai-transcriptions")]
    Multipart,
}

#[derive(Deserialize)]
pub(crate) struct Preset {
    pub id: String,
    protocol: Protocol,
    base_url: String,
    model: String,
    workspace_placeholder: Option<String>,
    max_seconds: usize,
    max_bytes: usize,
}

pub(crate) fn preset(id: &str) -> Option<&'static Preset> {
    static PRESETS: OnceLock<Vec<Preset>> = OnceLock::new();
    PRESETS
        .get_or_init(|| {
            serde_json::from_str(include_str!("../../../../packages/model-settings/transcription-presets.json"))
                .expect("valid bundled cloud transcription presets")
        })
        .iter()
        .find(|p| p.id == id)
}

pub(crate) struct Endpoint {
    preset: &'static Preset,
    url: Url,
    model: String,
}

impl Endpoint {
    pub(crate) fn from_settings(settings: &Settings) -> Option<Self> {
        if settings.mode != Mode::Cloud {
            return None;
        }
        let preset = preset(&settings.preset)?;
        let custom = preset.base_url.is_empty();
        let mut address = if custom {
            settings.base_url.trim().to_owned()
        } else {
            preset.base_url.clone()
        };
        if let Some(placeholder) = &preset.workspace_placeholder {
            let workspace = settings.workspace_id.trim().as_bytes();
            if !(1..=63).contains(&workspace.len())
                || !workspace[0].is_ascii_alphanumeric()
                || !workspace[workspace.len() - 1].is_ascii_alphanumeric()
                || !workspace.iter().all(|ch| ch.is_ascii_alphanumeric() || *ch == b'-')
            {
                return None;
            }
            address = address.replace(placeholder, settings.workspace_id.trim());
        }
        let mut url = Url::parse(&address).ok()?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.has_host()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        let suffix = match preset.protocol {
            Protocol::Chat => "/chat/completions",
            Protocol::Multipart => "/audio/transcriptions",
        };
        url.set_path(&format!("{}{suffix}", url.path().trim_end_matches('/')));
        let model = if custom { settings.model.trim() } else { &preset.model };
        if model.is_empty() || model.contains(['\r', '\n', '\x0b', '\x0c', '\u{85}', '\u{2028}', '\u{2029}', '\0']) {
            return None;
        }
        Some(Self {
            preset,
            url,
            model: model.into(),
        })
    }

    fn accepts(&self, count: usize) -> bool {
        count > 0 && count <= self.preset.max_seconds * 16_000 && count <= (self.preset.max_bytes - 44) / 2
    }

    fn request(&self, client: &Client, samples: &[f32], key: &str) -> Result<Request, Failure> {
        let wav = super::logic::wav_pcm16(samples.iter().map(|s| (s.clamp(-1.0, 1.0) * 32768.0).round() as i16));
        let request = client.post(self.url.clone()).bearer_auth(key);
        let request = match self.preset.protocol {
            Protocol::Chat => request.json(&json!({
                "model": self.model, "stream": false,
                "messages": [{ "role": "user", "content": [{ "type": "input_audio", "input_audio": {
                    "data": format!("data:audio/wav;base64,{}", STANDARD.encode(wav)),
                } }] }],
                "asr_options": { "enable_itn": false },
            })),
            Protocol::Multipart => {
                let boundary = crate::audio::logic::ulid();
                let mut body = format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{}\r\n\
                    --{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n",
                    self.model
                )
                .into_bytes();
                body.extend(wav);
                body.extend(format!("\r\n--{boundary}--\r\n").bytes());
                request
                    .header("Content-Type", format!("multipart/form-data; boundary={boundary}"))
                    .body(body)
            }
        };
        request.build().map_err(|_| Failure::Response)
    }

    fn decode(&self, status: u16, bytes: &[u8]) -> Result<String, Failure> {
        check_status(status)?;
        let json: Value = serde_json::from_slice(bytes).map_err(|_| Failure::Response)?;
        let text = match self.preset.protocol {
            Protocol::Chat => &json["choices"][0]["message"]["content"],
            Protocol::Multipart => &json["text"],
        }
        .as_str()
        .ok_or(Failure::Response)?;
        static TAG: OnceLock<fancy_regex::Regex> = OnceLock::new();
        Ok(TAG
            .get_or_init(|| fancy_regex::Regex::new(r"<\|[^<>]*?\|>").unwrap())
            .replace_all(text, "")
            .trim()
            .to_owned())
    }

    pub(crate) async fn recognize(&self, client: &Client, samples: &[f32], key: &str) -> Result<String, Failure> {
        let mut response = client.execute(self.request(client, samples, key)?).await.map_err(|_| Failure::Network)?;
        let status = response.status().as_u16();
        check_status(status)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| Failure::Network)? {
            if bytes.len() + chunk.len() > 2_000_000 {
                return Err(Failure::Response);
            }
            bytes.extend(chunk);
        }
        self.decode(status, &bytes)
    }
}

fn check_status(status: u16) -> Result<(), Failure> {
    match status {
        200..=299 => Ok(()),
        401 | 403 => Err(Failure::Key),
        429 => Err(Failure::Busy),
        500..=599 => Err(Failure::Server),
        _ => Err(Failure::Response),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Failure {
    Key,
    Busy,
    Server,
    Response,
    Network,
}

impl Failure {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Key => "key",
            Self::Busy => "busy",
            Self::Server => "server",
            Self::Response => "response",
            Self::Network => "network",
        }
    }
}

pub(crate) fn client() -> Result<Client, Failure> {
    Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| Failure::Network)
}

pub(crate) fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 1024 && key.bytes().all(|byte| byte.is_ascii_graphic())
}

fn key_path(data_dir: &Path, id: &str) -> Result<PathBuf, Failure> {
    let provider = preset(id).ok_or(Failure::Key)?;
    Ok(data_dir.join(format!("transcription-{}.dpapi", provider.id)))
}

pub(crate) fn read_key(data_dir: &Path, id: &str) -> Result<Option<String>, Failure> {
    let sealed = match std::fs::read(key_path(data_dir, id)?) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Failure::Key),
    };
    let bytes = default_cipher().decrypt(&sealed).map_err(|_| Failure::Key)?;
    let key = String::from_utf8(bytes).map_err(|_| Failure::Key)?;
    if valid_key(&key) {
        Ok(Some(key))
    } else {
        Err(Failure::Key)
    }
}

pub(crate) fn update_key(data_dir: &Path, id: &str, key: Option<&str>) -> Result<(), Failure> {
    let path = key_path(data_dir, id)?;
    if let Some(key) = key {
        let key = key.trim();
        if !valid_key(key) {
            return Err(Failure::Key);
        }
        std::fs::create_dir_all(data_dir).map_err(|_| Failure::Key)?;
        let bytes = default_cipher().encrypt(key.as_bytes()).map_err(|_| Failure::Key)?;
        crate::config::atomic_write(&path, &bytes).map_err(|_| Failure::Key)
    } else {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(Failure::Key),
        }
    }
}

#[derive(Default)]
pub(super) struct Cloud {
    client: Option<Client>,
    failures: std::collections::BTreeMap<&'static str, usize>,
}

impl Cloud {
    pub(super) async fn recognize(&mut self, data_dir: &Path, settings: &Settings, samples: &[f32]) -> Option<String> {
        let endpoint = Endpoint::from_settings(settings).filter(|e| e.accepts(samples.len()))?;
        let key = read_key(data_dir, &settings.preset).ok()??;
        if self.client.is_none() {
            self.client = client().ok();
        }
        match endpoint.recognize(self.client.as_ref()?, samples, &key).await {
            Ok(text) => Some(text),
            Err(error) => {
                *self.failures.entry(error.code()).or_default() += 1;
                None
            }
        }
    }
}

impl Drop for Cloud {
    fn drop(&mut self) {
        for (kind, count) in &self.failures {
            eprintln!("cloud_transcription_failure category={kind} count={count}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_transcription_uses_the_shared_request_and_failure_fixtures() {
        let fixture: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/transcription-requests.json")).unwrap();
        let samples: Vec<_> = fixture["audio"]["pcm16"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap() as f32 / 32768.0)
            .collect();
        let client = client().unwrap();
        for row in fixture["requests"].as_array().unwrap() {
            let endpoint = Endpoint::from_settings(&Settings {
                mode: Mode::Cloud,
                workspace_id: "ws-synthetic-42".into(),
                preset: row["preset"].as_str().unwrap().into(),
                base_url: row["base_url"].as_str().unwrap().into(),
                model: row["model"].as_str().unwrap().into(),
                ..Settings::default()
            })
            .unwrap();
            let request = endpoint.request(&client, &samples, "sk-synthetic").unwrap();
            let expect = &row["expect"];
            assert_eq!(request.method().as_str(), expect["method"]);
            assert_eq!(request.url().as_str(), expect["url"]);
            assert_eq!(request.headers()["Authorization"].to_str().unwrap(), expect["authorization"]);
            let bytes = request.body().unwrap().as_bytes().unwrap();
            if expect["json"].is_object() {
                assert_eq!(request.headers()["Content-Type"].to_str().unwrap(), expect["content_type"]);
                assert_eq!(serde_json::from_slice::<Value>(bytes).unwrap(), expect["json"]);
            } else {
                let wav = STANDARD.decode(fixture["audio"]["wav_base64"].as_str().unwrap()).unwrap();
                assert!(bytes.windows(wav.len()).any(|chunk| chunk == wav));
                let body = String::from_utf8_lossy(bytes);
                assert!(request.headers()["Content-Type"]
                    .to_str()
                    .unwrap()
                    .starts_with("multipart/form-data; boundary="));
                assert!(body.contains(&format!("name=\"model\"\r\n\r\n{}\r\n", expect["multipart"]["model"].as_str().unwrap())));
                assert!(body.contains("name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n"));
            }
            assert_eq!(endpoint.decode(200, &serde_json::to_vec(&row["response"]).unwrap()).unwrap(), row["text"]);
        }

        let endpoint = Endpoint::from_settings(&Settings {
            mode: Mode::Cloud,
            preset: "siliconflow".into(),
            ..Settings::default()
        })
        .unwrap();
        for row in fixture["failures"].as_array().unwrap() {
            let bytes = row["raw"]
                .as_str()
                .map_or_else(|| serde_json::to_vec(&row["body"]).unwrap(), |raw| raw.as_bytes().to_vec());
            assert_eq!(
                endpoint.decode(row["status"].as_u64().unwrap() as u16, &bytes).unwrap_err().code(),
                row["kind"]
            );
        }
    }

    #[test]
    fn provider_credentials_are_separate_and_can_be_removed() {
        let dir = tempfile::tempdir().unwrap();
        update_key(dir.path(), "dashscope", Some("sk-synthetic")).unwrap();
        assert_eq!(read_key(dir.path(), "dashscope").unwrap().as_deref(), Some("sk-synthetic"));
        assert_eq!(read_key(dir.path(), "siliconflow").unwrap(), None);
        assert!(update_key(dir.path(), "../other", Some("sk-synthetic")).is_err());
        update_key(dir.path(), "dashscope", None).unwrap();
        assert_eq!(read_key(dir.path(), "dashscope").unwrap(), None);
    }
}
