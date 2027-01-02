import CollectorCore
import CryptoKit
import Foundation

/// A choice on this recording device. No change to AudioPolicy, which also
/// governs transcription, speaker samples, retries and model access.
package struct RecordingRetention: Sendable {
  package let version: String
  package let kept: Bool
  package let days: Int
  package var remainingEnd: String?
}

struct KeptRemainder: Codable {
  let device: String
  let recording: Data
}

private struct RecordingProof: Codable {
  let record, device: String
  let recording, files, audio: Data
}

extension CutDisk {
  var retentionURL: URL { directory.appendingPathComponent("retention.enc", isDirectory: false) }
}

extension AudioStore {
  // Exclude mutable worker state and the layout of audio.pack. The same
  // authenticated ciphertext survives packing, unpacking and index rewrites.
  private struct Original: Encodable {
    let id, start: String
    let end, saved: String?
    let segments: [AudioSegment]
    let apps: [String]
    let periods: [MeetingMicrophonePeriod]?

    init(_ meta: AudioMetadata) {
      id = meta.id
      start = meta.t_start
      end = meta.t_end
      saved = meta.saved_transcript_id
      segments = meta.segments
      apps = meta.meeting_apps
      periods = meta.meeting_periods
    }
  }

  private func digest<T: Encodable>(_ value: T) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return CutDisk.digest(try encoder.encode(value))
  }

  /// Unchanged files need no audio reads on every expiry pass. When a file
  /// moves, check the actual bytes against the receipt before trusting it.
  private func fileVersion(_ meta: AudioMetadata, _ disk: CutDisk) throws -> Data {
    if try disk.exists(disk.packURL) { return try digest(stamp(disk.packURL)) }
    return try digest(meta.segments.map { try stamp(disk.directory.appendingPathComponent($0.file)) })
  }

  private func audioVersion(_ meta: AudioMetadata, _ disk: CutDisk, verify: Bool) throws -> Data {
    let pack = try AudioPack(disk, cache: packCache)
    try pack?.validate(meta)
    var hash = SHA256()
    for clip in meta.segments {
      try Task.checkCancellation()
      // A packed index authenticates the ciphertext digests by recording id.
      // Playback still verifies the bytes of each requested clip.
      if !verify, let item = pack?.index[clip.file] {
        hash.update(data: item.digest)
        continue
      }
      try autoreleasepool {
        let bytes = try pack?.read(clip.file) ?? disk.bytes(disk.directory.appendingPathComponent(clip.file))
        if verify {
          guard try AudioCodec.decode(decryptSegment(bytes)).count > WorkerLogic.aacPriming else {
            throw AudioError.invalidMetadata
          }
        }
        hash.update(data: CutDisk.digest(bytes))
      }
    }
    return Data(hash.finalize())
  }

  /// Caller holds the recording lock. Absence is the legacy default. A
  /// damaged or unreadable receipt cannot authorize playback or a new grant.
  private func proof(_ meta: AudioMetadata, on disk: CutDisk, record: String? = nil, device: String? = nil) throws -> (RecordingProof, Data)? {
    guard meta.status == .done, meta.removing_original_audio != true, meta.manually_recovered != true,
          try disk.exists(disk.retentionURL), try isLegacy(disk.directory) else { return nil }
    let sealed = try disk.bytes(disk.retentionURL)
    let data = try openDocument(sealed, name: disk.retentionURL.lastPathComponent)
    let proof = try JSONDecoder().decode(RecordingProof.self, from: data)
    guard record.map({ $0 == proof.record }) ?? true, device.map({ $0 == proof.device }) ?? true,
          try proof.recording == digest(Original(meta)),
          try proof.files == fileVersion(meta, disk) || proof.audio == audioVersion(meta, disk, verify: false) else { return nil }
    // A new grant has a fresh nonce. An old confirmation cannot revoke it.
    return (proof, CutDisk.digest(sealed))
  }

  func keepAfterCut(_ meta: AudioMetadata, on disk: CutDisk) throws -> KeptRemainder? {
    guard let (original, _) = try proof(meta, on: disk, record: meta.saved_transcript_id) else { return nil }
    return KeptRemainder(device: original.device, recording: original.recording)
  }

  private func grant(_ meta: AudioMetadata, on disk: CutDisk, record: String? = nil, device: String? = nil) throws -> Data? {
    let state = try disk.journal()
    guard let head = state.active else {
      return try proof(meta, on: disk, record: record, device: device)?.1
    }
    guard !state.blocked, let kept = state.keptRemainder, !state.playback.isEmpty,
          meta.status == .done, meta.removing_original_audio != true, meta.manually_recovered != true,
          device.map({ $0 == kept.device }) ?? true,
          record.map({ id in state.playback.contains { $0.recordID == id } }) ?? true,
          try kept.recording == digest(Original(meta)) else { return nil }
    _ = try disk.manifest(head)
    return head.digest
  }

  func keptOriginal(_ meta: AudioMetadata, on disk: CutDisk) throws -> Bool {
    try grant(meta, on: disk) != nil
  }

  package func keptForPlayback(_ meta: AudioMetadata, record: String, device: String) -> Bool {
    guard let disk = try? disk(for: meta) else { return false }
    return (try? disk.locked {
      guard try cutMetadata(disk) == meta else { return false }
      return try grant(meta, on: disk, record: record, device: device) != nil
    }) == true
  }

  func canReclaimOriginal(_ meta: AudioMetadata) -> Bool {
    guard let disk = try? disk(for: meta) else { return false }
    return (try? disk.locked { try !keptOriginal(meta, on: disk) }) == true
  }

  // Keeping the original is not consent to keep the speaker cache, offline
  // preview or transcription work. Keep the timing proofs needed for deletion.
  func expireProcessingData(_ meta: AudioMetadata, on disk: CutDisk) throws {
    if meta.relisten != nil {
      var current = try cutMetadata(disk)
      current.relisten = nil
      recordRelistenRemoval([meta.id])
      try disk.publish(encryptedDocument(current.encoded(), name: "meta.json"), to: disk.directory.appendingPathComponent("meta.json"))
    }
    let retry = try FileManager.default.contentsOfDirectory(atPath: disk.directory.path)
      .filter { $0.hasPrefix("retry-") && $0.hasSuffix(".json") && UUID(uuidString: String($0.dropFirst(6).dropLast(5))) != nil }
    var failure: Error?
    for name in ["speakers.json", "meeting-progress.enc", "pending-transcript.enc"] + retry {
      let file = disk.directory.appendingPathComponent(name)
      do {
        guard try disk.exists(file) else { continue }
        _ = try stamp(file) // Never recursively remove a directory posing as a cache file.
        try disk.remove(file)
      } catch { failure = failure ?? error }
    }
    if let failure { throw failure }
  }

  /// The reader resolves the live record, its revision, source and owner.
  /// Re-open the exact original under the same locks as reclaim and deletion.
  package func recordingRetention(_ meta: AudioMetadata, record: String, device: String, days: Int,
                                  purge: Date? = nil, deleting: [String] = [],
                                  change: (version: String, keep: Bool)? = nil,
                                  now: () -> Date = Date.init) throws -> RecordingRetention? {
    let worker = try change == nil ? nil : lockWorker()
    defer { worker?.releaseWorkerLock() }
    let disk = try disk(for: meta)
    return try disk.locked(exclusive: change != nil) {
      guard (0...365).contains(days), AudioPolicy.validID(record), !device.isEmpty,
            !deleting.contains(meta.id), !deleting.contains(record),
            let end = AudioPolicy.date(meta.t_end), purge.map({ end >= $0 }) ?? true,
            meta.status == .done, meta.removing_original_audio != true, meta.manually_recovered != true,
            try readMetadata(at: disk.directory, readOnly: true) == meta,
            Set(meta.segments.map(\.file)).count == meta.segments.count,
            let sample = meta.segments.first(where: { $0.track == .mic || meta.isMeeting($0) })
      else { throw RecordingRecoveryError.unavailable }
      let receipt = try grant(meta, on: disk, record: record, device: device)
      let kept = receipt != nil
      func expired() -> Bool { AudioPolicy.shouldDelete(meta, now: now(), retentionDays: days) }
      var state = try disk.journal()
      guard !state.blocked else { throw RecordingRecoveryError.unavailable }
      if state.active != nil {
        // Only an inherited decision can be cancelled here. A new choice
        // on one shortened piece cannot silently keep all of its siblings.
        guard let piece = state.playback.first(where: { $0.recordID == record }),
              !deleting.contains(piece.sourceRef), let receipt else { throw RecordingRecoveryError.unavailable }
        let version = CutDisk.digest(try digest([device, record, String(days)]) + receipt).base64EncodedString()
        guard let change else {
          return RecordingRetention(version: version, kept: true, days: days, remainingEnd: meta.t_end)
        }
        guard !change.keep, change.version == version else { throw RecordingRecoveryError.expired }
        try Task.checkCancellation()
        state.keptRemainder = nil
        try disk.save(state)
        guard try disk.journal().keptRemainder == nil else { throw RecordingRecoveryError.unavailable }
        return nil
      }
      guard meta.saved_transcript_id.map({ $0 == record }) ?? true else { throw RecordingRecoveryError.unavailable }
      if change == nil && !kept && expired() { return nil }
      let recording = try digest(Original(meta)), files = try fileVersion(meta, disk)
      func view(_ receipt: Data?) throws -> RecordingRetention {
        let binding = try digest([device, record, String(days)])
        let version = CutDisk.digest(binding + recording + files + (receipt ?? Data())).base64EncodedString()
        return RecordingRetention(version: version, kept: receipt != nil, days: days)
      }
      let current = try view(receipt)
      guard let change else {
        // File existence alone does not establish that the recording plays.
        guard try AudioCodec.decode(decryptSegment(originalBytes(sample.file, on: disk))).count > WorkerLogic.aacPriming
        else { throw RecordingRecoveryError.unavailable }
        return current
      }
      try Task.checkCancellation()
      guard current.version == change.version, change.keep != kept else { throw RecordingRecoveryError.expired }
      if change.keep {
        guard !expired() else { throw RecordingRecoveryError.expired }
        let audio = try audioVersion(meta, disk, verify: true)
        guard try files == fileVersion(meta, disk), try cutMetadata(disk) == meta, !expired() else { throw RecordingRecoveryError.expired }
        let proof = RecordingProof(record: record, device: device, recording: recording, files: files, audio: audio)
        let data = try encryptedDocument(JSONEncoder().encode(proof), name: disk.retentionURL.lastPathComponent)
        try Task.checkCancellation()
        try disk.publish(data, to: disk.retentionURL)
      } else {
        try disk.remove(disk.retentionURL)
      }
      let saved = try grant(meta, on: disk, record: record, device: device)
      guard (saved != nil) == change.keep else {
        throw RecordingRecoveryError.unavailable
      }
      return try !change.keep && expired() ? nil : view(saved)
    }
  }
}
