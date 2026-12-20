//! Bun reads the system time zone once, when it starts. On the Mac the background service watches `/etc/localtime`
//! instead; Windows has no such file, so the app keeps the IANA name of the current zone in the data folder and the
//! service watches that (`followSystemTimezone` in `hub/src/hub-json.ts`). Days then follow a traveller's clock
//! without restarting an upload or a model call.

use std::path::Path;
use std::sync::Mutex;

const FILE: &str = "system-timezone";

/// The Windows name of the zone last written, so the usual call costs one system call.
static SAVED: Mutex<Option<String>> = Mutex::new(None);

/// Write the current zone when it changed. Nothing to do is the normal case, and failing is harmless: the service
/// keeps the zone it started with and the next tick tries again.
pub fn save(data_dir: &Path) {
    let Some(windows_name) = current_windows_zone() else { return };
    let mut saved = SAVED.lock().unwrap_or_else(|e| e.into_inner());
    if saved.as_deref() == Some(windows_name.as_str()) {
        return;
    }
    let Some(zone) = iana_name(&windows_name) else { return };
    if write_if_changed(data_dir, &zone).is_ok() {
        *saved = Some(windows_name);
    }
}

/// The IANA name of this computer's zone.
pub fn current() -> Option<String> {
    iana_name(&current_windows_zone()?)
}

fn write_if_changed(data_dir: &Path, zone: &str) -> std::io::Result<()> {
    let file = data_dir.join(FILE);
    if std::fs::read_to_string(&file).is_ok_and(|old| old == zone) || !data_dir.is_dir() {
        return Ok(());
    }
    crate::config::atomic_write(&file, zone.as_bytes())
}

#[cfg(windows)]
fn current_windows_zone() -> Option<String> {
    use windows::Win32::System::Time::{GetDynamicTimeZoneInformation, DYNAMIC_TIME_ZONE_INFORMATION};
    let mut info = DYNAMIC_TIME_ZONE_INFORMATION::default();
    unsafe { GetDynamicTimeZoneInformation(&mut info) };
    let name = info.TimeZoneKeyName;
    let end = name.iter().position(|&c| c == 0).unwrap_or(name.len());
    (end > 0).then(|| String::from_utf16(&name[..end]).ok()).flatten()
}

/// Windows ships ICU since Windows 10 1903. Older systems keep the zone the service started with.
#[cfg(windows)]
fn iana_name(windows_name: &str) -> Option<String> {
    use libloading::os::windows::{Library, Symbol, LOAD_LIBRARY_SEARCH_SYSTEM32};
    use windows::Win32::Globalization::GetUserDefaultGeoName;
    type Map = unsafe extern "C" fn(*const u16, i32, *const u8, *mut u16, i32, *mut i32) -> i32;
    let name: Vec<u16> = windows_name.encode_utf16().collect();
    let mut geo = [0u16; 16];
    let length = unsafe { GetUserDefaultGeoName(&mut geo) };
    // Two letters and a terminator. Numeric regions such as "001" are the default anyway.
    let region = (length == 3).then(|| [geo[0] as u8, geo[1] as u8, 0]);
    let mut zone = [0u16; 128];
    let mut status = 0i32;
    unsafe {
        let icu = Library::load_with_flags("icu.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        let map: Symbol<Map> = icu.get(b"ucal_getTimeZoneIDForWindowsID\0").ok()?;
        let written = map(
            name.as_ptr(),
            name.len() as i32,
            region.as_ref().map_or(std::ptr::null(), |r| r.as_ptr()),
            zone.as_mut_ptr(),
            zone.len() as i32,
            &mut status,
        );
        (status <= 0 && written > 0 && (written as usize) < zone.len())
            .then(|| String::from_utf16(&zone[..written as usize]).ok())
            .flatten()
    }
}

#[cfg(not(windows))]
fn current_windows_zone() -> Option<String> {
    None
}

#[cfg(not(windows))]
fn iana_name(_: &str) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_is_written_only_when_the_zone_changed_and_never_creates_the_data_folder() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(FILE);
        write_if_changed(dir.path(), "Asia/Shanghai").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "Asia/Shanghai");
        let before = std::fs::metadata(&file).unwrap().modified().unwrap();
        write_if_changed(dir.path(), "Asia/Shanghai").unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), before);
        write_if_changed(dir.path(), "Asia/Tokyo").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "Asia/Tokyo");
        let missing = dir.path().join("not-set-up-yet");
        write_if_changed(&missing, "Asia/Tokyo").unwrap();
        assert!(!missing.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_zone_names_map_to_iana_names() {
        assert!(current_windows_zone().is_some());
        assert!(matches!(iana_name("China Standard Time").as_deref(), Some("Asia/Shanghai" | "Asia/Hong_Kong" | "Asia/Macau")));
        assert_eq!(iana_name("Tokyo Standard Time").as_deref(), Some("Asia/Tokyo"));
        assert_eq!(iana_name("No Such Zone"), None);
    }
}
