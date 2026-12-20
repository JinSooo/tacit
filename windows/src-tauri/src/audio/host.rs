//! What the recorder needs from the operating system, as traits, so the recording logic can be
//! tested without audio hardware. The Windows implementation is in `wasapi.rs`.

use super::logic::{MicDevice, Track, UnixSeconds};
use super::meeting::{MeetingProcess, ProcessId};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Arc;

/// Messages for the recorder thread.
pub enum Msg {
    /// 16 kHz mono samples of one track; `start` is the wall-clock time of the first sample.
    Frames { track: Track, generation: u64, start: UnixSeconds, samples: Vec<f32> },
    CaptureFailed { track: Track, generation: u64, reason: CaptureFailure },
    /// The audio device list or the default devices changed.
    DevicesChanged,
    MicrophoneActivityChanged,
    MicrophoneWatchLost,
    /// Something outside changed (settings, pause, shutdown); re-evaluate now.
    Wake,
    /// The computer goes to sleep, or is back.
    Sleep(bool),
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureFailure {
    /// The recorder could not keep up with the audio.
    Behind,
    /// The device went away or the stream broke.
    Stream,
    /// Unsupported sample format.
    Format,
}

/// Limits how many frame messages may wait for the recorder (about 10 s of audio in 100 ms batches).
pub const MAX_QUEUED_FRAMES: usize = 100;

#[derive(Clone)]
pub struct FrameSink {
    tx: Sender<Msg>,
    track: Track,
    generation: u64,
    queued: Arc<AtomicUsize>,
}

impl FrameSink {
    pub fn new(tx: Sender<Msg>, track: Track, generation: u64, queued: Arc<AtomicUsize>) -> Self {
        Self { tx, track, generation, queued }
    }

    /// Returns false when the capture should stop (queue full or the recorder is gone).
    pub fn frames(&self, start: UnixSeconds, samples: Vec<f32>) -> bool {
        if self.queued.fetch_add(1, Ordering::AcqRel) >= MAX_QUEUED_FRAMES {
            self.queued.fetch_sub(1, Ordering::AcqRel);
            self.failed(CaptureFailure::Behind);
            return false;
        }
        if self.tx.send(Msg::Frames { track: self.track, generation: self.generation, start, samples }).is_err() {
            self.queued.fetch_sub(1, Ordering::AcqRel);
            return false;
        }
        true
    }

    pub fn failed(&self, reason: CaptureFailure) {
        let _ = self.tx.send(Msg::CaptureFailed { track: self.track, generation: self.generation, reason });
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    Microphone(String),
    /// Everything the default output device plays.
    Loopback,
    ProcessLoopback(ProcessId),
}

pub trait CaptureHandle: Send {
    /// Name of the device actually used.
    fn device_name(&self) -> String;
    /// Stops capturing and waits for the capture thread to end.
    fn stop(self: Box<Self>);
}

pub trait CaptureHost: Send + Sync {
    /// Active capture devices and the system default one.
    fn microphones(&self) -> Result<(Vec<MicDevice>, Option<String>), String>;
    /// Id of the default output device (the one loopback capture follows).
    fn default_output(&self) -> Option<String>;
    fn start(&self, source: Source, sink: FrameSink) -> Result<Box<dyn CaptureHandle>, String>;
    /// Active sessions attributed to a recognized meeting program.
    fn meeting_processes(&self) -> Result<Vec<MeetingProcess>, String> {
        Err("audio sessions unavailable".into())
    }
    fn process_is_running(&self, _id: ProcessId) -> bool { true }
    /// Whether sound is being played right now: by the default output device, or by one of these processes.
    fn sounding(&self, _processes: Option<&[ProcessId]>) -> bool { false }
    /// Starts reporting device changes as `Msg::DevicesChanged`. The returned guard stops it on drop.
    fn watch_devices(&self, tx: Sender<Msg>) -> Result<Box<dyn Send>, String>;
}
