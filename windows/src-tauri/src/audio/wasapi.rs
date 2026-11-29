//! WASAPI capture (shared mode) built directly on the `windows` crate.
//!
//! Why not `cpal`: loopback capture of the default output device, the exact endpoint ids, Bluetooth
//! detection through the endpoint properties, and `IMMNotificationClient` change notifications are
//! all needed, and each would have to be bypassed or re-done underneath cpal anyway.
//!
//! * Microphone track: `eCapture` endpoint (chosen by `logic::resolve_microphone`).
//! * System track: the default `eRender` endpoint opened with `AUDCLNT_STREAMFLAGS_LOOPBACK`.
//!   A loopback stream delivers no packets (and no events) while nothing plays, so the loop waits with a
//!   timeout; the recorder pipeline treats the resulting gap as silence.
//!
//! Both are converted to mono and resampled to 16 kHz on the capture thread.

use super::host::{CaptureFailure, CaptureHandle, CaptureHost, FrameSink, Msg, Source};
use super::logic::{MicDevice, UnixSeconds};
use super::resample::{downmix, Resampler, TARGET_RATE};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;
use windows::core::{implement, Result as WinResult, GUID, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    eCapture, eConsole, eRender, EDataFlow, ERole, IAudioCaptureClient, IAudioClient, IMMDevice, IMMDeviceEnumerator,
    IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY,
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_LOOPBACK, DEVICE_STATE, DEVICE_STATE_ACTIVE, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

const PKEY_DEVICE_ENUMERATOR: PROPERTYKEY =
    PROPERTYKEY { fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0), pid: 24 };
const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY =
    PROPERTYKEY { fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0), pid: 14 };

/// Frames are handed to the recorder in batches of about this many 16 kHz samples (100 ms).
const BATCH: usize = 1600;
/// Restart the stream when packet timestamps and the sample count disagree by more than this.
const MAX_DRIFT: f64 = 0.15;

/// Initialises COM for the current thread and releases it on drop.
struct Com;

impl Com {
    fn new() -> Self {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        Com
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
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

fn property_string(device: &IMMDevice, key: &PROPERTYKEY) -> Option<String> {
    unsafe {
        let store = device.OpenPropertyStore(STGM_READ).ok()?;
        let value = store.GetValue(key).ok()?;
        let text = value.to_string();
        (!text.is_empty()).then_some(text)
    }
}

fn describe(device: &IMMDevice) -> Option<MicDevice> {
    let id = device_id(device).ok()?;
    let name = property_string(device, &PKEY_DEVICE_FRIENDLY_NAME).unwrap_or_else(|| id.clone());
    let enumerator = property_string(device, &PKEY_DEVICE_ENUMERATOR).unwrap_or_default().to_ascii_uppercase();
    // Bluetooth endpoints are enumerated by BTHENUM / BTHHFENUM / BTHLEENUM.
    let bluetooth = enumerator.starts_with("BTH") || name.to_ascii_lowercase().contains("hands-free");
    Some(MicDevice { id, name, bluetooth })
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
                Source::Loopback => "tacit-audio-sys".into(),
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
        Ok(Stream { client, capture, event, format })
    }
}

fn capture_thread(source: Source, sink: FrameSink, stop: Arc<AtomicBool>, ready: Sender<Result<String, String>>) {
    let _com = Com::new();
    let loopback = matches!(source, Source::Loopback);
    let opened = (|| -> Result<(Stream, String), String> {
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

fn run(stream: &Stream, sink: &FrameSink, stop: &AtomicBool) -> Result<(), CaptureFailure> {
    let clock = Clock::now();
    let format = &stream.format;
    let mut resampler: Option<Resampler> = None;
    let mut origin: Option<UnixSeconds> = None; // wall-clock time of input sample 0 of the current stream
    let mut input_total: u64 = 0;
    let mut output_total: u64 = 0;
    let mut batch: Vec<f32> = Vec::with_capacity(BATCH * 2);
    let mut batch_start: UnixSeconds = 0.0;

    macro_rules! flush_batch {
        () => {
            if !batch.is_empty() {
                let samples = std::mem::take(&mut batch);
                if !sink.frames(batch_start, samples) {
                    return Ok(());
                }
            }
        };
    }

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

            let packet_time = if qpc != 0 { clock.at(qpc) } else { origin.map_or(clock.unix, |o| o + input_total as f64 / f64::from(format.rate)) };
            let expected = origin.map(|o| o + input_total as f64 / f64::from(format.rate));
            if resampler.is_none() || discontinuity || expected.is_some_and(|e| (packet_time - e).abs() > MAX_DRIFT) {
                flush_batch!();
                resampler = Some(Resampler::new(format.rate).ok_or(CaptureFailure::Format)?);
                origin = Some(packet_time);
                input_total = 0;
                output_total = 0;
            }
            let Some(resampler) = resampler.as_mut() else { continue };
            input_total += mono.len() as u64;
            let out = resampler.process(&mono);
            if out.is_empty() {
                continue;
            }
            if batch.is_empty() {
                batch_start = origin.unwrap_or(packet_time) + output_total as f64 / f64::from(TARGET_RATE);
            }
            output_total += out.len() as u64;
            batch.extend_from_slice(&out);
            if batch.len() >= BATCH {
                flush_batch!();
            }
        }
        // A quiet loopback never fills a batch; do not hold audio back.
        if !batch.is_empty() && batch.len() >= BATCH / 4 {
            flush_batch!();
        }
    }
    flush_batch!();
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
