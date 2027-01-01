//! Load the optional Media Feature Pack only inside the worker. Importing
//! mfplat/mfreadwrite at process startup breaks the tray app on Windows N.

use super::super::{stream, Original};
use libloading::os::windows::{Library, LOAD_LIBRARY_SEARCH_SYSTEM32};
use std::ffi::c_void;
use std::sync::Arc;
use windows::core::{Interface, Result, HRESULT, HSTRING};
use windows::Win32::Foundation::E_FAIL;
use windows::Win32::Media::MediaFoundation::*;

type Startup = unsafe extern "system" fn(u32, u32) -> HRESULT;
type Shutdown = unsafe extern "system" fn() -> HRESULT;
type CreateType = unsafe extern "system" fn(*mut Option<IMFMediaType>) -> HRESULT;
type CreateAttributes = unsafe extern "system" fn(*mut Option<IMFAttributes>, u32) -> HRESULT;
type WrapStream = unsafe extern "system" fn(*mut c_void, *mut Option<IMFByteStream>) -> HRESULT;
type CreateReader = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut Option<IMFSourceReader>) -> HRESULT;

pub(super) struct MediaFoundation {
    shutdown: Shutdown,
    create_type: CreateType,
    create_attributes: CreateAttributes,
    wrap_stream: WrapStream,
    create_reader: CreateReader,
    _reader: Library,
    _platform: Library,
}

impl MediaFoundation {
    pub fn start() -> Result<Self> {
        // The exports use the Windows SDK signatures. Keep both system
        // libraries mapped until all the readers are gone and MF is shut down.
        unsafe {
            let platform = Library::load_with_flags("mfplat.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).map_err(|_| E_FAIL)?;
            let reader =
                Library::load_with_flags("mfreadwrite.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).map_err(|_| E_FAIL)?;
            let startup: Startup = *platform.get(b"MFStartup\0").map_err(|_| E_FAIL)?;
            let shutdown = *platform.get(b"MFShutdown\0").map_err(|_| E_FAIL)?;
            let create_type = *platform.get(b"MFCreateMediaType\0").map_err(|_| E_FAIL)?;
            let create_attributes = *platform.get(b"MFCreateAttributes\0").map_err(|_| E_FAIL)?;
            let wrap_stream = *platform.get(b"MFCreateMFByteStreamOnStream\0").map_err(|_| E_FAIL)?;
            let create_reader = *reader.get(b"MFCreateSourceReaderFromByteStream\0").map_err(|_| E_FAIL)?;
            startup(MF_VERSION, MFSTARTUP_NOSOCKET).ok()?;
            Ok(Self {
                shutdown,
                create_type,
                create_attributes,
                wrap_stream,
                create_reader,
                _reader: reader,
                _platform: platform,
            })
        }
    }

    pub fn media_type(&self) -> Result<IMFMediaType> {
        let mut media = None;
        unsafe { (self.create_type)(&mut media) }.ok()?;
        media.ok_or_else(|| E_FAIL.into())
    }

    pub fn reader(&self, source: &Arc<Original>, video: bool) -> Result<IMFSourceReader> {
        let input = stream::open(source.clone());
        let mut stream = None;
        let mut attrs = None;
        let mut reader = None;
        unsafe {
            (self.wrap_stream)(input.as_raw(), &mut stream).ok()?;
            let stream = stream.ok_or(E_FAIL)?;
            if let Ok(info) = stream.cast::<IMFAttributes>() {
                info.SetString(&MF_BYTESTREAM_CONTENT_TYPE, &HSTRING::from(source.mime()))?;
            }
            (self.create_attributes)(&mut attrs, 1).ok()?;
            let attrs = attrs.ok_or(E_FAIL)?;
            if video {
                attrs.SetUINT32(&MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1)?;
            }
            (self.create_reader)(stream.as_raw(), attrs.as_raw(), &mut reader).ok()?;
        }
        reader.ok_or_else(|| E_FAIL.into())
    }
}

impl Drop for MediaFoundation {
    fn drop(&mut self) {
        let _ = unsafe { (self.shutdown)() };
    }
}
