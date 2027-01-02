//! Play only the bytes permitted by the existing range and sample readers.
//! NSH 0.12's AudioPlayer stages blob/data sources in a file. Keep decrypted
//! recordings in RAM instead and give MediaPlayer an in-memory WinRT stream.
use std::{
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};
use windows::{
    core::{Error, Result as WinResult, HSTRING},
    Foundation::TypedEventHandler,
    Media::{Core::MediaSource, Playback::MediaPlayer},
    Storage::Streams::{DataWriter, InMemoryRandomAccessStream},
    Win32::{
        Foundation::E_FAIL,
        System::{
            Com::{CoDecrementMTAUsage, CoIncrementMTAUsage, CO_MTA_USAGE_COOKIE},
            WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        },
    },
};

const FAILED: &str = "playback_unavailable";

// windows-rs caches agile DataWriter and MediaSource factories across calls.
// Tearing down the last MTA worker between streams leaves those factories
// unusable on the next worker, even when the reader window has been recreated.
// This lease holds no player, stream, audio device or recording data.
enum MediaRuntime {
    Idle,
    Active(CO_MTA_USAGE_COOKIE),
    Closed,
}

// SAFETY: the MTA usage cookie is opaque. CoDecrementMTAUsage explicitly
// permits release from a different thread. The mutex serializes ownership.
unsafe impl Send for MediaRuntime {}

static MEDIA_RUNTIME: Mutex<MediaRuntime> = Mutex::new(MediaRuntime::Idle);

pub(crate) fn shutdown() {
    let previous = std::mem::replace(&mut *MEDIA_RUNTIME.lock().unwrap(), MediaRuntime::Closed);
    if let MediaRuntime::Active(cookie) = previous {
        // SAFETY: release once during app exit, before process teardown.
        // A worker still closing its stream has its own RoInitialize below.
        let _ = unsafe { CoDecrementMTAUsage(cookie) };
    }
}

enum Command {
    Pause,
    Resume,
    Stop,
    End,
    Failed,
}

#[derive(Clone, Default)]
pub(crate) struct Output {
    current: Arc<Mutex<Option<(u64, mpsc::Sender<Command>)>>>,
    // A withdrawal acknowledgement waits for the device to release the
    // previous stream. Loading a range from the hub never holds this lock.
    device: Arc<tokio::sync::Mutex<()>>,
}

pub(crate) struct Session {
    pub id: u64,
    events: mpsc::Receiver<Command>,
    sender: mpsc::Sender<Command>,
    output: Output,
}

impl Output {
    /// Reserve on the engine thread, before the first await. A stop or a new
    /// click also cancels a slow read that hasn't reached the speaker yet.
    pub fn begin(&self, id: u64) -> Session {
        let (sender, events) = mpsc::channel();
        if let Some((_, prior)) = self.current.lock().unwrap().replace((id, sender.clone())) {
            let _ = prior.send(Command::Stop);
        }
        Session {
            id,
            events,
            sender,
            output: self.clone(),
        }
    }

    pub fn control(&self, id: u64, action: &str) -> Result<(), String> {
        let mut active = self.current.lock().unwrap();
        if let Some((_, sender)) = active.as_ref().filter(|(current, _)| *current == id) {
            let _ = sender.send(match action {
                "pause" => Command::Pause,
                "resume" => Command::Resume,
                "stop" => Command::Stop,
                _ => return Err("invalid_action".into()),
            });
            if action == "stop" {
                *active = None;
            }
        }
        Ok(())
    }

    pub fn stop(&self) {
        if let Some((_, sender)) = self.current.lock().unwrap().take() {
            let _ = sender.send(Command::Stop);
        }
    }

    pub async fn quiet(&self) {
        self.stop();
        drop(self.device.lock().await);
    }
}

impl Session {
    pub(crate) fn current(&self) -> bool {
        self.output
            .current
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|(id, _)| *id == self.id)
    }

    pub async fn play(
        self,
        bytes: Vec<u8>,
        mime: String,
        progress: impl Fn(i64, i64) + Send + 'static,
    ) -> Result<bool, String> {
        let device = self.output.device.clone().lock_owned().await;
        if !self.current() {
            return Ok(false);
        }
        tokio::task::spawn_blocking(move || {
            let _device = device;
            let _apartment = Apartment::enter().map_err(|_| FAILED)?;
            let result = self.render(&bytes, &mime, progress);
            if self.current() {
                result.map_err(|_| FAILED.to_string())
            } else {
                Ok(false)
            }
        })
        .await
        .map_err(|_| FAILED)?
    }

    fn render(&self, bytes: &[u8], mime: &str, progress: impl Fn(i64, i64)) -> WinResult<bool> {
        if !self.current() {
            return Ok(false);
        }
        let stream = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&stream)?;
        writer.WriteBytes(bytes)?;
        if writer.StoreAsync()?.get()? as usize != bytes.len() {
            return Err(Error::from(E_FAIL));
        }
        writer.DetachStream()?;
        stream.Seek(0)?;
        let source = MediaSource::CreateFromStream(&stream, &HSTRING::from(mime))?;
        let player = MediaPlayer::new()?;
        let result = (|| {
            // No system transport controls or lock screen media session.
            player.CommandManager()?.SetIsEnabled(false)?;
            player.SetAutoPlay(false)?;
            let end = self.sender.clone();
            player.MediaEnded(&TypedEventHandler::new(move |_, _| {
                let _ = end.send(Command::End);
                Ok(())
            }))?;
            let failed = self.sender.clone();
            player.MediaFailed(&TypedEventHandler::new(move |_, _| {
                let _ = failed.send(Command::Failed);
                Ok(())
            }))?;
            player.SetSource(&source)?;
            let playback = player.PlaybackSession()?;
            if !self.current() {
                return Ok(false);
            }
            let mut paused = false;
            while let Ok(command) = self.events.try_recv() {
                match command {
                    Command::Pause => paused = true,
                    Command::Resume => paused = false,
                    Command::Stop => return Ok(false),
                    Command::End => return Ok(true),
                    Command::Failed => return Err(Error::from(E_FAIL)),
                }
            }
            if !paused {
                player.Play()?;
            }
            let mut last = 0;
            let mut advanced = Instant::now();
            loop {
                match self.events.recv_timeout(Duration::from_millis(100)) {
                    Ok(Command::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Ok(false)
                    }
                    Ok(Command::End) => return Ok(true),
                    Ok(Command::Failed) => return Err(Error::from(E_FAIL)),
                    Ok(Command::Pause) => {
                        player.Pause()?;
                        paused = true;
                    }
                    Ok(Command::Resume) => {
                        player.Play()?;
                        paused = false;
                        advanced = Instant::now();
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) if paused => {}
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        let position = playback.Position()?.Duration / 10_000;
                        if position != last {
                            last = position;
                            advanced = Instant::now();
                            progress(position, playback.NaturalDuration()?.Duration / 10_000);
                        } else if advanced.elapsed() > Duration::from_secs(15) {
                            return Err(Error::from(E_FAIL));
                        }
                    }
                }
            }
        })();
        let _ = player.Pause();
        let _ = player.Close();
        let _ = source.Close();
        let _ = stream.Close();
        result
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let mut current = self.output.current.lock().unwrap();
        if current.as_ref().is_some_and(|(id, _)| *id == self.id) {
            *current = None;
        }
    }
}
struct Apartment;
impl Apartment {
    fn enter() -> WinResult<Self> {
        // SAFETY: the blocking worker owns this initialization until all
        // media objects have dropped, including on the early returns below.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }?;
        let apartment = Self;
        let mut runtime = MEDIA_RUNTIME.lock().unwrap();
        match *runtime {
            MediaRuntime::Idle => {
                // SAFETY: first use, on an initialized MTA worker. Only
                // shutdown can consume the resulting cookie.
                *runtime = MediaRuntime::Active(unsafe { CoIncrementMTAUsage() }?);
            }
            MediaRuntime::Active(_) => {}
            MediaRuntime::Closed => return Err(Error::from(E_FAIL)),
        }
        Ok(apartment)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: paired on this thread with a successful RoInitialize.
        unsafe { RoUninitialize() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn consecutive_workers_can_create_audio_streams_without_a_device() {
        // Releasing one thread's last apartment used to crash inside the
        // second CreateDataWriter, before a MediaPlayer was even needed.
        for _ in 0..3 {
            std::thread::spawn(|| {
                let _apartment = Apartment::enter().unwrap();
                let stream = InMemoryRandomAccessStream::new().unwrap();
                let writer = DataWriter::CreateDataWriter(&stream).unwrap();
                writer.WriteBytes(&[0; 16]).unwrap();
                assert_eq!(writer.StoreAsync().unwrap().get().unwrap(), 16);
                writer.DetachStream().unwrap();
                stream.Close().unwrap();
            })
            .join()
            .unwrap();
        }
    }

    #[tokio::test]
    async fn stopped_or_superseded_reads_cannot_open_an_output() {
        let out = Output::default();
        let first = out.begin(1);
        let next = out.begin(2);
        out.control(1, "stop").unwrap();
        assert!(next.current());
        assert!(!first
            .play(vec![], "audio/wav".into(), |_, _| unreachable!())
            .await
            .unwrap());
        out.quiet().await;
        assert!(!next
            .play(vec![], "audio/wav".into(), |_, _| unreachable!())
            .await
            .unwrap());
    }

    #[tokio::test]
    #[ignore = "needs an interactive Windows audio endpoint; plays only generated silence"]
    async fn silent_stream_can_pause_resume_and_be_withdrawn() {
        let out = Output::default();
        let run = out.begin(7);
        let silence = crate::transcribe::logic::wav(&vec![0.0; 64000]);
        let (send, mut positions) = tokio::sync::mpsc::unbounded_channel();
        let playing = tokio::spawn(run.play(silence, "audio/wav".into(), move |position, _| {
            let _ = send.send(position);
        }));
        let first = tokio::time::timeout(Duration::from_secs(8), positions.recv())
            .await
            .unwrap()
            .unwrap();
        out.control(7, "pause").unwrap();
        // A notification may already be on the way when pause is requested.
        tokio::time::sleep(Duration::from_millis(200)).await;
        while positions.try_recv().is_ok() {}
        assert!(
            tokio::time::timeout(Duration::from_millis(350), positions.recv())
                .await
                .is_err()
        );
        out.control(7, "resume").unwrap();
        let resumed = tokio::time::timeout(Duration::from_secs(2), positions.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(resumed > first);
        tokio::time::timeout(Duration::from_secs(2), out.quiet())
            .await
            .unwrap();
        assert_eq!(playing.await.unwrap(), Ok(false));
        assert!(out.current.lock().unwrap().is_none());
    }

    #[tokio::test]
    #[ignore = "needs an interactive Windows audio endpoint; plays only generated silence"]
    async fn silent_stream_reports_progress_and_finishes() {
        let out = Output::default();
        let run = out.begin(1);
        let (send, measurements) = mpsc::channel();
        let silence = crate::transcribe::logic::wav(&vec![0.0; 16000]);
        let result = run
            .play(silence, "audio/wav".into(), move |position, duration| {
                let _ = send.send((position, duration));
            })
            .await;
        assert_eq!(result, Ok(true));
        assert!(measurements.try_iter().any(|(p, d)| p > 0 && d == 1000));
    }
}
