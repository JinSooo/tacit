import AudioAnalysis
import CollectorCore
import Foundation

@propertyWrapper
struct ExplicitNull<Value: Encodable>: Encodable {
  var wrappedValue: Value? = nil

  func encode(to encoder: Encoder) throws {
    var value = encoder.singleValueContainer()
    if let wrappedValue { try value.encode(wrappedValue) } else { try value.encodeNil() }
  }
}

enum ShadowReason: String, Encodable {
  case recordingOpen = "recording_open"
  case originalAudioRemoved = "original_audio_removed"
  case audioUnavailable = "audio_unavailable"
  case inferenceUnavailable = "inference_unavailable"
  case voiceprintUnconfirmed = "voiceprint_unconfirmed"
  case music
  case noMatchingSelfSpeaker = "no_matching_self_speaker"
  case meeting
  case transcriptionDisabled = "transcription_disabled"
  case notAdmittedForTranscription = "not_admitted_for_transcription"
  case noRetainedDirectSelfSpeech = "no_retained_direct_self_speech"
  case directSelfSpeech = "direct_self_speech"
}

struct ShadowDecision: Encodable {
  @ExplicitNull var beforeTranscription: AudioStatus?
  @ExplicitNull var status: AudioStatus?
  var reason: ShadowReason = .audioUnavailable
}

struct ShadowMusic: Encodable {
  var evaluatedSegments = 0
  var unevaluatedSegments = 0
  var inferenceFailures = 0
  var taggedSegments = 0
  var keptByVoiceprint = 0
  @ExplicitNull var maximumProbability: Float?

  mutating func observe(_ observation: MusicObservation) {
    switch observation {
    case .notEvaluated: unevaluatedSegments += 1
    case .inferenceFailed: inferenceFailures += 1
    case .evaluated(let score):
      evaluatedSegments += 1
      if let score { maximumProbability = max(maximumProbability ?? score, score) }
    }
  }
}

struct ShadowEcho: Encodable {
  let acousticClipsSkipped: Int
  let textClipsRemoved: Int

  init(_ observation: EchoObservation) {
    acousticClipsSkipped = observation.acousticClipsSkipped
    textClipsRemoved = observation.textClipsRemoved
  }
}

struct ShadowRecording: Encodable {
  struct OldProcessing: Encodable {
    let status: AudioStatus
    @ExplicitNull var attempts: Int?
    let hasError: Bool
    let hasSavedTranscriptID: Bool
    let manuallyRecovered: Bool
    let removingOriginalAudio: Bool

    init(_ meta: AudioMetadata) {
      status = meta.status
      attempts = meta.attempts
      hasError = meta.error != nil
      hasSavedTranscriptID = meta.saved_transcript_id != nil
      manuallyRecovered = meta.manually_recovered == true
      removingOriginalAudio = meta.removing_original_audio == true
    }
  }

  struct Tracks: Encodable {
    struct Track: Encodable {
      var segments = 0
      var seconds = 0.0

      mutating func add(_ segment: AudioSegment) {
        segments += 1
        seconds += AudioPolicy.date(segment.t_end)!.timeIntervalSince(AudioPolicy.date(segment.t_start)!)
      }
    }
    var mic = Track()
    var sys = Track()
  }

  struct Meeting: Encodable {
    let hasContext: Bool
    let periodsRecorded: Bool
    let hasPeriods: Bool
    @ExplicitNull var totalPeriodSeconds: Double?
    @ExplicitNull var excludedSystemSeconds: Double?
    @ExplicitNull var outsideMicrophoneSeconds: Double?
    @ExplicitNull var boundaryUnavailableReason: ShadowReason?

    init(_ meta: AudioMetadata) {
      hasContext = meta.hasMeetingContext
      periodsRecorded = meta.meeting_periods != nil
      hasPeriods = meta.meeting_periods?.isEmpty == false
      totalPeriodSeconds = meta.meeting_periods.map { periods in
        AudioAnalyzer.meetingCoverage(periods).reduce(0) { $0 + $1.upperBound.timeIntervalSince($1.lowerBound) }
      }
    }
  }

  let id: String
  let date: String
  @ExplicitNull var durationSeconds: Double?
  let old: OldProcessing
  let tracks: Tracks
  var meeting: Meeting
  @ExplicitNull var music: ShadowMusic?
  var newDecision = ShadowDecision()
  @ExplicitNull var echo: ShadowEcho?
  @ExplicitNull var temporaryMeetingSelf: Bool?
  @ExplicitNull var textUnavailableReason: ShadowReason?

  init(_ meta: AudioMetadata) {
    id = meta.id
    date = String(meta.t_start.prefix(10))
    durationSeconds = AudioPolicy.date(meta.t_end).map { $0.timeIntervalSince(AudioPolicy.date(meta.t_start)!) }
    old = OldProcessing(meta)
    var tracks = Tracks()
    for segment in meta.segments {
      if segment.track == .mic { tracks.mic.add(segment) } else { tracks.sys.add(segment) }
    }
    self.tracks = tracks
    meeting = Meeting(meta)
  }

  mutating func unavailable(_ reason: ShadowReason) {
    newDecision.reason = reason
    meeting.boundaryUnavailableReason = reason
    textUnavailableReason = reason
  }
}

struct ShadowReport: Encodable {
  struct Summary: Encodable {
    let total: Int
    var same = 0
    var different = 0
    var incomparable = 0
    var differences: [String: Int] = [:]
    var incomparableReasons: [String: Int] = [:]

    init(_ recordings: [ShadowRecording]) {
      total = recordings.count
      for recording in recordings {
        let old = recording.old.status
        guard old == .done || old == .skipped || old == .waiting_me else {
          incomparable += 1
          incomparableReasons["old_\(old.rawValue)", default: 0] += 1
          continue
        }
        guard let new = recording.newDecision.status else {
          incomparable += 1
          incomparableReasons[recording.newDecision.reason.rawValue, default: 0] += 1
          continue
        }
        if old == new {
          same += 1
        } else {
          different += 1
          differences["\(old.rawValue)_to_\(new.rawValue):\(recording.newDecision.reason.rawValue)", default: 0] += 1
        }
      }
    }
  }

  let days: Int
  let transcribe: Bool
  let voiceprintProvided: Bool
  @ExplicitNull var voiceprintThreshold: Double?
  let recordings: [ShadowRecording]
  let summary: Summary

  init(days: Int, transcribe: Bool, voiceprint: Voiceprint?, recordings: [ShadowRecording]) {
    self.days = days
    self.transcribe = transcribe
    voiceprintProvided = voiceprint != nil
    voiceprintThreshold = voiceprint?.threshold
    self.recordings = recordings
    summary = Summary(recordings)
  }
}
