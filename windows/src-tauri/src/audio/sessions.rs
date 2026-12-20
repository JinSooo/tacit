//! Resolve active WASAPI sessions to the process tree that owns their sound.

use super::logic::meeting_app_for_key;
use super::meeting::{process_owner, MeetingProcess, ProcessId, ProcessNode};
use std::collections::{BTreeMap, HashMap};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows::core::{Interface, Result};
use windows::Win32::Media::Audio::{eCapture, eRender, AudioSessionStateActive, EDataFlow, Endpoints::IAudioMeterInformation,
    IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, DEVICE_STATE_ACTIVE};
use windows::Win32::System::Com::CLSCTX_ALL;
use windows_sys::Win32::Foundation::{FILETIME, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    WaitForSingleObject};
use windows_sys::Win32::Foundation::WAIT_TIMEOUT;

fn ticks(time: FILETIME) -> u64 {
    u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)
}

fn open_process(pid: u32) -> Option<OwnedHandle> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid) };
    (!handle.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn creation_time(handle: &OwnedHandle) -> Option<u64> {
    unsafe {
        let (mut created, mut exited, mut kernel, mut user) = std::mem::zeroed();
        (GetProcessTimes(handle.as_raw_handle(), &mut created, &mut exited, &mut kernel, &mut user) != 0)
            .then(|| ticks(created))
    }
}

pub fn running(handle: &OwnedHandle) -> bool {
    unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

#[cfg(test)]
pub fn identity(pid: u32) -> Option<ProcessId> {
    let process = open_process(pid)?;
    Some(ProcessId { pid, created: creation_time(&process)? })
}

pub fn open_target(id: ProcessId) -> Option<OwnedHandle> {
    let process = open_process(id.pid)?;
    (creation_time(&process) == Some(id.created) && running(&process)).then_some(process)
}

struct Process {
    parent: u32,
    app: Option<&'static str>,
}

fn snapshot() -> std::io::Result<HashMap<u32, Process>> {
    let mut processes = HashMap::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snapshot.as_raw_handle(), &mut entry) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        loop {
            let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
            let exe = String::from_utf16_lossy(&entry.szExeFile[..len]);
            processes.insert(entry.th32ProcessID, Process { parent: entry.th32ParentProcessID, app: meeting_app_for_key(&exe, false) });
            if Process32NextW(snapshot.as_raw_handle(), &mut entry) == 0 {
                break;
            }
        }
    }
    Ok(processes)
}

/// Every session in use on one kind of device, with the process it belongs to.
fn each_active(enumerator: &IMMDeviceEnumerator, flow: EDataFlow, mut visit: impl FnMut(u32, IAudioSessionControl2) -> Result<()>) -> Result<()> {
    unsafe {
        let devices = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)?;
        for index in 0..devices.GetCount()? {
            let device = devices.Item(index)?;
            let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
            let sessions = manager.GetSessionEnumerator()?;
            for index in 0..sessions.GetCount()? {
                let session = sessions.GetSession(index)?;
                if session.GetState()? != AudioSessionStateActive {
                    continue;
                }
                let session: IAudioSessionControl2 = session.cast()?;
                let mut pid = 0;
                let status = (session.vtable().GetProcessId)(session.as_raw(), &mut pid);
                status.ok()?;
                // A nonzero success code means WASAPI only knows the creator of a shared session.
                if status.0 == 0 && pid != 0 && pid != std::process::id() {
                    visit(pid, session)?;
                }
            }
        }
    }
    Ok(())
}

pub(super) fn active_sessions(enumerator: &IMMDeviceEnumerator) -> Result<BTreeMap<u32, (bool, bool)>> {
    let mut active = BTreeMap::<_, (bool, bool)>::new();
    each_active(enumerator, eCapture, |pid, _| { active.entry(pid).or_default().0 = true; Ok(()) })?;
    each_active(enumerator, eRender, |pid, _| { active.entry(pid).or_default().1 = true; Ok(()) })?;
    Ok(active)
}

/// How loud these processes are at this moment, from 0 to 1.
pub fn peak(enumerator: &IMMDeviceEnumerator, processes: &[ProcessId]) -> Result<f32> {
    let mut loudest = 0f32;
    each_active(enumerator, eRender, |pid, session| {
        if processes.iter().any(|process| process.pid == pid) {
            loudest = loudest.max(unsafe { session.cast::<IAudioMeterInformation>()?.GetPeakValue()? });
        }
        Ok(())
    })?;
    Ok(loudest)
}

pub fn read(enumerator: &IMMDeviceEnumerator) -> std::result::Result<Vec<MeetingProcess>, String> {
    let active = active_sessions(enumerator).map_err(|e| format!("audio sessions: {e}"))?;
    if active.is_empty() {
        return Ok(Vec::new());
    }
    let before_snapshot = unsafe { windows::Win32::System::SystemInformation::GetSystemTimePreciseAsFileTime() };
    let before_snapshot = u64::from(before_snapshot.dwHighDateTime) << 32 | u64::from(before_snapshot.dwLowDateTime);
    let processes = snapshot().map_err(|e| format!("process snapshot: {e}"))?;
    let mut times = HashMap::new();
    Ok(active.into_iter().filter_map(|(pid, (input, output))| {
        let (id, root, app) = process_owner(pid, |pid| {
            let process = processes.get(&pid)?;
            let created = (*times.entry(pid).or_insert_with(|| {
                let handle = open_process(pid)?;
                let created = creation_time(&handle)?;
                (created <= before_snapshot && running(&handle)).then_some(created)
            }))?;
            Some(ProcessNode { id: ProcessId { pid, created }, parent: process.parent, app: process.app })
        })?;
        Some(MeetingProcess { id, root, app: app.into(), input, output })
    }).collect())
}
