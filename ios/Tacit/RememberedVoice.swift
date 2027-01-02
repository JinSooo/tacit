import Foundation

/// The selection, not a second copy of the recording. Each line is its own
/// sync record. Removing any contributing line invalidates the example.
struct VoiceExample: Codable, Equatable {
  struct Part: Codable, Equatable {
    let line: UUID
    let frames: Int
  }
  let talk: UUID
  let anchor: UUID
  let participant: String
  let start: Date
  let parts: [Part]
  var seconds: Int { parts.reduce(0) { $0 + $1.frames } / PCM.rate }
}

struct RememberedVoice: Codable {
  let id: UUID
  var name: String
  let source: VoiceExample
  let vector: [Float]

  struct Row: Identifiable {
    let id: UUID
    let name: String
    let source: VoiceExample
    let playable: Bool
  }
}

struct VoiceReview {
  let source: VoiceExample
  let saved: Bool
  let match: RememberedVoice.Row?
  let canBrowse: Bool
}

extension Conversation {
  func voiceExample(for anchor: UUID, days: Int, now: Date) -> VoiceExample? {
    guard isPrivate != true, let index = lines.firstIndex(where: { $0.id == anchor }),
          let participant = originalSpeaker(for: lines[index]).participant else { return nil }
    let frames = lines.map { line -> Int in
      guard originalSpeaker(for: line).participant == participant, !line.me, !line.matched,
            !line.requiresConfirmation, !line.failed, line.speakerCorrection == nil,
            line.importedID == nil, line.watchSpeechFrames == nil, line.canPlay, canEditTranscript(line),
            !PhonePolicy.expired(age: now.timeIntervalSince(line.start), days: days),
            line.duration.isFinite, line.duration > 0, line.duration <= 60 else { return 0 }
      return Int((line.duration * Double(PCM.rate)).rounded())
    }
    let selected = FamiliarVoice.selection(anchor: index, frames: frames)
    guard !selected.isEmpty else { return nil }
    return VoiceExample(talk: id, anchor: anchor, participant: participant, start: lines[index].start,
                        parts: selected.map { .init(line: lines[$0.index].id, frames: $0.count) })
  }

  func allows(_ example: VoiceExample, days: Int, now: Date) -> Bool {
    guard isPrivate != true, example.talk == id, !example.parts.isEmpty else { return false }
    let linesByID = Dictionary(lines.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    var total = 0
    for part in example.parts {
      guard part.frames > 0, part.frames <= FamiliarVoice.maximum - total,
            let line = linesByID[part.line], line.canPlay, !line.requiresConfirmation, !line.me,
            !line.matched, !line.failed, line.importedID == nil, line.watchSpeechFrames == nil, line.speakerCorrection == nil,
            canEditTranscript(line), originalSpeaker(for: line).participant == example.participant,
            !PhonePolicy.expired(age: now.timeIntervalSince(line.start), days: days) else { return false }
      total += part.frames
    }
    return total >= FamiliarVoice.minimum
  }
}

extension Library {
  func voiceAudio(_ source: VoiceExample, savedID: UUID? = nil) throws -> PCM {
    let now = Date()
    guard let talk = talks.first(where: { $0.id == source.talk }),
          talk.allows(source, days: days, now: now) else { throw LocalError.changed }
    try SegmentLedger.requireUnlocked(Set(talk.lines.map(\.id)), vault: vault)
    if let savedID {
      guard talk.remembered?.contains(where: { $0.id == savedID && $0.source == source }) == true else { throw LocalError.changed }
    } else {
      guard talk.voiceExample(for: source.anchor, days: days, now: now) == source else { throw LocalError.changed }
    }
    var data = Data()
    for part in source.parts {
      let clip = try audio(part.line)
      guard let line = talk.lines.first(where: { $0.id == part.line }),
            line.duration.isFinite, line.duration > 0, line.duration <= 60 else { throw LocalError.changed }
      // Phone playback includes onset padding before the detected phrase.
      let spoken = Int((line.duration * Double(PCM.rate)).rounded())
      guard clip.count >= spoken, spoken >= part.frames else { throw LocalError.missing }
      data.append(clip.bytes.suffix(spoken * 2).prefix(part.frames * 2))
    }
    return PCM(bytes: data)
  }

  private func row(_ voice: RememberedVoice, in talk: Conversation) -> RememberedVoice.Row {
    .init(id: voice.id, name: voice.name, source: voice.source,
          playable: talk.allows(voice.source, days: days, now: .now))
  }

  func rememberedVoices(picking: Bool = false) throws -> [RememberedVoice.Row] {
    try unlockedTalks().filter { !picking || $0.isPrivate != true }.flatMap { talk in
      (talk.remembered ?? []).map { row($0, in: talk) }
    }.sorted { $0.source.start > $1.source.start }
  }

  func reviewVoice(talk id: UUID, line: SpokenLine) async throws -> VoiceReview? {
    guard talks.first(where: { $0.id == id })?.voiceExample(for: line.id, days: days, now: .now) != nil else { return nil }
    try await prepareVoiceComparison()
    try Task.checkCancellation()
    let visible = try unlockedTalks()
    guard let talk = visible.first(where: { $0.id == id }),
          let current = talk.lines.first(where: { $0.id == line.id }), TranscriptLineVersion(line: line).matches(current),
          let source = talk.voiceExample(for: line.id, days: days, now: .now) else { throw LocalError.changed }
    let saved = talk.remembered?.contains { $0.source.participant == source.participant } == true
    let clip = try voiceAudio(source)
    var match: RememberedVoice.Row?
    if !saved && talk.speakerName(talk.originalSpeaker(for: current)) == nil {
      let others = visible.filter { $0.id != id && $0.isPrivate != true }.flatMap { $0.remembered ?? [] }
      if !others.isEmpty,
         let best = try FamiliarVoice.closest(to: voiceVector(clip), among: others, name: \.name, embedding: \.vector),
         let origin = visible.first(where: { $0.id == best.source.talk }) {
        match = row(best, in: origin)
      }
    }
    let canBrowse = visible.contains { talk in
      talk.isPrivate != true && talk.remembered?.contains { $0.id != match?.id } == true
    }
    return VoiceReview(source: source, saved: saved, match: match, canBrowse: canBrowse)
  }

  func remember(_ source: VoiceExample, name: String, talk: inout Conversation, line: SpokenLine) throws {
    guard !name.isEmpty, TranscriptEdit.validName(name) == name, source.anchor == line.id, source.talk == talk.id,
          talk.remembered?.contains(where: { $0.source.participant == source.participant }) != true else { throw LocalError.changed }
    let vector = try voiceVector(voiceAudio(source))
    let value = RememberedVoice(id: UUID(), name: name, source: source, vector: vector)
    talk.remembered = (talk.remembered ?? []) + [value]
  }

  /// A nil replacement is a confirmed forget. Validate the displayed version
  /// inside the actor before modifying the encrypted conversation.
  func editRememberedVoice(_ row: RememberedVoice.Row, replacement: String?) throws {
    guard let i = talks.firstIndex(where: { $0.id == row.source.talk }),
          let j = talks[i].remembered?.firstIndex(where: { $0.id == row.id }) else {
      if replacement != nil { throw LocalError.changed }
      return
    }
    var talk = talks[i]
    try SegmentLedger.requireUnlocked(Set(talk.lines.map(\.id)), vault: vault)
    guard talk.remembered?[j].name == row.name, talk.remembered?[j].source == row.source else { throw LocalError.changed }
    if let replacement {
      guard !replacement.isEmpty, TranscriptEdit.validName(replacement) == replacement else { throw TranscriptEditError.invalidName }
      talk.remembered?[j].name = replacement
    } else {
      talk.remembered?.remove(at: j)
    }
    if talk.remembered?.isEmpty == true { talk.remembered = nil }
    try vault.put(talk, talk.key)
    talks[i] = talk
  }
}
