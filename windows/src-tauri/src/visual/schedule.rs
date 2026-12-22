use super::Options;
use std::time::{Duration, Instant};

pub(super) struct Frame {
    pub at: Instant,
    pub key: String,
    pub options: Options,
    pub pixels: Vec<u8>,
}

pub(super) enum Outcome {
    Complete(Option<String>),
    Failed { retained: bool },
    Cancelled,
}

#[derive(Default)]
pub(super) struct Slots {
    window: Option<(isize, String, Instant)>,
    last: Option<Instant>,
    retry_online: Option<Instant>,
    capturing: bool,
    online: bool,
    previous: Option<Frame>,
    previous_caption: Option<(String, Options, Option<String>)>,
}

impl Slots {
    // None skips capture, Some(false) captures locally, Some(true) can use the online slot.
    pub fn begin(
        &mut self,
        now: Instant,
        hwnd: isize,
        key: &str,
        options: Options,
    ) -> Option<bool> {
        let save = options.save == Some(true);
        let cloud = options.cloud || options.selection.is_some();
        if !save && !cloud {
            self.window = None;
            self.previous = None;
            self.previous_caption = None;
            return None;
        }
        if !self
            .window
            .as_ref()
            .is_some_and(|(old_hwnd, old_key, _)| *old_hwnd == hwnd && old_key == key)
        {
            self.window = Some((hwnd, key.into(), now));
            return None;
        }
        let send = cloud && !self.online && self.retry_online.is_none_or(|t| now >= t);
        if self.capturing
            || now.duration_since(self.window.as_ref()?.2) < Duration::from_secs(5)
            || self
                .last
                .is_some_and(|t| now.duration_since(t) < Duration::from_secs(15))
            || !(save || send)
        {
            return None;
        }
        self.last = Some(now);
        Some(send)
    }

    #[cfg(test)]
    pub fn is_online(&self) -> bool {
        self.online
    }

    pub fn start_capture(&mut self) {
        self.capturing = true;
    }

    pub fn changed(&self, frame: &Frame) -> bool {
        let Some(previous) = self.previous.as_ref().filter(|p| {
            p.key == frame.key && p.options == frame.options && p.pixels.len() == frame.pixels.len()
        }) else {
            return true;
        };
        frame
            .pixels
            .iter()
            .zip(&previous.pixels)
            .map(|(a, b)| a.abs_diff(*b) as usize)
            .sum::<usize>()
            >= 3 * frame.pixels.len()
    }

    pub fn finish_capture(&mut self, saved: Option<Frame>) {
        if let Some(saved) = saved {
            self.previous = Some(saved);
        }
        self.capturing = false;
    }

    pub fn begin_online(&mut self, frame: Frame) {
        // Reserve this frame for deduplication while the request owns its image.
        self.previous = Some(frame);
        self.online = true;
        self.capturing = false;
    }

    pub fn repeats_caption(&self, key: &str, options: Options, text: &str) -> bool {
        self.previous_caption
            .as_ref()
            .is_some_and(|(k, o, caption)| {
                k == key && *o == options && caption.as_deref() == Some(text)
            })
    }

    pub fn finish_online(
        &mut self,
        at: Instant,
        key: String,
        options: Options,
        now: Instant,
        outcome: Outcome,
    ) {
        let discard = matches!(
            outcome,
            Outcome::Cancelled | Outcome::Failed { retained: false }
        );
        match outcome {
            Outcome::Complete(caption) => self.previous_caption = Some((key, options, caption)),
            Outcome::Failed { .. } => {
                self.previous_caption = Some((key, options, None));
                self.retry_online = Some(now + Duration::from_secs(120));
            }
            Outcome::Cancelled => {}
        }
        if discard && self.previous.as_ref().is_some_and(|frame| frame.at == at) {
            self.previous = None;
        }
        self.online = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Scenario {
        name: String,
        save: bool,
        cloud: bool,
        steps: Vec<Step>,
    }

    #[derive(Deserialize)]
    struct Step {
        at: u64,
        pixel: Option<u8>,
        action: String,
    }

    #[test]
    fn visual_frame_scheduling_shares_desktop_cases() {
        let cases: Vec<Scenario> = serde_json::from_str(include_str!(
            "../../../../schema/fixtures/visual-scheduling.json"
        ))
        .unwrap();
        let start = Instant::now();
        for test in cases {
            let options = Options {
                save: Some(test.save),
                cloud: test.cloud,
                selection: None,
                days: 30,
                revision: 0,
            };
            let key = "chart";
            let mut slots = Slots::default();
            let mut pending = None;
            for step in test.steps {
                let now = start + Duration::from_secs(step.at);
                if let Some(pixel) = step.pixel {
                    let action = if let Some(send) = slots.begin(now, 1, key, options) {
                        slots.start_capture();
                        let frame = Frame {
                            at: now,
                            key: key.into(),
                            options,
                            pixels: vec![pixel],
                        };
                        if !slots.changed(&frame) {
                            slots.finish_capture(None);
                            "duplicate"
                        } else if send {
                            assert!(pending.replace(now).is_none());
                            slots.begin_online(frame);
                            "send"
                        } else {
                            slots.finish_capture(Some(frame));
                            "save"
                        }
                    } else {
                        "skip"
                    };
                    assert_eq!(action, step.action, "{} at {}", test.name, step.at);
                } else {
                    let outcome = if step.action == "fail" {
                        Outcome::Failed { retained: true }
                    } else {
                        Outcome::Cancelled
                    };
                    slots.finish_online(pending.take().unwrap(), key.into(), options, now, outcome);
                }
            }
        }
    }
}
