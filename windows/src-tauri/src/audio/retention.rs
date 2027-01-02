//! Per-original decisions belong to the recording computer. Only expiry,
//! reclaim and controlled playback consult them. Worker policy stays unchanged.
use super::{
    logic::{parse_time, AudioError, AudioMetadata, AudioStatus, Track},
    recovery::allowed_by_policy,
    store::{recovery_stamp, reject_link, AudioStore, StoreError, MEETING_PROGRESS, TRANSCRIPT},
};
use crate::transcribe::worker::Sync;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs};

pub(crate) const RECEIPT: &str = "retention.enc";
type Result<T> = std::result::Result<T, StoreError>;

#[derive(Serialize)]
pub(crate) struct Status {
    pub version: String,
    pub kept: bool,
    pub days: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_end: Option<String>,
}

pub(crate) struct Change {
    pub version: String,
    pub keep: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Proof {
    device: String,
    recording: String,
    files: String,
    audio: String,
    pub(crate) grant: [u8; 16],
}

fn digest(value: impl Serialize) -> Result<String> {
    let encoded = serde_json::to_vec(&value).map_err(|_| StoreError::Crypto)?;
    Ok(crate::device::envelope::encode_base64url(&Sha256::digest(encoded)))
}

fn identity(meta: &AudioMetadata) -> Result<String> {
    // Omit mutable worker state such as the speaker and relisten indices.
    digest((&meta.id, &meta.t_start, &meta.t_end, &meta.transcript_device, &meta.segments, &meta.meeting_apps, &meta.meeting_periods))
}

pub(super) fn not_deleted(sync: &Sync, meta: &AudioMetadata) -> bool {
    !sync.delete_conversations.contains(&meta.id)
        && meta.t_end.as_deref().and_then(parse_time).is_some_and(|end| sync.purge_before.is_none_or(|at| end >= at))
}

impl AudioStore {
    fn audio_version(&self, meta: &AudioMetadata, verify: bool) -> Result<String> {
        // directory() validates every segment. Do that once, not once per clip.
        let dir = self.directory(meta)?;
        let mut hashes = Vec::with_capacity(meta.segments.len());
        for segment in &meta.segments {
            let path = dir.join(&segment.file);
            reject_link(&path)?;
            if verify {
                let (hash, samples) = self.read_recovery_segment(&mut fs::File::open(path)?)?;
                if samples.is_empty() { return Err(AudioError::InvalidMetadata.into()); }
                hashes.push(hash);
            } else {
                // A different ciphertext (even a damaged replacement) must
                // never inherit the previous original's retention.
                hashes.push(crate::device::envelope::encode_base64url(&Sha256::digest(fs::read(path)?)));
            }
        }
        digest(hashes)
    }

    // A stable file id and change time save decoding every retained recording
    // during every expiry pass. Verify the actual bytes if the stamps change.
    fn file_version(&self, meta: &AudioMetadata) -> Result<String> {
        let dir = self.directory(meta)?;
        let mut stamps = Vec::with_capacity(meta.segments.len());
        for segment in &meta.segments {
            let path = dir.join(&segment.file);
            reject_link(&path)?;
            let file = fs::File::open(path)?;
            let Some(stamp) = recovery_stamp(&file) else { return self.audio_version(meta, false) };
            stamps.push(stamp);
        }
        digest(stamps)
    }

    fn proof(&self, meta: &AudioMetadata, device: Option<&str>) -> Result<Option<Proof>> {
        if meta.status != AudioStatus::Done || meta.manually_recovered == Some(true)
            || meta.removing_original_audio == Some(true)
        {
            return Ok(None);
        }
        if self.cut_fenced(meta) { return Ok(None); }
        let proof = if crate::segment_cut::is_replaced(self, meta) {
            let Some(proof) = crate::segment_cut::remainder_proof(self, meta)? else { return Ok(None) };
            proof
        } else {
            let Some(bytes) = self.read_private(meta, RECEIPT)? else { return Ok(None) };
            serde_json::from_slice(&bytes).map_err(|_| StoreError::Crypto)?
        };
        if device.is_some_and(|id| id != proof.device)
            || meta.transcript_device.as_ref().is_some_and(|id| id != &proof.device)
            || proof.recording != identity(meta)?
        {
            return Ok(None);
        }
        let matches = proof.files == self.file_version(meta)? || proof.audio == self.audio_version(meta, false)?;
        Ok(matches.then_some(proof))
    }

    fn grant(&self, meta: &AudioMetadata, device: Option<&str>) -> Result<Option<[u8; 16]>> {
        Ok(self.proof(meta, device)?.map(|p| p.grant))
    }

    pub(crate) fn keep_after_cut(&self, meta: &AudioMetadata, device: &str) -> Option<Proof> {
        // Losing a receipt cannot block a user's explicit deletion.
        self.proof(meta, Some(device)).ok().flatten()
    }

    pub(crate) fn rebind_remainder(&self, meta: &AudioMetadata, proof: &mut Proof, hashes: &[[u8; 32]]) -> Result<()> {
        proof.files = self.file_version(meta).unwrap_or_default();
        proof.audio = digest(hashes.iter().map(|hash| crate::device::envelope::encode_base64url(hash)).collect::<Vec<_>>())?;
        proof.grant = rand::random();
        Ok(())
    }

    pub(super) fn kept_original(&self, meta: &AudioMetadata, device: Option<&str>) -> Result<bool> {
        Ok(self.grant(meta, device)?.is_some())
    }

    // The locators for explicit segment deletion still belong to the original.
    // A grant is not consent to keep speaker samples or queued processing.
    pub(super) fn expire_processing_data(&self, meta: &AudioMetadata) -> Result<()> {
        if meta.relisten.is_some() || meta.owner_pending.is_some() || meta.cut_registration_pending.is_some() {
            let mut clean = meta.clone();
            clean.relisten = None;
            clean.owner_pending = None;
            clean.cut_registration_pending = None;
            self.update_metadata(&clean)?;
        }
        let dir = self.directory(meta)?;
        let mut failure = None;
        for file in ["speakers.json", MEETING_PROGRESS, TRANSCRIPT, super::recovery::REQUEST_FILE] {
            let path = dir.join(file);
            if let Err(error) = reject_link(&path).and_then(|()| {
                if path.try_exists()? { fs::remove_file(path)?; }
                Ok(())
            }) {
                failure.get_or_insert(error);
            }
        }
        failure.map_or(Ok(()), Err)
    }

    /// The caller holds the backend switch guard and, for changes, the worker
    /// lease used by expiry, local reclaim and segment deletion.
    pub(crate) fn recording_retention(
        &self, meta: &AudioMetadata, device: &str, sync: &Sync, change: Option<Change>,
    ) -> Result<Option<Status>> {
        let dir = self.directory(meta)?;
        let invalid = || StoreError::Meta(AudioError::InvalidMetadata);
        if device.is_empty() || sync.retention_days > 365 || !not_deleted(sync, meta)
            || meta.status != AudioStatus::Done || meta.manually_recovered == Some(true)
            || meta.removing_original_audio == Some(true) || meta.transcript_device.as_deref().is_some_and(|d| d != device)
            || self.cut_fenced(meta)
            || self.read_metadata(&dir)? != *meta
            || meta.segments.iter().map(|s| &s.file).collect::<HashSet<_>>().len() != meta.segments.len()
        {
            return Err(invalid());
        }
        let sample = meta.segments.iter().find(|s| s.track == Track::Mic || meta.segment_in_meeting(s)).ok_or_else(invalid)?;
        let grant = self.grant(meta, Some(device))?;
        let remainder = crate::segment_cut::is_replaced(self, meta);
        // A newly selected fragment cannot extend the lives of its siblings.
        if remainder && grant.is_none() { return if change.is_none() { Ok(None) } else { Err(invalid()) }; }
        if grant.is_none() && !allowed_by_policy(sync, meta) && change.is_none() { return Ok(None); }
        let days = sync.retention_days;
        let recording = identity(meta)?;
        let files = self.file_version(meta)?;
        let status = |grant: Option<[u8; 16]>| -> Result<Status> {
            let version = digest((device, days, &recording, &files, grant))?;
            Ok(Status { version, kept: grant.is_some(), days, remaining_end: if remainder { meta.t_end.clone() } else { None } })
        };
        let current = status(grant)?;
        let Some(change) = change else {
            if self.recovery_segment(meta, &sample.file)?.1.is_empty() { return Err(invalid()); }
            return Ok(Some(current));
        };
        if current.version != change.version || current.kept == change.keep { return Err(invalid()); }
        if remainder {
            crate::segment_cut::release_remainder(self, meta, grant.ok_or_else(invalid)?)?;
            return Ok(None);
        } else if change.keep {
            if !allowed_by_policy(sync, meta) { return Err(invalid()); }
            let audio = self.audio_version(meta, true)?;
            if files != self.file_version(meta)? || self.read_metadata(&dir)? != *meta || !allowed_by_policy(sync, meta) {
                return Err(invalid());
            }
            let proof = Proof { device: device.into(), recording: recording.clone(), files: files.clone(), audio, grant: rand::random() };
            self.write_private(meta, RECEIPT, &serde_json::to_vec(&proof).map_err(|_| StoreError::Crypto)?)?;
        } else {
            fs::remove_file(dir.join(RECEIPT))?;
        }
        let saved = self.grant(meta, Some(device))?;
        if saved.is_some() != change.keep { return Err(invalid()); }
        if saved.is_none() && !allowed_by_policy(sync, meta) { return Ok(None); }
        Ok(Some(status(saved)?))
    }
}

#[cfg(test)]
pub(crate) fn keep_fixture(store: &AudioStore, meta: &AudioMetadata, device: &str) -> Status {
    let sync = Sync { retention_days: 0, purge_before: None, delete_conversations: vec![],
        voiceprint: None, sample_requests: vec![], relisten: false };
    let initial = store.recording_retention(meta, device, &sync, None).unwrap().unwrap();
    assert!(!initial.kept);
    let change = Change { version: initial.version, keep: true };
    let kept = store.recording_retention(meta, device, &sync, Some(change)).unwrap().unwrap();
    assert!(kept.kept);
    kept
}
