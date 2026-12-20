//! Keys and invitations are copied so that Windows keeps them out of the clipboard history and off other devices.

#[tauri::command]
pub(crate) fn copy_secret(window: tauri::WebviewWindow, text: String) -> Result<(), String> {
    #[cfg(windows)]
    return window
        .hwnd()
        .map_err(|error| error.to_string())
        .and_then(|owner| native::copy(owner.0, &text).map_err(|error| error.to_string()));
    #[cfg(not(windows))]
    {
        let _ = (window, text);
        Err("unavailable".into())
    }
}

#[cfg(windows)]
mod native {
    use std::ffi::c_void;
    use windows::{
        core::{w, Error, Result},
        Win32::{
            Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND},
            System::{
                DataExchange::{
                    CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW,
                    SetClipboardData,
                },
                Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
                Ole::CF_UNICODETEXT,
            },
        },
    };

    struct Clipboard;

    impl Clipboard {
        // Another program can hold it for a moment.
        fn open(owner: HWND) -> Result<Self> {
            let mut result = Ok(());
            for _ in 0..5 {
                result = unsafe { OpenClipboard(owner) };
                if result.is_ok() {
                    return Ok(Self);
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            result.map(|()| Self)
        }

        /// Windows owns the memory once this worked.
        fn put(&self, format: u32, text: &[u16]) -> Result<()> {
            unsafe {
                let memory: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, size_of_val(text))?;
                let target = GlobalLock(memory).cast::<u16>();
                if target.is_null() {
                    let error = Error::from_win32();
                    let _ = GlobalFree(memory);
                    return Err(error);
                }
                target.copy_from_nonoverlapping(text.as_ptr(), text.len());
                let _ = GlobalUnlock(memory);
                if let Err(error) = SetClipboardData(format, HANDLE(memory.0)) {
                    let _ = GlobalFree(memory);
                    return Err(error);
                }
                Ok(())
            }
        }
    }

    impl Drop for Clipboard {
        fn drop(&mut self) {
            let _ = unsafe { CloseClipboard() };
        }
    }

    pub(super) fn copy(owner: *mut c_void, text: &str) -> Result<()> {
        // https://learn.microsoft.com/windows/win32/dataxchg/clipboard-formats#cloud-clipboard-and-clipboard-history-formats
        let hidden =
            unsafe { RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")) };
        if hidden == 0 {
            return Err(Error::from_win32());
        }
        let text: Vec<u16> = text.encode_utf16().chain([0]).collect();
        let clipboard = Clipboard::open(HWND(owner))?;
        unsafe { EmptyClipboard() }?;
        clipboard.put(hidden, &[0])?;
        clipboard.put(u32::from(CF_UNICODETEXT.0), &text)
    }
}
