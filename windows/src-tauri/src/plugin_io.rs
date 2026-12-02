//! Read-only filesystem broker for the Windows plugin VM. Keep each ancestor
//! open while walking single components, and inspect and use the same handles.
#![cfg(windows)]

use serde_json::json;
use std::{
    fs::File,
    io::{self, Read, Write},
    os::windows::{
        ffi::OsStrExt,
        fs::MetadataExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};

pub const SUBCOMMAND: &str = "--plugin-io";

type Handle = *mut std::ffi::c_void;
const DIRECTORY: u32 = 0x10;
const REPARSE_POINT: u32 = 0x400;
const SYNCHRONIZE: u32 = 0x0010_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const FILE_READ_DATA: u32 = 1; // The same bit is FILE_LIST_DIRECTORY on directories.
const FILE_OPEN: u32 = 1;
const FILE_DIRECTORY_FILE: u32 = 1;
const FILE_NON_DIRECTORY_FILE: u32 = 0x40;
const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x20;
const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const OBJ_CASE_INSENSITIVE: u32 = 0x40;
const OBJ_DONT_REPARSE: u32 = 0x1000;
const SHARE_READ_WRITE: u32 = 3;
const FILE_STANDARD_INFO: i32 = 1;
const FILE_ID_BOTH_DIRECTORY_INFO: i32 = 10;
const ERROR_NO_MORE_FILES: i32 = 18;
const MAX_ENTRIES: usize = 20_000;
const MAX_FILE_BYTES: usize = 32 * 1024 * 1024;

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *const u16,
}

#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root: Handle,
    name: *const UnicodeString,
    attributes: u32,
    security_descriptor: Handle,
    security_quality_of_service: Handle,
}

#[repr(C)]
struct IoStatus {
    status_or_pointer: usize,
    information: usize,
}

#[repr(C)]
struct StandardInfo {
    allocation_size: i64,
    end_of_file: i64,
    links: u32,
    delete_pending: u8,
    directory: u8,
}

#[repr(C)]
struct DirectoryEntry {
    next: u32,
    index: u32,
    times_and_sizes: [i64; 6],
    attributes: u32,
    name_length: u32,
    ea_size: u32,
    short_name_length: i8,
    short_name: [u16; 12],
    file_id: i64,
    name: [u16; 1],
}

#[link(name = "ntdll")]
extern "system" {
    fn NtCreateFile(
        handle: *mut Handle,
        access: u32,
        attributes: *const ObjectAttributes,
        status: *mut IoStatus,
        allocation_size: *const i64,
        file_attributes: u32,
        share: u32,
        disposition: u32,
        options: u32,
        ea: Handle,
        ea_length: u32,
    ) -> i32;
    fn RtlNtStatusToDosError(status: i32) -> u32;
}

#[link(name = "kernel32")]
extern "system" {
    fn QueryDosDeviceW(device: *const u16, target: *mut u16, size: u32) -> u32;
    fn GetFinalPathNameByHandleW(file: Handle, target: *mut u16, size: u32, flags: u32) -> u32;
    fn GetFileInformationByHandleEx(file: Handle, class: i32, data: Handle, size: u32) -> i32;
}

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

fn open_component(parent: Handle, name: &[u16], access: u32, kind: u32) -> io::Result<File> {
    let length = u16::try_from(name.len() * 2).map_err(|_| denied())?;
    let name = UnicodeString {
        length,
        maximum_length: length,
        buffer: name.as_ptr(),
    };
    let attrs = ObjectAttributes {
        length: std::mem::size_of::<ObjectAttributes>() as u32,
        root: parent,
        name: &name,
        attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        security_descriptor: null_mut(),
        security_quality_of_service: null_mut(),
    };
    let mut handle = null_mut();
    let mut status = IoStatus {
        status_or_pointer: 0,
        information: 0,
    };
    // Use a synchronous existing-object open, with no write/delete access or inherited handle.
    let result = unsafe {
        NtCreateFile(
            &mut handle,
            FILE_READ_ATTRIBUTES | SYNCHRONIZE | access,
            &attrs,
            &mut status,
            null(),
            0,
            SHARE_READ_WRITE,
            FILE_OPEN,
            kind | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
            null_mut(),
            0,
        )
    };
    if result < 0 || handle.is_null() {
        if result >= 0 {
            return Err(denied());
        }
        let error = io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(result) } as i32);
        return Err(if error.kind() == io::ErrorKind::NotFound {
            error
        } else {
            denied()
        });
    }
    let file = unsafe { File::from_raw_handle(handle) };
    if file.metadata()?.file_attributes() & REPARSE_POINT != 0 {
        return Err(denied());
    }
    Ok(file)
}

fn drive_target(drive: &str) -> io::Result<Vec<u16>> {
    let name: Vec<_> = drive.encode_utf16().chain([0]).collect();
    let mut data = [0u16; 1024];
    if unsafe { QueryDosDeviceW(name.as_ptr(), data.as_mut_ptr(), data.len() as u32) } == 0 {
        return Err(denied());
    }
    let end = data.iter().position(|&c| c == 0).ok_or_else(denied)?;
    let name = String::from_utf16(&data[..end]).map_err(|_| denied())?;
    // Do not open mapped shares, SUBST aliases, volume mounts or arbitrary DOS devices.
    let suffix = name
        .strip_prefix(r"\Device\HarddiskVolume")
        .ok_or_else(denied)?;
    if suffix.is_empty() || !suffix.bytes().all(|c| c.is_ascii_digit()) {
        return Err(denied());
    }
    Ok(data[..end].iter().copied().chain([b'\\' as u16]).collect())
}

fn valid_component(s: &str) -> bool {
    if s.is_empty()
        || s.ends_with(['.', ' '])
        || s.chars()
            .any(|c| c.is_control() || r#"\/:*?"<>|"#.contains(c))
    {
        return false;
    }
    let stem = s
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return false;
    }
    !["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|part| {
            matches!(
                part,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

fn final_path(file: &File) -> io::Result<String> {
    let mut data = vec![0u16; 32768];
    let count = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            data.as_mut_ptr(),
            data.len() as u32,
            0,
        )
    } as usize;
    if count == 0 || count >= data.len() {
        return Err(denied());
    }
    let path = String::from_utf16(&data[..count]).map_err(|_| denied())?;
    Ok(path.strip_prefix(r"\\?\").ok_or_else(denied)?.to_owned())
}

fn open(path: &str, op: &str) -> io::Result<(File, String)> {
    let path = path.as_bytes();
    if path.len() < 3 || !path[0].is_ascii_alphabetic() || path[1..3] != *b":\\" {
        return Err(denied());
    }
    let path = std::str::from_utf8(path).map_err(|_| denied())?;
    let tail = &path[3..];
    let parts: Vec<_> = if tail.is_empty() {
        Vec::new()
    } else {
        tail.split('\\').collect()
    };
    if parts.len() > 128 || !parts.iter().all(|s| valid_component(s)) {
        return Err(denied());
    }
    let mode = match op {
        "read" => (FILE_READ_DATA, FILE_NON_DIRECTORY_FILE),
        "list" => (FILE_READ_DATA, FILE_DIRECTORY_FILE),
        "stat" | "inspect" => (0, 0),
        _ => return Err(denied()),
    };
    let root = drive_target(&path[..2])?;
    if parts.is_empty() && op == "read" {
        return Err(denied());
    }
    let mut chain = vec![open_component(
        null_mut(),
        &root,
        if parts.is_empty() { mode.0 } else { 0 },
        FILE_DIRECTORY_FILE,
    )?];
    for (index, part) in parts.iter().enumerate() {
        let (access, kind) = if index + 1 == parts.len() {
            mode
        } else {
            (0, FILE_DIRECTORY_FILE)
        };
        let name: Vec<_> = Path::new(part).as_os_str().encode_wide().collect();
        let parent = chain.last().expect("drive handle").as_raw_handle();
        chain.push(open_component(parent, &name, access, kind)?);
    }
    let file = chain.pop().expect("file handle");
    let canonical = final_path(&file)?;
    // Only Inspect may canonicalize a picker result. All later operations enforce
    // its exact name, including casing on NTFS directories with case sensitivity.
    if op != "inspect" && path != canonical {
        return Err(denied());
    }
    if file.metadata()?.file_attributes() & DIRECTORY == 0 {
        let mut info = StandardInfo {
            allocation_size: 0,
            end_of_file: 0,
            links: 0,
            delete_pending: 0,
            directory: 0,
        };
        if unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FILE_STANDARD_INFO,
                (&mut info as *mut StandardInfo).cast(),
                std::mem::size_of::<StandardInfo>() as u32,
            )
        } == 0
            || info.links != 1
            || info.delete_pending != 0
        {
            return Err(denied());
        }
    }
    Ok((file, canonical))
}

fn list(file: &File) -> io::Result<Vec<String>> {
    let mut buffer = vec![0u64; 8192];
    let mut names = Vec::new();
    loop {
        let result = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FILE_ID_BOTH_DIRECTORY_INFO,
                buffer.as_mut_ptr().cast(),
                (buffer.len() * 8) as u32,
            )
        };
        if result == 0 {
            if io::Error::last_os_error().raw_os_error() == Some(ERROR_NO_MORE_FILES) {
                break;
            }
            return Err(denied());
        }
        let bytes = buffer.len() * 8;
        let name_offset = std::mem::offset_of!(DirectoryEntry, name);
        let mut offset = 0usize;
        loop {
            if offset + std::mem::size_of::<DirectoryEntry>() > bytes || offset % 8 != 0 {
                return Err(denied());
            }
            let entry = unsafe {
                &*buffer
                    .as_ptr()
                    .cast::<u8>()
                    .add(offset)
                    .cast::<DirectoryEntry>()
            };
            let len = entry.name_length as usize;
            if len % 2 != 0 || offset + name_offset + len > bytes {
                return Err(denied());
            }
            {
                let text = unsafe {
                    std::slice::from_raw_parts(
                        buffer
                            .as_ptr()
                            .cast::<u8>()
                            .add(offset + name_offset)
                            .cast::<u16>(),
                        len / 2,
                    )
                };
                let text = String::from_utf16(text).map_err(|_| denied())?;
                if !matches!(text.as_str(), "." | "..") {
                    if !valid_component(&text) {
                        return Err(denied());
                    }
                    names.push(text);
                }
                if names.len() > MAX_ENTRIES {
                    return Err(denied());
                }
            }
            if entry.next == 0 {
                break;
            }
            offset += entry.next as usize;
        }
    }
    Ok(names)
}

fn perform(args: &[String]) -> io::Result<()> {
    let [op, path] = args else {
        return Err(denied());
    };
    let (file, canonical) = open(path, op)?;
    let metadata = file.metadata()?;
    let mut output = io::stdout().lock();
    match op.as_str() {
        "inspect" | "stat" => {
            let mtime_ms = metadata.last_write_time() as f64 / 10_000.0 - 11_644_473_600_000.0;
            serde_json::to_writer(
                output,
                &json!({
                    "path": canonical, "size": metadata.len(), "mtimeMs": mtime_ms,
                    "directory": metadata.file_attributes() & DIRECTORY != 0
                }),
            )?;
        }
        "list" => serde_json::to_writer(output, &list(&file)?)?,
        "read" => {
            if metadata.len() > MAX_FILE_BYTES as u64 {
                return Err(denied());
            }
            let mut bytes = Vec::new();
            file.take((MAX_FILE_BYTES + 1) as u64)
                .read_to_end(&mut bytes)?;
            if bytes.len() > MAX_FILE_BYTES {
                return Err(denied());
            }
            output.write_all(&bytes)?;
        }
        _ => return Err(denied()),
    }
    Ok(())
}

pub fn main(args: &[String]) -> i32 {
    match perform(args) {
        Ok(()) => 0,
        Err(error) if error.kind() == io::ErrorKind::NotFound => 3,
        Err(_) => 4,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::{align_of, offset_of, size_of};
    use windows::Win32::Storage::FileSystem::FILE_ID_BOTH_DIR_INFO;

    #[test]
    fn lists_short_names_after_multiple_native_directory_batches() {
        assert_eq!(
            align_of::<DirectoryEntry>(),
            align_of::<FILE_ID_BOTH_DIR_INFO>()
        );
        assert_eq!(
            size_of::<DirectoryEntry>(),
            size_of::<FILE_ID_BOTH_DIR_INFO>()
        );
        assert_eq!(
            offset_of!(DirectoryEntry, name),
            offset_of!(FILE_ID_BOTH_DIR_INFO, FileName)
        );

        let dir = tempfile::tempdir().unwrap();
        let mut expected: Vec<_> = (0..1500).map(|n| format!("fixture-{n:04}.txt")).collect();
        // NTFS orders these short names at the end of the final batch.
        expected.extend(["z".into(), "zz".into(), "zzz".into()]);
        for name in &expected {
            std::fs::write(dir.path().join(name), "").unwrap();
        }
        let (_, canonical) = open(dir.path().to_str().unwrap(), "inspect").unwrap();
        let (directory, _) = open(&canonical, "list").unwrap();
        let mut actual = list(&directory).unwrap();
        actual.sort_unstable();
        assert_eq!(actual, expected);
    }
}
