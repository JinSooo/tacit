//! Pure recording rules, ported from the Mac collector (`CollectorCore/Audio.swift`,
//! `MeetingMicrophoneHistory.swift`, `MicrophoneSelection.swift`). No I/O, no platform code.

use chrono::{DateTime, Local, SecondsFormat, TimeZone};
use serde::{Deserialize, Serialize};

/// Seconds since the Unix epoch. All timing in the recording pipeline uses this.
pub type UnixSeconds = f64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Track {
    Mic,
    Sys,
}

impl Track {
    pub fn prefix(self) -> &'static str {
        match self {
            Track::Mic => "mic",
            Track::Sys => "sys",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioStatus {
    Open,
    Closed,
    WaitingMe,
    Skipped,
    Done,
    Failed,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AudioError {
    #[error("invalid metadata")]
    InvalidMetadata,
    #[error("invalid status transition")]
    InvalidTransition,
    #[error("invalid path")]
    InvalidPath,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AudioSegment {
    pub file: String,
    pub track: Track,
    pub t_start: String,
    pub t_end: String,
    pub dbfs: f64,
}

impl AudioSegment {
    pub fn new(file: String, track: Track, start: UnixSeconds, end: UnixSeconds, dbfs: f64) -> Self {
        Self { file, track, t_start: iso(start), t_end: iso(end), dbfs }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AudioMetadata {
    pub id: String,
    pub t_start: String,
    /// `null` while the conversation is still open.
    pub t_end: Option<String>,
    pub segments: Vec<AudioSegment>,
    /// Program names (lower-case) of meeting apps that were using the microphone.
    pub meeting_apps: Vec<String>,
    pub status: AudioStatus,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempts: Option<u32>,
    /// The device whose nonempty transcript was accepted by the hub. Older `done`
    /// entries and duplicate ingest receipts alone do not establish delivery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) transcript_device: Option<String>,
    /// Manual recovery may have transcribed only part of the conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) manually_recovered: Option<bool>,
}

impl AudioMetadata {
    pub fn new(start: UnixSeconds) -> Self {
        Self::with_id(ulid(), start)
    }

    pub fn with_id(id: String, start: UnixSeconds) -> Self {
        let t = iso(start);
        Self {
            id,
            t_start: t.clone(),
            t_end: None,
            segments: Vec::new(),
            meeting_apps: Vec::new(),
            status: AudioStatus::Open,
            updated_at: t,
            error: None,
            attempts: None,
            transcript_device: None,
            manually_recovered: None,
        }
    }

    pub fn transition(&mut self, next: AudioStatus, at: UnixSeconds, error: Option<String>) -> Result<(), AudioError> {
        use AudioStatus::*;
        let allowed = match self.status {
            Open => next == Closed && self.t_end.is_some(),
            Closed | WaitingMe => matches!(next, WaitingMe | Skipped | Done | Failed),
            Failed => self.attempts.unwrap_or(0) < 3 && matches!(next, WaitingMe | Skipped | Done | Failed),
            Skipped | Done => false,
        };
        if !allowed || (next == Failed && error.is_none()) {
            return Err(AudioError::InvalidTransition);
        }
        if next == Failed {
            self.attempts = Some(self.attempts.unwrap_or(0) + 1);
        }
        self.error = if next == Failed { error } else { None };
        self.status = next;
        self.transcript_device = None;
        self.updated_at = iso(at);
        Ok(())
    }

    pub(crate) fn can_recover_recording(&self) -> bool {
        self.status == AudioStatus::Skipped || (self.status == AudioStatus::Failed && self.attempts == Some(3))
    }

    pub(crate) fn finish_recovery(&mut self, at: UnixSeconds) -> Result<(), AudioError> {
        if !self.can_recover_recording() {
            return Err(AudioError::InvalidTransition);
        }
        self.status = AudioStatus::Done;
        self.manually_recovered = Some(true);
        self.error = None;
        self.updated_at = iso(at);
        Ok(())
    }

    pub fn encoded(&self) -> Result<Vec<u8>, AudioError> {
        self.validate()?;
        // serde_json's Value keeps keys sorted, matching the Mac writer; `t_end` stays an explicit null.
        let value = serde_json::to_value(self).map_err(|_| AudioError::InvalidMetadata)?;
        serde_json::to_vec(&value).map_err(|_| AudioError::InvalidMetadata)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, AudioError> {
        let value: Self = serde_json::from_slice(bytes).map_err(|_| AudioError::InvalidMetadata)?;
        value.validate()?;
        Ok(value)
    }

    pub fn validate(&self) -> Result<(), AudioError> {
        let start = parse_time(&self.t_start).ok_or(AudioError::InvalidMetadata)?;
        let ok = self.attempts.is_none_or(|n| n <= 3)
            && (self.status != AudioStatus::Failed || self.error.is_some())
            && valid_id(&self.id)
            && parse_time(&self.updated_at).is_some()
            && match (&self.status, &self.t_end) {
                (AudioStatus::Open, None) => true,
                (AudioStatus::Open, Some(_)) | (_, None) => false,
                (_, Some(end)) => parse_time(end).is_some_and(|end| end >= start),
            }
            && self.segments.iter().all(|s| {
                valid_segment_file(&s.file, s.track)
                    && s.dbfs.is_finite()
                    && match (parse_time(&s.t_start), parse_time(&s.t_end)) {
                        (Some(a), Some(b)) => b >= a,
                        _ => false,
                    }
            });
        if ok { Ok(()) } else { Err(AudioError::InvalidMetadata) }
    }

    /// `YYYY-MM-DD` of the start in the writer's local time zone (the directory name).
    pub fn day(&self) -> Result<String, AudioError> {
        let day = self.t_start.get(..10).ok_or(AudioError::InvalidPath)?;
        let b = day.as_bytes();
        let ok = b.len() == 10
            && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() });
        if ok { Ok(day.to_string()) } else { Err(AudioError::InvalidPath) }
    }
}

pub fn valid_segment_file(file: &str, track: Track) -> bool {
    let Some(rest) = file.strip_prefix(track.prefix()).and_then(|r| r.strip_prefix('-')) else { return false };
    let Some(digits) = rest.strip_suffix(".enc") else { return false };
    digits.len() >= 4 && digits.bytes().all(|b| b.is_ascii_digit())
}

pub fn valid_id(id: &str) -> bool {
    id.len() == 26 && id.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b))
}

/// ULID (Crockford base32): 48-bit millisecond time + 80 random bits.
pub fn ulid() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    ulid_from(ms, rand::random::<u128>() & ((1u128 << 80) - 1))
}

pub fn ulid_from(ms: u64, random80: u128) -> String {
    const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let value = (u128::from(ms & 0xFFFF_FFFF_FFFF) << 80) | (random80 & ((1u128 << 80) - 1));
    (0..26).rev().map(|i| ALPHABET[((value >> (i * 5)) & 31) as usize] as char).collect()
}

/// RFC 3339 with the local offset and whole seconds, e.g. `2026-11-29T14:02:10+08:00`.
pub fn iso(t: UnixSeconds) -> String {
    iso_in(t, &Local)
}

pub fn iso_in<Tz: TimeZone>(t: UnixSeconds, tz: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let secs = t.floor();
    let dt = tz
        .timestamp_opt(secs as i64, 0)
        .single()
        .unwrap_or_else(|| tz.timestamp_opt(0, 0).unwrap());
    dt.to_rfc3339_opts(SecondsFormat::Secs, false)
}

pub fn parse_time(text: &str) -> Option<UnixSeconds> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|d| d.timestamp() as f64 + f64::from(d.timestamp_subsec_millis()) / 1000.0)
}

/// Whether a closed conversation should be deleted. Mirrors `AudioPolicy.shouldDelete`.
pub fn should_delete(meta: &AudioMetadata, now: UnixSeconds, retention_days: u32, purge_before: Option<UnixSeconds>) -> bool {
    if meta.status == AudioStatus::Open {
        return false;
    }
    let Some(end) = meta.t_end.as_deref().and_then(parse_time) else { return false };
    if purge_before.is_some_and(|p| end < p) {
        return true;
    }
    retention_days > 0 && end < now - f64::from(retention_days) * 86_400.0
}

/// Both tracks share one boundary; times are sample times, not VAD callback arrival times.
#[derive(Debug, Default, Clone)]
pub struct ConversationBoundary {
    last_speech_end: Option<UnixSeconds>,
}

impl ConversationBoundary {
    pub const GAP: f64 = 60.0;

    pub fn last_speech_end(&self) -> Option<UnixSeconds> {
        self.last_speech_end
    }

    pub fn should_close(&self, at: UnixSeconds) -> bool {
        self.last_speech_end.is_some_and(|end| at - end >= Self::GAP)
    }

    /// Returns whether `start` begins a new conversation.
    pub fn observe(&mut self, start: UnixSeconds, end: UnixSeconds) -> bool {
        let split = self.should_close(start);
        self.last_speech_end = Some(self.last_speech_end.map_or(end, |old| old.max(end)));
        split
    }

    pub fn reset(&mut self) {
        self.last_speech_end = None;
    }
}

/// Ten minutes below -70 dBFS on the microphone track means the microphone is probably blocked.
#[derive(Debug, Default, Clone)]
pub struct MicrophoneHealth {
    quiet_since: Option<UnixSeconds>,
    pub warning: bool,
}

impl MicrophoneHealth {
    pub const QUIET_DBFS: f64 = -70.0;
    pub const QUIET_SECONDS: f64 = 600.0;

    pub fn observe(&mut self, dbfs: f64, start: UnixSeconds, end: UnixSeconds, enabled: bool) {
        if !enabled || !dbfs.is_finite() || dbfs >= Self::QUIET_DBFS {
            self.reset();
            return;
        }
        let since = *self.quiet_since.get_or_insert(start);
        self.warning = end - since >= Self::QUIET_SECONDS;
    }

    pub fn reset(&mut self) {
        self.quiet_since = None;
        self.warning = false;
    }
}

/// Meeting apps by program name (lower-case executable name, or an MSIX package family prefix).
/// Browsers are deliberately absent: a web meeting cannot be told apart from web voice input.
const MEETING_PROGRAMS: &[(&str, &str)] = &[
    // (match, canonical name written to `meeting_apps`)
    ("ms-teams.exe", "ms-teams.exe"),
    ("teams.exe", "teams.exe"),
    ("zoom.exe", "zoom.exe"),
    ("wemeetapp.exe", "wemeetapp.exe"),
    ("feishu.exe", "feishu.exe"),
    ("lark.exe", "lark.exe"),
    ("wechat.exe", "wechat.exe"),
    ("weixin.exe", "weixin.exe"),
    ("dingtalk.exe", "dingtalk.exe"),
    ("qq.exe", "qq.exe"),
    ("telegram.exe", "telegram.exe"),
    ("wxwork.exe", "wxwork.exe"),
    ("slack.exe", "slack.exe"),
    ("discord.exe", "discord.exe"),
    ("webex.exe", "webex.exe"),
    ("ciscocollabhost.exe", "ciscocollabhost.exe"),
    ("atmgr.exe", "atmgr.exe"),
];

/// Packaged (MSIX) apps are keyed by package family name, e.g. `MSTeams_8wekyb3d8bbwe`.
const MEETING_PACKAGES: &[(&str, &str)] = &[
    ("msteams_", "ms-teams.exe"),
    ("microsoftteams_", "teams.exe"),
    ("zoom", "zoom.exe"),
    ("telegramfzllc", "telegram.exe"),
    ("discord", "discord.exe"),
    ("slackteam", "slack.exe"),
    ("tencent.wechat", "weixin.exe"),
];

/// Canonical meeting-app name for a registry key leaf of the microphone consent store.
/// Non-packaged keys are full paths with `\` replaced by `#`; the program is the last part.
pub fn meeting_app_for_key(leaf: &str, packaged: bool) -> Option<&'static str> {
    let lower = leaf.to_ascii_lowercase();
    if packaged {
        return MEETING_PACKAGES.iter().find(|(prefix, _)| lower.starts_with(prefix)).map(|(_, name)| *name);
    }
    let program = lower.rsplit(['#', '\\', '/']).next().unwrap_or(&lower);
    MEETING_PROGRAMS.iter().find(|(m, _)| *m == program).map(|(_, name)| *name)
}

/// Recent samples of which meeting apps were using the microphone, kept for late-arriving segments.
#[derive(Debug, Default, Clone)]
pub struct MeetingMicrophoneHistory {
    samples: Vec<(UnixSeconds, Vec<String>)>,
    last_probe: Option<UnixSeconds>,
}

impl MeetingMicrophoneHistory {
    /// Rate-limited probe; skips the probe entirely while nothing is going on.
    pub fn sample(&mut self, enabled: bool, active: bool, speaking: bool, now: UnixSeconds, read: impl FnOnce() -> Vec<String>) {
        if !enabled {
            self.samples.clear();
            self.last_probe = None;
            return;
        }
        if !active && !speaking {
            self.samples.retain(|(t, _)| now - t <= 90.0);
            return;
        }
        if speaking || self.last_probe.is_none_or(|p| now - p >= 10.0) {
            self.last_probe = Some(now);
            self.observe(read(), now);
        }
    }

    pub fn observe(&mut self, input_apps: Vec<String>, now: UnixSeconds) {
        let mut apps: Vec<String> = input_apps.into_iter().filter(|a| MEETING_PROGRAMS.iter().any(|(_, n)| n == a)).collect();
        apps.sort();
        apps.dedup();
        self.samples.push((now, apps));
        self.samples.retain(|(t, _)| now - t <= 90.0);
    }

    pub fn has_sample(&self, start: UnixSeconds, end: UnixSeconds) -> bool {
        self.samples.iter().any(|(t, _)| *t >= start - 1.0 && *t <= end)
    }

    pub fn apps(&self, start: UnixSeconds, end: UnixSeconds) -> Vec<String> {
        let mut out: Vec<String> = self
            .samples
            .iter()
            .filter(|(t, _)| *t >= start - 1.0 && *t <= end)
            .flat_map(|(_, apps)| apps.iter().cloned())
            .collect();
        out.sort();
        out.dedup();
        out
    }
}

// ---------------------------------------------------------------- microphone selection

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MicDevice {
    pub id: String,
    pub name: String,
    pub bluetooth: bool,
}

pub const MIC_AUTO: &str = "auto";
pub const MIC_SYSTEM: &str = "system";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MicNotice {
    /// The chosen device is gone; the automatic choice is used until it returns.
    Disconnected,
    NoDevice,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MicChoice {
    pub device: Option<MicDevice>,
    pub notice: Option<MicNotice>,
}

/// Picks the microphone for a setting (`auto`, `system`, or a device id).
///
/// `auto` follows the system default input, except that a Bluetooth default (which switches a
/// headset into call mode and degrades its audio) is passed over for another microphone when one exists.
pub fn resolve_microphone(devices: &[MicDevice], default_id: Option<&str>, setting: &str) -> MicChoice {
    let default = default_id.and_then(|id| devices.iter().find(|d| d.id == id));
    let auto = || {
        match default {
            Some(d) if !d.bluetooth => Some(d.clone()),
            Some(d) => other_microphone(devices).or_else(|| Some(d.clone())),
            None => other_microphone(devices).or_else(|| devices.first().cloned()),
        }
    };
    let pick = |device: Option<MicDevice>, notice: Option<MicNotice>| {
        if device.is_none() {
            MicChoice { device: None, notice: Some(MicNotice::NoDevice) }
        } else {
            MicChoice { device, notice }
        }
    };
    match setting {
        MIC_SYSTEM => pick(default.cloned(), None),
        MIC_AUTO | "" => pick(auto(), None),
        id => match devices.iter().find(|d| d.id == id) {
            Some(d) => MicChoice { device: Some(d.clone()), notice: None },
            None => pick(auto(), Some(MicNotice::Disconnected)),
        },
    }
}

fn other_microphone(devices: &[MicDevice]) -> Option<MicDevice> {
    let mut candidates: Vec<&MicDevice> = devices.iter().filter(|d| !d.bluetooth).collect();
    candidates.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    candidates.first().map(|d| (*d).clone())
}

/// RMS level in dBFS (floor at -160).
pub fn dbfs(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return -160.0;
    }
    let power = samples.iter().map(|&s| f64::from(s) * f64::from(s)).sum::<f64>() / samples.len() as f64;
    10.0 * power.max(1e-16).log10()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;

    fn t(s: &str) -> f64 {
        parse_time(s).unwrap()
    }

    fn meta_with_end(end: &str) -> AudioMetadata {
        let mut m = AudioMetadata::with_id("01J00000000000000000000000".into(), t("2026-11-29T10:00:00+08:00"));
        m.t_end = Some(end.into());
        m.transition(AudioStatus::Closed, t(end), None).unwrap();
        m
    }

    #[test]
    fn ulid_has_the_contract_shape_and_sorts_by_time() {
        let a = ulid_from(1_000, 5);
        let b = ulid_from(2_000, 1);
        assert!(valid_id(&a) && valid_id(&b));
        assert!(a < b);
        assert!(valid_id(&ulid()));
        assert!(!valid_id("01J0000000000000000000000I")); // I is not Crockford
    }

    #[test]
    fn iso_uses_whole_seconds_and_offset() {
        let tz = FixedOffset::east_opt(8 * 3600).unwrap();
        assert_eq!(iso_in(1_795_000_000.9, &tz), "2026-11-18T19:06:40+08:00");
        assert!((t("2026-11-18T19:06:40+08:00") - 1_795_000_000.0).abs() < 1e-6);
    }

    #[test]
    fn open_metadata_writes_explicit_null_end() {
        let m = AudioMetadata::with_id("01J00000000000000000000000".into(), t("2026-11-29T10:00:00+08:00"));
        let text = String::from_utf8(m.encoded().unwrap()).unwrap();
        assert!(text.contains("\"t_end\":null"), "{text}");
        assert!(text.contains("\"status\":\"open\""));
        assert_eq!(AudioMetadata::decode(text.as_bytes()).unwrap(), m);
    }

    #[test]
    fn status_flow_matches_the_contract() {
        let mut m = AudioMetadata::with_id("01J00000000000000000000000".into(), t("2026-11-29T10:00:00+08:00"));
        assert_eq!(m.transition(AudioStatus::Closed, 0.0, None), Err(AudioError::InvalidTransition)); // no end yet
        m.t_end = Some("2026-11-29T10:05:00+08:00".into());
        m.transition(AudioStatus::Closed, 0.0, None).unwrap();
        assert_eq!(m.transition(AudioStatus::Failed, 0.0, None), Err(AudioError::InvalidTransition)); // needs error
        m.transition(AudioStatus::Failed, 0.0, Some("x".into())).unwrap();
        m.transition(AudioStatus::Failed, 0.0, Some("x".into())).unwrap();
        m.transition(AudioStatus::Failed, 0.0, Some("x".into())).unwrap();
        assert_eq!(m.attempts, Some(3));
        assert_eq!(m.transition(AudioStatus::Done, 0.0, None), Err(AudioError::InvalidTransition)); // retries exhausted
        let mut done = meta_with_end("2026-11-29T10:05:00+08:00");
        done.transition(AudioStatus::Done, 0.0, None).unwrap();
        assert_eq!(done.transition(AudioStatus::Skipped, 0.0, None), Err(AudioError::InvalidTransition));
    }

    #[test]
    fn validation_rejects_bad_segment_names_and_ranges() {
        let mut m = meta_with_end("2026-11-29T10:05:00+08:00");
        m.segments.push(AudioSegment::new("sys-0001.enc".into(), Track::Sys, t("2026-11-29T10:00:01+08:00"), t("2026-11-29T10:00:05+08:00"), -30.0));
        assert!(m.validate().is_ok());
        m.segments[0].file = "mic-0001.enc".into(); // track/prefix mismatch
        assert!(m.validate().is_err());
        m.segments[0].file = "sys-1.enc".into();
        assert!(m.validate().is_err());
        m.segments[0].file = "../sys-0001.enc".into();
        assert!(m.validate().is_err());
        m.segments[0].file = "sys-0001.enc".into();
        m.segments[0].dbfs = f64::NAN;
        assert!(m.validate().is_err());
    }

    #[test]
    fn day_is_taken_from_the_local_start_text() {
        let start = "2026-11-29T23:59:59+08:00";
        let mut m = AudioMetadata::with_id("01J00000000000000000000000".into(), t(start));
        // A saved recording retains the local start captured on its own device.
        m.t_start = start.into();
        assert_eq!(m.day().unwrap(), "2026-11-29");
        m.t_start = "2026-11-30T00:59:59+09:00".into();
        assert_eq!(m.day().unwrap(), "2026-11-30");
    }

    #[test]
    fn retention_and_purge_only_touch_closed_conversations() {
        let now = t("2026-11-29T12:00:00+08:00");
        let old = meta_with_end("2026-11-20T10:05:00+08:00");
        assert!(should_delete(&old, now, 7, None));
        assert!(!should_delete(&old, now, 0, None)); // 0 = keep forever
        assert!(!should_delete(&old, now, 30, None));
        assert!(should_delete(&old, now, 0, Some(now))); // manual purge beats "keep forever"
        let mut open = AudioMetadata::with_id("01J00000000000000000000000".into(), t("2026-11-01T10:00:00+08:00"));
        open.t_end = None;
        assert!(!should_delete(&open, now, 1, Some(now)));
        let fresh = meta_with_end("2026-11-29T11:00:00+08:00");
        assert!(!should_delete(&fresh, now, 7, None));
        assert!(!should_delete(&fresh, now, 7, Some(t("2026-11-29T10:00:00+08:00"))));
    }

    #[test]
    fn boundary_splits_after_sixty_seconds_of_silence() {
        let mut b = ConversationBoundary::default();
        assert!(!b.observe(100.0, 110.0));
        assert!(!b.observe(150.0, 160.0)); // 40 s gap
        assert!(!b.should_close(219.0));
        assert!(b.should_close(220.0));
        assert!(b.observe(230.0, 240.0));
        // out-of-order segment from the other track must not move the boundary backwards
        let mut b = ConversationBoundary::default();
        b.observe(100.0, 200.0);
        b.observe(120.0, 130.0);
        assert_eq!(b.last_speech_end(), Some(200.0));
        b.reset();
        assert_eq!(b.last_speech_end(), None);
    }

    #[test]
    fn microphone_health_warns_after_ten_quiet_minutes() {
        let mut h = MicrophoneHealth::default();
        h.observe(-80.0, 0.0, 300.0, true);
        assert!(!h.warning);
        h.observe(-80.0, 300.0, 600.0, true);
        assert!(h.warning);
        h.observe(-40.0, 600.0, 601.0, true); // any real signal clears it
        assert!(!h.warning);
        h.observe(-80.0, 700.0, 1400.0, false); // disabled never warns
        assert!(!h.warning);
        h.observe(f64::NEG_INFINITY, 0.0, 1000.0, true);
        assert!(!h.warning);
    }

    #[test]
    fn meeting_apps_are_matched_by_program_name_and_browsers_are_not() {
        assert_eq!(meeting_app_for_key("C:#Program Files#Zoom#bin#Zoom.exe", false), Some("zoom.exe"));
        assert_eq!(meeting_app_for_key("C:#Users#a#AppData#Local#Programs#Tencent#WeChat#WeChat.exe", false), Some("wechat.exe"));
        assert_eq!(meeting_app_for_key("C:#Program Files#Tencent#WeMeet#wemeetapp.exe", false), Some("wemeetapp.exe"));
        assert_eq!(meeting_app_for_key("C:#Program Files#Google#Chrome#Application#chrome.exe", false), None);
        assert_eq!(meeting_app_for_key("C:#Program Files (x86)#Microsoft#Edge#Application#msedge.exe", false), None);
        assert_eq!(meeting_app_for_key("C:#Program Files#Zoom#NotZoom.exe", false), None);
        assert_eq!(meeting_app_for_key("MSTeams_8wekyb3d8bbwe", true), Some("ms-teams.exe"));
        assert_eq!(meeting_app_for_key("Microsoft.WindowsCamera_8wekyb3d8bbwe", true), None);
    }

    #[test]
    fn meeting_history_keeps_ninety_seconds_and_answers_by_window() {
        let mut h = MeetingMicrophoneHistory::default();
        h.observe(vec!["zoom.exe".into(), "chrome.exe".into()], 100.0);
        h.observe(vec![], 120.0);
        assert!(h.has_sample(99.5, 101.0));
        assert_eq!(h.apps(90.0, 130.0), vec!["zoom.exe".to_string()]); // chrome filtered out
        assert!(h.apps(110.0, 130.0).is_empty());
        h.observe(vec![], 300.0); // drops everything older than 90 s
        assert!(!h.has_sample(0.0, 150.0));
    }

    #[test]
    fn meeting_probe_is_throttled_and_skipped_when_idle() {
        let mut h = MeetingMicrophoneHistory::default();
        let mut reads = 0;
        h.sample(true, false, false, 0.0, || { reads += 1; vec![] });
        assert_eq!(reads, 0); // idle: no probe
        h.sample(true, true, false, 1.0, || { reads += 1; vec!["zoom.exe".into()] });
        h.sample(true, true, false, 5.0, || { reads += 1; vec![] }); // within 10 s
        h.sample(true, true, true, 6.0, || { reads += 1; vec![] }); // speaking always probes
        h.sample(true, true, false, 20.0, || { reads += 1; vec![] });
        assert_eq!(reads, 3);
        h.sample(false, true, true, 30.0, || { reads += 1; vec![] });
        assert_eq!(reads, 3);
        assert!(!h.has_sample(0.0, 100.0)); // disabling clears history
    }

    fn mic(id: &str, name: &str, bluetooth: bool) -> MicDevice {
        MicDevice { id: id.into(), name: name.into(), bluetooth }
    }

    #[test]
    fn auto_follows_the_default_but_avoids_a_bluetooth_headset() {
        let builtin = mic("a", "Array Microphone", false);
        let headset = mic("b", "Headset (Hands-Free)", true);
        let usb = mic("c", "USB Microphone", false);
        let all = vec![headset.clone(), usb.clone(), builtin.clone()];
        // default is a plain wired/USB mic: follow it
        assert_eq!(resolve_microphone(&all, Some("c"), MIC_AUTO).device, Some(usb.clone()));
        // default is Bluetooth and another mic exists: use the other one (stable alphabetical order)
        assert_eq!(resolve_microphone(&all, Some("b"), MIC_AUTO).device, Some(builtin.clone()));
        // only Bluetooth exists: use it
        assert_eq!(resolve_microphone(std::slice::from_ref(&headset), Some("b"), MIC_AUTO).device, Some(headset.clone()));
        // no default reported: prefer a non-Bluetooth one
        assert_eq!(resolve_microphone(&all, None, "").device, Some(builtin.clone()));
        // nothing at all
        assert_eq!(
            resolve_microphone(&[], None, MIC_AUTO),
            MicChoice { device: None, notice: Some(MicNotice::NoDevice) }
        );
    }

    #[test]
    fn system_setting_always_follows_the_default_even_if_bluetooth() {
        let builtin = mic("a", "Array Microphone", false);
        let headset = mic("b", "Headset", true);
        let all = vec![builtin, headset.clone()];
        assert_eq!(resolve_microphone(&all, Some("b"), MIC_SYSTEM).device, Some(headset));
        assert_eq!(resolve_microphone(&all, None, MIC_SYSTEM).notice, Some(MicNotice::NoDevice));
    }

    #[test]
    fn a_missing_chosen_device_falls_back_to_auto_with_a_notice() {
        let builtin = mic("a", "Array Microphone", false);
        let usb = mic("c", "USB Microphone", false);
        let all = vec![builtin.clone(), usb.clone()];
        assert_eq!(resolve_microphone(&all, Some("a"), "c").device, Some(usb));
        let gone = resolve_microphone(&all, Some("a"), "unplugged");
        assert_eq!(gone.device, Some(builtin));
        assert_eq!(gone.notice, Some(MicNotice::Disconnected));
    }

    #[test]
    fn dbfs_of_known_levels() {
        assert!((dbfs(&[0.5; 100]) - (-6.0206)).abs() < 1e-3);
        assert_eq!(dbfs(&[]), -160.0);
        assert!(dbfs(&[0.0; 10]) <= -159.9);
    }
}
