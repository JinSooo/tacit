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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) sample_start_us: Option<i64>,
}

impl AudioSegment {
    pub fn new(file: String, track: Track, start: UnixSeconds, end: UnixSeconds, dbfs: f64) -> Self {
        Self {
            file, track, t_start: iso_with_precision(start, &Local, SecondsFormat::Millis),
            t_end: iso_with_precision(end, &Local, SecondsFormat::Millis), dbfs,
            sample_start_us: Some((start * 1_000_000.0).round() as i64),
        }
    }

    pub fn coverage_end(&self) -> Option<UnixSeconds> {
        parse_time(&self.t_end).map(|end| if self.t_end.contains('.') { end } else { end + 1.0 })
    }

    pub(crate) fn sample_start(&self) -> Option<UnixSeconds> {
        self.sample_start_us.map(|us| us as f64 / 1_000_000.0).or_else(|| parse_time(&self.t_start))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeetingPeriod {
    pub app: String,
    #[serde(with = "foundation_date")]
    pub start: UnixSeconds,
    #[serde(with = "foundation_date")]
    pub end: UnixSeconds,
}

impl MeetingPeriod {
    fn overlaps(&self, start: UnixSeconds, end: UnixSeconds) -> bool {
        self.start < end && start < self.end
    }
}

// Foundation's default JSON date is seconds from 2001-01-01.
mod foundation_date {
    use serde::{Deserialize, Deserializer, Serializer};

    const EPOCH: f64 = 978_307_200.0;

    pub fn serialize<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_f64(value - EPOCH)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
        f64::deserialize(deserializer).map(|value| value + EPOCH)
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meeting_periods: Option<Vec<MeetingPeriod>>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cut_registration_pending: Option<bool>,
    /// A meeting saved before the user's voice was confirmed. Its speaker cache remembers the microphone lines whose
    /// owner the service is told afterwards.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) owner_pending: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) removing_original_audio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) relisten: Option<crate::transcribe::relisten::Index>,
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
            meeting_periods: None,
            status: AudioStatus::Open,
            updated_at: t,
            error: None,
            attempts: None,
            transcript_device: None,
            manually_recovered: None,
            relisten: None,
            removing_original_audio: None,
            cut_registration_pending: None,
            owner_pending: None,
        }
    }

    pub fn segment_in_meeting(&self, segment: &AudioSegment) -> bool {
        let Some(periods) = &self.meeting_periods else { return !self.meeting_apps.is_empty() };
        let (Some(start), Some(end)) = (segment.sample_start(), segment.coverage_end()) else { return false };
        periods.iter().any(|period| period.overlaps(start, end))
    }

    pub fn has_meeting_context(&self) -> bool {
        self.meeting_periods.as_ref().map_or(!self.meeting_apps.is_empty(), |periods| {
            !periods.is_empty() && self.segments.iter().any(|segment| self.segment_in_meeting(segment))
        })
    }

    pub fn has_timed_meeting(&self) -> bool {
        self.meeting_periods.is_some() && self.has_meeting_context()
    }

    pub(crate) fn meeting_intervals(&self, start: UnixSeconds, end: UnixSeconds) -> Vec<(UnixSeconds, UnixSeconds)> {
        let Some(periods) = &self.meeting_periods else {
            return if self.meeting_apps.is_empty() { vec![] } else { vec![(start, end)] };
        };
        let mut overlaps = periods.iter().filter(|p| p.overlaps(start, end))
            .map(|p| (start.max(p.start), end.min(p.end))).collect::<Vec<_>>();
        overlaps.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut merged: Vec<(UnixSeconds, UnixSeconds)> = Vec::new();
        for (start, end) in overlaps {
            match merged.last_mut() {
                Some(last) if start <= last.1 => last.1 = last.1.max(end),
                _ => merged.push((start, end)),
            }
        }
        merged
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
        self.removing_original_audio != Some(true)
            && (self.status == AudioStatus::Skipped || (self.status == AudioStatus::Failed && self.attempts == Some(3)))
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
        let ok = (self.removing_original_audio != Some(true) || (self.status == AudioStatus::Done && self.transcript_device.is_some()))
            && self.attempts.is_none_or(|n| n <= 3)
            && (self.status != AudioStatus::Failed || self.error.is_some())
            && valid_id(&self.id)
            && parse_time(&self.updated_at).is_some()
            && match (&self.status, &self.t_end) {
                (AudioStatus::Open, None) => true,
                (AudioStatus::Open, Some(_)) | (_, None) => false,
                (_, Some(end)) => parse_time(end).is_some_and(|end| end >= start),
            }
            && self.meeting_periods.as_ref().is_none_or(|periods| periods.iter().all(|p| {
                p.start.is_finite() && p.end.is_finite() && p.start < p.end
            }))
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
    iso_with_precision(t, tz, SecondsFormat::Secs)
}

fn iso_with_precision<Tz: TimeZone>(t: UnixSeconds, tz: &Tz, precision: SecondsFormat) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let secs = t.floor();
    let nanos = ((t - secs) * 1_000_000_000.0) as u32;
    let dt = tz.timestamp_opt(secs as i64, nanos).single().unwrap_or_else(|| tz.timestamp_opt(0, 0).unwrap());
    dt.to_rfc3339_opts(precision, false)
}

pub fn parse_time(text: &str) -> Option<UnixSeconds> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|d| d.timestamp() as f64 + f64::from(d.timestamp_subsec_nanos()) / 1_000_000_000.0)
}

/// Whether a closed conversation should be deleted. Mirrors `AudioPolicy.shouldDelete`.
/// `keep_pending`: what is still waiting for transcription outlives the retention days; a purge takes it all the same.
pub fn should_delete(
    meta: &AudioMetadata, now: UnixSeconds, retention_days: u32, purge_before: Option<UnixSeconds>, keep_pending: bool,
) -> bool {
    if meta.status == AudioStatus::Open {
        return false;
    }
    let Some(end) = meta.t_end.as_deref().and_then(parse_time) else { return false };
    if purge_before.is_some_and(|p| end < p) {
        return true;
    }
    if keep_pending && matches!(meta.status, AudioStatus::Closed | AudioStatus::WaitingMe | AudioStatus::Failed) {
        return false;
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

#[derive(Default)]
pub(crate) struct MicrophoneLevelHistogram {
    seconds: std::collections::BTreeMap<i32, f64>,
    silent_seconds: f64,
}

impl MicrophoneLevelHistogram {
    pub(crate) fn observe(&mut self, dbfs: f64, duration: f64) {
        if duration <= 0.0 || !duration.is_finite() {
            return;
        }
        if !dbfs.is_finite() || dbfs <= -150.0 {
            self.silent_seconds += duration;
        } else {
            let bucket = (dbfs.min(0.0) / 2.0).floor() as i32 * 2;
            *self.seconds.entry(bucket).or_default() += duration;
        }
    }

    pub(crate) fn diagnostic(&self) -> serde_json::Value {
        let rounded = |seconds: f64| (seconds * 10.0).round() / 10.0;
        let seconds = self.seconds.iter().map(|(db, seconds)| (db.to_string(), rounded(*seconds)))
            .collect::<std::collections::BTreeMap<_, _>>();
        serde_json::json!({ "bucket_db": 2, "seconds": seconds, "silent_seconds": rounded(self.silent_seconds) })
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
    samples: Vec<(UnixSeconds, UnixSeconds, Vec<String>)>,
}

impl MeetingMicrophoneHistory {
    const TOLERANCE: f64 = 2.0;
    const IDLE_INTERVAL: f64 = 10.0;

    pub fn observe(&mut self, input_apps: Vec<String>, now: UnixSeconds, delayed_end: Option<UnixSeconds>) {
        let mut apps: Vec<String> = input_apps.into_iter().filter(|a| MEETING_PROGRAMS.iter().any(|(_, n)| n == a)).collect();
        apps.sort();
        apps.dedup();
        self.samples.push((now, delayed_end.map_or(now, |end| now.min(end)) - Self::TOLERANCE, apps));
        self.expire(now);
    }

    fn expire(&mut self, now: UnixSeconds) {
        self.samples.retain(|(t, _, _)| now - t <= 90.0);
    }

    pub fn periods(&self, start: UnixSeconds, end: UnixSeconds, saved: &[MeetingPeriod]) -> Vec<MeetingPeriod> {
        let mut periods = saved.to_vec();
        for (i, (now, period_start, apps)) in self.samples.iter().enumerate() {
            for app in apps {
                let mut begin = *period_start;
                if let Some((previous, _, active)) = i.checked_sub(1).and_then(|i| self.samples.get(i)) {
                    if (0.0..=Self::IDLE_INTERVAL + Self::TOLERANCE).contains(&(now - previous)) && active.contains(app) {
                        begin = begin.min(previous - Self::TOLERANCE);
                    }
                }
                let period = MeetingPeriod { app: app.clone(), start: begin, end: now + Self::TOLERANCE };
                if period.overlaps(start, end) {
                    periods.push(period);
                }
            }
        }
        periods.sort_by(|a, b| a.app.cmp(&b.app).then_with(|| a.start.total_cmp(&b.start)));
        let mut merged: Vec<MeetingPeriod> = Vec::new();
        for period in periods {
            match merged.last_mut() {
                Some(last) if last.app == period.app && period.start <= last.end => last.end = last.end.max(period.end),
                _ => merged.push(period),
            }
        }
        merged
    }
}

// ---------------------------------------------------------------- microphone selection

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MicDevice {
    pub id: String,
    pub name: String,
    pub bluetooth: bool,
    pub built_in: bool,
}

pub const MIC_BUILTIN: &str = "builtin";
pub const MIC_SYSTEM: &str = "system";

pub fn normalize_microphone_setting(setting: &str) -> &str {
    match setting {
        "auto" | "" => MIC_BUILTIN,
        _ => setting,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MicNotice {
    /// The chosen device is gone; the automatic choice is used until it returns.
    Disconnected,
    DisconnectedUsingBuiltin,
    NoDevice,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MicChoice {
    pub device: Option<MicDevice>,
    pub notice: Option<MicNotice>,
}

/// Picks the microphone for a setting (`builtin`, `system`, or a device id).
///
/// Without a built-in microphone, the automatic fallback follows the system default input,
/// except that a Bluetooth default (which switches a headset into call mode and degrades its
/// audio) is passed over for another microphone when one exists.
pub fn resolve_microphone(devices: &[MicDevice], default_id: Option<&str>, setting: &str) -> MicChoice {
    let default = default_id.and_then(|id| devices.iter().find(|d| d.id == id));
    let builtin = devices.iter().find(|d| d.built_in);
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
    match normalize_microphone_setting(setting) {
        MIC_SYSTEM => pick(default.cloned(), None),
        MIC_BUILTIN => pick(builtin.cloned().or_else(auto), None),
        id => match devices.iter().find(|d| d.id == id) {
            Some(d) => pick(Some(d.clone()), None),
            None if builtin.is_some() => pick(builtin.cloned(), Some(MicNotice::DisconnectedUsingBuiltin)),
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
        assert!(should_delete(&old, now, 7, None, false));
        assert!(!should_delete(&old, now, 0, None, false)); // 0 = keep forever
        assert!(!should_delete(&old, now, 30, None, false));
        assert!(should_delete(&old, now, 0, Some(now), false)); // manual purge beats "keep forever"
        let mut open = AudioMetadata::with_id("01J00000000000000000000000".into(), t("2026-11-01T10:00:00+08:00"));
        open.t_end = None;
        assert!(!should_delete(&open, now, 1, Some(now), false));
        let fresh = meta_with_end("2026-11-29T11:00:00+08:00");
        assert!(!should_delete(&fresh, now, 7, None, false));
        assert!(!should_delete(&fresh, now, 7, Some(t("2026-11-29T10:00:00+08:00")), false));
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
    fn microphone_diagnostics_keep_digital_silence_separate_from_the_noise_floor() {
        let mut quiet = MicrophoneLevelHistogram::default();
        quiet.observe(-160.0, 1.24);
        quiet.observe(-61.5, 0.35);
        quiet.observe(-60.1, 1.14);
        quiet.observe(-59.0, 0.77);
        assert_eq!(quiet.diagnostic(), serde_json::json!({
            "bucket_db": 2, "silent_seconds": 1.2, "seconds": { "-62": 1.5, "-60": 0.8 }
        }));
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
        h.observe(vec!["zoom.exe".into(), "chrome.exe".into()], 100.0, None);
        h.observe(vec!["zoom.exe".into()], 110.0, None);
        h.observe(vec![], 115.0, None);
        h.observe(vec!["zoom.exe".into()], 120.0, Some(119.0));
        assert_eq!(h.periods(90.0, 130.0, &[]), [
            MeetingPeriod { app: "zoom.exe".into(), start: 98.0, end: 112.0 },
            MeetingPeriod { app: "zoom.exe".into(), start: 117.0, end: 122.0 },
        ]);
        assert!(h.periods(112.0, 117.0, &[]).is_empty());
        h.observe(vec![], 300.0, None);
        assert!(h.periods(0.0, 150.0, &[]).is_empty());
    }

    fn mic(id: &str, name: &str, bluetooth: bool, built_in: bool) -> MicDevice {
        MicDevice { id: id.into(), name: name.into(), bluetooth, built_in }
    }

    #[test]
    fn builtin_and_legacy_settings_pick_the_first_builtin_over_any_system_default() {
        let usb = mic("usb", "A USB microphone", false, false);
        let headset = mic("bt", "Headset", true, false);
        let builtin = mic("builtin-first", "Z microphone array", false, true);
        let other_builtin = mic("builtin-other", "Microphone", false, true);
        let all = [usb, headset, builtin.clone(), other_builtin];
        for setting in [MIC_BUILTIN, "auto", ""] {
            for default in [Some("usb"), Some("bt"), None] {
                assert_eq!(resolve_microphone(&all, default, setting), MicChoice {
                    device: Some(builtin.clone()), notice: None,
                });
            }
        }
    }

    #[test]
    fn without_builtin_the_default_follows_the_system_but_avoids_bluetooth_when_possible() {
        let headset = mic("bt", "Headset", true, false);
        let audio_interface = mic("interface", "Audio interface", false, false);
        let usb = mic("usb", "USB Microphone", false, false);
        let all = [headset.clone(), usb.clone(), audio_interface.clone()];
        for (default, expected) in [(Some("usb"), usb), (Some("bt"), audio_interface.clone()), (None, audio_interface)] {
            assert_eq!(resolve_microphone(&all, default, MIC_BUILTIN), MicChoice { device: Some(expected), notice: None });
        }
        assert_eq!(
            resolve_microphone(std::slice::from_ref(&headset), Some("bt"), MIC_BUILTIN),
            MicChoice { device: Some(headset.clone()), notice: None }
        );
        for setting in [MIC_BUILTIN, MIC_SYSTEM, "unplugged"] {
            assert_eq!(resolve_microphone(&[], None, setting), MicChoice { device: None, notice: Some(MicNotice::NoDevice) });
        }
    }

    #[test]
    fn system_setting_always_follows_the_default_even_if_bluetooth() {
        let builtin = mic("a", "Array Microphone", false, true);
        let headset = mic("b", "Headset", true, false);
        let all = vec![builtin, headset.clone()];
        assert_eq!(resolve_microphone(&all, Some("b"), MIC_SYSTEM).device, Some(headset));
        assert_eq!(resolve_microphone(&all, None, MIC_SYSTEM).notice, Some(MicNotice::NoDevice));
    }

    #[test]
    fn an_explicit_device_stays_selected_and_disconnect_uses_the_available_fallback() {
        let builtin = mic("a", "Array Microphone", false, true);
        let usb = mic("c", "USB Microphone", false, false);
        let all = [builtin.clone(), usb.clone()];
        assert_eq!(resolve_microphone(&all, Some("a"), "c"), MicChoice {
            device: Some(usb.clone()), notice: None,
        });
        assert_eq!(resolve_microphone(&all, Some("c"), "unplugged"), MicChoice {
            device: Some(builtin), notice: Some(MicNotice::DisconnectedUsingBuiltin),
        });
        assert_eq!(resolve_microphone(std::slice::from_ref(&usb), Some("c"), "unplugged"), MicChoice {
            device: Some(usb.clone()), notice: Some(MicNotice::Disconnected),
        });
    }

    #[test]
    fn dbfs_of_known_levels() {
        assert!((dbfs(&[0.5; 100]) - (-6.0206)).abs() < 1e-3);
        assert_eq!(dbfs(&[]), -160.0);
        assert!(dbfs(&[0.0; 10]) <= -159.9);
    }
}
