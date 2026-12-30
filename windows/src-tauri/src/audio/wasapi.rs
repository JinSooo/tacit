//! WASAPI capture (shared mode) built directly on the `windows` crate.
//!
//! Why not `cpal`: loopback capture of the default output device, the exact endpoint ids, Bluetooth
//! detection through the endpoint properties, and `IMMNotificationClient` change notifications are
//! all needed, and each would have to be bypassed or re-done underneath cpal anyway.
//!
//! * Microphone track: `eCapture` endpoint (chosen by `logic::resolve_microphone`).
//! * System track: the meeting process tree, or the default `eRender` endpoint outside calls.
//!   A loopback stream delivers no packets (and no events) while nothing plays, so the loop waits with a
//!   timeout; the recorder pipeline treats the resulting gap as silence.
//!
//! Both are converted to mono and resampled to 16 kHz on the capture thread.

use super::host::{CaptureFailure, CaptureHandle, CaptureHost, FrameSink, Msg, Source};
use super::logic::{MicDevice, UnixSeconds};
use super::meeting::{MeetingProcess, ProcessId};
use super::resample::{downmix, Resampler, TARGET_RATE};
use super::sessions;
use std::os::windows::io::OwnedHandle;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;
use windows::core::{implement, Interface, Result as WinResult, GUID, HRESULT, PCWSTR, PROPVARIANT};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    ActivateAudioInterfaceAsync, AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
    IActivateAudioInterfaceAsyncOperation, IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    eCapture, eConsole, eRender, EDataFlow, ERole, IAudioCaptureClient, IAudioClient, IMMDevice, IMMDeviceEnumerator,
    IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY,
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_LOOPBACK, DEVICE_STATE, DEVICE_STATE_ACTIVE, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
};
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::System::Com::StructuredStorage::PropVariantToGUID;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IAgileObject, IAgileObject_Impl, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

const PKEY_DEVICE_ENUMERATOR: PROPERTYKEY =
    PROPERTYKEY { fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0), pid: 24 };
const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY =
    PROPERTYKEY { fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0), pid: 14 };
const PKEY_DEVICE_CONTAINER_ID: PROPERTYKEY =
    PROPERTYKEY { fmtid: GUID::from_u128(0x8c7ed206_3f8a_4827_b3ab_ae9e1faefc6c), pid: 2 };
const PC_CONTAINER_ID: GUID = GUID::from_u128(0x00000000_0000_0000_ffff_ffffffffffff);

/// Frames are handed to the recorder in batches of about this many 16 kHz samples (100 ms).
const BATCH: usize = 1600;
/// Restart the stream when packet timestamps and the sample count disagree by more than this.
const MAX_DRIFT: f64 = 0.15;

/// Initialises COM for the current thread and releases it on drop.
struct Com(bool);

impl Com {
    fn new() -> Self {
        Self(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() })
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() }
        }
    }
}

fn enumerator() -> WinResult<IMMDeviceEnumerator> {
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
}

fn device_id(device: &IMMDevice) -> WinResult<String> {
    unsafe {
        let id = device.GetId()?;
        let text = id.to_string().unwrap_or_default();
        CoTaskMemFree(Some(id.0 as *const _));
        Ok(text)
    }
}

fn property(device: &IMMDevice, key: &PROPERTYKEY) -> Option<PROPVARIANT> {
    unsafe {
        let store = device.OpenPropertyStore(STGM_READ).ok()?;
        store.GetValue(key).ok()
    }
}

fn property_string(device: &IMMDevice, key: &PROPERTYKEY) -> Option<String> {
    let text = property(device, key)?.to_string();
    (!text.is_empty()).then_some(text)
}

fn is_pc_container(value: &PROPVARIANT) -> bool {
    unsafe { PropVariantToGUID(value) }.is_ok_and(|id| id == PC_CONTAINER_ID)
}

fn describe(device: &IMMDevice) -> Option<MicDevice> {
    let id = device_id(device).ok()?;
    let name = property_string(device, &PKEY_DEVICE_FRIENDLY_NAME).unwrap_or_else(|| id.clone());
    let enumerator = property_string(device, &PKEY_DEVICE_ENUMERATOR).unwrap_or_default().to_ascii_uppercase();
    // Bluetooth endpoints are enumerated by BTHENUM / BTHHFENUM / BTHLEENUM.
    let bluetooth = enumerator.starts_with("BTH") || name.to_ascii_lowercase().contains("hands-free");
    let built_in = property(device, &PKEY_DEVICE_CONTAINER_ID).as_ref().is_some_and(is_pc_container);
    Some(MicDevice { id, name, bluetooth, built_in })
}

#[derive(Default)]
pub struct WasapiHost;

impl WasapiHost {
    pub fn new() -> Self {
        Self
    }
}

impl CaptureHost for WasapiHost {
    fn microphones(&self) -> Result<(Vec<MicDevice>, Option<String>), String> {
        // A short-lived thread keeps COM state out of the caller's thread (tokio workers).
        std::thread::spawn(|| -> Result<(Vec<MicDevice>, Option<String>), String> {
            let _com = Com::new();
            let enumerator = enumerator().map_err(|e| format!("enumerator: {e}"))?;
            let collection = unsafe { enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE) }
                .map_err(|e| format!("enumerate: {e}"))?;
            let count = unsafe { collection.GetCount() }.map_err(|e| format!("count: {e}"))?;
            let mut devices = Vec::new();
            for i in 0..count {
                if let Some(device) = unsafe { collection.Item(i) }.ok().as_ref().and_then(describe) {
                    devices.push(device);
                }
            }
            let default = unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eConsole) }
                .ok()
                .and_then(|d| device_id(&d).ok());
            Ok((devices, default))
        })
        .join()
        .map_err(|_| "enumerate thread panicked".to_string())?
    }

    fn default_output(&self) -> Option<String> {
        std::thread::spawn(|| {
            let _com = Com::new();
            let enumerator = enumerator().ok()?;
            let device = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }.ok()?;
            device_id(&device).ok()
        })
        .join()
        .ok()
        .flatten()
    }

    fn start(&self, source: Source, sink: FrameSink) -> Result<Box<dyn CaptureHandle>, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = mpsc::channel::<Result<String, String>>();
        let thread_stop = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name(match source {
                Source::Microphone(_) => "tacit-audio-mic".into(),
                Source::Loopback | Source::ProcessLoopback(_) => "tacit-audio-sys".into(),
            })
            .spawn(move || capture_thread(source, sink, thread_stop, ready_tx))
            .map_err(|e| format!("spawn: {e}"))?;
        match ready_rx.recv_timeout(Duration::from_secs(8)) {
            Ok(Ok(name)) => Ok(Box::new(Handle { stop, thread: Some(thread), name })),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => {
                stop.store(true, Ordering::SeqCst);
                Err("capture start timed out".into())
            }
        }
    }

    fn meeting_processes(&self) -> Result<Vec<MeetingProcess>, String> {
        let _com = Com::new();
        let enumerator = enumerator().map_err(|e| format!("enumerator: {e}"))?;
        sessions::read(&enumerator)
    }

    fn process_is_running(&self, id: ProcessId) -> bool {
        sessions::open_target(id).is_some()
    }

    fn sounding(&self, processes: Option<&[ProcessId]>) -> bool {
        let _com = Com::new();
        let peak = || -> WinResult<f32> {
            let enumerator = enumerator()?;
            if let Some(processes) = processes {
                return sessions::peak(&enumerator, processes);
            }
            unsafe {
                let output = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
                output.Activate::<IAudioMeterInformation>(CLSCTX_ALL, None)?.GetPeakValue()
            }
        };
        peak().is_ok_and(|peak| peak > 1e-4)
    }

    fn watch_devices(&self, tx: Sender<Msg>) -> Result<Box<dyn Send>, String> {
        start_device_watch(Duration::from_secs(5), move || {
            let _com = Com::new();
            let enumerator = enumerator().map_err(|e| format!("register: {e}"))?;
            let client: IMMNotificationClient = Notifier { tx }.into();
            unsafe { enumerator.RegisterEndpointNotificationCallback(&client) }
                .map_err(|e| format!("register: {e}"))?;
            Ok(Box::new(move || {
                let _com = _com;
                unsafe {
                    let _ = enumerator.UnregisterEndpointNotificationCallback(&client);
                }
            }) as Box<dyn FnOnce()>)
        })
        .map(|guard| Box::new(guard) as Box<dyn Send>)
    }
}

fn start_device_watch<F>(timeout: Duration, register: F) -> Result<WatchGuard, String>
where
    F: FnOnce() -> Result<Box<dyn FnOnce()>, String> + Send + 'static,
{
    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let thread_stop = Arc::clone(&stop);
    let thread = std::thread::Builder::new()
        .name("tacit-audio-devices".into())
        .spawn(move || match register() {
            Ok(unregister) => {
                // If the caller already timed out (receiver dropped or stop set), clean up and exit at once.
                if !thread_stop.load(Ordering::SeqCst) && ready_tx.send(Ok(())).is_ok() {
                    while !thread_stop.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
                unregister();
            }
            Err(e) => {
                let _ = ready_tx.send(Err(e));
            }
        })
        .map_err(|e| format!("spawn: {e}"))?;
    match ready_rx.recv_timeout(timeout) {
        Ok(Ok(())) => Ok(WatchGuard { stop, thread: Some(thread) }),
        Ok(Err(e)) => {
            let _ = thread.join();
            Err(e)
        }
        Err(_) => {
            stop.store(true, Ordering::SeqCst);
            Err("device watch timed out".into())
        }
    }
}

struct WatchGuard {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for WatchGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[implement(IMMNotificationClient)]
struct Notifier {
    tx: Sender<Msg>,
}

#[allow(non_snake_case)]
impl IMMNotificationClient_Impl for Notifier_Impl {
    fn OnDeviceStateChanged(&self, _id: &PCWSTR, _state: DEVICE_STATE) -> WinResult<()> {
        let _ = self.tx.send(Msg::DevicesChanged);
        Ok(())
    }
    fn OnDeviceAdded(&self, _id: &PCWSTR) -> WinResult<()> {
        let _ = self.tx.send(Msg::DevicesChanged);
        Ok(())
    }
    fn OnDeviceRemoved(&self, _id: &PCWSTR) -> WinResult<()> {
        let _ = self.tx.send(Msg::DevicesChanged);
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, _flow: EDataFlow, _role: ERole, _id: &PCWSTR) -> WinResult<()> {
        let _ = self.tx.send(Msg::DevicesChanged);
        Ok(())
    }
    // Property changes fire constantly (volume meters etc.); they never change which device we use.
    fn OnPropertyValueChanged(&self, _id: &PCWSTR, _key: &PROPERTYKEY) -> WinResult<()> {
        Ok(())
    }
}

struct Handle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    name: String,
}

impl CaptureHandle for Handle {
    fn device_name(&self) -> String {
        self.name.clone()
    }

    fn stop(mut self: Box<Self>) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

#[derive(Clone, Copy)]
enum SampleKind {
    Float32,
    Int16,
    Int24,
    Int32,
}

struct Format {
    channels: usize,
    rate: u32,
    kind: SampleKind,
}

unsafe fn read_format(ptr: *const WAVEFORMATEX) -> Option<Format> {
    let tag = std::ptr::addr_of!((*ptr).wFormatTag).read_unaligned();
    let channels = std::ptr::addr_of!((*ptr).nChannels).read_unaligned() as usize;
    let rate = std::ptr::addr_of!((*ptr).nSamplesPerSec).read_unaligned();
    let bits = std::ptr::addr_of!((*ptr).wBitsPerSample).read_unaligned();
    // WAVE_FORMAT_EXTENSIBLE (0xFFFE) carries the real format in SubFormat; Data1 3 = float, 1 = PCM.
    let float = match tag {
        3 => true,
        1 => false,
        0xFFFE => {
            let ext = ptr as *const WAVEFORMATEXTENSIBLE;
            let sub = std::ptr::addr_of!((*ext).SubFormat).read_unaligned();
            match sub.data1 {
                3 => true,
                1 => false,
                _ => return None,
            }
        }
        _ => return None,
    };
    let kind = match (float, bits) {
        (true, 32) => SampleKind::Float32,
        (false, 16) => SampleKind::Int16,
        (false, 24) => SampleKind::Int24,
        (false, 32) => SampleKind::Int32,
        _ => return None,
    };
    (channels > 0).then_some(Format { channels, rate, kind })
}

fn decode(bytes: &[u8], kind: SampleKind) -> Vec<f32> {
    match kind {
        SampleKind::Float32 => bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect(),
        SampleKind::Int16 => bytes.chunks_exact(2).map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0).collect(),
        SampleKind::Int24 => bytes
            .chunks_exact(3)
            .map(|b| (i32::from_le_bytes([0, b[0], b[1], b[2]]) >> 8) as f32 / 8_388_608.0)
            .collect(),
        SampleKind::Int32 => bytes
            .chunks_exact(4)
            .map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2_147_483_648.0)
            .collect(),
    }
}

/// Maps the QPC timeline (100 ns units) to Unix seconds.
struct Clock {
    unix: f64,
    qpc: f64,
}

impl Clock {
    fn now() -> Self {
        let unix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_secs_f64());
        Self { unix, qpc: qpc_100ns() }
    }

    fn at(&self, qpc_100ns: u64) -> f64 {
        self.unix + (qpc_100ns as f64 - self.qpc) / 1e7
    }
}

fn qpc_100ns() -> f64 {
    let (mut counter, mut freq) = (0i64, 0i64);
    unsafe {
        let _ = QueryPerformanceCounter(&mut counter);
        let _ = QueryPerformanceFrequency(&mut freq);
    }
    if freq <= 0 { 0.0 } else { counter as f64 * 1e7 / freq as f64 }
}

fn open_device(enumerator: &IMMDeviceEnumerator, source: &Source) -> Result<IMMDevice, String> {
    unsafe {
        match source {
            Source::Microphone(id) => {
                let wide: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
                enumerator.GetDevice(PCWSTR(wide.as_ptr())).map_err(|e| format!("device: {e}"))
            }
            Source::ProcessLoopback(_) => Err("process loopback has no endpoint".into()),
            Source::Loopback => {
                enumerator.GetDefaultAudioEndpoint(eRender, eConsole).map_err(|e| format!("no output device: {e}"))
            }
        }
    }
}

struct EventHandle(HANDLE);

impl EventHandle {
    fn new() -> Result<Self, String> {
        unsafe { CreateEventW(None, false, false, PCWSTR::null()) }
            .map(Self)
            .map_err(|e| format!("event: {e}"))
    }

    fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for EventHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

struct Stream {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    event: Option<EventHandle>,
    format: Format,
    target: Option<OwnedHandle>,
}

impl Drop for Stream {
    fn drop(&mut self) {
        unsafe {
            let _ = self.client.Stop();
        }
    }
}

fn open_stream(device: &IMMDevice, loopback: bool, event_driven: bool) -> Result<Stream, String> {
    unsafe {
        // Declared before `client` so on any error path `IAudioClient` releases before `CloseHandle`.
        let mut event: Option<EventHandle> = None;
        let client: IAudioClient = device.Activate(CLSCTX_ALL, None).map_err(|e| format!("activate: {e}"))?;
        let mix = client.GetMixFormat().map_err(|e| format!("mix format: {e}"))?;
        let format = read_format(mix);
        let mut flags = 0u32;
        if loopback {
            flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
        }
        if event_driven {
            flags |= AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        }
        // 200 ms shared-mode buffer.
        let init = client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2_000_000, 0, mix, None);
        CoTaskMemFree(Some(mix as *const _));
        let format = format.ok_or_else(|| "unsupported sample format".to_string())?;
        init.map_err(|e| format!("initialize: {e}"))?;
        if event_driven {
            let handle = EventHandle::new()?;
            client.SetEventHandle(handle.raw()).map_err(|e| format!("set event: {e}"))?;
            event = Some(handle);
        }
        let capture: IAudioCaptureClient = client.GetService().map_err(|e| format!("capture service: {e}"))?;
        client.Start().map_err(|e| format!("start: {e}"))?;
        Ok(Stream { client, capture, event, format, target: None })
    }
}

#[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
struct ActivationDone(Sender<()>);

impl IAgileObject_Impl for ActivationDone_Impl {}

#[allow(non_snake_case)]
impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationDone_Impl {
    fn ActivateCompleted(&self, _operation: Option<&IActivateAudioInterfaceAsyncOperation>) -> WinResult<()> {
        let _ = self.0.send(());
        Ok(())
    }
}

fn activate_process_loopback(pid: u32) -> Result<IAudioClient, String> {
    use windows_core::imp::{BLOB, PROPVARIANT as RawVariant, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0};
    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 { ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
            TargetProcessId: pid, ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
        }},
    };
    // The blob borrows the activation parameters on the stack, so skip PropVariantClear.
    let variant = std::mem::ManuallyDrop::new(unsafe { PROPVARIANT::from_raw(RawVariant {
        Anonymous: PROPVARIANT_0 { Anonymous: PROPVARIANT_0_0 {
            vt: windows::Win32::System::Variant::VT_BLOB.0,
            wReserved1: 0, wReserved2: 0, wReserved3: 0,
            Anonymous: PROPVARIANT_0_0_0 { blob: BLOB {
                cbSize: std::mem::size_of_val(&params) as u32,
                pBlobData: std::ptr::from_mut(&mut params).cast(),
            }},
        }},
    }) });
    let (tx, rx) = mpsc::channel();
    let callback: IActivateAudioInterfaceCompletionHandler = ActivationDone(tx).into();
    let operation = unsafe {
        ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&*variant), &callback)
    }.map_err(|e| format!("activate process loopback: {e}"))?;
    rx.recv_timeout(Duration::from_secs(3)).map_err(|e| format!("wait for process loopback: {e}"))?;
    let mut status = HRESULT(0);
    let mut interface = None;
    unsafe { operation.GetActivateResult(&mut status, &mut interface) }.map_err(|e| format!("process loopback result: {e}"))?;
    status.ok().map_err(|e| format!("process loopback activation: {e}"))?;
    interface.ok_or("missing process loopback client")?.cast().map_err(|e| format!("process loopback client: {e}"))
}

fn open_process_stream(id: ProcessId) -> Result<Stream, String> {
    let target = sessions::open_target(id).ok_or("meeting process ended")?;
    let event = EventHandle::new()?;
    let client = activate_process_loopback(id.pid)?;
    if !sessions::running(&target) {
        return Err("meeting process ended".into());
    }
    // The virtual process device does not implement GetMixFormat. Use the format from Microsoft's sample.
    let wave = WAVEFORMATEX {
        wFormatTag: 1,
        nChannels: 2,
        nSamplesPerSec: 44_100,
        nAvgBytesPerSec: 176_400,
        nBlockAlign: 4,
        wBitsPerSample: 16,
        cbSize: 0,
    };
    unsafe {
        let flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
        client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &wave, None)
            .map_err(|e| format!("initialize process loopback: {e}"))?;
        client.SetEventHandle(event.raw()).map_err(|e| format!("set process loopback event: {e}"))?;
        let capture = client.GetService().map_err(|e| format!("process loopback capture service: {e}"))?;
        client.Start().map_err(|e| format!("start process loopback: {e}"))?;
        Ok(Stream { client, capture, event: Some(event), format: Format { channels: 2, rate: 44_100, kind: SampleKind::Int16 }, target: Some(target) })
    }
}

fn capture_thread(source: Source, sink: FrameSink, stop: Arc<AtomicBool>, ready: Sender<Result<String, String>>) {
    let _com = Com::new();
    let loopback = matches!(source, Source::Loopback);
    let opened = (|| -> Result<(Stream, String), String> {
        if let Source::ProcessLoopback(id) = source {
            return Ok((open_process_stream(id)?, "process loopback".into()));
        }
        let enumerator = enumerator().map_err(|e| format!("enumerator: {e}"))?;
        let device = open_device(&enumerator, &source)?;
        let name = property_string(&device, &PKEY_DEVICE_FRIENDLY_NAME).unwrap_or_default();
        // Event-driven where Windows allows it; loopback + events is refused on some systems, so fall back to polling.
        let stream = match open_stream(&device, loopback, true) {
            Ok(s) => s,
            Err(_) => open_stream(&device, loopback, false)?,
        };
        Ok((stream, name))
    })();
    let (stream, name) = match opened {
        Ok(v) => v,
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    let _ = ready.send(Ok(name));
    if let Err(reason) = run(&stream, &sink, &stop) {
        sink.failed(reason);
    }
}

/// One continuous stretch of input. Sending a batch keeps filter history;
/// only a discontinuity, device loss or stop retires the resampler.
struct CaptureBatch {
    resampler: Resampler,
    origin: UnixSeconds,
    received: u64,
    sent: u64,
    pending: Vec<f32>,
}

impl CaptureBatch {
    fn new(rate: u32, origin: UnixSeconds) -> Result<Self, CaptureFailure> {
        Ok(Self {
            resampler: Resampler::new(rate).ok_or(CaptureFailure::Format)?,
            origin,
            received: 0,
            sent: 0,
            pending: Vec::with_capacity(BATCH * 2),
        })
    }

    fn push(&mut self, mono: &[f32]) {
        self.received += mono.len() as u64;
        self.resampler.process_into(mono, &mut self.pending);
    }

    fn start(&self) -> UnixSeconds {
        self.origin + self.sent as f64 / f64::from(TARGET_RATE)
    }

    fn send(&mut self, sink: &FrameSink, minimum: usize) -> bool {
        if self.pending.len() < minimum {
            return true;
        }
        let start = self.start();
        self.sent += self.pending.len() as u64;
        sink.frames(start, std::mem::take(&mut self.pending))
    }

    fn finish(mut self, sink: &FrameSink) -> bool {
        let start = self.start();
        self.pending.extend(self.resampler.finish());
        self.pending.is_empty() || sink.frames(start, self.pending)
    }
}

fn run(stream: &Stream, sink: &FrameSink, stop: &AtomicBool) -> Result<(), CaptureFailure> {
    let mut active = None;
    let result = capture_packets(stream, sink, stop, &mut active);
    // Deliver already accepted packets before notifying the recorder of a
    // device error. The sink reports its own queue failures.
    if active.is_some_and(|batch| !batch.finish(sink)) {
        return Ok(());
    }
    result
}

fn capture_packets(
    stream: &Stream, sink: &FrameSink, stop: &AtomicBool, active: &mut Option<CaptureBatch>,
) -> Result<(), CaptureFailure> {
    let clock = Clock::now();
    let format = &stream.format;

    while !stop.load(Ordering::Relaxed) {
        match &stream.event {
            Some(event) => unsafe {
                // Loopback streams send no events while nothing plays: wake up regularly anyway.
                if WaitForSingleObject(event.raw(), 50) != WAIT_OBJECT_0 {
                    // timeout: fall through and look for packets (there usually are none)
                }
            },
            None => std::thread::sleep(Duration::from_millis(10)),
        }
        loop {
            let packet = unsafe { stream.capture.GetNextPacketSize() }.map_err(|_| CaptureFailure::Stream)?;
            if packet == 0 {
                break;
            }
            let (mut data, mut frames, mut flags, mut qpc) = (std::ptr::null_mut::<u8>(), 0u32, 0u32, 0u64);
            unsafe { stream.capture.GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut qpc)) }
                .map_err(|_| CaptureFailure::Stream)?;
            let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
            let discontinuity = flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32 != 0;
            let mono = if silent || data.is_null() {
                vec![0.0f32; frames as usize]
            } else {
                let bytes_per_sample = match format.kind {
                    SampleKind::Float32 | SampleKind::Int32 => 4,
                    SampleKind::Int16 => 2,
                    SampleKind::Int24 => 3,
                };
                let len = frames as usize * format.channels * bytes_per_sample;
                let bytes = unsafe { std::slice::from_raw_parts(data, len) };
                downmix(&decode(bytes, format.kind), format.channels)
            };
            unsafe { stream.capture.ReleaseBuffer(frames) }.map_err(|_| CaptureFailure::Stream)?;

            let expected = active.as_ref().map(|b| b.origin + b.received as f64 / f64::from(format.rate));
            let packet_time = if qpc != 0 && flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 == 0 {
                clock.at(qpc)
            } else {
                expected.unwrap_or_else(|| clock.at(qpc_100ns() as u64) - f64::from(frames) / f64::from(format.rate))
            };
            if discontinuity || expected.is_some_and(|e| (packet_time - e).abs() > MAX_DRIFT) {
                if active.take().is_some_and(|batch| !batch.finish(sink)) {
                    return Ok(());
                }
            }
            let batch = match active {
                Some(batch) => batch,
                None => active.insert(CaptureBatch::new(format.rate, packet_time)?),
            };
            batch.push(&mono);
            if !batch.send(sink, BATCH) {
                *active = None;
                return Ok(());
            }
        }
        if stream.target.as_ref().is_some_and(|target| !sessions::running(target)) {
            return Err(CaptureFailure::Stream);
        }
        // A quiet loopback never fills a batch; do not hold audio back.
        if active.as_mut().is_some_and(|batch| !batch.send(sink, BATCH / 4)) {
            *active = None;
            return Ok(());
        }
    }
    Ok(())
}

/// Wakes a blocked capture loop. (Only used by tests.)
#[allow(dead_code)]
pub fn signal(event: HANDLE) {
    unsafe {
        let _ = SetEvent(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Com::StructuredStorage::InitPropVariantFromCLSID;

    #[test]
    fn stopping_after_a_batch_preserves_the_filter_tail_and_its_timestamp() {
        use crate::audio::logic::Track;
        for packet in [441, 480, 4_800, 76_800] {
            let (tx, rx) = mpsc::channel();
            let sink = FrameSink::new(tx, Track::Mic, 7, Default::default());
            let mut batch = CaptureBatch::new(48_000, 100.0).unwrap();
            let mut input = vec![0.0; 76_800];
            input[76_799] = 1.0;
            for chunk in input.chunks(packet) {
                batch.push(chunk);
                assert!(batch.send(&sink, BATCH));
                assert!(batch.send(&sink, BATCH / 4));
            }
            assert!(batch.finish(&sink));
            let mut samples = Vec::new();
            for msg in rx.try_iter() {
                let Msg::Frames { start, samples: part, generation: 7, .. } = msg else { panic!("unexpected message") };
                assert_eq!(start, 100.0 + samples.len() as f64 / 16_000.0);
                assert!(!part.is_empty());
                samples.extend(part);
            }
            assert_eq!(samples.len(), 25_600);
            assert!(samples.last().unwrap().abs() > 0.01);
        }
    }

    #[test]
    fn only_the_pc_container_marks_an_endpoint_built_in() {
        let pc = GUID::from_u128(0x00000000_0000_0000_ffff_ffffffffffff);
        let external = GUID::from_u128(0x12345678_9abc_def0_1234_56789abcdef0);
        assert!(is_pc_container(&unsafe { InitPropVariantFromCLSID(&pc) }.unwrap()));
        assert!(!is_pc_container(&unsafe { InitPropVariantFromCLSID(&external) }.unwrap()));
        assert!(!is_pc_container(&PROPVARIANT::default()));
    }

    #[test]
    fn lists_endpoints_without_failing() {
        let (devices, default) = WasapiHost::new().microphones().expect("enumeration works even with no capture device");
        if let Some(default) = default {
            assert!(devices.iter().any(|d| d.id == default), "default must be one of the active devices");
        }
        for d in &devices {
            assert!(!d.id.is_empty() && !d.name.is_empty());
        }
    }

    #[test]
    fn decode_handles_all_sample_kinds() {
        assert_eq!(decode(&0.5f32.to_le_bytes(), SampleKind::Float32), vec![0.5]);
        assert_eq!(decode(&(-16384i16).to_le_bytes(), SampleKind::Int16), vec![-0.5]);
        assert_eq!(decode(&[0x00, 0x00, 0x40], SampleKind::Int24), vec![0.5]);
        assert_eq!(decode(&(0x4000_0000i32).to_le_bytes(), SampleKind::Int32), vec![0.5]);
    }

    #[test]
    fn watch_devices_timeout_stops_late_registration_and_cleans_up() {
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let unregistered = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&unregistered);
        let result = start_device_watch(Duration::from_millis(50), move || {
            // Finishes registration after the caller has already timed out.
            std::thread::sleep(Duration::from_millis(150));
            Ok(Box::new(move || {
                flag.store(true, Ordering::SeqCst);
                let _ = done_tx.send(());
            }) as Box<dyn FnOnce()>)
        });
        assert!(result.is_err(), "watch must time out");
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("late-registering watch thread must unregister and exit instead of hanging");
        assert!(unregistered.load(Ordering::SeqCst));
    }

    #[test]
    fn event_handle_is_closed_when_stream_setup_fails() {
        use windows::Win32::Foundation::GetHandleInformation;
        use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessHandleCount};

        fn fail_after_creating_event() -> Result<HANDLE, String> {
            let handle = EventHandle::new()?;
            let raw = handle.raw();
            // Simulate GetService or Start failing after CreateEventW succeeded.
            let step: Result<(), &str> = Err("simulated failure");
            if step.is_err() {
                drop(handle);
                return Ok(raw);
            }
            unreachable!()
        }

        let leaked_candidate = fail_after_creating_event().unwrap();
        let mut flags = 0u32;
        let still_valid = unsafe { GetHandleInformation(leaked_candidate, &mut flags) }.is_ok();
        assert!(!still_valid, "event handle must be closed when setup fails");

        let mut before = 0u32;
        let mut after = 0u32;
        unsafe { GetProcessHandleCount(GetCurrentProcess(), &mut before) }.unwrap();
        for _ in 0..64 {
            let _ = (|| -> Result<(), String> {
                let _handle = EventHandle::new()?;
                Err("start failed".into())
            })();
        }
        unsafe { GetProcessHandleCount(GetCurrentProcess(), &mut after) }.unwrap();
        assert!(
            after <= before + 8,
            "repeated failed event creations must not leak handles (before={before}, after={after})"
        );
    }

    struct Stopper {
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl Stopper {
        fn finish(mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    /// Manual hardware test: `cargo test loopback_smoke -- --ignored --nocapture`, then play any sound
    /// on the default output device (for example `windows/scripts/play.ps1`) while it runs.
    #[test]
    #[ignore = "needs an output device and something playing"]
    fn loopback_smoke() {
        use crate::audio::host::{FrameSink, Msg};
        use crate::audio::logic::Track;
        let (tx, rx) = std::sync::mpsc::channel();
        let queued = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        // A 440 Hz tone from 2 s to 8 s, played by this process so the test needs nothing else.
        let tone: Vec<f32> = (0..16_000 * 6).map(|i| 0.2 * (i as f32 * 440.0 * std::f32::consts::TAU / 16_000.0).sin()).collect();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            render(&tone, 16_000);
        });
        let stop = Arc::new(AtomicBool::new(false));
        let sink = FrameSink::new(tx, Track::Sys, 1, Arc::clone(&queued));
        let (thread_stop, thread_sink) = (Arc::clone(&stop), sink.clone());
        let capture = std::thread::spawn(move || {
            let _com = Com::new();
            let device = test_output();
            eprintln!("capturing {}", property_string(&device, &PKEY_DEVICE_FRIENDLY_NAME).unwrap_or_default());
            let stream = open_stream(&device, true, true).expect("loopback stream");
            let _ = run(&stream, &thread_sink, &thread_stop);
        });
        let handle = Stopper { stop, thread: Some(capture) };
        let (mut frames, mut samples, mut peak, mut first, mut last) = (0usize, 0usize, 0.0f32, None, 0.0f64);
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while std::time::Instant::now() < deadline {
            if let Ok(Msg::Frames { start, samples: s, .. }) = rx.recv_timeout(Duration::from_millis(200)) {
                queued.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
                frames += 1;
                samples += s.len();
                peak = s.iter().fold(peak, |p, v| p.max(v.abs()));
                first.get_or_insert(start);
                last = start + s.len() as f64 / 16_000.0;
            }
        }
        handle.finish();
        eprintln!("loopback: {frames} frames, {:.1} s of audio, peak {peak:.3}, span {:.1} s", samples as f64 / 16_000.0, last - first.unwrap_or(last));
        assert!(frames > 0, "no audio was delivered");
    }

    #[test]
    #[ignore = "reads current Windows audio sessions"]
    fn print_meeting_audio_sessions() {
        let _com = Com::new();
        let enumerator = enumerator().unwrap();
        eprintln!("active sessions (pid: input, output): {:?}", sessions::active_sessions(&enumerator).unwrap());
        let processes = sessions::read(&enumerator).unwrap();
        eprintln!("meeting processes: {processes:?}");
        eprintln!("route from current activity: {:?}", super::super::meeting::MeetingRoute::resolve(&processes, None));
    }

    #[test]
    #[ignore = "helper for process_loopback_smoke"]
    fn play_process_loopback_test_tone() {
        use std::io::Read;
        let frequency: f32 = std::env::var("TACIT_TEST_TONE_HZ").unwrap().parse().unwrap();
        std::io::stdin().read_exact(&mut [0]).unwrap();
        let tone: Vec<f32> = (0..16_000 * 2)
            .map(|i| 0.1 * (i as f32 * frequency * std::f32::consts::TAU / 16_000.0).sin())
            .collect();
        render(&tone, 16_000);
    }

    #[test]
    #[ignore = "needs Windows process loopback and an active output device"]
    fn process_loopback_smoke() {
        use std::io::Write;
        use std::process::{Child, Command, Stdio};
        use std::time::Instant;

        struct Tone(Child);
        impl Tone {
            fn new(frequency: u32) -> Self {
                Self(Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "audio::wasapi::tests::play_process_loopback_test_tone", "--ignored"])
                    .env("TACIT_TEST_TONE_HZ", frequency.to_string())
                    .stdin(Stdio::piped())
                    .spawn().unwrap())
            }

            fn play(&mut self) {
                self.0.stdin.take().unwrap().write_all(&[1]).unwrap();
            }
        }
        impl Drop for Tone {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let _com = Com::new();
        let mut wanted = Tone::new(440);
        let mut other = Tone::new(997);
        let id = sessions::identity(wanted.0.id()).expect("playing process identity");
        let stream = open_process_stream(id).expect("process-loopback stream");
        let before_tones = qpc_100ns();
        other.play();
        wanted.play();
        let deadline = Instant::now() + Duration::from_secs(4);
        let mut samples = Vec::new();
        let mut previous_stamp = 0;
        while Instant::now() < deadline {
            unsafe {
                WaitForSingleObject(stream.event.as_ref().unwrap().raw(), 50);
                while stream.capture.GetNextPacketSize().unwrap() > 0 {
                    let (mut data, mut frames, mut flags, mut qpc) = (std::ptr::null_mut(), 0, 0, 0);
                    stream.capture.GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut qpc)).unwrap();
                    if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 == 0 && !data.is_null() {
                        let pcm = std::slice::from_raw_parts(data, frames as usize * 4);
                        let mono = downmix(&decode(pcm, SampleKind::Int16), 2);
                        if mono.iter().any(|sample| sample.abs() > 0.01) {
                            assert_eq!(flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32, 0);
                            assert!((before_tones - 2_500_000.0..=qpc_100ns() + 2_500_000.0).contains(&(qpc as f64)),
                                "packet timestamp {qpc} does not match the performance counter");
                            assert!(qpc > previous_stamp, "packet clock must advance");
                            previous_stamp = qpc;
                            samples.extend(mono);
                        }
                    }
                    stream.capture.ReleaseBuffer(frames).unwrap();
                }
            }
            // Once both fixtures have played, the last buffered packet has already been drained.
            if wanted.0.try_wait().unwrap().is_some() && other.0.try_wait().unwrap().is_some() {
                break;
            }
        }
        assert!(wanted.0.try_wait().unwrap().is_some_and(|status| status.success()), "target tone did not finish");
        assert!(other.0.try_wait().unwrap().is_some_and(|status| status.success()), "competing tone did not finish");
        assert!(samples.len() >= 44_100, "captured fewer than 1 s of the target tone");
        let strength = |frequency: f64| {
            let (re, im) = samples.iter().enumerate().fold((0.0, 0.0), |(re, im), (index, sample)| {
                let phase = index as f64 * std::f64::consts::TAU * frequency / 44_100.0;
                (re + f64::from(*sample) * phase.cos(), im + f64::from(*sample) * phase.sin())
            });
            2.0 * re.hypot(im) / samples.len() as f64
        };
        let (target, competing) = (strength(440.0), strength(997.0));
        assert!(target > 0.02 && competing < target / 20.0, "target {target}, competing {competing}");
        eprintln!("process loopback: {} frames, target amplitude {target:.4}, competing amplitude {competing:.4}", samples.len());
    }

    /// The output device for hardware tests: `TACIT_OUT_ID` if set, otherwise the default.
    fn test_output() -> IMMDevice {
        let enumerator = enumerator().unwrap();
        match std::env::var("TACIT_OUT_ID") {
            Ok(id) => open_device(&enumerator, &Source::Microphone(id)).unwrap(),
            Err(_) => unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }.unwrap(),
        }
    }

    /// Plays mono samples on the default output device through WASAPI (shared mode, Windows converts the rate).
    /// Test tool: it makes a sound the loopback capture must see, without depending on other programs.
    fn render(samples: &[f32], rate: u32) {
        use windows::Win32::Media::Audio::{
            IAudioRenderClient, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        };
        let _com = Com::new();
        let device = test_output();
        let client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }.unwrap();
        let format = WAVEFORMATEX {
            wFormatTag: 1,
            nChannels: 1,
            nSamplesPerSec: rate,
            nAvgBytesPerSec: rate * 2,
            nBlockAlign: 2,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        unsafe {
            client
                .Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                    10_000_000,
                    0,
                    &format,
                    None,
                )
                .expect("render initialize");
            let out: IAudioRenderClient = client.GetService().unwrap();
            let capacity = client.GetBufferSize().unwrap();
            client.Start().unwrap();
            let mut written = 0usize;
            while written < samples.len() {
                let free = capacity - client.GetCurrentPadding().unwrap();
                let n = (free as usize).min(samples.len() - written);
                if n > 0 {
                    let buffer = out.GetBuffer(n as u32).unwrap() as *mut i16;
                    for (i, s) in samples[written..written + n].iter().enumerate() {
                        *buffer.add(i) = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
                    }
                    out.ReleaseBuffer(n as u32, 0).unwrap();
                    written += n;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            while client.GetCurrentPadding().unwrap() > 0 {
                std::thread::sleep(Duration::from_millis(20));
            }
            let _ = client.Stop();
        }
    }

    /// Manual: plays the WAV in `TACIT_TEST_WAV` on the default output device.
    #[test]
    #[ignore = "plays a sound"]
    fn play_test_wav() {
        let wav = crate::audio::testwav::from_env().expect("set TACIT_TEST_WAV");
        render(&wav.samples, wav.rate);
    }


    /// Manual: `TACIT_MUTE=0` / `TACIT_MUTE=1` unmutes / mutes the output device (`TACIT_OUT_ID`, default if unset).
    #[test]
    #[ignore = "changes the system mute state"]
    fn set_output_mute() {
        use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
        let mute = std::env::var("TACIT_MUTE").map(|v| v == "1").expect("set TACIT_MUTE=0 or 1");
        let _com = Com::new();
        let volume: IAudioEndpointVolume = unsafe { test_output().Activate(CLSCTX_ALL, None) }.unwrap();
        unsafe { volume.SetMute(mute, std::ptr::null()) }.unwrap();
        eprintln!("muted = {}", unsafe { volume.GetMute() }.unwrap().as_bool());
    }
}
