import CryptoKit
import Foundation

struct CloudSpeechStatus: Equatable, Sendable {
  let version: UUID?
  let enabled: Bool
  let service: CloudSpeechService
  let hasKey: Bool
}

struct CloudSpeechSettings: Codable, Sendable, CustomStringConvertible {
  private static let key = "speech/service"
  var version: UUID?
  var enabled = false
  var service = CloudSpeechService()
  var secret: String?

  static func load(_ vault: Vault) throws -> Self {
    try vault.load(Self.self, key) ?? Self()
  }

  func save(_ vault: Vault) throws {
    try vault.put(self, Self.key)
  }

  var status: CloudSpeechStatus {
    CloudSpeechStatus(version: version, enabled: enabled, service: service, hasKey: secret != nil)
  }

  var target: CloudSpeechTarget? {
    guard enabled, let secret else { return nil }
    return CloudSpeechTarget(service: service, key: secret)
  }

  var description: String { "CloudSpeechSettings" }
}

struct CloudSpeechReading: Codable, Equatable, Sendable {
  let version: UUID
  let original: String
  let text: String

  func display(for line: SpokenLine) -> String? {
    guard line.textCorrection == nil, line.speakerCorrection == nil,
          TranscriptLineVersion.exact(original, line.originalText) else { return nil }
    return text
  }
}

struct CloudSpeechSource: Sendable {
  let talk: UUID
  let session: UUID
  let line: SpokenLine
  let admitted: Bool
  let isPrivate: Bool
  let excluded: Bool
  let fromWatch: Bool

  init(talk: Conversation, line: SpokenLine) {
    self.talk = talk.id
    session = talk.session
    self.line = line
    admitted = talk.admitted
    isPrivate = talk.isPrivate == true
    excluded = talk.excludedFromSummary == true
    fromWatch = talk.watchRecording != nil
  }

  func matches(_ talk: Conversation, _ current: SpokenLine) -> Bool {
    self.talk == talk.id && session == talk.session && admitted == talk.admitted && fromWatch == (talk.watchRecording != nil) &&
      isPrivate == (talk.isPrivate == true) && excluded == (talk.excludedFromSummary == true) &&
      line.start == current.start && line.duration == current.duration && line.cluster == current.cluster &&
      line.hasAudio == current.hasAudio && line.manual == current.manual && line.failed == current.failed &&
      line.heldLocally == current.heldLocally &&
      line.matched == current.matched && line.playbackBlocked == current.playbackBlocked &&
      line.speechReading == current.speechReading && TranscriptLineVersion(line: line).matches(current)
  }

  var permitsUpload: Bool {
    admitted && !fromWatch && !line.isQuietReply && !line.heldLocally && !isPrivate && !excluded && line.canPlay
  }
}

struct CloudSpeechRework: Sendable {
  let id: UUID
  let lines: [CloudSpeechSource]
  let cloudVersion: UUID?
  let provider: CloudSpeechProvider?

  var cloudLines: [CloudSpeechSource] { lines.filter(\.permitsUpload) }
}

extension Conversation {
  var canShowSpeechReading: Bool { isPrivate != true && excludedFromSummary != true }

  func mayRedoSpeech(_ line: SpokenLine) -> Bool {
    canShowSpeechReading && canEditTranscript(line) && line.canPlay &&
      line.textCorrection == nil && line.speakerCorrection == nil
  }

  func speechReadingText(for line: SpokenLine) -> String? {
    guard canShowSpeechReading, canEditTranscript(line) else { return nil }
    return line.speechReading?.display(for: line)
  }

  func readingText(for line: SpokenLine) -> String {
    speechReadingText(for: line) ?? line.readableTranscriptText
  }
}

extension Library {
  func cloudSpeechStatus() throws -> CloudSpeechStatus {
    try CloudSpeechSettings.load(vault).status
  }

  func useLocalSpeech(version: UUID?, removeKey: Bool = false) throws -> CloudSpeechStatus {
    var settings = try CloudSpeechSettings.load(vault)
    guard settings.version == version else { throw LocalError.changed }
    settings.version = UUID()
    settings.enabled = false
    if removeKey { settings.secret = nil }
    try settings.save(vault)
    cancelAutomaticCloudSpeech()
    return settings.status
  }

  func testCloudSpeech(_ service: CloudSpeechService, newKey: String, version: UUID?,
                       activate: Bool, client: CloudSpeechClient = .live, copiedFrom: PhoneBinding? = nil) async throws -> CloudSpeechStatus {
    let before = try CloudSpeechSettings.load(vault)
    guard before.version == version else { throw LocalError.changed }
    let entered = newKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let prior = before.service.sameAddress(as: service) ? before.secret : nil
    guard let key = entered.isEmpty ? prior : entered,
          let target = CloudSpeechTarget(service: service, key: key) else { throw CloudSpeechFailure.configuration }
    try await client.test(target)
    try Task.checkCancellation()
    guard try CloudSpeechSettings.load(vault).version == version else { throw LocalError.changed }
    guard activate else { return before.status }
    let after = CloudSpeechSettings(version: UUID(), enabled: true, service: service, secret: key)
    try vault.transaction {
      try copiedFrom?.requireView(vault)
      try after.save(vault)
    }
    cancelAutomaticCloudSpeech()
    return after.status
  }

  func cloudSpeechLine(_ source: CloudSpeechSource, now: Date = Date()) -> (talk: Int, line: Int)? {
    guard (try? SegmentLedger.lockedLines(vault))?.contains(source.line.id) == false,
          let i = talks.firstIndex(where: { $0.id == source.talk }),
          let j = talks[i].lines.firstIndex(where: { $0.id == source.line.id }),
          source.matches(talks[i], talks[i].lines[j]), source.line.hasAudio,
          !source.admitted || !expiredEvidence(in: talks[i], at: now),
          now <= source.line.audioDeadline(days: days),
          source.line.heldLocally || !PhonePolicy.expired(age: now.timeIntervalSince(source.line.start), days: days)
    else { return nil }
    return (i, j)
  }

  func confirmCloudSpeechSource(_ source: CloudSpeechSource, version: UUID?, voice: [Float],
                                audio: PCM) throws {
    guard source.permitsUpload, let owner, owner == voice, cloudSpeechLine(source) != nil,
          let stored = try vault.load(PCM.self, source.line.audioKey), audio.bytes == stored.bytes else {
      throw LocalError.changed
    }
    let settings = try CloudSpeechSettings.load(vault)
    guard settings.version == version, settings.target != nil else { throw LocalError.changed }
  }

  func prepareSpeechRework(_ talk: Conversation) throws -> CloudSpeechRework {
    let visible = talk.lines.filter(talk.mayRedoSpeech)
    let sources = visible.compactMap { line -> CloudSpeechSource? in
      let source = CloudSpeechSource(talk: talk, line: line)
      guard cloudSpeechLine(source) != nil else { return nil }
      return source
    }
    guard !sources.isEmpty else { throw LocalError.changed }
    let config = try? CloudSpeechSettings.load(vault)
    let provider = owner != nil && sources.contains(where: \.permitsUpload) ? config?.target?.provider : nil
    return CloudSpeechRework(id: talk.id, lines: sources, cloudVersion: config?.version, provider: provider)
  }

  @discardableResult
  func reworkSpeech(_ plan: CloudSpeechRework, cloud: Bool, client: CloudSpeechClient = .live) async throws -> Int {
    let target: CloudSpeechTarget?
    let voice = owner
    if cloud {
      let config = try CloudSpeechSettings.load(vault)
      guard let provider = plan.provider, voice != nil, config.version == plan.cloudVersion,
            let configured = config.target, configured.provider == provider else { throw LocalError.changed }
      target = configured
    } else {
      target = nil
    }

    let selected = cloud ? plan.cloudLines : plan.lines
    guard !selected.isEmpty else { throw LocalError.changed }
    var draft: [(CloudSpeechSource, SHA256.Digest, String)] = []
    for source in selected {
      try Task.checkCancellation()
      guard source.talk == plan.id, let position = cloudSpeechLine(source),
            let audio = try vault.load(PCM.self, source.line.audioKey) else { throw LocalError.changed }
      let text: String
      if let target, let voice {
        text = try await client.recognize(audio, using: target) {
          try await self.confirmCloudSpeechSource(source, version: plan.cloudVersion, voice: voice, audio: audio)
        }
        try confirmCloudSpeechSource(source, version: plan.cloudVersion, voice: voice, audio: audio)
      } else {
        let edges = talks[position.talk].quietEdges(at: position.line)
        text = try cloudSpeechLocalText(audio, for: source.line, edges: edges)
      }
      let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !value.isEmpty else { throw CloudSpeechFailure.noSpeech }
      let redacted = RecordRedaction.string(value)
      if redacted.count == 0, !redacted.text.contains("[已脱敏:") {
        draft.append((source, SHA256.hash(data: audio.bytes), redacted.text))
      }
      await Task.yield()
    }

    try Task.checkCancellation()
    if cloud {
      let config = try CloudSpeechSettings.load(vault)
      guard config.version == plan.cloudVersion, config.target != nil, owner == voice else { throw LocalError.changed }
    }
    guard let i = talks.firstIndex(where: { $0.id == plan.id }),
          talks[i].canShowSpeechReading else { throw LocalError.changed }
    var talk = talks[i]
    let version = UUID()
    var changed = 0
    for (source, digest, text) in draft {
      guard let current = cloudSpeechLine(source), current.talk == i,
            let audio = try vault.load(PCM.self, source.line.audioKey), SHA256.hash(data: audio.bytes) == digest else {
        throw LocalError.changed
      }
      let line = talk.lines[current.line]
      guard let original = line.originalText, talk.mayRedoSpeech(line) else { throw LocalError.changed }
      let prior = line.speechReading?.display(for: line)
      guard !TranscriptLineVersion.exact(text, prior ?? original) else { continue }
      talk.lines[current.line].speechReading = CloudSpeechReading(version: version, original: original, text: text)
      changed += 1
    }
    try Task.checkCancellation()
    if changed > 0 {
      try vault.put(talk, talk.key)
      talks[i] = talk
    }
    return changed
  }

  func undoSpeechRework(_ observed: Conversation) throws {
    try SegmentLedger.requireUnlocked(Set(observed.lines.map(\.id)), vault: vault)
    guard let i = talks.firstIndex(where: { $0.id == observed.id }),
          talks[i].canShowSpeechReading else { throw LocalError.changed }
    let visible = observed.lines.filter { observed.speechReadingText(for: $0) != nil }
    guard !visible.isEmpty else { throw LocalError.changed }
    var talk = talks[i]
    for line in visible {
      guard let j = talk.lines.firstIndex(where: { $0.id == line.id }),
            CloudSpeechSource(talk: observed, line: line).matches(talk, talk.lines[j]) else { throw LocalError.changed }
      talk.lines[j].speechReading = nil
    }
    try vault.put(talk, talk.key)
    talks[i] = talk
  }
}
