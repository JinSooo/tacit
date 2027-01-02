//! File replacement under a recording fence. The caller must hold the worker lock
//! and stop playback before preparing, and install the fragment index before unfencing.

use crate::audio::{
    codec,
    logic::{valid_id, valid_segment_file, AudioMetadata, AudioStatus, Track},
    store::{open, reject_link, replace_existing_atomic, seal_segment, AudioStore, StoreError},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io::{self, Write}, path::Path};

pub(crate) const JOURNAL: &str = ".cut-journal";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
enum Phase {
    Staging,
    Prepared,
    Blocked,
    Switched,
}

type Digest32 = [u8; 32];

#[derive(Deserialize, Serialize)]
struct Block {
    file: String,
    frames: [usize; 2],
    old: Digest32,
    replacement: Option<Digest32>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Cut {
    op: String,
    phase: Phase,
    blocks: Vec<Block>,
}

#[derive(Debug, thiserror::Error)]
pub(super) enum Error {
    #[error("audio cut cannot be verified")]
    NeedsReview,
    #[error("audio cut file: {0}")]
    Store(#[from] StoreError),
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        StoreError::Io(error).into()
    }
}

impl From<codec::CodecError> for Error {
    fn from(error: codec::CodecError) -> Self {
        StoreError::Codec(error).into()
    }
}

type Result<T> = std::result::Result<T, Error>;

fn checked_bytes(path: &Path) -> Result<Vec<u8>> {
    reject_link(path)?;
    Ok(fs::read(path)?)
}

pub(super) fn retry_sharing<T>(mut action: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for _ in 0..4 {
        match action() {
            Err(error) if sharing_violation(&error) => std::thread::sleep(std::time::Duration::from_millis(50)),
            result => return result,
        }
    }
    action()
}

pub(super) fn sharing_violation(error: &io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33))
}

fn digest(bytes: &[u8]) -> Digest32 {
    Sha256::digest(bytes).into()
}

fn stage_name(file: &str) -> String {
    format!(".cut-{file}")
}

fn stage_block(dir: &Path, key: &[u8; 32], block: &Block, original: &[u8]) -> Result<Digest32> {
    let mut pcm = codec::decode_pcm(&open(key, original, b"")?)?;
    pcm.get_mut(block.frames[0]..block.frames[1]).ok_or(Error::NeedsReview)?.fill(0);
    let stage = dir.join(stage_name(&block.file));
    let replacement = seal_segment(key, &codec::encode_pcm(&pcm)?)?;
    // The journal does not publish the stage until every file is durable.
    // An interrupted write can reuse this same name.
    reject_link(&stage)?;
    let mut file = fs::File::create(&stage)?;
    file.write_all(&replacement)?;
    file.sync_all()?;
    drop(file);
    flush_directory(dir)?;
    let staged = checked_bytes(&stage)?;
    if codec::decode_pcm(&open(key, &staged, b"")?)? != pcm {
        return Err(Error::NeedsReview);
    }
    Ok(digest(&staged))
}

pub(super) fn flush_directory(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    fs::File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir; // MoveFileExW uses write-through; directories cannot be flushed on Windows.
    Ok(())
}

pub(super) fn frame_range(start: i64, count: usize, cut: [i64; 2]) -> Result<Option<[usize; 2]>> {
    let n = i128::try_from(count).map_err(|_| Error::NeedsReview)?;
    // Keep these anchors identical to transcription registration. The last
    // half-microsecond of an odd-length block is rounded up on the wire.
    let length = (n * 125 + 1) / 2;
    if length == 0 {
        return Err(Error::NeedsReview);
    }
    let lower = (i128::from(cut[0]) - i128::from(start)).clamp(0, length);
    let upper = (i128::from(cut[1]) - i128::from(start)).clamp(0, length);
    Ok((lower < upper).then(|| [(lower * n / length) as usize, ((upper * n + length - 1) / length) as usize]))
}

impl Cut {
    fn save(&self, store: &AudioStore, meta: &AudioMetadata) -> Result<()> {
        let encoded = serde_json::to_vec(self).map_err(|_| Error::NeedsReview)?;
        store.write_private(meta, JOURNAL, &encoded)?;
        flush_directory(&store.directory(meta)?)?;
        Ok(())
    }

    pub(super) fn load(store: &AudioStore, meta: &AudioMetadata) -> Result<Option<Self>> {
        let Some(bytes) = store.read_private(meta, JOURNAL)? else { return Ok(None) };
        let cut: Self = serde_json::from_slice(&bytes).map_err(|_| Error::NeedsReview)?;
        let mut files = std::collections::HashSet::new();
        if !valid_id(&cut.op) || cut.blocks.is_empty() || cut.blocks.iter().any(|block| {
            block.frames[0] >= block.frames[1] || !files.insert(&block.file)
                || !meta.segments.iter().any(|segment| segment.file == block.file)
        }) {
            return Err(Error::NeedsReview);
        }
        Ok(Some(cut))
    }

    pub(super) fn prepare(
        store: &AudioStore, meta: &AudioMetadata, op: &str, range: [i64; 2], checkpoint: &mut impl FnMut(),
    ) -> Result<Self> {
        if !valid_id(op) || range[0] >= range[1] || meta.status != AudioStatus::Done || meta.meeting_periods.is_none() {
            return Err(Error::NeedsReview);
        }
        let dir = store.directory(meta)?;
        // A file absent from the capture manifest has no authenticated clock.
        // It could contain a second copy of the samples the user is deleting.
        for entry in fs::read_dir(&dir)? {
            let name = entry?.file_name();
            let Some(name) = name.to_str() else { continue };
            let is_audio = |name: &str| [Track::Mic, Track::Sys].iter().any(|&track| valid_segment_file(name, track));
            let abandoned_audio = name.strip_prefix('.').and_then(|name| name.split_once(".enc."))
                .is_some_and(|(stem, suffix)| suffix.ends_with(".tmp") && is_audio(&format!("{stem}.enc")));
            if abandoned_audio || is_audio(name) && !meta.segments.iter().any(|segment| segment.file == name) {
                return Err(Error::NeedsReview);
            }
        }
        let mut blocks = Vec::new();
        for segment in &meta.segments {
            let start = segment.sample_start_us.ok_or(Error::NeedsReview)?;
            let original = checked_bytes(&dir.join(&segment.file))?;
            let pcm = codec::decode_pcm(&open(store.key(), &original, b"")?)?;
            if let Some(frames) = frame_range(start, pcm.len(), range)? {
                blocks.push(Block { file: segment.file.clone(), frames, old: digest(&original), replacement: None });
            }
        }
        if blocks.is_empty() {
            return Err(Error::NeedsReview);
        }
        let mut cut = match Self::load(store, meta)? {
            Some(cut) if cut.op == op && matches!(cut.phase, Phase::Staging | Phase::Prepared)
                && cut.blocks.iter().map(|b| (&b.file, b.frames, b.old)).eq(blocks.iter().map(|b| (&b.file, b.frames, b.old))) => cut,
            Some(_) => return Err(Error::NeedsReview),
            None => {
                let cut = Self { op: op.into(), phase: Phase::Staging, blocks };
                cut.save(store, meta)?;
                checkpoint();
                cut
            }
        };
        if cut.phase == Phase::Prepared {
            cut.verify_stages(&dir)?;
            return Ok(cut);
        }
        for block in &mut cut.blocks {
            let original = checked_bytes(&dir.join(&block.file))?;
            if digest(&original) != block.old {
                return Err(Error::NeedsReview);
            }
            block.replacement = Some(stage_block(&dir, store.key(), block, &original)?);
            checkpoint();
        }
        cut.phase = Phase::Prepared;
        cut.save(store, meta)?;
        checkpoint();
        Ok(cut)
    }

    fn verify_stages(&self, dir: &Path) -> Result<()> {
        for block in &self.blocks {
            let staged = checked_bytes(&dir.join(stage_name(&block.file)))?;
            if block.replacement != Some(digest(&staged)) {
                return Err(Error::NeedsReview);
            }
        }
        Ok(())
    }

    pub(super) fn samples<'a>(&'a self, meta: &'a AudioMetadata) -> impl Iterator<Item = (String, [usize; 2])> + 'a {
        meta.segments.iter().enumerate().filter_map(move |(index, segment)| {
            let block = self.blocks.iter().find(|block| block.file == segment.file)?;
            Some((format!("{}-{index}", segment.track.prefix()), block.frames))
        })
    }

    pub(super) fn belongs_to(&self, op: &str) -> bool { self.op == op }

    pub(super) fn is_staging(&self) -> bool { self.phase == Phase::Staging }

    pub(super) fn proof(&self) -> Result<String> {
        if self.phase != Phase::Prepared {
            return Err(Error::NeedsReview);
        }
        let bytes = serde_json::to_vec(self).map_err(|_| Error::NeedsReview)?;
        Ok(crate::device::envelope::encode_base64url(&digest(&bytes)))
    }

    pub(super) fn switch(&mut self, store: &AudioStore, meta: &AudioMetadata, checkpoint: &mut impl FnMut()) -> Result<()> {
        let dir = store.directory(meta)?;
        if self.phase == Phase::Prepared {
            // Persist the decision before the first old ciphertext can be destroyed.
            self.phase = Phase::Blocked;
            self.save(store, meta)?;
            checkpoint();
        }
        if !matches!(self.phase, Phase::Blocked | Phase::Switched) {
            return Err(Error::NeedsReview);
        }
        let mut pending = Vec::new();
        let mut rebuilt = false;
        for block in &mut self.blocks {
            let active = checked_bytes(&dir.join(&block.file))?;
            let hash = digest(&active);
            if block.replacement == Some(hash) {
                continue;
            }
            if self.phase != Phase::Blocked || hash != block.old {
                return Err(Error::NeedsReview);
            }
            let stage = dir.join(stage_name(&block.file));
            let checksum = match checked_bytes(&stage) {
                Ok(staged) => Some(digest(&staged)),
                Err(Error::Store(StoreError::Io(error))) if error.kind() == io::ErrorKind::NotFound => None,
                Err(error) => return Err(error),
            };
            if checksum.is_none() || block.replacement != checksum {
                // The original is still authenticated, so a damaged candidate
                // can be recreated without publishing the old generation.
                block.replacement = Some(stage_block(&dir, store.key(), block, &active)?);
                rebuilt = true;
            }
            pending.push(block.file.clone());
        }
        if rebuilt {
            self.save(store, meta)?;
            checkpoint();
        }
        for file in pending {
            retry_sharing(|| replace_existing_atomic(&dir.join(stage_name(&file)), &dir.join(&file)))?;
            flush_directory(&dir)?;
            checkpoint();
        }
        // A committed cut replaces the original root. The replacement records
        // cannot inherit the original speaker's voiceprint.
        store.forget_voices(&meta.id)?;
        self.phase = Phase::Switched;
        self.save(store, meta)?;
        checkpoint();
        Ok(())
    }

    pub(super) fn abort(self, store: &AudioStore, meta: &AudioMetadata) -> Result<()> {
        if !matches!(self.phase, Phase::Staging | Phase::Prepared) {
            return Err(Error::NeedsReview);
        }
        let dir = store.directory(meta)?;
        for block in &self.blocks {
            if digest(&checked_bytes(&dir.join(&block.file))?) != block.old {
                return Err(Error::NeedsReview);
            }
        }
        for block in &self.blocks {
            match fs::remove_file(dir.join(stage_name(&block.file))) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(error.into()),
            }
        }
        flush_directory(&dir)?;
        fs::remove_file(dir.join(JOURNAL))?;
        flush_directory(&dir)?;
        Ok(())
    }

    pub(super) fn finish(self, store: &AudioStore, meta: &AudioMetadata) -> Result<()> {
        if self.phase != Phase::Switched {
            return Err(Error::NeedsReview);
        }
        let dir = store.directory(meta)?;
        for block in &self.blocks {
            if block.replacement != Some(digest(&checked_bytes(&dir.join(&block.file))?)) {
                return Err(Error::NeedsReview);
            }
        }
        fs::remove_file(dir.join(JOURNAL))?;
        flush_directory(&dir)?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;
