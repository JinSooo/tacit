//! A local owner may explicitly ask for one registered line. The child sees
//! the installation token on stdin. The reader only sees opaque grants.
use super::valid_id;
use crate::{
    audio::codec::SAMPLE_RATE, config::read_token, hub_supervisor::configure_no_window, AppState,
};
use serde::{Deserialize, Serialize};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

const ERROR: &str = "playback_unavailable";
const MAX_PACKET: usize = 8 * 1024 * 1024 + 512;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Record {
    id: String,
    revision: String,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Selection {
    id: String,
    revision: String,
    line: usize,
    grant: String,
}

impl Selection {
    fn record(&self) -> Record {
        Record {
            id: self.id.clone(),
            revision: self.revision.clone(),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    grant: String,
    codec: String,
    bytes: usize,
    count: usize,
    first: usize,
    limit: usize,
}

#[derive(Default)]
struct Private(Vec<u8>);

impl Drop for Private {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

fn audio(packet: &[u8], selection: &Selection) -> Result<Vec<u8>, &'static str> {
    let end = packet
        .iter()
        .take(512)
        .position(|&b| b == b'\n')
        .ok_or(ERROR)?;
    let header: Header = serde_json::from_slice(&packet[..end]).map_err(|_| ERROR)?;
    let bytes = &packet[end + 1..];
    if header.codec != "flac"
        || header.grant != selection.grant
        || header.bytes != bytes.len()
        || header.bytes > MAX_PACKET - 512
        || header.first >= header.limit
        || header.limit > header.count
        || header.count > SAMPLE_RATE * 180
    {
        return Err(ERROR);
    }
    // Bound expansion even for damaged or inconsistent FLAC headers.
    let mut reader = claxon::FlacReader::new(bytes).map_err(|_| ERROR)?;
    let info = reader.streaminfo();
    if info.channels != 1
        || info.bits_per_sample != 16
        || info.sample_rate as usize != SAMPLE_RATE
        || info.samples != Some(header.count as u64)
    {
        return Err(ERROR);
    }
    let mut samples = Vec::with_capacity(header.limit - header.first);
    let mut decoded = 0;
    for item in reader.samples().take(header.count + 1) {
        let value = item.map_err(|_| ERROR)?;
        if (header.first..header.limit).contains(&decoded) {
            samples.push(value as f32 / 32768.0);
        }
        decoded += 1;
    }
    if decoded != header.count {
        return Err(ERROR);
    }
    let wav = crate::transcribe::logic::wav(&samples);
    samples.fill(0.0);
    Ok(wav)
}

async fn device(state: &AppState, generation: u64) -> Result<String, &'static str> {
    let (_lock, route) = state
        .remote
        .audio_cleanup_route()
        .await
        .map_err(|_| ERROR)?;
    if state.remote.live_read_binding().await != Some((generation, false))
        || state.hub.ready_port().is_none()
    {
        return Err(ERROR);
    }
    route.device.ok_or(ERROR)
}

async fn exchange(
    state: &AppState,
    generation: u64,
    mut query: serde_json::Value,
) -> Result<Private, &'static str> {
    let source = device(state, generation).await?;
    let paths = &state.paths;
    query["devices"] = serde_json::json!([source]);
    query["generation"] = generation.into();
    query["token"] = read_token(&paths.data_dir).ok_or(ERROR)?.into();
    let mut input = Private(serde_json::to_vec(&query).map_err(|_| ERROR)?);
    drop(query);
    if input.0.len() > 64 * 1024 {
        return Err(ERROR);
    }
    let mut command = Command::new(&paths.bun_exe);
    configure_no_window(&mut command);
    let mut child = command
        .arg("--no-install")
        .arg(paths.hub_cli())
        .args(["backup", "archive-audio", "--data-dir"])
        .arg(&paths.data_dir)
        .env("RA_DATA_DIR", &paths.data_dir)
        .current_dir(&paths.runtime_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| ERROR)?;
    let mut stdin = child.stdin.take().ok_or(ERROR)?;
    stdin.write_all(&input.0).await.map_err(|_| ERROR)?;
    drop(stdin);
    input.0.fill(0);
    let mut output = Private::default();
    child
        .stdout
        .take()
        .ok_or(ERROR)?
        .take((MAX_PACKET + 1) as u64)
        .read_to_end(&mut output.0)
        .await
        .map_err(|_| ERROR)?;
    if output.0.is_empty()
        || output.0.len() > MAX_PACKET
        || !child.wait().await.map_err(|_| ERROR)?.success()
        || device(state, generation).await? != source
    {
        return Err(ERROR);
    }
    Ok(output)
}

pub(crate) async fn available(
    state: &AppState,
    generation: u64,
    records: Vec<Record>,
) -> Result<Vec<Selection>, String> {
    if records.is_empty()
        || records.len() > 512
        || records
            .iter()
            .any(|r| !valid_id(&r.id) || !valid_id(&r.revision))
    {
        return Err(ERROR.into());
    }
    let query = serde_json::json!({ "records": records });
    let response = timeout(Duration::from_secs(15), exchange(state, generation, query))
        .await
        .map_err(|_| ERROR)??;
    let grants: Vec<Selection> = serde_json::from_slice(&response.0).map_err(|_| ERROR)?;
    if !grants.iter().all(|s| {
        records
            .iter()
            .any(|r| r.id == s.id && r.revision == s.revision)
    }) {
        return Err(ERROR.into());
    }
    Ok(grants)
}

pub(crate) async fn load(
    state: &AppState,
    generation: u64,
    selection: Selection,
) -> Result<Vec<u8>, String> {
    if !valid_id(&selection.id) || !valid_id(&selection.revision) || selection.grant.len() != 64 {
        return Err(ERROR.into());
    }
    let query = serde_json::json!({ "selection": selection });
    let packet = timeout(Duration::from_secs(60), exchange(state, generation, query))
        .await
        .map_err(|_| ERROR)??;
    let (selection, mut wav) = tokio::task::spawn_blocking(move || {
        let wav = audio(&packet.0, &selection)?;
        Ok::<_, &'static str>((selection, Private(wav)))
    })
    .await
    .map_err(|_| ERROR)??;
    // A version, deletion, setting or target change during decode revokes
    // this request. A second lookup checks only local state, never the cloud.
    if !available(state, generation, vec![selection.record()])
        .await?
        .contains(&selection)
    {
        return Err(ERROR.into());
    }
    Ok(std::mem::take(&mut wav.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::codec;
    use serde_json::{json, Value};

    #[test]
    fn authorized_flac_becomes_exactly_one_wav_slice_without_output_device() {
        let sample: Value = serde_json::from_str(include_str!(
            "../../../../../schema/fixtures/archive-playback.json"
        ))
        .unwrap();
        let number = |key: &str| sample[key].as_u64().unwrap() as usize;
        let (first, limit, count) = (number("first"), number("limit"), number("frames"));
        assert_eq!(number("sample_rate"), SAMPLE_RATE);
        let source: Vec<_> = (0..count)
            .map(|i| {
                if (first..limit).contains(&i) {
                    ((i % 991) as f32 - 490.0) / 700.0
                } else {
                    0.95
                }
            })
            .collect();
        let flac = codec::encode(&source).unwrap();
        let decoded = codec::decode(&flac).unwrap();
        let selection = Selection {
            id: "1".repeat(26),
            revision: "1".repeat(26),
            line: 0,
            grant: "a".repeat(64),
        };
        let packet = |grant: &str, from: usize, to: usize, data: &[u8]| {
            let mut result = serde_json::to_vec(
                &json!({ "codec": "flac", "grant": grant, "bytes": data.len(),
                "count": count, "first": from, "limit": to }),
            )
            .unwrap();
            result.push(b'\n');
            result.extend_from_slice(data);
            result
        };
        for case in sample["cases"].as_array().unwrap() {
            let grant = if case["name"] == "registered" {
                &selection.grant
            } else {
                "withdrawn"
            };
            let wav = audio(&packet(grant, first, limit, &flac), &selection);
            assert_eq!(wav.is_ok(), case["authorized"].as_bool().unwrap());
            if let Ok(wav) = wav {
                assert_eq!(wav, crate::transcribe::logic::wav(&decoded[first..limit]));
                assert_eq!(wav.len(), 44 + 2 * (limit - first));
            }
        }
        assert!(audio(&packet(&selection.grant, limit, first, &flac), &selection).is_err());
        assert!(audio(
            &packet(&selection.grant, first, count + 1, &flac),
            &selection
        )
        .is_err());
        assert!(audio(
            &packet(&selection.grant, first, limit, &flac[..flac.len() - 32]),
            &selection
        )
        .is_err());
    }
}
