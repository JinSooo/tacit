import CollectorCore
import Foundation

extension AudioStore {
  /// The worker, retries, preview and playback all use this entry. Only
  /// never-cut recordings use the legacy decoder's padding convention.
  public func readSamples(_ file: String, meta: AudioMetadata, selected: RecoverableRecording.Clip? = nil,
                          decode: (Data) throws -> [Float] = AudioCodec.decode) throws -> [Float] {
    try readSamplesWithFingerprint(file, meta: meta, selected: selected, decode: decode).samples
  }

  /// Bind the identity to the authenticated bytes decoded under this lock.
  /// A cut may have replaced some or all of a file. Never identify it by the old ciphertext.
  package func readSamplesWithFingerprint(_ file: String, meta: AudioMetadata, selected: RecoverableRecording.Clip?,
                                          decode: (Data) throws -> [Float]) throws -> (samples: [Float], fingerprint: String?) {
    try validateFile(file)
    let disk = try disk(for: meta)
    return try disk.locked {
      if let active = try disk.readable() {
        // Recovery requests attest a specific old ciphertext. A completed
        // recording cannot acquire a new retry request.
        guard selected == nil else { throw RecordingRecoveryError.expired }
        return (try active.samples(file, on: disk, decode: decode), nil)
      }
      let url = disk.directory.appendingPathComponent(file)
      let audio = try readRecoverySegment(at: url)
      if let selected, selected.id != file || selected.fingerprint != audio.fingerprint {
        throw RecordingRecoveryError.expired
      }
      return (WorkerLogic.trimPadding(try decode(audio.data)), audio.fingerprint)
    }
  }

  package struct QuotedBlock: Sendable {
    package let file: String
    package let start, end: Date
    package let frames: Range<Int>
    package let fingerprint: String
  }

  // Verify just this sentence against its encrypted locator and sample clock.
  // A recording may contain hours of unrelated blocks. Its display timestamps
  // only have millisecond precision, and its overall end may be a whole second.
  package func quotedBlock(_ meta: AudioMetadata, root: String, line: Int,
                           from: Int64, to: Int64) throws -> QuotedBlock {
    let disk = try disk(for: meta)
    return try disk.locked {
      guard meta.saved_transcript_id == root, try disk.readable() == nil else { throw SegmentCutError.blocked }
      let lines = try locators(on: disk, rootID: root)
      guard lines.indices.contains(line), lines[line].index == line else { throw SegmentCutError.needsReview }
      let locator = lines[line], frames = locator.frames
      let proof = try timing(locator.file, on: disk)
      guard !frames.isEmpty, frames.lowerBound >= 0, frames.upperBound <= proof.input,
            try SegmentRange.micros(frames.lowerBound, anchors: proof.anchors, roundUp: true) == from,
            try SegmentRange.micros(frames.upperBound, anchors: proof.anchors, roundUp: false) == to
      else { throw SegmentCutError.needsReview }
      return QuotedBlock(file: locator.file, start: Date(timeIntervalSince1970: Double(proof.startUs) / 1e6),
                         end: Date(timeIntervalSince1970: Double(proof.endUs) / 1e6), frames: frames,
                         fingerprint: proof.ciphertext.base64EncodedString())
    }
  }

  package func audioGeneration(_ meta: AudioMetadata) throws -> Int {
    let disk = try disk(for: meta)
    return try disk.locked { try disk.readable()?.generation ?? 0 }
  }

  func isLegacy(_ dir: URL) throws -> Bool {
    let disk = CutDisk(directory: dir, key: key)
    let state = try disk.journal()
    return !state.blocked && state.active == nil
  }

  func requireLegacy(_ dir: URL) throws {
    guard try isLegacy(dir) else { throw SegmentCutError.blocked }
  }

  func audioFiles(_ meta: AudioMetadata) throws -> Set<String> {
    let disk = try disk(for: meta)
    let active = try disk.readable()
    var files = Set<String>()
    if active == nil {
      for url in [disk.packURL, disk.packWork] where try disk.exists(url) { files.insert(url.lastPathComponent) }
    }
    for segment in meta.segments {
      if let block = active?.blocks[segment.file] {
        let ids = block.parts.compactMap(\.fileID)
        if !ids.isEmpty { _ = try disk.folder(block.generation) }
        for id in ids { files.insert(".cut-\(block.generation)/\(id.uuidString)") }
      } else {
        files.insert(segment.file)
      }
    }
    return files
  }
}

extension AudioStore {
  /// Ordinary records keep the direct legacy lookup. Replacement references
  /// resolve only through a committed, authenticated manifest for this store.
  package func playbackRecording(reference: String, recordID: String, start: String,
                                 end: Date) throws -> (AudioMetadata, Int) {
    guard let begin = AudioPolicy.date(start), begin < end else { throw SegmentCutError.needsReview }
    if let dir = try? recoveryDirectory(day: String(start.prefix(10)), id: reference),
       FileManager.default.fileExists(atPath: dir.path) {
      let disk = CutDisk(directory: dir, key: key)
      return try disk.locked {
        try requireLegacy(dir)
        let meta = try readMetadata(at: dir, readOnly: true)
        guard meta.saved_transcript_id.map({ $0 == recordID }) ?? true,
              AudioPolicy.date(meta.t_start) == begin, AudioPolicy.date(meta.t_end) == end else {
          throw SegmentCutError.conflict
        }
        return (meta, 0)
      }
    }
    let requested = SegmentPlaybackReference(recordID: recordID, sourceRef: reference,
      startUs: Int64((begin.timeIntervalSince1970 * 1e6).rounded()), endUs: Int64((end.timeIntervalSince1970 * 1e6).rounded()))
    var found: (AudioMetadata, Int)?
    for dir in try cutDirectories() {
      let disk = CutDisk(directory: dir, key: key)
      try disk.locked {
        // A damaged journal cannot authorize any playback. Keep scanning for a unique authenticated match.
        guard let journal = try? disk.journal(), !journal.blocked, journal.playback.contains(requested) else { return }
        guard found == nil, let head = journal.active else { throw SegmentCutError.conflict }
        _ = try disk.manifest(head)
        found = (try readMetadata(at: dir, readOnly: true), head.generation)
      }
    }
    guard let found else { throw SegmentCutError.needsReview }
    return found
  }
}

extension AudioStore {
  /// Only use authenticated, original sentence coordinates. An earlier recording may
  /// still be playable by time, without safe sentence boundaries for transcription.
  package func refinementIndex(_ meta: AudioMetadata, root: String, body: String) throws -> AudioRelistenIndex? {
    guard meta.status == .done, meta.saved_transcript_id == root, meta.removing_original_audio != true,
          AudioPolicy.validID(root), RecordRedaction.screenMarkerCount(body) == 0 else { return nil }
    let disk = try disk(for: meta)
    return try disk.locked {
      guard try disk.readable() == nil else { return nil }
      let index: AudioRelistenIndex
      if let existing = meta.relisten, existing.rootID == root {
        index = existing
      } else {
        let locators = try locators(on: disk, rootID: root)
        let raw = body.components(separatedBy: "\n")
        guard raw.count == locators.count else { return nil }
        var lines: [AudioRelistenIndex.Line] = []
        for (position, locator) in locators.enumerated() {
          guard locator.index == position, !locator.frames.isEmpty else { return nil }
          let clock = String(raw[position].dropFirst().prefix(8))
          lines.append(.init(index: position, file: locator.file, clock: clock, startMs: 0,
                             firstFrame: locator.frames.lowerBound, endFrame: locator.frames.upperBound,
                             language: nil, speaker: nil))
        }
        index = AudioRelistenIndex(rootID: root, lines: lines, initiallyCollapsed: [])
      }
      guard !index.lines.isEmpty, index.originalTexts(in: body) != nil,
            index.lines.enumerated().allSatisfy({ i, line in
              line.index == i && line.firstFrame >= 0 && line.endFrame > line.firstFrame &&
                meta.segments.contains(where: { $0.file == line.file })
            }) else { return nil }
      return index
    }
  }
}
