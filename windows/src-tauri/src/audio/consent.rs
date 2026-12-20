//! Windows microphone privacy state, read from the per-user consent store:
//! `HKCU\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone`
//!
//! * `…\microphone\NonPackaged\<path with # for \>` — desktop apps; `…\microphone\<PackageFamilyName>` — packaged apps.
//!   `LastUsedTimeStop == 0` (with a non-zero `LastUsedTimeStart`) means the app is using the microphone right now.
//! * `Value` = `Allow` / `Deny` on `…\microphone` (master switch) and `…\microphone\NonPackaged`
//!   ("Let desktop apps access your microphone"), plus the same master switch under HKLM and the
//!   `LetAppsAccessMicrophone` policy (2 = force deny).

use super::logic::meeting_app_for_key;

/// One consent-store entry: the key leaf and its `LastUsedTime*` values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsentEntry {
    pub leaf: String,
    pub packaged: bool,
    pub start: u64,
    pub stop: u64,
}

impl ConsentEntry {
    pub fn program(&self) -> &str {
        self.leaf.rsplit(['#', '\\', '/']).next().unwrap_or(&self.leaf)
    }

    pub fn in_use(&self) -> bool {
        self.start != 0 && self.stop == 0
    }
}

/// Meeting apps (canonical names) that are using the microphone, according to `entries`.
/// `is_program_running` and `is_package_running` guard against stale entries left behind by an app
/// that crashed mid-call (desktop executables by filename, packaged apps by package family name).
pub fn active_meeting_apps(
    entries: &[ConsentEntry],
    is_program_running: impl Fn(&str) -> bool,
    is_package_running: impl Fn(&str) -> bool,
) -> Vec<String> {
    let mut apps: Vec<String> = entries
        .iter()
        .filter(|e| e.in_use())
        .filter_map(|e| {
            let app = meeting_app_for_key(&e.leaf, e.packaged)?;
            let alive = if e.packaged {
                is_package_running(&e.leaf.to_ascii_lowercase())
            } else {
                is_program_running(&e.program().to_ascii_lowercase())
            };
            alive.then(|| app.to_string())
        })
        .collect();
    apps.sort();
    apps.dedup();
    apps
}

/// `Value` strings of the switches that can block the microphone for desktop apps.
pub fn blocked_by(values: &[Option<String>], policy: Option<u32>) -> bool {
    policy == Some(2) || values.iter().flatten().any(|v| v.eq_ignore_ascii_case("deny"))
}

#[cfg(windows)]
pub use platform::{microphone_blocked, microphone_entries, running_package_families, running_programs, watch_microphone};

#[cfg(windows)]
mod platform {
    use super::ConsentEntry;
    use crate::audio::host::Msg;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::sync::{mpsc, Arc};
    use std::thread::JoinHandle;
    use std::collections::HashSet;
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ, REG_DWORD, REG_QWORD, REG_SZ, RegNotifyChangeKeyValue, REG_NOTIFY_CHANGE_NAME, REG_NOTIFY_CHANGE_LAST_SET,
    };
    use windows_sys::Win32::System::Threading::{CreateEventW, OpenProcess, SetEvent, WaitForMultipleObjects, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION};

    #[link(name = "kernel32")]
    extern "system" {
        fn GetPackageFamilyName(hprocess: HANDLE, package_family_name_length: *mut u32, package_family_name: *mut u16) -> u32;
    }

    const CONSENT: &str = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    struct Key(HKEY);

    impl Key {
        fn open(root: HKEY, path: &str) -> Option<Key> {
            let mut key: HKEY = std::ptr::null_mut();
            let status = unsafe { RegOpenKeyExW(root, wide(path).as_ptr(), 0, KEY_READ, &mut key) };
            (status == ERROR_SUCCESS).then_some(Key(key))
        }

        fn subkeys(&self) -> Vec<String> {
            let mut out = Vec::new();
            for index in 0.. {
                let mut name = [0u16; 512];
                let mut len = name.len() as u32;
                let status = unsafe {
                    RegEnumKeyExW(self.0, index, name.as_mut_ptr(), &mut len, std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut())
                };
                if status != ERROR_SUCCESS {
                    break;
                }
                out.push(OsString::from_wide(&name[..len as usize]).to_string_lossy().into_owned());
            }
            out
        }

        fn raw(&self, name: &str, expected: u32, buf: &mut [u8]) -> Option<usize> {
            let mut kind = 0u32;
            let mut size = buf.len() as u32;
            let status = unsafe {
                RegQueryValueExW(self.0, wide(name).as_ptr(), std::ptr::null(), &mut kind, buf.as_mut_ptr(), &mut size)
            };
            (status == ERROR_SUCCESS && kind == expected).then_some(size as usize)
        }

        fn qword(&self, name: &str) -> Option<u64> {
            let mut buf = [0u8; 8];
            (self.raw(name, REG_QWORD, &mut buf)? == 8).then(|| u64::from_le_bytes(buf))
        }

        fn dword(&self, name: &str) -> Option<u32> {
            let mut buf = [0u8; 4];
            (self.raw(name, REG_DWORD, &mut buf)? == 4).then(|| u32::from_le_bytes(buf))
        }

        fn string(&self, name: &str) -> Option<String> {
            let mut buf = [0u8; 256];
            let size = self.raw(name, REG_SZ, &mut buf)?;
            let units: Vec<u16> = buf[..size].chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
            Some(String::from_utf16_lossy(&units).trim_end_matches('\0').to_string())
        }
    }

    impl Drop for Key {
        fn drop(&mut self) {
            unsafe { RegCloseKey(self.0) };
        }
    }

    /// Every entry of the microphone consent store (desktop and packaged apps).
    pub fn microphone_entries() -> Vec<ConsentEntry> {
        let Some(root) = Key::open(HKEY_CURRENT_USER, CONSENT) else { return Vec::new() };
        let mut out = Vec::new();
        for (parent, packaged) in [(Some("NonPackaged"), false), (None, true)] {
            let key = match parent {
                Some(sub) => Key::open(HKEY_CURRENT_USER, &format!(r"{CONSENT}\{sub}")),
                None => Key::open(HKEY_CURRENT_USER, CONSENT),
            };
            let Some(key) = key else { continue };
            for leaf in key.subkeys() {
                if packaged && leaf == "NonPackaged" {
                    continue;
                }
                let Some(entry) = Key::open(root.0, &if packaged { leaf.clone() } else { format!(r"NonPackaged\{leaf}") }) else {
                    continue;
                };
                out.push(ConsentEntry {
                    leaf,
                    packaged,
                    start: entry.qword("LastUsedTimeStart").unwrap_or(0),
                    stop: entry.qword("LastUsedTimeStop").unwrap_or(0),
                });
            }
        }
        out
    }

    /// Whether Windows privacy settings (or policy) deny desktop apps the microphone.
    pub fn microphone_blocked() -> bool {
        let value = |root, path: &str| Key::open(root, path).and_then(|k| k.string("Value"));
        let values = [
            value(HKEY_CURRENT_USER, CONSENT),
            value(HKEY_CURRENT_USER, &format!(r"{CONSENT}\NonPackaged")),
            value(HKEY_LOCAL_MACHINE, CONSENT),
        ];
        let policy = Key::open(HKEY_LOCAL_MACHINE, r"SOFTWARE\Policies\Microsoft\Windows\AppPrivacy")
            .and_then(|k| k.dword("LetAppsAccessMicrophone"));
        super::blocked_by(&values, policy)
    }

    struct MicrophoneWatch {
        stop: Arc<OwnedHandle>,
        worker: Option<JoinHandle<()>>,
    }

    impl Drop for MicrophoneWatch {
        fn drop(&mut self) {
            unsafe { SetEvent(self.stop.as_raw_handle()) };
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    fn event() -> std::io::Result<OwnedHandle> {
        let handle = unsafe { CreateEventW(std::ptr::null(), 0, 0, std::ptr::null()) };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    pub fn watch_microphone(tx: mpsc::Sender<Msg>) -> std::io::Result<Box<dyn Send>> {
        let stop = Arc::new(event()?);
        let changed = event()?;
        let worker_stop = Arc::clone(&stop);
        let (ready, started) = mpsc::channel();
        let worker = std::thread::Builder::new().name("tacit-audio-activity".into()).spawn(move || {
            let Some(key) = Key::open(HKEY_CURRENT_USER, CONSENT) else { return };
            let arm = || unsafe {
                RegNotifyChangeKeyValue(key.0, 1, REG_NOTIFY_CHANGE_NAME | REG_NOTIFY_CHANGE_LAST_SET, changed.as_raw_handle(), 1)
                    == ERROR_SUCCESS
            };
            if !arm() || ready.send(()).is_err() {
                return;
            }
            let handles = [worker_stop.as_raw_handle(), changed.as_raw_handle()];
            loop {
                let wait = unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, INFINITE) };
                if wait == WAIT_OBJECT_0 {
                    return;
                }
                // Rearm before waking the recorder, which reads the current state rather than individual changes.
                if wait != WAIT_OBJECT_0 + 1 || !arm() {
                    let _ = tx.send(Msg::MicrophoneWatchLost);
                    return;
                }
                if tx.send(Msg::MicrophoneActivityChanged).is_err() {
                    return;
                }
            }
        })?;
        let guard = MicrophoneWatch { stop, worker: Some(worker) };
        started.recv().map_err(|_| std::io::Error::other("microphone activity watch unavailable"))?;
        Ok(Box::new(guard))
    }

    /// Lower-case executable names of running processes.
    pub fn running_programs() -> Vec<String> {
        let mut out = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return out;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snapshot, &mut entry) != 0;
            while ok {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                out.push(String::from_utf16_lossy(&entry.szExeFile[..len]).to_ascii_lowercase());
                ok = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
        }
        out
    }

    pub(super) fn package_family_name_of_pid(pid: u32) -> Option<String> {
        if pid == 0 {
            return None;
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let result = package_family_name_of_handle(handle);
            CloseHandle(handle);
            result
        }
    }

    unsafe fn package_family_name_of_handle(handle: HANDLE) -> Option<String> {
        let mut buf = vec![0u16; 128];
        let mut len = buf.len() as u32;
        let mut status = GetPackageFamilyName(handle, &mut len, buf.as_mut_ptr());
        if status == ERROR_INSUFFICIENT_BUFFER && len > 0 {
            buf.resize(len as usize, 0);
            status = GetPackageFamilyName(handle, &mut len, buf.as_mut_ptr());
        }
        if status != ERROR_SUCCESS || len == 0 {
            return None;
        }
        let end = (len as usize).min(buf.len());
        let text = String::from_utf16_lossy(&buf[..end]).trim_end_matches('\0').to_ascii_lowercase();
        (!text.is_empty()).then_some(text)
    }

    /// Lower-case package family names of running packaged (MSIX / Store) processes.
    pub fn running_package_families() -> Vec<String> {
        let mut seen = HashSet::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return Vec::new();
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snapshot, &mut entry) != 0;
            while ok {
                if let Some(family) = package_family_name_of_pid(entry.th32ProcessID) {
                    seen.insert(family);
                }
                ok = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
        }
        let mut out: Vec<String> = seen.into_iter().collect();
        out.sort();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(leaf: &str, packaged: bool, start: u64, stop: u64) -> ConsentEntry {
        ConsentEntry { leaf: leaf.into(), packaged, start, stop }
    }

    #[test]
    fn only_entries_in_use_count_and_browsers_are_ignored() {
        let entries = vec![
            entry("C:#Program Files#Zoom#bin#Zoom.exe", false, 100, 0),            // in use
            entry("C:#Program Files#Tencent#WeChat#WeChat.exe", false, 100, 200),  // finished
            entry("C:#Program Files#Google#Chrome#Application#chrome.exe", false, 100, 0), // browser
            entry("C:#Program Files#Slack#slack.exe", false, 0, 0),                // never used
            entry("MSTeams_8wekyb3d8bbwe", true, 100, 0),                          // packaged, in use
            entry("Microsoft.WindowsCamera_8wekyb3d8bbwe", true, 100, 0),          // not a meeting app
        ];
        let apps = active_meeting_apps(&entries, |_| true, |_| true);
        assert_eq!(apps, vec!["ms-teams.exe".to_string(), "zoom.exe".to_string()]);
    }

    #[test]
    fn a_stale_entry_of_a_program_that_is_not_running_is_ignored() {
        let entries = vec![entry("C:#Program Files#Zoom#bin#Zoom.exe", false, 100, 0)];
        assert!(active_meeting_apps(&entries, |exe| exe == "other.exe", |_| false).is_empty());
        assert_eq!(active_meeting_apps(&entries, |exe| exe == "zoom.exe", |_| false), vec!["zoom.exe".to_string()]);
    }

    #[test]
    fn a_stale_packaged_entry_without_a_running_package_process_is_ignored() {
        let entries = vec![entry("MSTeams_8wekyb3d8bbwe", true, 100, 0)];
        // Even if a desktop app is running, a crashed packaged app with no matching package process does not count.
        assert!(active_meeting_apps(&entries, |_| true, |_| false).is_empty());
        assert!(active_meeting_apps(&entries, |_| true, |pkg| pkg == "other_8wekyb3d8bbwe").is_empty());
        assert_eq!(
            active_meeting_apps(&entries, |_| false, |pkg| pkg == "msteams_8wekyb3d8bbwe"),
            vec!["ms-teams.exe".to_string()]
        );
    }

    #[test]
    fn privacy_block_is_detected_from_any_switch_or_policy() {
        assert!(!blocked_by(&[Some("Allow".into()), None, Some("Allow".into())], None));
        assert!(blocked_by(&[Some("Allow".into()), Some("Deny".into())], None));
        assert!(blocked_by(&[Some("deny".into())], None));
        assert!(blocked_by(&[None, None], Some(2)));
        assert!(!blocked_by(&[None], Some(1)));
        assert!(!blocked_by(&[], None));
    }

    /// Reads this machine's real registry (Windows only): the entries parse and the privacy check runs.
    #[cfg(windows)]
    #[test]
    fn the_real_consent_store_can_be_read() {
        let entries = microphone_entries();
        for e in &entries {
            eprintln!("consent entry: packaged={} start={} stop={} {}", e.packaged, e.start, e.stop, e.leaf);
        }
        eprintln!("microphone blocked by privacy settings: {}", microphone_blocked());
        let running = running_programs();
        let packages = running_package_families();
        assert!(running.iter().any(|p| p.ends_with(".exe")), "process list must not be empty");
        assert!(
            platform::package_family_name_of_pid(std::process::id()).is_none(),
            "unpackaged test binary must not report a package family name"
        );
        let _ = active_meeting_apps(
            &entries,
            |exe| running.iter().any(|r| r == exe),
            |pkg| packages.iter().any(|r| r == pkg),
        );
    }
}
