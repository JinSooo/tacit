//! A read-only COM stream shared by BitmapDecoder and Media Foundation.
//! Each clone has its own seek position; all use the same restricted client.

use super::original::{Cursor, Original};
use std::ffi::c_void;
use std::io::SeekFrom;
use std::sync::{Arc, Mutex, MutexGuard};
use windows::core::{implement, Result, HRESULT};
use windows::Win32::Foundation::{
    E_NOTIMPL, STG_E_ACCESSDENIED, STG_E_INVALIDFUNCTION, STG_E_INVALIDPOINTER, STG_E_READFAULT, STG_E_SEEKERROR,
    S_FALSE, S_OK,
};
use windows::Win32::System::Com::{
    IAgileObject, IAgileObject_Impl, ISequentialStream_Impl, IStream, IStream_Impl, LOCKTYPE, STATFLAG, STATSTG, STGC,
    STGM_READ, STGTY_STREAM, STREAM_SEEK, STREAM_SEEK_CUR, STREAM_SEEK_END, STREAM_SEEK_SET,
};

#[implement(IStream, IAgileObject)]
struct Stream(Mutex<Cursor>);

pub(super) fn open(source: Arc<Original>) -> IStream {
    Stream(Mutex::new(Cursor::new(source))).into()
}

impl Stream {
    fn cursor(&self) -> MutexGuard<'_, Cursor> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl IAgileObject_Impl for Stream_Impl {}

#[allow(non_snake_case)]
impl ISequentialStream_Impl for Stream_Impl {
    fn Read(&self, dest: *mut c_void, count: u32, read: *mut u32) -> HRESULT {
        if dest.is_null() && count != 0 {
            return STG_E_INVALIDPOINTER;
        }
        let mut offset = 0;
        let result = self.cursor().read(count as usize, |bytes| {
            // ISequentialStream supplies count writable bytes, not necessarily
            // initialized. Cursor supplies at most that many across all pages.
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), dest.cast::<u8>().add(offset), bytes.len());
            }
            offset += bytes.len();
        });
        if !read.is_null() {
            unsafe { read.write(offset as u32) };
        }
        if result.is_err() {
            STG_E_READFAULT
        } else if offset == count as usize {
            S_OK
        } else {
            S_FALSE
        }
    }

    fn Write(&self, _: *const c_void, _: u32, _: *mut u32) -> HRESULT {
        STG_E_ACCESSDENIED
    }
}

#[allow(non_snake_case)]
impl IStream_Impl for Stream_Impl {
    fn Seek(&self, delta: i64, origin: STREAM_SEEK, position: *mut u64) -> Result<()> {
        let at = match origin {
            STREAM_SEEK_SET if delta >= 0 => SeekFrom::Start(delta as u64),
            STREAM_SEEK_CUR => SeekFrom::Current(delta),
            STREAM_SEEK_END => SeekFrom::End(delta),
            _ => return Err(STG_E_INVALIDFUNCTION.into()),
        };
        let pos = self.cursor().seek(at).map_err(|_| STG_E_SEEKERROR)?;
        if !position.is_null() {
            unsafe { position.write(pos) };
        }
        Ok(())
    }

    fn Stat(&self, stat: *mut STATSTG, _: &STATFLAG) -> Result<()> {
        if stat.is_null() {
            return Err(STG_E_INVALIDPOINTER.into());
        }
        let info = STATSTG {
            r#type: STGTY_STREAM.0 as u32,
            cbSize: self.cursor().size(),
            grfMode: STGM_READ,
            ..Default::default()
        };
        unsafe { stat.write(info) };
        Ok(())
    }

    fn Clone(&self) -> Result<IStream> {
        Ok(Stream(Mutex::new(self.cursor().clone())).into())
    }

    fn SetSize(&self, _: u64) -> Result<()> {
        Err(STG_E_ACCESSDENIED.into())
    }

    fn CopyTo(&self, _: Option<&IStream>, _: u64, _: *mut u64, _: *mut u64) -> Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn Commit(&self, _: &STGC) -> Result<()> {
        Err(STG_E_ACCESSDENIED.into())
    }

    fn Revert(&self) -> Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn LockRegion(&self, _: u64, _: u64, _: &LOCKTYPE) -> Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn UnlockRegion(&self, _: u64, _: u64, _: u32) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
}
