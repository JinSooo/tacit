//! The parent owns this transfer's scratch space. A killed Bun process
//! cannot run its own finally block.
use crate::{config::is_redirected, local_storage::allocation, transcribe::quality::Model};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(super) fn staging_name(name: &str) -> bool {
    let download = name.strip_prefix(".download-");
    let Some(suffix) = download.or_else(|| name.strip_prefix(".tied-")) else {
        return false;
    };
    (suffix.len() == 6 && suffix.bytes().all(|c| c.is_ascii_alphanumeric()))
        || (download.is_some()
            && suffix.len() == 32
            && suffix
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()))
}

fn check_directory(path: &Path) -> io::Result<()> {
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() || is_redirected(&meta) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

pub(super) struct DownloadStage<'a> {
    pub id: String,
    directory: PathBuf,
    model: &'a Model,
    #[cfg(windows)]
    guard: Option<fs::File>,
}

impl<'a> DownloadStage<'a> {
    pub fn create(root: &Path, model: &'a Model) -> io::Result<Self> {
        check_directory(root)?;
        let models = root.join("models");
        let preset = models.join(&model.directory);
        for path in [&models, &preset] {
            match fs::create_dir(path) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => check_directory(path)?,
                result => result?,
            }
        }
        let id = format!("{:032x}", rand::random::<u128>());
        let directory = preset.join(format!(".download-{id}"));
        fs::create_dir(&directory)?;
        // Do not let the staging directory be moved or replaced during the download.
        #[cfg(windows)]
        let guard = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
                FILE_SHARE_WRITE,
            };
            fs::OpenOptions::new()
                .access_mode(0)
                .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
                .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
                .open(&directory)?
        };
        Ok(Self {
            id,
            directory,
            model,
            #[cfg(windows)]
            guard: Some(guard),
        })
    }
}

impl Drop for DownloadStage<'_> {
    fn drop(&mut self) {
        if self
            .directory
            .ancestors()
            .take(4)
            .any(|path| check_directory(path).is_err())
        {
            return;
        }
        // Optional ASR downloads are flat. Never walk a directory, guess another
        // transfer's id, remove unknown entries or follow a link.
        for name in self
            .model
            .files
            .iter()
            .map(|f| f.file.as_str())
            .chain(["weights"])
        {
            let path = self.directory.join(name);
            let Ok(meta) = path.symlink_metadata() else {
                continue;
            };
            if meta.is_file()
                && !is_redirected(&meta)
                && allocation(&path, &meta).is_ok_and(|a| a.links == 1)
            {
                let _ = fs::remove_file(path);
            }
        }
        #[cfg(windows)]
        drop(self.guard.take());
        let _ = fs::remove_dir(&self.directory);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcribe::quality::Quality;

    #[test]
    fn staging_names_match_the_desktop_fixture() {
        let cases: Vec<(String, bool)> = serde_json::from_str(include_str!(
            "../../../../schema/fixtures/desktop-model-staging.json"
        ))
        .unwrap();
        for (name, allowed) in cases {
            assert_eq!(staging_name(&name), allowed, "{name}");
        }
    }

    #[test]
    fn cancellation_discards_only_this_transfer_and_never_unlinks_foreign_files() {
        let root = tempfile::tempdir().unwrap();
        let model = Quality::Precise.model().unwrap();
        let stage = DownloadStage::create(root.path(), model).unwrap();
        let other = DownloadStage::create(root.path(), model).unwrap();
        let name = &model.files[0].file;
        let partial = stage.directory.join(name);
        let compact = stage.directory.join("weights");
        let independent = other.directory.join(name);
        let unrelated = other.directory.join("other");
        let linked = other.directory.join("weights");
        fs::write(&partial, b"interrupted").unwrap();
        fs::write(&compact, b"unfinished").unwrap();
        fs::write(&independent, b"still active").unwrap();
        fs::write(&unrelated, b"keep").unwrap();
        fs::hard_link(&unrelated, &linked).unwrap();
        drop(stage);
        assert!(!partial.parent().unwrap().exists());
        assert_eq!(fs::read(&independent).unwrap(), b"still active");
        drop(other);
        assert!(!independent.exists());
        assert_eq!(fs::read(&unrelated).unwrap(), b"keep");
        assert!(linked.exists());
    }
}
