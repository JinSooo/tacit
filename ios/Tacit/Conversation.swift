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

// Local metadata in the sealed conversation only. The extra time is never
// part of a sync record, a recoverable archive, or a voice permission.
struct AudioHold: Codable, Equatable {
  static let duration: TimeInterval = 7 * 86_400
  let until: Date
  var localOnly = false
}

struct SpokenLine: Identifiable, Codable {
  // An unverified, phone-only clip is not a speaker. Explicit requests
  // may transcribe it locally, never count it toward identification.
  static let quietReply = "phone.quiet"

  // Archives deliberately omit speaker clusters. As with a watch session,
  // keep the restriction in an identifier every restore preserves. Reserve
  // a UUIDv8 namespace for newly captured clips only, with 102 random bits.
  // This mark can only restrict processing. It never grants permission.
  static func quietReplyID() -> UUID {
    var bytes = UUID().uuid
    bytes.6 = 0x81
    bytes.7 = 0x51
    bytes.9 = 0x52
    return UUID(uuid: bytes)
  }

  var isQuietReply: Bool {
    if cluster == Self.quietReply { return true }
    guard cluster.isEmpty else { return false }
    let bytes = id.uuid
    guard bytes.6 == 0x81 && bytes.7 == 0x51 && bytes.9 == 0x52 && bytes.8 & 0xc0 == 0x80 else { return false }
    // A text-only iPhone export preserves both IDs. An unrelated device
    // with a locally synthesized UUID must not inherit this display label.
    return hasPhoneIdentity
  }
  private var hasPhoneIdentity: Bool { importedID == nil || importedID == Self.wireID(at: start, key: id.uuidString) }
  var requiresConfirmation: Bool { isQuietReply || cluster == WatchRecording.preserved || heldLocally }
  static let textByteLimit = 256_000

  // A punctuation-only reply is unrecognized audio. Publishing it would
  // make the whole preserved block an indivisible sentence for deletion.
  static func recognizedText(_ raw: String) -> String {
    let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return containsWord(value) ? value : ""
  }

  private static func containsWord(_ text: String) -> Bool {
    text.contains { $0.isLetter || $0.isNumber }
  }

  let id: UUID
  let start: Date
  let duration: Double
  let cluster: String
  // Display labels may include short voices that were consolidated for reading.
  // Only an independent match permits a private preview or counts toward admission.
  var me = false
  var matched = false
  var number: Int?
  var hasAudio = true {
    didSet { if !hasAudio { audioHold = nil } }
  }
  var audioHold: AudioHold?
  var heldLocally: Bool { audioHold?.localOnly == true }
  var manual = false
  // A cut can revoke automatic transcription without revoking publication
  // of existing text. This flag never authorizes recognition or an upload.
  var previouslyPublished: Bool?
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
  // A watch clip includes its playback padding. Only speech detected inside
  // that physical interval can count toward automatic transcription.
  var watchSpeechFrames: Int?
  var speechSeconds: Double {
    guard let watchSpeechFrames else { return duration }
    return min(duration, Double(max(0, watchSpeechFrames)) / Double(PCM.rate))
  }
  var end: Date { start.addingTimeInterval(duration) }
  var audioKey: String { "audio/\(id)" }
  var canPlay: Bool {
    hasAudio && playbackBlocked != true && originalText?.contains("[已脱敏:") != true &&
      textCorrection?.contains("[已脱敏:") != true
  }

  func audioDeadline(days: Int) -> Date {
    guard days > 0 else { return .distantFuture }
    let normal = start.addingTimeInterval(Double(days) * 86_400)
    guard let audioHold, canPlay else { return normal }
    return max(normal, audioHold.until)
  }

  func needsAudioSweep(at now: Date, days: Int) -> Bool {
    hasAudio && PhonePolicy.expired(age: now.timeIntervalSince(start), days: days) &&
      (!heldLocally || now > audioDeadline(days: days))
  }

  // Once the original deadline passes, the surviving audio can be played
  // or explicitly transcribed locally. It cannot establish identity again.
  mutating func retireVoice(admitted: Bool) {
    audioHold?.localOnly = true
    matched = false
    if !hasPublishedText(admitted: admitted) {
      me = false
      clearPreview()
    }
  }

  private var ordinaryPhoneResult: Bool {
    !failed && !requiresConfirmation && cluster != WatchRecording.pending && watchSpeechFrames == nil && hasPhoneIdentity
  }

  fileprivate func needsLegacyPublication(admitted: Bool) -> Bool {
    guard (admitted || manual), previouslyPublished != true, let originalText, !originalText.isEmpty else { return false }
    return !Self.containsWord(originalText) && ordinaryPhoneResult
  }

  var hasUsableText: Bool {
    guard let text = effectiveText, !text.isEmpty else { return false }
    return textCorrection != nil || Self.containsWord(text) || (previouslyPublished == true && ordinaryPhoneResult)
  }

  func hasPublishedText(admitted: Bool) -> Bool {
    (admitted || manual || previouslyPublished == true) && hasUsableText
  }

  mutating func clearPreview() {
    guard !manual, previouslyPublished != true else { return }
    if originalText?.contains("[已脱敏:") == true { playbackBlocked = true }
    originalText = nil
  }

  private enum CodingKeys: String, CodingKey {
    case id, start, duration, cluster, me, matched, number, hasAudio, audioHold, manual
    case originalText = "text", previouslyPublished
    case textCorrection, speakerCorrection, speakerGroup, playbackBlocked, failed, speechReading, importedID, watchSpeechFrames
  }
}

struct Conversation: Identifiable, Codable {
  let id: UUID
  let session: UUID
  var lines: [SpokenLine] = [] {
    didSet {
      // Expiry and synced removals can drop either edge independently.
      // Never move a resumption or interruption onto a neighbouring phrase.
      if let watchHead, watchHead != lines.first?.id { resumedFromWatch = nil }
      if let watchTail, watchTail.line != lines.last?.id { watchInterruption = nil }
      if let remembered, !remembered.isEmpty {
        let retained = Set(lines.map(\.id))
        let remaining = remembered.filter { $0.source.parts.allSatisfy { retained.contains($0.line) } }
        if remaining.count != remembered.count { self.remembered = remaining.isEmpty ? nil : remaining }
      }
    }
  }
  var speakers: [LocalSpeaker] = []
  var rejected = Set<String>()
  var admitted = false
  var isPrivate: Bool? {
    didSet {
      if (oldValue == true) != (isPrivate == true) { linkedMedia = nil }
    }
  }
  // Local references only. Archives and sync use their own allowlisted fields.
  var linkedMedia: Set<UUID>?
  var excludedFromSummary: Bool?
  var pinned: Bool?
  var speakerNames: [String: String]?
  // Explicit examples belong to this sealed local row, never to the
  // disposable diarization clusters or the sync / backup representation.
  var remembered: [RememberedVoice]?
  var localAliasRevisions: [String: String]?
  var activityDescription: String?
  var resumedFromWatch: UUID? {
    didSet { watchHead = resumedFromWatch == nil ? nil : lines.first?.id }
  }
  var watchInterruption: UUID? {
    didSet { watchTail = nil }
  }
  private(set) var watchHead: UUID?
  private(set) var watchTail: WatchRecording.Tail?

  // Legacy links alone cannot prove that an earlier purge left the edge
  // intact. They still identify the handoff when erasing the conversation.
  var linkedWatchMemo: UUID? {
    guard let watchHead, watchHead == lines.first?.id else { return nil }
    return resumedFromWatch
  }

  var linkedWatchInterruption: (event: UUID, end: Date)? {
    guard let watchInterruption, let watchTail, watchTail.line == lines.last?.id else { return nil }
    return (watchInterruption, watchTail.end)
  }

  mutating func bindWatchInterruption(_ event: UUID, at end: Date) {
    guard let line = lines.last else { return }
    watchInterruption = event
    watchTail = WatchRecording.Tail(line: line.id, end: end)
  }

  var key: String { "talk/\(id)" }
  var start: Date { lines[0].start }
  var end: Date { lines[lines.count - 1].end }

  var transcript: [SpokenLine] {
    lines.filter { $0.hasPublishedText(admitted: admitted) }
  }

  // Build 10 published even a punctuation-only phone result. Recover that
  // identity at the two read boundaries, including when an edit hides the
  // original. A preview, quiet clip or raw watch block was never such a row.
  mutating func preserveLegacyPhoneText() {
    guard watchRecording == nil, !lines.isEmpty else { return }
    // Write back once. The lines observer validates remembered voices against
    // the entire conversation, even for a subscript mutation that did nothing.
    func recover(_ lines: inout [SpokenLine], admitted: Bool) {
      for i in lines.indices where lines[i].needsLegacyPublication(admitted: admitted) {
        lines[i].previouslyPublished = true
      }
    }
    recover(&lines, admitted: admitted)
  }

  mutating func removeExpiredClips(unpublished: inout Set<UUID>) {
    let published = admitted
    lines.removeAll { line in
      guard !line.hasAudio, !line.hasPublishedText(admitted: published) else { return false }
      // Imported clips have no cluster. Even an unrecognized watch block
      // may already have been observed by the restore ledger.
      if line.cluster.isEmpty { unpublished.insert(line.id) }
      return true
    }
  }

  var untranscribedClips: Set<UUID> {
    Set(lines.lazy.filter { $0.hasAudio && !$0.hasPublishedText(admitted: admitted) }.map(\.id))
  }

  // A batch containing only quiet replies has no speaker centroid. Join
  // its next microphone batch using the same rules as an ordinary take.
  // Restored rows have no live cluster and cannot reopen a conversation.
  var canAppendPhoneAudio: Bool {
    guard watchRecording == nil else { return false }
    if !speakers.isEmpty { return true }
    return !admitted && !lines.isEmpty && lines.allSatisfy {
      $0.cluster == SpokenLine.quietReply && $0.hasAudio && $0.previouslyPublished != true
    }
  }

  // A reply has a real position on the timeline, but no speaker evidence.
  // It must never extend admission, combine owner seconds across a break,
  // or extend an erasure into a later conversation in the same session.
  var phoneJoinEnd: Date {
    guard lines.last?.isQuietReply == true else { return end }
    // Until the first ordinary phrase, use one fixed anchor. Otherwise
    // each quiet batch can keep extending the scope of a pending delete.
    return lines.last(where: { !$0.isQuietReply })?.end ?? lines[0].end
  }

  func quietEdges(at index: Int) -> (before: TimeInterval?, followsSpeech: Bool) {
    guard lines[index].isQuietReply else { return (nil, false) }
    func speech(_ i: Int) -> SpokenLine? {
      guard lines.indices.contains(i), !lines[i].requiresConfirmation, lines[i].hasAudio else { return nil }
      return lines[i]
    }
    let gap = speech(index + 1)?.start.timeIntervalSince(lines[index].end)
    let follows = speech(index - 1).map { abs(lines[index].start.timeIntervalSince($0.end)) * Double(PCM.rate) <= 0.5 }
    return (gap, follows == true)
  }

  var preview: String? {
    guard !admitted else { return nil }
    return lines.filter { $0.matched && !$0.manual && $0.previouslyPublished != true && $0.hasAudio }
      .compactMap(\.text).filter { $0.count >= 5 }.max { $0.count < $1.count }
  }

  var excerpt: String? {
    let readable = transcript
    let mine = readable.filter { effectiveSpeaker(for: $0) == .me && ($0.effectiveText?.count ?? 0) >= 5 }
    return (mine.isEmpty ? readable : mine).compactMap(\.effectiveText).max { $0.count < $1.count }
  }

  var awaitingText: Bool {
    lines.contains { $0.hasAudio && !$0.failed && $0.text == nil && ($0.manual || $0.permitsRecognition(admitted: admitted)) }
  }

  var hasUnpublishedAudio: Bool {
    lines.contains { line in
      guard line.hasAudio else { return false }
      if line.failed || (line.text != nil && !line.hasUsableText) { return true }
      guard !line.manual, line.previouslyPublished != true else { return false }
      return !admitted || line.needsWatchAnalysis || (line.requiresConfirmation && line.effectiveText?.isEmpty != false)
    }
  }

  mutating func identify(using owner: [Float]?, threshold: Double = 0.49) {
    // Without the original centroids we cannot improve the stored labels.
    guard !speakers.isEmpty else { return }
    // Each voice interval is measured in whole samples. Restore that clock
    // before both the six-second match and the display grouping.
    for i in speakers.indices {
      speakers[i].seconds = (speakers[i].seconds * Double(PCM.rate)).rounded() / Double(PCM.rate)
    }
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
    // A previous erasure may have discarded centroids. Preserve the labels
    // and independent matches of those retained lines, including their numbers.
    let active = Set(speakers.map(\.local))
    var next = (lines.lazy.filter { !active.contains($0.cluster) }.compactMap(\.number).max() ?? 0) + 1
    var numbers: [String: Int] = [:]
    let long = Set(speakers.filter { $0.seconds >= 6 }.map { combined[$0.local] ?? $0.local })
    for i in lines.indices {
      let voice = lines[i].cluster
      guard active.contains(voice), !lines[i].heldLocally else { continue }
      let group = combined[voice] ?? voice
      let own = displayMine.contains(group) && !rejected.contains(voice)
      let matched = confirmed.contains(voice)
      lines[i].matched = matched
      lines[i].me = own
      lines[i].speakerGroup = group
      if !own && long.contains(group) && numbers[group] == nil {
        numbers[group] = next
        next += 1
      }
      lines[i].number = own ? nil : numbers[group]
      if !matched && !admitted { lines[i].clearPreview() }
    }
    // New samples can shift an active cluster away from the owner. Retire
    // permission for future audio without splitting the live conversation.
    if owner != nil && hasOwnerSpeech {
      admitted = true
    } else {
      endAutomaticTranscription()
    }
  }

  mutating func endAutomaticTranscription() {
    guard admitted else { return }
    for i in lines.indices where !lines[i].manual && lines[i].hasUsableText {
      lines[i].previouslyPublished = true
    }
    admitted = false
  }

  private var hasOwnerSpeech: Bool {
    // Sum integer sample counts, not rounded seconds. Playback padding and
    // previously removed audio must not push a short recording over the line.
    let rate = Double(PCM.rate)
    var frames = 0.0
    for line in lines where line.hasAudio && line.matched && !line.cluster.isEmpty &&
      !line.requiresConfirmation && !line.needsWatchAnalysis {
      frames += (line.speechSeconds * rate).rounded()
    }
    return PhonePolicy.admit(frames / rate)
  }

  // Build 10 could erase every owner row without revoking admission.
  // A restored transcript has no live clusters and uses admitted only for
  // publication and merging later restores, never as a voice match.
  var hasStaleAdmission: Bool {
    admitted && lines.contains { !$0.cluster.isEmpty } && !hasOwnerSpeech
  }

  /// Call after physically removing speech, before another worker can start.
  /// Neither a display label nor a corrected speaker counts as a voice match.
  mutating func recheckAfterCut() {
    discardDerivedVoices()
    if hasStaleAdmission { endAutomaticTranscription() }
  }

  mutating func discardDerivedVoices() {
    speakers.removeAll()
    rejected.removeAll()
    if let speakerNames {
      var retained = Set<String>()
      for line in lines {
        if let original = originalSpeaker(for: line).participant { retained.insert(original) }
        if let corrected = line.speakerCorrection?.participant { retained.insert(corrected) }
      }
      let active = speakerNames.filter { retained.contains($0.key) }
      self.speakerNames = active.isEmpty ? nil : active
      localAliasRevisions = localAliasRevisions?.filter { retained.contains($0.key) }
    }
  }

  func renderable() -> Conversation {
    var copy = self
    copy.remembered = nil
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
  enum Reason: String, Codable { case interrupted, lost, silent, storage, route, watch, handoff }
}

struct RecordingExpiry: Hashable, Identifiable {
  let conversation: UUID?
  var id: UUID? { conversation }
  let watch: Bool
  let captured: Date
  let warnAt: Date
  let deadline: Date

  init(captured: Date, days: Int, conversation: UUID? = nil, watch: Bool = false, until: Date? = nil) {
    self.captured = captured
    self.conversation = conversation
    self.watch = watch
    // The shared phone rule expires strictly after the retention interval.
    deadline = (until ?? captured.addingTimeInterval(TimeInterval(days) * 86_400)).addingTimeInterval(0.001)
    warnAt = deadline.addingTimeInterval(days == 1 ? -6 * 3600 : -86_400)
  }

  func isDue(at now: Date) -> Bool { warnAt <= now && now < deadline }
  func nextChange(at now: Date) -> Date { now < warnAt ? warnAt : deadline }
}

struct RecordingHold: Equatable {
  let conversation: UUID
  let clips: Set<UUID>
  let originalEnd: Date
  let until: Date
  let applied: Bool
  var retired = false

  func canChange(at now: Date) -> Bool { !retired && now <= originalEnd }
}

extension Conversation {
  // Opening a recording can show its own deadline. The home screen skips
  // ambient phone audio, but a watch memo was deliberately recorded even
  // when no one was identified and it is still waiting for segmentation.
  func recordingExpiry(at now: Date, days: Int, forTimeline: Bool) -> RecordingExpiry? {
    guard days > 0 else { return nil }
    var first: SpokenLine?
    var until = Date.distantFuture
    var important = admitted || pinned == true || activityDescription != nil
    for line in lines where line.hasAudio && !line.hasPublishedText(admitted: admitted) && line.canPlay {
      let end = line.audioDeadline(days: days)
      guard now <= end else { continue }
      if end < until { first = line; until = end }
      if line.manual || line.failed || line.matched || line.audioHold != nil { important = true }
    }
    guard let first else { return nil }
    let watch = watchRecording != nil
    guard !forTimeline || important || watch else { return nil }
    return RecordingExpiry(captured: first.start, days: days, conversation: id, watch: watch, until: until)
  }

  // Freeze the exact clips on screen. Analysis may replace a raw watch
  // block, and other audio can arrive while the user is reading.
  func recordingHold(at now: Date, days: Int) -> RecordingHold? {
    guard days > 0 else { return nil }
    let active = lines.filter { line in
      guard let hold = line.audioHold, hold.until >= now, line.canPlay else { return false }
      return hold.until > line.start.addingTimeInterval(Double(days) * 86_400)
    }
    if let until = active.first?.audioHold?.until, let start = active.map(\.start).min() {
      // A change of settings, a split or a cut must not reopen the old
      // undo window or remove the local-only restriction.
      let end = min(until.addingTimeInterval(-AudioHold.duration), start.addingTimeInterval(Double(days) * 86_400))
      return RecordingHold(conversation: id, clips: Set(active.map(\.id)),
                           originalEnd: end, until: until, applied: true, retired: active.contains(where: \.heldLocally))
    }
    guard let item = recordingExpiry(at: now, days: days, forTimeline: false), item.isDue(at: now) else { return nil }
    let end = item.captured.addingTimeInterval(Double(days) * 86_400)
    let until = end.addingTimeInterval(AudioHold.duration)
    let pending = lines.filter {
      $0.canPlay && $0.audioHold == nil && !$0.hasPublishedText(admitted: admitted) &&
        !PhonePolicy.expired(age: now.timeIntervalSince($0.start), days: days) && $0.audioDeadline(days: days) < until
    }
    guard !pending.isEmpty else { return nil }
    return RecordingHold(conversation: id, clips: Set(pending.map(\.id)), originalEnd: end, until: until, applied: false)
  }
}

struct RecordingReminders {
  var due: [RecordingExpiry] = []
  var upcoming: RecordingExpiry?

  // A second recording can enter the warning window while another is
  // still due. Wake for either boundary even if the phone remains offline.
  var nextChange: Date? {
    [due.first?.deadline, upcoming?.warnAt].compactMap { $0 }.min()
  }
}

struct Daybook {
  var computerDays: [Date] = []
  var localRecordIDs = Set<String>()
  var media: [MediaItem] = []
  var weChatDays: [Date] = []
  var weChatRevision = 0
  var revision = 0
  var talks: [Conversation] = []
  var gaps: [CaptureGap] = []
  var watchGaps: [CaptureGap] = []
  var candidate: VoiceCandidate?
  var confirmed = false
  var days = 7
  var queuedStarts: ArraySlice<Date> = []
  var delayedSpeech: Set<UUID> = []

  func recordingExpiry(at now: Date) -> RecordingExpiry? {
    let reminders = recordingReminders(at: now)
    return reminders.due.first ?? reminders.upcoming
  }

  func recordingReminders(at now: Date) -> RecordingReminders {
    var reminders = RecordingReminders()
    guard days > 0 else { return reminders }
    func consider(_ item: RecordingExpiry) {
      if item.isDue(at: now) {
        reminders.due.append(item)
      } else if item.warnAt < (reminders.upcoming?.warnAt ?? .distantFuture) {
        reminders.upcoming = item
      }
    }
    // Raw blocks have no conversation yet. One entry for the whole queue
    // leads to retention settings, without exposing any unprocessed audio.
    if let start = queuedStarts.first(where: { !PhonePolicy.expired(age: now.timeIntervalSince($0), days: days) }) {
      consider(RecordingExpiry(captured: start, days: days))
    }
    for talk in talks {
      if let item = talk.recordingExpiry(at: now, days: days, forTimeline: true) { consider(item) }
    }
    reminders.due.sort { $0.deadline < $1.deadline }
    return reminders
  }

  func canRequestTranscription(_ talk: Conversation) -> Bool {
    let remaining = talk.untranscribedClips
    return !remaining.isEmpty && (!talk.awaitingText || !delayedSpeech.isDisjoint(with: remaining))
  }
}

struct SearchHit: Identifiable {
  let id: UUID
  let line: SpokenLine
  let count: Int
}
