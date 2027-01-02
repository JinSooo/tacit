import CollectorCore
import Foundation

/// Device-local. Never part of the recording pack, registration or upload.
package struct SavedVoice: Codable, Sendable {
  package let id: UUID
  package let reference, root, device, participant, start: String
  package var name: String
  package let anchor, seconds: Int
  package let vector: [Float]
}

package struct VoiceExcerpt: Sendable {
  package let meta: AudioMetadata
  package let root, device, participant, start: String
  package let anchor: Int
  package let samples: [Float]
  package var seconds: Int { samples.count / FamiliarVoice.rate }
}

extension AudioStore {
  /// Authenticate the mapping to the original transcript. The caller cannot supply
  /// a file, time range or participant. A held recording is for playback only.
  package func voiceExcerpt(record: HistoryRecord, anchor: Int, devices: Set<String>, days: Int,
                            purge: Date?, deleting: [String], now: Date = .now) throws -> VoiceExcerpt? {
    guard record.source == "mac.audio", devices.contains(record.device), !record.syncPreview,
          record.sensitivity != "private", record.redactions ?? 0 == 0,
          record.displayedVersion == record.id, record.corrects == nil,
          let ref = record.sourceRef, AudioPolicy.validID(ref), !deleting.contains(ref), !deleting.contains(record.id),
          let end = AudioPolicy.date(record.tEnd), purge.map({ end >= $0 }) ?? true, (0...365).contains(days),
          let body = record.body, !body.isEmpty, !body.contains("[已脱敏"), !body.localizedCaseInsensitiveContains("[redacted")
    else { return nil }
    let (meta, generation) = try playbackRecording(reference: ref, recordID: record.id, start: record.tStart, end: end)
    guard generation == 0, meta.id == ref, !AudioPolicy.shouldDelete(meta, now: now, retentionDays: days),
          let mapping = try refinementIndex(meta, root: record.id, body: body) else { return nil }
    let raw = body.components(separatedBy: "\n")
    guard raw.indices.contains(anchor), let number = ConversationParticipantAlias.number(in: raw[anchor]) else { return nil }
    let segments = Dictionary(meta.segments.map { ($0.file, $0) }, uniquingKeysWith: { a, _ in a })
    let frames = mapping.lines.map { line -> Int in
      guard ConversationParticipantAlias.number(in: raw[line.index]) == number,
            let segment = segments[line.file], let begin = AudioPolicy.date(segment.t_start),
            let end = segment.coverageEnd else { return 0 }
      let from = begin.addingTimeInterval(Double(line.firstFrame) / 16000)
      let to = begin.addingTimeInterval(Double(line.endFrame) / 16000)
      guard from < to, to <= end else { return 0 }
      if segment.track == .sys {
        if let periods = meta.meeting_periods {
          guard periods.contains(where: { $0.start <= from && $0.end >= to }) else { return 0 }
        } else if !meta.isMeeting(segment) { return 0 }
      }
      return line.endFrame - line.firstFrame
    }
    let selected = FamiliarVoice.selection(anchor: anchor, frames: frames)
    guard !selected.isEmpty else { return nil }
    var samples = [Float](), lastFile = "", decoded = [Float]()
    for part in selected {
      let line = mapping.lines[part.index]
      // Do not attribute one interval to two speakers or count it twice.
      guard !mapping.lines.contains(where: {
        $0.index != line.index && $0.file == line.file &&
        $0.firstFrame < line.endFrame && line.firstFrame < $0.endFrame
      }) else { return nil }
      if line.file != lastFile {
        decoded = try readSamples(line.file, meta: meta)
        lastFile = line.file
      }
      guard line.endFrame <= decoded.count else { return nil }
      samples += decoded[line.firstFrame..<(line.firstFrame + part.count)]
    }
    guard try audioGeneration(meta) == 0 else { return nil }
    return VoiceExcerpt(meta: meta, root: record.id, device: record.device, participant: number, start: record.tStart,
                        anchor: anchor, samples: samples)
  }

  // A separate sealed file per original lets deletion succeed without the audio,
  // or even if the file cannot be decrypted. No participant or name in filenames.
  private var voiceDisk: CutDisk { CutDisk(directory: root, key: key) }
  private func voiceURL(_ reference: String) throws -> URL {
    guard reference.utf8.count == 26, AudioPolicy.validID(reference) else { throw AudioError.invalidPath }
    return root.appendingPathComponent("familiar-\(reference).enc")
  }
  private func voices(_ reference: String) throws -> [SavedVoice] {
    let url = try voiceURL(reference)
    guard try voiceDisk.exists(url) else { return [] }
    let data = try openDocument(voiceDisk.bytes(url), name: url.lastPathComponent)
    let voices = try JSONDecoder().decode([SavedVoice].self, from: data)
    guard voices.allSatisfy({ $0.reference == reference && AudioPolicy.validID($0.root) &&
      FamiliarVoice.unit($0.vector) != nil && !$0.name.isEmpty && ConversationParticipantAlias.normalized($0.name) == $0.name
    }) else { throw AudioError.invalidMetadata }
    return voices
  }
  private func writeVoices(_ voices: [SavedVoice], reference: String) throws {
    let url = try voiceURL(reference)
    let temp = url.appendingPathExtension("next")
    if voices.isEmpty {
      try voiceDisk.remove(temp)
      try voiceDisk.remove(url)
    } else {
      try voiceDisk.publish(encryptedDocument(JSONEncoder().encode(voices), name: url.lastPathComponent),
                            to: url, temporary: temp)
    }
  }
  package func savedVoices() throws -> [SavedVoice] {
    try voiceDisk.locked {
      let files = try FileManager.default.contentsOfDirectory(atPath: root.path)
      return try files.filter { $0.hasPrefix("familiar-") && $0.hasSuffix(".enc") }
        .flatMap { try voices(String($0.dropFirst("familiar-".count).dropLast(4))) }
        .sorted { (AudioPolicy.date($0.start) ?? .distantPast) > (AudioPolicy.date($1.start) ?? .distantPast) }
    }
  }

  package func hasOriginal(_ voice: SavedVoice, days: Int, purge: Date?) -> Bool {
    guard let folder = try? recoveryDirectory(day: String(voice.start.prefix(10)), id: voice.reference),
          let meta = try? readMetadata(at: folder, readOnly: true), meta.saved_transcript_id == voice.root,
          meta.status == .done, meta.removing_original_audio != true, let end = AudioPolicy.date(meta.t_end),
          purge.map({ end >= $0 }) ?? true, !AudioPolicy.shouldDelete(meta, now: .now, retentionDays: days),
          (try? audioGeneration(meta)) == 0 else { return false }
    return !meta.segments.isEmpty && meta.segments.allSatisfy { containsSegment($0, in: meta) }
  }

  package func rememberVoice(_ excerpt: VoiceExcerpt, name: String, embedding: [Float]) throws {
    guard let vector = FamiliarVoice.unit(embedding), !name.isEmpty, ConversationParticipantAlias.normalized(name) == name
    else { throw AudioError.invalidMetadata }
    let ref = excerpt.meta.id
    let source = try disk(for: excerpt.meta)
    try source.locked {
      // A deletion or cut may have won the race while the model ran.
      try requireLegacy(source.directory)
      let current = try readMetadata(at: source.directory, readOnly: true)
      guard current.status == .done, current.removing_original_audio != true, current.saved_transcript_id == excerpt.root,
            current.segments == excerpt.meta.segments else { throw SegmentCutError.conflict }
      try voiceDisk.locked(exclusive: true) {
        var values = try voices(ref)
        if let old = values.first(where: { $0.participant == excerpt.participant }) {
          guard old.name == name, old.root == excerpt.root else { throw SegmentCutError.conflict }
          return
        }
        values.append(SavedVoice(id: UUID(), reference: ref, root: excerpt.root, device: excerpt.device,
                                 participant: excerpt.participant, start: excerpt.start, name: name,
                                 anchor: excerpt.anchor, seconds: excerpt.seconds, vector: vector))
        try writeVoices(values, reference: ref)
      }
    }
  }

  /// A nil replacement means the user confirmed forgetting this specific sample.
  /// The old label is part of the confirmation, even if the audio has expired.
  package func editVoice(_ id: UUID, devices: Set<String>, expected: String, replacement: String?) throws {
    if let replacement {
      guard !replacement.isEmpty, ConversationParticipantAlias.normalized(replacement) == replacement
      else { throw AudioError.invalidMetadata }
    }
    guard let saved = try savedVoices().first(where: { $0.id == id && devices.contains($0.device) }) else {
      if replacement != nil { throw SegmentCutError.conflict }
      return
    }
    try voiceDisk.locked(exclusive: true) {
      var values = try voices(saved.reference)
      guard let i = values.firstIndex(where: { $0.id == id && devices.contains($0.device) }) else {
        if replacement != nil { throw SegmentCutError.conflict }
        return
      }
      guard values[i].name == expected else { throw SegmentCutError.conflict }
      if let replacement { values[i].name = replacement } else { values.remove(at: i) }
      try writeVoices(values, reference: saved.reference)
    }
  }
  func forgetVoices(recording: String) throws {
    try voiceDisk.locked(exclusive: true) { try writeVoices([], reference: recording) }
  }
}
