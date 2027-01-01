//! Metadata only. Inventory is independent of the saved-transcript checks used for removal.
use crate::config::is_redirected;
use serde::Serialize;
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};
use tokio::sync::broadcast;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
enum Category {
    Models,
    History,
    Audio,
    #[serde(rename = "remoteAudio")]
    RemoteAudio,
    Frames,
    Imports,
    Other,
}

fn classify(name: &str, directory: bool) -> Category {
    match (name, directory) {
        ("models", true) => Category::Models,
        ("audio", true) => Category::Audio,
        ("visual-frames", true) => Category::Frames,
        ("imported-media", true) => Category::Imports,
        ("history.db" | "history.db-wal" | "history.db-shm" | "history.db-journal", false) => {
            Category::History
        }
        _ => Category::Other,
    }
}

pub(crate) struct Allocation {
    pub identity: (u64, u64),
    pub links: u64,
    pub bytes: u64,
}

#[cfg(unix)]
pub(crate) fn allocation(_: &Path, metadata: &fs::Metadata) -> io::Result<Allocation> {
    use std::os::unix::fs::MetadataExt;
    Ok(Allocation {
        identity: (metadata.dev(), metadata.ino()),
        links: metadata.nlink(),
        bytes: metadata.blocks() * 512,
    })
}

#[cfg(windows)]
pub(crate) fn allocation(path: &Path, _: &fs::Metadata) -> io::Result<Allocation> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    let file = fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)?;
    allocation_for_handle(&file)
}

#[cfg(windows)]
pub(crate) fn allocation_for_handle(file: &fs::File) -> io::Result<Allocation> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FileStandardInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_STANDARD_INFO,
    };

    let handle = HANDLE(file.as_raw_handle());
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut standard = FILE_STANDARD_INFO::default();
    // The same live handle supplies the identity and allocation. No read of the contents.
    unsafe {
        GetFileInformationByHandle(handle, &mut info).map_err(|_| io::Error::last_os_error())?;
        GetFileInformationByHandleEx(
            handle,
            FileStandardInfo,
            (&mut standard as *mut FILE_STANDARD_INFO).cast(),
            std::mem::size_of::<FILE_STANDARD_INFO>() as u32,
        )
        .map_err(|_| io::Error::last_os_error())?;
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 || standard.Directory.as_bool() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Allocation {
        identity: (
            u64::from(info.dwVolumeSerialNumber),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        ),
        links: u64::from(standard.NumberOfLinks),
        bytes: standard
            .AllocationSize
            .try_into()
            .map_err(|_| io::ErrorKind::InvalidData)?,
    })
}

#[derive(Clone, Default, Serialize)]
pub(crate) struct Usage {
    total: u64,
    groups: HashMap<Category, u64>,
}

fn scan(root: &Path) -> io::Result<Usage> {
    let mut usage = Usage::default();
    let mut linked = HashMap::<_, (Category, u64)>::new();
    let mut pending = vec![(root.to_owned(), None)];
    while let Some((dir, parent)) = pending.pop() {
        let binding = dir.parent() == Some(root)
            && dir
                .file_name()
                .and_then(|s| s.to_str())
                .and_then(|s| s.strip_prefix("remote-"))
                .is_some_and(|id| {
                    id.len() == 26 && id.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
                });
        // A directory can be replaced after its parent was listed.
        match dir.symlink_metadata() {
            Ok(m) if m.is_dir() && !is_redirected(&m) => (),
            Ok(_) => return Err(io::ErrorKind::InvalidInput.into()),
            Err(e) if parent.is_some() && e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        }
        let entries = match fs::read_dir(&dir) {
            Err(e) if parent.is_some() && e.kind() == io::ErrorKind::NotFound => continue,
            result => result?,
        };
        for item in entries {
            let path = item?.path();
            let metadata = match path.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                result => result?,
            };
            if is_redirected(&metadata) {
                continue;
            }
            let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            let category = if binding
                && metadata.is_dir()
                && name
                    .strip_prefix("audio-generation-")
                    .is_some_and(|n| n.parse::<u64>().is_ok_and(|v| v > 0 && v.to_string() == n))
            {
                Category::RemoteAudio
            } else {
                parent.unwrap_or_else(|| classify(name, metadata.is_dir()))
            };
            if metadata.is_dir() {
                pending.push((path, Some(category)));
            } else if metadata.is_file() {
                let file = match allocation(&path, &metadata) {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    result => result?,
                };
                if file.links > 1 {
                    // Prefer the named category to an alias in Other, in any walk order.
                    linked
                        .entry(file.identity)
                        .and_modify(|entry| entry.0 = entry.0.min(category))
                        .or_insert((category, file.bytes));
                    continue;
                }
                *usage.groups.entry(category).or_default() += file.bytes;
                usage.total += file.bytes;
            }
        }
    }
    for (category, bytes) in linked.into_values() {
        *usage.groups.entry(category).or_default() += bytes;
        usage.total += bytes;
    }
    Ok(usage)
}

pub(crate) async fn local_usage(
    state: tauri::State<'_, std::sync::Arc<crate::AppState>>,
) -> Result<Usage, String> {
    request_usage(state.paths.data_dir.clone(), scan).await
}

const UNAVAILABLE: &str = "local_space_unavailable";
struct PendingScan {
    reply: broadcast::Sender<Result<Usage, &'static str>>,
    changed: bool,
}

static SCANS: LazyLock<Mutex<HashMap<PathBuf, PendingScan>>> = LazyLock::new(Mutex::default);

pub(crate) fn usage_changed(root: &Path) {
    if let Some(scan) = SCANS.lock().unwrap().get_mut(root) {
        scan.changed = true;
    }
}

// A reader can go away without stopping spawn_blocking. The worker owns its
// slot until the walk ends, so a reopened window joins it even in that gap.
fn request_usage(
    root: PathBuf,
    walk: impl Fn(&Path) -> io::Result<Usage> + Clone + Send + 'static,
) -> impl std::future::Future<Output = Result<Usage, String>> {
    let mut scans = SCANS.lock().unwrap();
    let mut reader = if let Some(pending) = scans.get(&root) {
        pending.reply.subscribe()
    } else {
        let (reply, reader) = broadcast::channel(1);
        scans.insert(
            root.clone(),
            PendingScan {
                reply,
                changed: false,
            },
        );
        tokio::spawn(async move {
            loop {
                let (dir, walk) = (root.clone(), walk.clone());
                let result = tokio::task::spawn_blocking(move || walk(&dir))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .ok_or(UNAVAILABLE);
                let mut scans = SCANS.lock().unwrap();
                let pending = scans.get_mut(&root).unwrap();
                // Discard an estimate that straddled cleanup. All readers
                // wait for one new walk, never for overlapping full scans.
                if std::mem::take(&mut pending.changed) && pending.reply.receiver_count() > 0 {
                    continue;
                }
                let _ = pending.reply.send(result);
                scans.remove(&root);
                break;
            }
        });
        reader
    };
    async move {
        reader
            .recv()
            .await
            .map_err(|_| UNAVAILABLE)?
            .map_err(str::to_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[tokio::test]
    async fn reopening_joins_the_running_walk_even_if_the_first_reader_was_dropped() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("history.db"), vec![4; 8192]).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let (entered, mut starts) = tokio::sync::mpsc::unbounded_channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let blocked = Arc::new(Mutex::new(blocked));
        let walk = {
            let calls = calls.clone();
            move |root: &Path| {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    entered.send(std::thread::current().id()).unwrap();
                    blocked
                        .lock()
                        .unwrap()
                        .recv_timeout(std::time::Duration::from_secs(10))
                        .unwrap();
                }
                scan(root)
            }
        };
        let first = request_usage(dir.path().into(), walk.clone());
        assert_ne!(starts.recv().await.unwrap(), std::thread::current().id());
        drop(first);
        let readers: Vec<_> = (0..12)
            .map(|_| request_usage(dir.path().into(), walk.clone()))
            .collect();
        let other = tempfile::tempdir().unwrap();
        assert_eq!(
            request_usage(other.path().into(), scan)
                .await
                .unwrap()
                .total,
            0
        );
        release.send(()).unwrap();
        for reader in readers {
            assert!(reader.await.unwrap().total > 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(request_usage(dir.path().into(), walk).await.unwrap().total > 0);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn failed_walks_can_be_retried() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("new");
        assert_eq!(
            request_usage(root.clone(), scan).await.err().as_deref(),
            Some("local_space_unavailable")
        );
        fs::create_dir(&root).unwrap();
        assert_eq!(request_usage(root, scan).await.unwrap().total, 0);
    }

    #[tokio::test]
    async fn cleanup_discards_the_old_result_and_serializes_one_fresh_walk() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test.enc");
        fs::write(&file, vec![4; 8192]).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let (entered, mut starts) = tokio::sync::mpsc::unbounded_channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let blocked = Arc::new(Mutex::new(blocked));
        let walk = {
            let calls = calls.clone();
            move |root: &Path| {
                let snapshot = scan(root)?;
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    entered.send(snapshot.total).unwrap();
                    blocked
                        .lock()
                        .unwrap()
                        .recv_timeout(std::time::Duration::from_secs(10))
                        .unwrap();
                }
                Ok(snapshot)
            }
        };
        let original = request_usage(dir.path().into(), walk.clone());
        assert!(starts.recv().await.unwrap() > 0);
        fs::remove_file(&file).unwrap();
        usage_changed(dir.path());
        let refresh = request_usage(dir.path().into(), walk.clone());
        usage_changed(dir.path());
        let reopened = request_usage(dir.path().into(), walk);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        release.send(()).unwrap();
        for reader in [original, refresh, reopened] {
            assert_eq!(reader.await.unwrap().total, 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn categories_match_the_desktop_fixture() {
        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../../schema/fixtures/local-storage-usage.json"
        ))
        .unwrap();
        for group in ["common", "desktop"] {
            for case in cases[group].as_array().unwrap() {
                let path = case[0].as_str().unwrap();
                let dir = tempfile::tempdir().unwrap();
                let file = dir.path().join(path);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(&file, vec![1; 8192]).unwrap();
                let usage = scan(dir.path()).unwrap();
                let groups = serde_json::to_value(&usage.groups).unwrap();
                assert!(usage.total > 0);
                assert_eq!(groups[case[1].as_str().unwrap()], usage.total, "{path}");
            }
        }
    }

    #[test]
    fn only_allocated_bytes_in_this_directory_are_counted_once() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let path = data.join("audio/day/one.enc");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, vec![1; 14_331]).unwrap();
        fs::hard_link(&path, data.join("audio/another.enc")).unwrap();
        fs::hard_link(&path, data.join("alias")).unwrap();
        let db = data.join("history.db");
        fs::write(&db, vec![9; 8_100]).unwrap();
        fs::write(temp.path().join("backup"), vec![5; 24_000]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(temp.path(), data.join("shortcut")).unwrap();
        let audio = allocation(&path, &path.symlink_metadata().unwrap()).unwrap();
        let history = allocation(&db, &db.symlink_metadata().unwrap()).unwrap();
        assert_eq!(audio.links, 3);
        let measured = scan(&data).unwrap();
        assert!(audio.bytes > 0 && history.bytes > 0);
        assert_eq!(measured.total, audio.bytes + history.bytes);
        assert_eq!(measured.groups[&Category::Audio], audio.bytes);
        assert_eq!(measured.groups[&Category::History], history.bytes);
        assert!(scan(&temp.path().join("missing")).is_err());
        assert!(scan(&db).is_err());
    }
}
