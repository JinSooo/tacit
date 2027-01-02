import AudioStore
import CollectorCore
import Foundation

@MainActor extension ViewerStore {
  func canUseKeptRecording(on route: HubBinding.Route) -> Bool {
    canManageBackend && api.currentBinding == route && !WindowVisibility.sessionLocked &&
      (route.remote == nil || remoteBackend?.channel == .direct)
  }
}

/// Only the recording directory belonging to the viewer's current backend.
struct ConversationAudioSource {
  let scope: @Sendable () throws -> (devices: Set<String>, storage: AudioStore?)

  init(scope: @escaping @Sendable () throws -> (devices: Set<String>, storage: AudioStore?)) {
    self.scope = scope
  }

  init(config: Config, route: HubBinding.Route) {
    self.init {
      guard try config.hubRoute() == route else { throw CancellationError() }
      let devices: Set<String>
      let directory: URL
      if let remote = route.remote {
        devices = [try RemoteDeviceLink.read(from: config.dataDir, identity: remote).device_id]
        directory = config.dataDir.appendingPathComponent(remote.dir, isDirectory: true)
          .appendingPathComponent("audio-generation-\(route.generation)", isDirectory: true)
      } else {
        let paired = try LocalDeviceLink.Files(directory: config.dataDir).collector()?.device_id
        devices = Set([config.device, paired].compactMap { $0 })
        directory = config.dataDir
      }
      return (devices, try AudioStore.openExisting(dataDirectory: directory, allowLegacyKey: false))
    }
  }

  func read(_ transcript: ConversationTranscript, records: [HistoryRecord], retentionDays: Int,
            part: Int? = nil) async throws -> ConversationAudio.Result {
    let read = Task.detached(priority: part == nil ? .utility : .userInitiated) {
      let (devices, storage) = try scope()
      guard let storage else { return ConversationAudio.Result(available: [], audio: nil) }
      let audio = ConversationAudio(transcript: transcript, records: records, devices: devices,
                                    storage: storage, retentionDays: retentionDays)
      if let part {
        return ConversationAudio.Result(available: [], audio: try audio.bytes(for: part))
      }
      return ConversationAudio.Result(available: audio.available, audio: nil, refinable: audio.refinable)
    }
    return try await withTaskCancellationHandler {
      try await read.value
    } onCancel: {
      read.cancel()
    }
  }
}

struct ConversationAudio {
  struct Result: Sendable {
    let available: Set<Int>
    let audio: Data?
    var refinable: [String] = []
  }

  private struct Clip {
    let segment: AudioSegment
    let meta: AudioMetadata
    let recordingStart: Date
    let range: Range<Date>
    let present: Bool
    let generation: Int
  }

  private struct Recording {
    let clips: [Clip]
    let redactions: [Date]
  }

  private(set) var refinable: [String] = []
  private let storage: AudioStore
  private let parts: [Int: Range<Date>]
  private let recordings: [(range: Range<Date>, audio: Recording?)]
  private static let sampleRate = 16_000.0

  init(transcript: ConversationTranscript, records: [HistoryRecord], devices: Set<String>,
       storage: AudioStore, retentionDays: Int, now: Date = .now) {
    self.storage = storage
    parts = transcript.playbackParts
    let raw = Dictionary((transcript.detail.records ?? []).map { ($0.id, $0.body) },
                         uniquingKeysWith: { first, _ in first })
    // Missing records cannot be treated as silence.
    guard Set(records.map(\.id)) == Set(transcript.detail.recordIds), (0...365).contains(retentionDays),
          records.allSatisfy({ record in record.end.map { record.start < $0 } == true }),
          records.map(\.start).min() == AudioPolicy.date(transcript.detail.start),
          records.compactMap(\.end).max() == AudioPolicy.date(transcript.detail.end) else {
      recordings = []
      return
    }
    var candidates: [String] = []
    recordings = records.compactMap { record in
      guard let end = record.end, record.start < end else { return nil }
      let range = record.start..<end
      // Viewer dates lose sub-millisecond digits. Both the playback journal and the
      // sample boundaries require the original microseconds on replacement records.
      let start = AudioPolicy.date(record.tStart) ?? record.start
      let preciseEnd = AudioPolicy.date(record.tEnd) ?? end
      guard start < preciseEnd else { return (range, nil) }
      let playbackRange = start..<preciseEnd
      let original = record.body ?? ""
      guard record.source == "mac.audio", devices.contains(record.device), let ref = record.sourceRef,
            let current = raw[record.id], !original.isEmpty,
            let originalRedactions = ConversationTranscript.redactedClocks(in: record, body: original),
            let currentRedactions = ConversationTranscript.redactedClocks(in: record, body: current),
            let (meta, generation) = try? storage.playbackRecording(reference: ref, recordID: record.id,
                                                                   start: record.tStart, end: playbackRange.upperBound),
            meta.status == .done, meta.removing_original_audio != true,
            !AudioPolicy.shouldDelete(meta, now: now, retentionDays: retentionDays)
      else { return (range, nil) }
      let clips = meta.segments.flatMap { segment -> [Clip] in
        guard let start = AudioPolicy.date(segment.t_start), let end = AudioPolicy.date(segment.t_end), start < end else { return [] }
        let captured = (start..<end).clamped(to: playbackRange)
        guard !captured.isEmpty else { return [] }
        let present = storage.containsSegment(segment, in: meta)
        let intervals: [Range<Date>]
        if segment.track == .mic {
          intervals = [captured]
        } else if let periods = meta.meeting_periods {
          intervals = periods.map { captured.clamped(to: $0.start..<$0.end) }.filter { !$0.isEmpty }
        } else {
          intervals = meta.isMeeting(segment) ? [captured] : []
        }
        return intervals.map { Clip(segment: segment, meta: meta, recordingStart: start, range: $0, present: present, generation: generation) }
      }
      if generation == 0, current == original, !clips.isEmpty, clips.allSatisfy(\.present),
         transcript.detail.records?.contains(where: { $0.id == record.id && $0.revisionId == record.id }) == true,
         (try? storage.refinementIndex(meta, root: record.id, body: original)) != nil {
        candidates.append(record.id)
      }
      return (playbackRange, Recording(clips: clips, redactions: originalRedactions + currentRedactions))
    }
    refinable = candidates
  }

  var available: Set<Int> { Set(parts.keys.filter { clips(for: $0) != nil }) }

  private func clips(for part: Int) -> [Clip]? {
    guard let range = parts[part] else { return nil }
    let nearby = recordings.filter { $0.range.overlaps(range) }
    guard !nearby.isEmpty, nearby.allSatisfy({ $0.audio != nil }) else { return nil }

    var selected: [Clip] = []
    for recording in nearby.compactMap(\.audio) {
      let clips = recording.clips.filter { $0.range.overlaps(range) }
      // Check whole source chunks for redacted speech: mic and meeting audio can overlap.
      guard !clips.isEmpty, clips.allSatisfy(\.present), !recording.redactions.contains(where: { clock in
        range.contains(clock) || clips.contains { clip in
          clock < clip.range.upperBound && clock.addingTimeInterval(1) > clip.range.lowerBound
        }
      }) else { return nil }
      selected.append(contentsOf: clips)
    }
    // The first sentence's clock can precede the first sample by less than a second.
    guard selected.contains(where: { $0.range.lowerBound < range.lowerBound.addingTimeInterval(1) }) else { return nil }
    return selected
  }

  func bytes(for part: Int) throws -> Data? {
    guard let range = parts[part], let clips = clips(for: part) else { return nil }
    let duration = range.upperBound.timeIntervalSince(range.lowerBound)
    let frameCapacity = (Int(UInt32.max) - 36) / 2 // The RIFF size and sample bytes use 32-bit fields.
    guard duration <= Double(frameCapacity) / Self.sampleRate else { return nil }
    var mixed = [Float](repeating: 0, count: Self.frames(duration))
    // Preserve the audio clock across gaps and mix simultaneous microphone/meeting tracks.
    for clip in clips {
      try Task.checkCancellation()
      let overlap = clip.range.clamped(to: range)
      let destination = Self.frames(overlap.lowerBound.timeIntervalSince(range.lowerBound))
      let first = Self.frames(overlap.lowerBound.timeIntervalSince(clip.recordingStart))
      let samples = try storage.readSamples(clip.segment.file, meta: clip.meta)
      let count = min(Self.frames(overlap.upperBound.timeIntervalSince(overlap.lowerBound)),
                      max(0, samples.count - first), max(0, mixed.count - destination))
      guard count > 0 else { return nil }
      for index in 0..<count {
        mixed[destination + index] += samples[first + index]
      }
    }
    try Task.checkCancellation()
    // Metadata or segment deletion can race with an explicit playback request.
    guard clips.allSatisfy({ storage.containsSegment($0.segment, in: $0.meta) && (try? storage.audioGeneration($0.meta)) == $0.generation }) else { return nil }
    return WorkerLogic.wav(mixed)
  }

  private static func frames(_ seconds: TimeInterval) -> Int {
    Int((seconds * sampleRate).rounded())
  }
}
