import Foundation

enum PhonePolicy {
  static func ask(_ talks: Int, _ seconds: Double) -> Bool {
    (talks >= 2 && seconds >= 15) || seconds >= 45
  }

  static func admit(_ seconds: Double) -> Bool { seconds >= 20 }

  static func joins(_ gap: TimeInterval, sameSession: Bool) -> Bool {
    // Dates can round adjacent sample boundaries in opposite directions.
    sameSession && gap > -0.5 / Double(PCM.rate) && gap <= 600
  }

  static func expired(age: TimeInterval, days: Int) -> Bool {
    days > 0 && age > Double(days) * 86_400
  }
}

struct SpokenLine: Identifiable, Codable {
  static let textByteLimit = 256_000
  let id: UUID
  let start: Date
  let duration: Double
  let cluster: String
  // Display labels may include short voices that were consolidated for reading.
  // Only an independent match permits a private preview or counts toward admission.
  var me = false
  var matched = false
  var number: Int?
  var hasAudio = true
  var manual = false
  private(set) var originalText: String?
  // The speech result and user edits are separate fields of the sealed talk row.
  var textCorrection: String?
  var speechReading: CloudSpeechReading?
  var speakerCorrection: TranscriptSpeaker?
  var speakerGroup: String?
  var text: String? {
    get { textCorrection ?? originalText }
    set { originalText = newValue }
  }
  var effectiveText: String? { text }
  // Older rows carry the redaction only in their text. Preserve the restriction
  // even when a voice change removes an unpublished preview.
  var playbackBlocked: Bool?
  var failed = false
  var importedID: String?
  var end: Date { start.addingTimeInterval(duration) }
  var audioKey: String { "audio/\(id)" }
  var canPlay: Bool {
    hasAudio && playbackBlocked != true && originalText?.contains("[已脱敏:") != true &&
      textCorrection?.contains("[已脱敏:") != true
  }

  mutating func clearPreview() {
    guard !manual else { return }
    if originalText?.contains("[已脱敏:") == true { playbackBlocked = true }
    originalText = nil
  }

  private enum CodingKeys: String, CodingKey {
    case id, start, duration, cluster, me, matched, number, hasAudio, manual
    case originalText = "text"
    case textCorrection, speakerCorrection, speakerGroup, playbackBlocked, failed, speechReading, importedID
  }
}

struct Conversation: Identifiable, Codable {
  let id: UUID
  let session: UUID
  var lines: [SpokenLine] = []
  var speakers: [LocalSpeaker] = []
  var rejected = Set<String>()
  var admitted = false
  var isPrivate: Bool?
  var excludedFromSummary: Bool?
  var pinned: Bool?
  var speakerNames: [String: String]?
  var localAliasRevisions: [String: String]?
  var activityDescription: String?
  var key: String { "talk/\(id)" }
  var start: Date { lines[0].start }
  var end: Date { lines[lines.count - 1].end }

  var transcript: [SpokenLine] {
    lines.filter { (admitted || $0.manual) && $0.effectiveText?.isEmpty == false }
  }

  var preview: String? {
    guard !admitted else { return nil }
    return lines.filter { $0.matched && !$0.manual && $0.hasAudio }
      .compactMap(\.text).filter { $0.count >= 5 }.max { $0.count < $1.count }
  }

  var excerpt: String? {
    let readable = transcript
    let mine = readable.filter { effectiveSpeaker(for: $0) == .me && ($0.effectiveText?.count ?? 0) >= 5 }
    return (mine.isEmpty ? readable : mine).compactMap(\.effectiveText).max { $0.count < $1.count }
  }

  var awaitingText: Bool {
    lines.contains { $0.hasAudio && !$0.failed && $0.text == nil && (admitted || $0.matched || $0.manual) }
  }

  var hasUnpublishedAudio: Bool {
    lines.contains { $0.hasAudio && ($0.failed || (!admitted && !$0.manual)) }
  }

  mutating func identify(using owner: [Float]?, threshold: Double = 0.49) {
    // Without the original centroids we cannot improve the stored labels.
    guard !speakers.isEmpty else { return }
    let combined = WorkerLogic.consolidate(speakers)
    var confirmed = Set<String>()
    if let owner {
      for speaker in speakers where speaker.seconds >= 6 && !rejected.contains(speaker.local) {
        if Double(WorkerLogic.cosine(owner, speaker.centroid)) >= threshold {
          confirmed.insert(speaker.local)
        }
      }
    }
    let displayMine = Set(confirmed.map { combined[$0] ?? $0 })
    var order: [String] = []
    let long = Set(speakers.filter { $0.seconds >= 6 }.map { combined[$0.local] ?? $0.local })
    var mine: TimeInterval = 0
    for i in lines.indices {
      let voice = lines[i].cluster
      let group = combined[voice] ?? voice
      let own = displayMine.contains(group) && !rejected.contains(voice)
      let matched = confirmed.contains(voice)
      lines[i].matched = matched
      lines[i].me = own
      lines[i].speakerGroup = group
      if !own && long.contains(group) && !order.contains(group) { order.append(group) }
      lines[i].number = own ? nil : order.firstIndex(of: group).map { $0 + 1 }
      if matched && lines[i].hasAudio { mine += lines[i].duration }
      if !matched && !admitted { lines[i].clearPreview() }
    }
    // Reversing a voice confirmation must not erase already published transcripts.
    if PhonePolicy.admit(mine) { admitted = true }
  }

  mutating func discardDerivedVoices() {
    speakers.removeAll()
    rejected.removeAll()
    if let speakerNames {
      let retained = Set(lines.flatMap { [originalSpeaker(for: $0).participant, $0.speakerCorrection?.participant] }.compactMap { $0 })
      let active = speakerNames.filter { retained.contains($0.key) }
      self.speakerNames = active.isEmpty ? nil : active
      localAliasRevisions = localAliasRevisions?.filter { retained.contains($0.key) }
    }
  }

  func renderable() -> Conversation {
    var copy = self
    copy.discardDerivedVoices()
    return copy
  }
}

struct VoiceCandidate: Identifiable, Equatable {
  let id: UUID
  let talk: UUID
  let cluster: String
}

struct CaptureGap: Codable, Identifiable, Equatable {
  let id: UUID
  let start: Date
  var end: Date?
  let reason: Reason
  enum Reason: String, Codable { case interrupted, lost, silent, storage, route }
}

struct RecordingExpiry: Equatable {
  let conversation: UUID?
  let captured: Date
  let warnAt: Date
  let deadline: Date

  func isDue(at now: Date) -> Bool { warnAt <= now && now < deadline }
}

struct Daybook {
  var computerDays: [Date] = []
  var localRecordIDs = Set<String>()
  var weChatDays: [Date] = []
  var revision = 0
  var talks: [Conversation] = []
  var gaps: [CaptureGap] = []
  var candidate: VoiceCandidate?
  var confirmed = false
  var days = 7
  var queuedStarts: ArraySlice<Date> = []
  var delayedSpeech: Set<UUID> = []

  // A reminder grants no permission to transcribe. Avoid surfacing every
  // ambient conversation where the owner's voice was never identified.
  func recordingExpiry(at now: Date) -> RecordingExpiry? {
    guard days > 0 else { return nil }
    let interval = TimeInterval(days) * 86_400
    let lead: TimeInterval = days == 1 ? 6 * 3600 : 86_400
    var first: RecordingExpiry?
    func consider(_ date: Date, id: UUID?) {
      // The shared phone rule expires strictly after the retention interval.
      let deadline = date.addingTimeInterval(interval + 0.001)
      guard deadline > now, date < (first?.captured ?? .distantFuture) else { return }
      first = RecordingExpiry(conversation: id, captured: date,
                              warnAt: deadline.addingTimeInterval(-lead), deadline: deadline)
    }
    for start in queuedStarts {
      consider(start, id: nil)
      if first != nil { break }
    }
    for talk in talks {
      var start: Date?
      var important = false
      for line in talk.lines where line.hasAudio {
        let published = (talk.admitted || line.manual) && line.effectiveText?.isEmpty == false
        guard !published, line.canPlay, line.start.addingTimeInterval(interval + 0.001) > now else { continue }
        start = min(start ?? line.start, line.start)
        if talk.admitted || line.manual || line.failed || line.matched { important = true }
      }
      if important, let start { consider(start, id: talk.id) }
    }
    return first
  }

  func canRequestTranscription(_ talk: Conversation) -> Bool {
    let pending = talk.awaitingText
    return talk.lines.contains { $0.hasAudio && (!pending || delayedSpeech.contains($0.id)) }
  }

  func search(_ query: String) -> [SearchHit] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !needle.isEmpty else { return [] }
    return talks.compactMap { talk in
      let matches = talk.transcript.filter { line in
        line.text?.range(of: needle, options: [.caseInsensitive, .literal]) != nil
      }
      guard let line = matches.first else { return nil }
      return SearchHit(id: talk.id, line: line, count: matches.count)
    }
  }
}

struct SearchHit: Identifiable {
  let id: UUID
  let line: SpokenLine
  let count: Int
}
