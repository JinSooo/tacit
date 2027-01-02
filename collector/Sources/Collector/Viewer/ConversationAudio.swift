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

  static func validRecordingReference(_ reference: String) -> Bool {
    if reference.hasPrefix("cut-") { return AudioPolicy.validID(String(reference.dropFirst(4))) }
    return AudioPolicy.validID(reference)
  }

  func retention(for record: HistoryRecord, policy: AudioCoordinator.RecoveryPolicy,
                 change: (version: String, keep: Bool)?) throws -> RecordingRetention? {
    let (devices, storage) = try scope()
    guard let storage, record.source == "mac.audio", !record.syncPreview, devices.contains(record.device),
          let ref = record.sourceRef, Self.validRecordingReference(ref), let end = AudioPolicy.date(record.tEnd),
          record.body?.isEmpty == false else { throw RecordingRecoveryError.unavailable }
    let (meta, generation) = try storage.playbackRecording(reference: ref, recordID: record.id, start: record.tStart, end: end)
    // A cut may leave several independent conversations in a single directory.
    guard generation > 0 || meta.id == ref else { throw RecordingRecoveryError.unavailable }
    return try storage.recordingRetention(meta, record: record.id, device: record.device,
      days: policy.days, purge: policy.purge, deleting: policy.deleting, change: change)
  }

  func read(_ transcript: ConversationTranscript, records: [HistoryRecord], policy: AudioCoordinator.RecoveryPolicy, allowKept: Bool,
            part: Int? = nil, passage: ConversationAudio.Passage? = nil) async throws -> ConversationAudio.Result {
    let read = Task.detached(priority: part == nil ? .utility : .userInitiated) {
      let (devices, storage) = try scope()
      guard let storage else { return ConversationAudio.Result(available: [], audio: nil) }
      let audio = ConversationAudio(transcript: transcript, records: records, devices: devices,
                                    storage: storage, retentionDays: policy.days, purge: policy.purge,
                                    deleting: policy.deleting, allowKept: allowKept, passage: passage)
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
  /// Only decoded from a fresh owner-authorized response. No times supplied by the window are used.
  struct Passage: Decodable, Equatable, Sendable {
    struct Cue: Decodable, Equatable, Sendable {
      let from_us, to_us: Int64
      let line: Int
    }
    let id, record_id, version_id, current_version_id, note_id: String
    let cue: Cue

    var range: Range<Date>? {
      guard version_id == current_version_id, cue.from_us < cue.to_us,
            cue.from_us >= -9_007_199_254_740_991, cue.to_us <= 9_007_199_254_740_991,
            cue.to_us - cue.from_us <= 900_000_000 else { return nil }
      return Date(timeIntervalSince1970: Double(cue.from_us) / 1e6)..<Date(timeIntervalSince1970: Double(cue.to_us) / 1e6)
    }
  }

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
    let quote: AudioStore.QuotedBlock?
  }

  private struct Recording {
    let clips: [Clip]
    let redactions: [Date]
  }

  private(set) var refinable: [String] = []
  private var retained: [String: (record: String, device: String)] = [:]
  private let storage: AudioStore
  private let parts: [Int: Range<Date>]
  private let exact: Bool
  private let recordings: [(range: Range<Date>, audio: Recording?)]
  private static let sampleRate = 16_000.0

  init(transcript: ConversationTranscript, records: [HistoryRecord], devices: Set<String>,
       storage: AudioStore, retentionDays: Int, now: Date = .now, purge: Date? = nil, deleting: [String] = [], allowKept: Bool = true,
       passage: Passage? = nil) {
    self.storage = storage
    exact = passage != nil
    if let passage {
      guard let range = passage.range, let row = transcript.detail.records?.first(where: { $0.id == passage.record_id }),
            (row.revisionId ?? row.id) == passage.version_id else {
        parts = [:]
        recordings = []
        return
      }
      parts = [0: range]
    } else {
      parts = transcript.playbackParts
    }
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
    var candidates: [String] = [], grants: [String: (record: String, device: String)] = [:]
    recordings = records.compactMap { record in
      if let passage, passage.record_id != record.id { return nil }
      guard let end = record.end, record.start < end else { return nil }
      let range = record.start..<end
      // Viewer dates lose sub-millisecond digits. Both the playback journal and the
      // sample boundaries require the original microseconds on replacement records.
      let start = AudioPolicy.date(record.tStart) ?? record.start
      let preciseEnd = AudioPolicy.date(record.tEnd) ?? end
      guard start < preciseEnd else { return (range, nil) }
      let original = record.body ?? ""
      guard record.source == "mac.audio", devices.contains(record.device), let ref = record.sourceRef,
            let current = raw[record.id], !original.isEmpty,
            let originalRedactions = ConversationTranscript.redactedClocks(in: record, body: original),
            let currentRedactions = ConversationTranscript.redactedClocks(in: record, body: current),
            let (meta, generation) = try? storage.playbackRecording(reference: ref, recordID: record.id,
                                                                   start: record.tStart, end: preciseEnd),
            meta.status == .done, meta.removing_original_audio != true,
            !deleting.contains(meta.id), !deleting.contains(ref), !deleting.contains(record.id),
            purge.map({ preciseEnd >= $0 }) ?? true
      else { return (range, nil) }
      let quote: AudioStore.QuotedBlock?
      let playbackRange: Range<Date>
      if let passage {
        guard generation == 0, let requested = passage.range, requested.lowerBound >= start,
              let block = try? storage.quotedBlock(meta, root: record.id, line: passage.cue.line,
                                                   from: passage.cue.from_us, to: passage.cue.to_us)
        else { return nil }
        if requested.upperBound > preciseEnd {
          guard record.tEnd?.contains(".") == false, block.end.timeIntervalSince(preciseEnd) <= 1,
                requested.upperBound <= block.end else { return nil }
        }
        quote = block
        playbackRange = start..<max(preciseEnd, requested.upperBound)
      } else {
        quote = nil
        playbackRange = start..<preciseEnd
      }
      let expired = AudioPolicy.shouldDelete(meta, now: now, retentionDays: retentionDays)
      if expired {
        guard allowKept, !record.syncPreview,
              storage.keptForPlayback(meta, record: record.id, device: record.device) else { return (range, nil) }
        grants[meta.id] = (record.id, record.device)
      }
      let clips = meta.segments.flatMap { segment -> [Clip] in
        guard let lower = AudioPolicy.date(segment.t_start), let upper = AudioPolicy.date(segment.t_end) else { return [] }
        if let quote {
          guard quote.file == segment.file, abs(quote.start.timeIntervalSince(lower)) <= 0.0011,
                abs(quote.end.timeIntervalSince(upper)) <= 0.0011 else { return [] }
        }
        let start = quote?.start ?? lower, end = quote?.end ?? upper
        guard start < end else { return [] }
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
        return intervals.map { Clip(segment: segment, meta: meta, recordingStart: start, range: $0, present: present, generation: generation, quote: quote) }
      }
      if passage == nil, !expired, generation == 0, current == original, !clips.isEmpty, clips.allSatisfy(\.present),
         transcript.detail.records?.contains(where: { $0.id == record.id && $0.revisionId == record.id }) == true,
         (try? storage.refinementIndex(meta, root: record.id, body: original)) != nil {
        candidates.append(record.id)
      }
      return (playbackRange, Recording(clips: clips, redactions: originalRedactions + currentRedactions))
    }
    refinable = candidates
    retained = grants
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
    if exact {
      // The registered line needs continuous sample coverage, including the tail.
      var until = range.lowerBound
      for clip in selected.sorted(by: { $0.range.lowerBound < $1.range.lowerBound }) {
        guard clip.range.lowerBound.timeIntervalSince(until) <= 1 / Self.sampleRate else { return nil }
        until = max(until, clip.range.upperBound)
      }
      guard range.upperBound.timeIntervalSince(until) <= 1 / Self.sampleRate else { return nil }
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
      let first: Int, expected: Int, samples: [Float]
      if let quote = clip.quote {
        let read = try storage.readSamplesWithFingerprint(clip.segment.file, meta: clip.meta, selected: nil, decode: AudioCodec.decode)
        guard read.fingerprint == quote.fingerprint, overlap == range,
              mixed.count == quote.frames.count else { return nil }
        samples = read.samples
        first = quote.frames.lowerBound
        expected = quote.frames.count
      } else {
        samples = try storage.readSamples(clip.segment.file, meta: clip.meta)
        first = Self.frames(overlap.lowerBound.timeIntervalSince(clip.recordingStart))
        expected = Self.frames(overlap.upperBound.timeIntervalSince(overlap.lowerBound))
      }
      let count = min(expected, max(0, samples.count - first), max(0, mixed.count - destination))
      // A valid shorter replacement can pass the metadata/file check. Never
      // present a zero-filled tail as part of the quoted line.
      if exact && count != expected { return nil }
      guard count > 0 else { return nil }
      for index in 0..<count {
        mixed[destination + index] += samples[first + index]
      }
    }
    try Task.checkCancellation()
    // Metadata or segment deletion can race with an explicit playback request.
    guard clips.allSatisfy({ storage.containsSegment($0.segment, in: $0.meta) && (try? storage.audioGeneration($0.meta)) == $0.generation }) else { return nil }
    for (id, grant) in retained {
      if let clip = clips.first(where: { $0.meta.id == id }),
         !storage.keptForPlayback(clip.meta, record: grant.record, device: grant.device) { return nil }
    }
    return WorkerLogic.wav(mixed)
  }

  private static func frames(_ seconds: TimeInterval) -> Int {
    Int((seconds * sampleRate).rounded())
  }
}
