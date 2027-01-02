//! One authenticated file per original. It belongs to the active device's
//! audio root, outside of the day folders subject to recording retention.
use super::{
    fs, logic, open, reject_link, seal, write_with_temporary_file, AudioError, AudioMetadata, AudioStatus, AudioStore,
    StoreError,
};
use crate::audio::familiar::valid_name;
use crate::transcribe::logic::unit;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct SavedVoice {
    pub id: String,
    pub reference: String,
    pub device: String,
    pub participant: String,
    pub name: String,
    pub start: String,
    pub anchor: usize,
    pub seconds: usize,
    pub vector: Vec<f32>,
}

fn filename(reference: &str) -> Result<String, StoreError> {
    if !logic::valid_id(reference) {
        return Err(AudioError::InvalidPath.into());
    }
    Ok(format!("familiar-{reference}.enc"))
}

impl AudioStore {
    fn read_voices(&self, reference: &str) -> Result<Vec<SavedVoice>, StoreError> {
        let file = filename(reference)?;
        let path = self.root.join(&file);
        reject_link(&path)?;
        if !path.try_exists()? {
            return Ok(vec![]);
        }
        let data = open(&self.key, &fs::read(path)?, file.as_bytes())?;
        let rows: Vec<SavedVoice> = serde_json::from_slice(&data).map_err(|_| StoreError::Crypto)?;
        if rows.iter().any(|v| {
            v.reference != reference
                || !logic::valid_id(&v.id)
                || !valid_name(&v.name)
                || v.vector.len() != 512
                || unit(&v.vector).is_empty()
        }) {
            return Err(StoreError::Crypto);
        }
        Ok(rows)
    }

    pub(crate) fn saved_voices(&self) -> Result<Vec<SavedVoice>, StoreError> {
        let mut rows = vec![];
        for entry in fs::read_dir(&self.root)? {
            let name = entry?.file_name();
            let Some(reference) = name
                .to_str()
                .and_then(|n| n.strip_prefix("familiar-")?.strip_suffix(".enc"))
            else {
                continue;
            };
            rows.extend(self.read_voices(reference)?);
        }
        rows.sort_by(|a, b| {
            logic::parse_time(&b.start)
                .partial_cmp(&logic::parse_time(&a.start))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        Ok(rows)
    }

    fn write_voices(&self, reference: &str, rows: &[SavedVoice]) -> Result<(), StoreError> {
        let file = filename(reference)?;
        let path = self.root.join(&file);
        reject_link(&path)?;
        // The exclusive cleanup lease permits a deterministic staging path.
        // Revoke unpublished copies left by an interrupted write too.
        let temp = path.with_extension("enc.next");
        reject_link(&temp)?;
        if temp.try_exists()? {
            fs::remove_file(&temp)?;
        }
        if rows.is_empty() {
            if path.try_exists()? {
                fs::remove_file(&path)?;
            }
        } else {
            let data = serde_json::to_vec(rows).map_err(|_| StoreError::Crypto)?;
            write_with_temporary_file(&path, temp, &seal(&self.key, &data, file.as_bytes())?)?;
        }
        Ok(())
    }

    /// All writers use the existing audio worker/cleanup lease. Re-read the
    /// recording after inference in case a cut has already replaced the source.
    pub(crate) fn remember_voice(&self, meta: &AudioMetadata, mut row: SavedVoice) -> Result<(), StoreError> {
        let current = self.read_metadata(&self.directory(meta)?)?;
        if row.reference != meta.id
            || !valid_name(&row.name)
            || !logic::valid_id(&row.id)
            || current.status != AudioStatus::Done
            || current.removing_original_audio == Some(true)
            || current.segments != meta.segments
            || self.cut_fenced(meta)
            || crate::segment_cut::is_replaced(self, meta)
        {
            return Err(AudioError::InvalidMetadata.into());
        }
        row.vector = unit(&row.vector);
        if row.vector.len() != 512 {
            return Err(AudioError::InvalidMetadata.into());
        }
        let mut rows = self.read_voices(&meta.id)?;
        if let Some(old) = rows.iter().find(|v| v.participant == row.participant) {
            return if old.name == row.name && old.device == row.device {
                Ok(())
            } else {
                Err(StoreError::Busy)
            };
        }
        rows.push(row);
        self.write_voices(&meta.id, &rows)
    }

    /// Under the cleanup lease. Never change a label the user hasn't seen,
    /// or recreate a sample removed along with its source.
    pub(crate) fn edit_voice(
        &self,
        id: &str,
        device: &str,
        expected: &str,
        replacement: Option<&str>,
    ) -> Result<(), StoreError> {
        if replacement.is_some_and(|name| !valid_name(name)) {
            return Err(AudioError::InvalidMetadata.into());
        }
        let Some(found) = self.saved_voices()?.into_iter().find(|v| v.id == id && v.device == device) else {
            return if replacement.is_none() { Ok(()) } else { Err(StoreError::Busy) };
        };
        let mut rows = self.read_voices(&found.reference)?;
        let i = rows
            .iter()
            .position(|v| v.id == id && v.device == device && v.name == expected)
            .ok_or(StoreError::Busy)?;
        if let Some(name) = replacement {
            rows[i].name = name.to_owned();
        } else {
            rows.remove(i);
        }
        self.write_voices(&found.reference, &rows)
    }

    pub(crate) fn forget_voices(&self, reference: &str) -> Result<(), StoreError> {
        self.write_voices(reference, &[])
    }
}
