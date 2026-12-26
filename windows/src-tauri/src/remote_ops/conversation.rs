use super::{map_device_err, DeviceError, HubResponse};
use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::read::DeflateDecoder;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::Read;

const MAX_BYTES: usize = 50 * 1024 * 1024;

#[derive(Deserialize, PartialEq, Eq)]
struct Header {
    total: usize,
    raw_bytes: usize,
    sha256: String,
}

#[derive(Deserialize)]
struct Page {
    #[serde(flatten)]
    header: Header,
    offset: usize,
    data: String,
}

fn invalid() -> String {
    map_device_err(DeviceError::Protocol)
}

fn unpack(packed: &[u8], header: &Header, id: &str) -> Result<Value, String> {
    if crate::device::envelope::encode_hex(&Sha256::digest(packed)) != header.sha256 {
        return Err(invalid());
    }
    let mut raw = Vec::new();
    DeflateDecoder::new(packed)
        .take(header.raw_bytes as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(|_| invalid())?;
    if raw.len() != header.raw_bytes {
        return Err(invalid());
    }
    let body: Value = serde_json::from_slice(&raw).map_err(|_| invalid())?;
    if !body["record_ids"]
        .as_array()
        .is_some_and(|ids| ids.iter().any(|v| v == id))
        || !body["records"].is_array()
        || !body["turns"].is_array()
    {
        return Err(invalid());
    }
    Ok(body)
}

/// Partial data stays scoped to one request. A conflict starts over with no cursor.
pub(super) async fn read<F>(mut request: Value, send: impl Fn(Value) -> F) -> Result<HubResponse, String>
where
    F: std::future::Future<Output = Result<HubResponse, String>>,
{
    request["detail_pages"] = json!(true);
    let id = request["record_id"].as_str().ok_or_else(invalid)?;
    'attempt: for attempt in 0..3 {
        let mut header: Option<Header> = None;
        let mut packed = Vec::new();
        for _ in 0..128 {
            let mut query = request.clone();
            if let Some(h) = &header {
                query["cursor"] = json!({"offset":packed.len(), "sha256":h.sha256});
            }
            let mut reply = send(query).await?;
            if reply.status == 409 && header.is_some() && attempt < 2 {
                continue 'attempt;
            }
            if reply.status != 200 {
                return Ok(reply);
            }
            if reply.body.get("detail_page").is_none() {
                return if header.is_none() { Ok(reply) } else { Err(invalid()) };
            }
            let page: Page = serde_json::from_value(reply.body["detail_page"].take()).map_err(|_| invalid())?;
            let h = page.header;
            if page.offset != packed.len()
                || !(1..=MAX_BYTES).contains(&h.total)
                || !(1..=MAX_BYTES).contains(&h.raw_bytes)
                || h.sha256.len() != 64
                || header.as_ref().is_some_and(|prev| prev != &h)
            {
                return Err(invalid());
            }
            let data = STANDARD.decode(page.data).map_err(|_| invalid())?;
            if data.is_empty() || data.len() > h.total - packed.len() {
                return Err(invalid());
            }
            packed.extend_from_slice(&data);
            if packed.len() == h.total {
                return Ok(HubResponse {
                    status: 200,
                    body: unpack(&packed, &h, id)?,
                });
            }
            header = Some(h);
        }
        return Err(invalid());
    }
    Err(invalid())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::future::ready;

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../../schema/fixtures/conversation-detail-pages.json"
        ))
        .unwrap()
    }

    async fn scripted(replies: Vec<(u16, Value)>) -> Result<HubResponse, String> {
        let script = RefCell::new(replies.into_iter());
        read(
            json!({"record_id":fixture()["detail"]["id"],"include_private":true}),
            |request| {
                assert_eq!(request["include_private"], true);
                assert_eq!(request["detail_pages"], true);
                let (status, body) = script.borrow_mut().next().unwrap();
                ready(Ok(HubResponse { status, body }))
            },
        )
        .await
    }

    #[tokio::test]
    async fn retries_a_changed_version_and_preserves_the_full_original() {
        let data = fixture();
        let pages = data["pages"].as_array().unwrap();
        let calls = std::cell::Cell::new(0);
        let result = read(json!({"record_id":data["detail"]["id"]}), |request| {
            let n = calls.replace(calls.get() + 1);
            let index = if n < 2 { n } else { n - 2 };
            let part = &pages[index]["detail_page"];
            if index == 0 {
                assert!(request.get("cursor").is_none());
            } else {
                assert_eq!(
                    request["cursor"],
                    json!({"offset":part["offset"], "sha256":part["sha256"]})
                );
            }
            ready(Ok(HubResponse {
                status: if n == 1 { 409 } else { 200 },
                body: pages[index].clone(),
            }))
        })
        .await
        .unwrap();
        assert_eq!(result.body, data["detail"]);
        assert_eq!(calls.get(), pages.len() + 2);
        let plain = scripted(vec![(200, data["detail"].clone())]).await.unwrap();
        assert_eq!(plain.body, data["detail"]);
    }

    #[tokio::test]
    async fn never_exposes_incomplete_mixed_or_withdrawn_details() {
        let data = fixture();
        let pages = data["pages"].as_array().unwrap();
        let first = (200, pages[0].clone());
        for code in [403, 404, 413] {
            let result = scripted(vec![first.clone(), (code, json!({}))]).await.unwrap();
            assert_eq!(result.status, code);
            assert_eq!(result.body, json!({}));
        }
        for second in [pages[2].clone(), data["detail"].clone()] {
            assert!(scripted(vec![first.clone(), (200, second)]).await.is_err());
        }
        for (key, value) in [
            ("sha256", json!("0".repeat(64))),
            ("data", json!("!")),
            ("total", json!(MAX_BYTES + 1)),
            ("raw_bytes", json!(0)),
            ("offset", json!(-1)),
        ] {
            let mut next = pages[1].clone();
            next["detail_page"][key] = value;
            assert!(scripted(vec![first.clone(), (200, next)]).await.is_err());
        }
        let damaged = pages
            .iter()
            .cloned()
            .map(|mut p| {
                p["detail_page"]["sha256"] = json!("a".repeat(64));
                (200, p)
            })
            .collect();
        assert!(scripted(damaged).await.is_err());
    }
}
