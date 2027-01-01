//! Only this module knows the capability. Native decoders get a seekable
//! byte stream, never the URL, bearer token, or a decrypted temporary file.

use super::{Kind, Result};
use reqwest::{header, Client, StatusCode};
use serde::Deserialize;
use std::io::{Read, SeekFrom};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::runtime::Runtime;

const MAX_REQUEST: u64 = 8192;
const PAGE: u64 = 1024 * 1024;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum SpeechMode {
    Probe,
    Disabled,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    v: u8,
    url: String,
    token: String,
    kind: Kind,
    mime: String,
    size: u64,
    #[cfg_attr(not(windows), allow(dead_code))]
    speech_mode: Option<SpeechMode>,
}

impl Request {
    fn validate(&self) -> Result<()> {
        let port = self
            .url
            .strip_prefix("http://127.0.0.1:")
            .and_then(|tail| tail.strip_suffix("/original"))
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|&n| n != 0)
            .ok_or(())?;
        if self.v != 1
            || self.url != format!("http://127.0.0.1:{port}/original")
            || self.token.len() != 64
            || !self.token.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            || !(1..=9_007_199_254_740_991).contains(&self.size)
        {
            return Err(());
        }
        // Never give the system source resolver an arbitrary protocol or
        // playlist type, even when a caller supplies a different MIME.
        match (self.kind, self.mime.as_str()) {
            (Kind::Image, "image/jpeg" | "image/png" | "image/webp" | "image/heic" | "image/heif")
            | (
                Kind::Audio,
                "audio/wav" | "audio/x-wav" | "audio/mp4" | "audio/x-m4a" | "audio/mpeg" | "audio/aac" | "audio/flac"
                | "audio/ogg" | "audio/opus",
            )
            | (Kind::Video, "video/mp4" | "video/x-m4v" | "video/quicktime" | "video/webm") => Ok(()),
            _ => Err(()),
        }
    }
}

pub(super) struct Original {
    request: Request,
    client: Client,
    runtime: Runtime,
    cache: Mutex<Page>,
}

#[derive(Default)]
struct Page {
    start: u64,
    bytes: Vec<u8>,
}

impl Original {
    pub fn read_request(input: impl Read) -> Result<Self> {
        let mut bytes = Vec::new();
        input.take(MAX_REQUEST + 1).read_to_end(&mut bytes).map_err(|_| ())?;
        if bytes.len() > MAX_REQUEST as usize || bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
            return Err(());
        }
        let request: Request = serde_json::from_slice(&bytes).map_err(|_| ())?;
        request.validate()?;
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| ())?;
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|_| ())?;
        Ok(Self { request, client, runtime, cache: Mutex::default() })
    }

    pub fn kind(&self) -> Kind {
        self.request.kind
    }

    #[cfg(windows)]
    pub(super) fn speech_mode(&self) -> Option<SpeechMode> {
        self.request.speech_mode
    }

    pub fn mime(&self) -> &str {
        &self.request.mime
    }

    pub fn size(&self) -> u64 {
        self.request.size
    }

    async fn page(&self, start: u64) -> Result<Vec<u8>> {
        let len = PAGE.min(self.size() - start);
        let end = start + len - 1;
        let mut response = self
            .client
            .get(&self.request.url)
            .bearer_auth(&self.request.token)
            .header(header::RANGE, format!("bytes={start}-{end}"))
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|_| ())?;
        let expected = format!("bytes {start}-{end}/{}", self.size());
        if response.status() != StatusCode::PARTIAL_CONTENT
            || response.headers().get(header::CONTENT_RANGE).and_then(|s| s.to_str().ok()) != Some(expected.as_str())
            || response.content_length().is_some_and(|n| n != len)
        {
            return Err(());
        }
        let mut data = Vec::with_capacity(len as usize);
        while let Some(piece) = response.chunk().await.map_err(|_| ())? {
            if data.len() + piece.len() > len as usize {
                return Err(());
            }
            data.extend_from_slice(&piece);
        }
        (data.len() == len as usize).then_some(data).ok_or(())
    }
}

#[derive(Clone)]
pub(super) struct Cursor {
    source: Arc<Original>,
    position: u64,
}

impl Cursor {
    pub fn new(source: Arc<Original>) -> Self {
        Self { source, position: 0 }
    }

    pub fn size(&self) -> u64 {
        self.source.size()
    }

    pub fn seek(&mut self, at: SeekFrom) -> Result<u64> {
        self.position = match at {
            SeekFrom::Start(n) => n,
            SeekFrom::Current(delta) => self.position.checked_add_signed(delta).ok_or(())?,
            SeekFrom::End(delta) => self.size().checked_add_signed(delta).ok_or(())?,
        };
        Ok(self.position)
    }

    pub fn read(&mut self, mut count: usize, mut copy: impl FnMut(&[u8])) -> Result<()> {
        // A decoder may clone the stream repeatedly. Its cursors share one
        // bounded cache, including when audio and video open the same file.
        let mut page = self.source.cache.lock().map_err(|_| ())?;
        while count != 0 && self.position < self.size() {
            if self.position < page.start || self.position >= page.start + page.bytes.len() as u64 {
                page.bytes = self.source.runtime.block_on(self.source.page(self.position))?;
                page.start = self.position;
            }
            let available = &page.bytes[(self.position - page.start) as usize..];
            let n = count.min(available.len());
            copy(&available[..n]);
            count -= n;
            self.position += n as u64;
        }
        Ok(())
    }
}
