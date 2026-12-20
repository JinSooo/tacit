use crate::audio::{logic::{AudioMetadata, AudioStatus, Track}, store::AudioStore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

use super::{logic::TranscriptLine, worker::{Hub, WorkerError}};

pub(super) const PATH: &str = "/v1/audio/cut/register";
pub(crate) const LOCATORS: &str = ".cut-lines";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Locator {
    pub index: usize,
    pub file: String,
    pub frames: [usize; 2],
}

#[derive(Deserialize, Serialize)]
struct Proof {
    origin: String,
    device: String,
    body_digest: [u8; 32],
    lines: Vec<Locator>,
}

pub(crate) fn micros(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text).ok().map(|date| date.timestamp_micros())
}

pub(crate) fn save(store: &AudioStore, meta: &AudioMetadata, device: &str, body: &str, lines: &[TranscriptLine]) -> bool {
    // An accepted transcript is necessary, but legacy blocks lack a sample clock.
    if meta.meeting_periods.is_none() || lines.is_empty() || body.split('\n').count() != lines.len() || meta.segments.iter().any(|s| s.sample_start_us.is_none()) {
        return false;
    }
    let Some(lines) = lines.iter().enumerate().map(|(index, line)| {
        let count = (line.clip_seconds? * 16_000.0).round() as usize;
        let end = line.first_frame.checked_add(count)?;
        (count > 0).then(|| Locator { index, file: line.segment.file.clone(), frames: [line.first_frame, end] })
    }).collect::<Option<Vec<_>>>() else { return false };
    let proof = Proof { origin: meta.id.clone(), device: device.into(), body_digest: Sha256::digest(body.as_bytes()).into(), lines };
    serde_json::to_vec(&proof).is_ok_and(|bytes| store.write_private(meta, LOCATORS, &bytes).is_ok())
}

fn read_proof(store: &AudioStore, meta: &AudioMetadata) -> Result<Option<Proof>, crate::audio::store::StoreError> {
    store.read_private(meta, LOCATORS).map(|bytes| bytes.and_then(|bytes| serde_json::from_slice(&bytes).ok()))
}

pub(crate) fn refinement_locators(store: &AudioStore, meta: &AudioMetadata, device: &str, body: &str) -> Option<Vec<Locator>> {
    let proof = read_proof(store, meta).ok()??;
    let digest: [u8; 32] = Sha256::digest(body.as_bytes()).into();
    (proof.device == device && proof.origin == meta.id && proof.body_digest == digest).then_some(proof.lines)
}

pub(crate) fn cut_locators(store: &AudioStore, meta: &AudioMetadata, device: &str) -> Option<Vec<Locator>> {
    let proof = read_proof(store, meta).ok()??;
    (proof.device == device && proof.origin == meta.id).then_some(proof.lines)
}

pub(super) fn has_accepted_proof(store: &AudioStore, meta: &AudioMetadata, device: &str) -> bool {
    meta.meeting_periods.is_some() && read_proof(store, meta).is_ok_and(|proof| {
        proof.is_some_and(|proof| proof.device == device && proof.origin == meta.id && !proof.lines.is_empty())
    })
}

fn frame_time(start: i64, end: i64, count: i64, frame: usize, round_up: bool) -> Option<i64> {
    let frame = i64::try_from(frame).ok()?;
    if frame > count || count <= 0 || end <= start {
        return None;
    }
    // Inverse of outward frame rounding: round the line inward on the same clock.
    let numerator = i128::from(frame) * i128::from(end - start);
    let divisor = i128::from(count);
    Some(start + if round_up { (numerator + divisor - 1) / divisor } else { numerator / divisor } as i64)
}

fn registration(store: &AudioStore, meta: &AudioMetadata, proof: &Proof) -> Option<Value> {
    let epoch = micros(&meta.t_start)?;
    let finish = micros(meta.t_end.as_deref()?)?.checked_sub(epoch)?;
    let mut blocks = HashMap::new();
    let mut tracks = Vec::new();
    let mut manifest_blocks = Vec::new();
    let mut end_us = finish;
    for (index, segment) in meta.segments.iter().enumerate() {
        let start = segment.sample_start_us?.checked_sub(epoch)?;
        let (digest, samples) = store.cut_mapping_segment(meta, &segment.file).ok()?;
        let count = i64::try_from(samples.len()).ok()?;
        // At 16 kHz each captured frame occupies 62.5 microseconds.
        let end = start.checked_add(count.checked_mul(125)?.checked_add(1)? / 2)?;
        if start < 0 || start >= end || blocks.insert(segment.file.as_str(), (segment.track, start, end, count)).is_some() {
            return None;
        }
        end_us = end_us.max(end);
        let id = format!("{}-{index}", segment.track.prefix());
        tracks.push(json!({ "id": id, "anchors": [[start, 0], [end, count]] }));
        manifest_blocks.push(json!([segment, digest, count]));
    }
    let mut track_end = HashMap::<Track, i64>::new();
    let mut previous = 0;
    let mut lines = Vec::new();
    for (index, locator) in proof.lines.iter().enumerate() {
        let &(track, start, end, count) = blocks.get(locator.file.as_str())?;
        let lower = frame_time(start, end, count, locator.frames[0], true)?;
        let upper = frame_time(start, end, count, locator.frames[1], false)?;
        if locator.index != index || lower < previous || lower < *track_end.get(&track).unwrap_or(&0) || lower >= upper {
            return None;
        }
        previous = lower;
        track_end.insert(track, upper);
        lines.push(json!({ "line": index, "span": [lower, upper] }));
    }
    if lines.is_empty() || end_us - finish > 1_000_000 { return None; }
    let manifest = Sha256::digest(serde_json::to_vec(&json!([
        meta.id, meta.t_start, meta.t_end, 0, manifest_blocks, proof
    ])).ok()?);
    Some(json!({
        "v": 1, "capability": "audio_cut_v1", "origin": meta.id, "root": meta.id, "generation": 0,
        "start": epoch.to_string(), "span": [0, end_us], "lines": lines, "tracks": tracks,
        "manifest": crate::device::envelope::encode_base64url(&manifest),
    }))
}

pub(crate) fn segment_mapping(store: &AudioStore, meta: &AudioMetadata, device: &str) -> Option<Value> {
    if meta.removing_original_audio == Some(true) { return None; }
    if meta.status != AudioStatus::Done || meta.meeting_periods.is_none() || meta.transcript_device.as_deref() != Some(device) {
        return None;
    }
    let proof = read_proof(store, meta).ok()??;
    (proof.device == device && proof.origin == meta.id).then(|| registration(store, meta, &proof)).flatten()
}

pub(super) async fn send(store: &AudioStore, hub: &impl Hub, meta: &mut AudioMetadata, device: &str) {
    if meta.removing_original_audio == Some(true) || store.cut_fenced(meta)
        || meta.status != AudioStatus::Done || meta.cut_registration_pending != Some(true)
        || meta.transcript_device.as_deref() != Some(device)
    {
        return;
    }
    let Ok(proof) = read_proof(store, meta) else { return };
    let body = proof.filter(|proof| proof.device == device && proof.origin == meta.id).and_then(|proof| registration(store, meta, &proof));
    let rejected = if let Some(body) = body {
        match hub.post(PATH, body).await {
            Ok(reply) if reply["registered"] == true => false,
            Err(WorkerError::Http(400 | 404 | 409)) => true,
            _ => return,
        }
    } else {
        true
    };
    if rejected { eprintln!("segment registration rejected"); }
    let mut completed = meta.clone();
    completed.cut_registration_pending = None;
    if store.update_metadata(&completed).is_ok() {
        *meta = completed;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{codec, logic::AudioSegment};

    #[test]
    fn windows_wire_fixture_uses_retained_frames_and_two_independent_clocks() {
        let dir = tempfile::tempdir().unwrap();
        let store = AudioStore::with_key(dir.path(), [17; 32]).unwrap();
        let fixture: Value = serde_json::from_str(include_str!("../../../../schema/fixtures/segment-delete.json")).unwrap();
        let wire = &fixture["windowsRegistration"]["body"];
        let epoch = 1_800_000_000.0;
        let mut meta = AudioMetadata::with_id(wire["origin"].as_str().unwrap().into(), epoch);
        meta.t_start = "2027-01-15T08:00:00Z".into();
        meta.t_end = Some("2027-01-15T08:00:03Z".into());
        meta.status = AudioStatus::Done;
        meta.meeting_periods = Some(Vec::new());
        let mut speech = Vec::new();
        for (track, start, count, first, frames) in [
            (Track::Mic, 0.125, 44_000, 1_000, 32_000),
            (Track::Sys, 0.375, 48_001, 0, 48_001),
        ] {
            let file = format!("{}-0001.enc", track.prefix());
            let segment = AudioSegment::new(file.clone(), track, epoch + start, epoch + start + count as f64 / 16_000.0, -18.0);
            meta.segments.push(segment.clone());
            store.write_metadata(&meta).unwrap();
            store.write_segment(&meta, &file, &codec::encode(&vec![0.1; count]).unwrap()).unwrap();
            let mut line = TranscriptLine::new(segment, "", "纸板放在木架上。");
            line.first_frame = first;
            line.clip_seconds = Some(frames as f64 / 16_000.0);
            speech.push(line);
        }
        let body = fixture["windowsRegistration"]["transcript"].as_str().unwrap();
        assert!(save(&store, &meta, "win-abcdefgh", body, &speech));
        let raw = store.read_private(&meta, LOCATORS).unwrap().unwrap();
        let proof: Proof = serde_json::from_slice(&raw).unwrap();
        assert_eq!(proof.lines[0].frames, [1000, 33000]);
        let mut actual = registration(&store, &meta, &proof).unwrap();
        assert_eq!(actual["manifest"].as_str().unwrap().len(), 43);
        // The seal nonce changes the ciphertext digest on each run.
        actual["manifest"] = wire["manifest"].clone();
        assert_eq!(&actual, wire);
        meta.meeting_periods = None;
        assert!(!save(&store, &meta, "win-abcdefgh", body, &speech));
    }
}
