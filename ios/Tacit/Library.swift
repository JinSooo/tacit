import Foundation
import Synchronization

extension Array where Element == Conversation {
  // Keep only the IDs needed to suppress duplicate synced rows.
  func publishedRecordIDs() -> Set<String> {
    var ids = Set<String>()
    for talk in self {
      for line in talk.lines where line.hasPublishedText(admitted: talk.admitted) {
        ids.insert(line.recordID)
      }
    }
    return ids
  }
}

extension Conversation {
  // Erasure and retention can discard voice vectors while retaining earlier
  // lines. Reusing one of those labels would retroactively match old speech
  // to an unrelated new centroid and count it toward the owner's 20 seconds.
  mutating func assignSpeaker(_ vector: [Float], seconds: Double) -> String {
    let previous = speakers.count
    let name = WorkerLogic.assign(vector: vector, track: .mic, seconds: seconds, speakers: &speakers)
    guard speakers.count > previous, lines.contains(where: { $0.cluster == name || $0.speakerGroup == name })
    else { return name }
    let reserved = Set(lines.map(\.cluster)).union(lines.compactMap(\.speakerGroup)).union(speakers.map(\.local))
    var next = speakers.count + 1
    while reserved.contains("S\(next)") { next += 1 }
    let replacement = "S\(next)"
    speakers[previous].local = replacement
    return replacement
  }
}

private extension Take {
  var isReadable: Bool {
    audio.hasFrames && start.timeIntervalSince1970.isFinite && audio.count <= PCM.rate * 30
  }
}

// A late watch file or a newly segmented take can replace an earlier
// recording without changing the number of clips in the confirmation.
struct RetentionImpact {
  fileprivate var clips = Set<UUID>()
  fileprivate var unpublished = Set<UUID>()
  fileprivate var takes = Set<String>()
  var count: Int { clips.count + takes.count }
  var withoutText: Int { unpublished.count + takes.count }

  fileprivate func includes(_ other: RetentionImpact) -> Bool {
    other.clips.isSubset(of: clips) && other.unpublished.isSubset(of: unpublished) && other.takes.isSubset(of: takes)
  }
}

// One serialized owner of derived state. The recorder only appends independent
// encrypted takes and never waits for inference, search or a model to load.
actor Library {
  let vault: Vault
  let watchInbox: WatchInbox?
  var pendingSwitch: WatchContinuation.Pending?
  var receivingWatch = false
  // A raw memo can still be playing while the model becomes available.
  // Register a tap before the first actor hop, including a tap during VAD.
  // This only postpones segmentation. Expiry and erasure never wait on it.
  private nonisolated let listeningTo = Mutex<UUID?>(nil)
  nonisolated var playingMemo: UUID? { listeningTo.withLock { $0 } }
  nonisolated func holdMemo(_ id: UUID?) -> Bool {
    listeningTo.withLock { current in
      defer { current = id }
      return current != nil && current != id
    }
  }
  private var makeEngine: (() throws -> SpeechEngine)?
  private let installer: SpeechInstaller
  private var engine: SpeechEngine?
  private var revision = 0
  private var weChatRevision = 0
  var talks: [Conversation] {
    didSet { revision &+= 1 }
  }
  var media: [MediaItem] {
    didSet { touch() }
  }
  private(set) var owner: [Float]?
  private(set) var days: Int
  private(set) var backupPolicy = StorageAudioPolicy()
  private var threshold: Double
  private(set) var unreadableTakes = false
  // Keep only timestamps from the retention sweep. The timeline can advance
  // offline, even when no new capture or worker callback refreshes the book.
  private var queuedStarts: ArraySlice<Date> = [] {
    didSet { if oldValue != queuedStarts { touch() } }
  }
  private var preferRecognition = false
  private var automaticCloudSpeech: Task<String, Error>?
  private let speechRetryInterval: TimeInterval
  private var cloudSpeechRetry: [UUID: Date] = [:] {
    didSet { if oldValue.keys != cloudSpeechRetry.keys { touch() } }
  }
  var nextSpeechRetry: Date? { cloudSpeechRetry.values.min() }

  init(vault: Vault, watchInbox: WatchInbox? = nil, speechRetryInterval: TimeInterval = 60, installer: SpeechInstaller = .shared,
       makeEngine: (() throws -> SpeechEngine)? = nil) throws {
    self.vault = vault
    self.watchInbox = watchInbox
    try? watchInbox?.finishErasure(vault)
    self.installer = installer
    self.makeEngine = makeEngine
    self.speechRetryInterval = speechRetryInterval
    var stored = try vault.readOrdered(Conversation.self, keys: vault.keys("talk/"))
    for i in stored.indices { stored[i].preserveLegacyPhoneText() }
    talks = WatchImport.reopen(vault, talks: stored, inbox: watchInbox)
    media = try MediaOriginal.reopen(vault)
    owner = try vault.load([Float].self, "owner")
    threshold = try vault.load(Double.self, "threshold") ?? 0.49
    days = try vault.load(Int.self, "days") ?? 7
  }

  func touch() { revision &+= 1 }

  func messagesChanged() {
    weChatRevision &+= 1
    touch()
  }

  func discardQueuedReminders(before cutoff: Date) {
    queuedStarts = queuedStarts.drop(while: { $0 < cutoff })
  }

  // A centroid cannot be separated back into individual utterances. A stale
  // member disqualifies the whole cluster, not just its seconds of speech.
  func expiredEvidence(in talk: Conversation, at now: Date) -> Bool {
    talk.hasStaleAdmission || talk.lines.contains { $0.needsAudioSweep(at: now, days: days) }
  }

  // Only a sweep can remove stale previews AND their derived centroids. A
  // segment awaiting a deletion receipt is locked against that sweep. Do
  // not spin the worker on a successful no-op or mix it into a new voice.
  func retireExpiredEvidence(in talk: Conversation, at now: Date = .now) throws -> Bool {
    guard expiredEvidence(in: talk, at: now) else { return false }
    try SegmentLedger.requireUnlocked(Set(talk.lines.map(\.id)), vault: vault)
    try maintain(at: now, opening: true)
    return true
  }

  private func refreshVoices(at now: Date) throws {
    if talks.contains(where: { !$0.speakers.isEmpty && expiredEvidence(in: $0, at: now) }) {
      try maintain(at: now, opening: true)
    }
  }

  // Use the pairing seed once. A phone confirmation always takes precedence.
  func consumeSeed() throws {
    guard let seed = try vault.load(PhoneVoiceSeed.self, PhoneHandshake.voiceKey) else { return }
    guard owner == nil else { try vault.remove(PhoneHandshake.voiceKey); return }
    let now = Date()
    try refreshVoices(at: now)
    var revised = talks
    try vault.transaction {
      for i in revised.indices where !revised[i].speakers.isEmpty && !expiredEvidence(in: revised[i], at: now) {
        revised[i].identify(using: seed.vector, threshold: seed.threshold)
        try vault.put(revised[i], revised[i].key)
      }
      try vault.put(seed.vector, "owner")
      try vault.put(seed.threshold, "threshold")
      try vault.remove(PhoneHandshake.voiceKey)
    }
    owner = seed.vector
    threshold = seed.threshold
    talks = revised
  }

  // A prepared cut is durable across launches. Keep the actor's original
  // rows for receipt verification, but never expose a stale grouped scene.
  func unlockedTalks() throws -> [Conversation] {
    let locked = try SegmentLedger.lockedLines(vault)
    guard !locked.isEmpty else { return talks }
    return talks.filter { !$0.lines.contains { locked.contains($0.id) } }
  }

  func snapshot() throws -> Daybook {
    try snapshot(gaps: vault.load([CaptureGap].self, "gaps") ?? [])
  }

  // Recorder checkpoints can wake the queue without changing any visible line.
  // Gaps are written independently of the library revision, so check both first.
  func snapshot(ifChangedSince previous: Int?, gaps previousGaps: [CaptureGap]) throws -> Daybook? {
    let gaps = try vault.load([CaptureGap].self, "gaps") ?? []
    guard previous != revision || gaps != previousGaps else { return nil }
    return try snapshot(gaps: gaps)
  }

  private func snapshot(gaps: [CaptureGap]) throws -> Daybook {
    let visible = try unlockedTalks()
    let view = try PhoneBinding.load(vault)?.role == "view"
    let shared = view ? (try? ComputerTimeline.availableDates(vault: vault)) ?? [] : []
    var local = view ? talks.publishedRecordIDs() : []
    if view { local.formUnion(try weChatRecordIDs()) }
    var displayed = visible.map { $0.renderable() }
    displayed.sort { $0.start > $1.start }
    return Daybook(computerDays: shared, localRecordIDs: local, media: media, weChatDays: try weChatDates(),
                   weChatRevision: weChatRevision, revision: revision, talks: displayed,
                   gaps: gaps, watchGaps: try WatchRecording.gaps(in: visible, vault: vault),
                   candidate: candidate(in: visible), confirmed: owner != nil, days: days,
                   queuedStarts: queuedStarts, delayedSpeech: Set(cloudSpeechRetry.keys))
  }

  func audio(_ id: UUID, at time: Date? = nil, forPlayback: Bool = false) throws -> PCM {
    try SegmentLedger.requireUnlocked([id], vault: vault)
    // A long-running playback queue can outlive the last retention sweep.
    // Read the clock here, after any wait for the library actor.
    let now = time ?? Date()
    guard let line = talks.lazy.flatMap(\.lines).first(where: { $0.id == id }),
          line.canPlay, now <= line.audioDeadline(days: days),
          let clip = try vault.recording(PCM.self, line.audioKey), clip.hasFrames else { throw LocalError.missing }
    return forPlayback && line.isQuietReply ? clip.forQuietPlayback() : clip
  }

  private func candidate(in talks: [Conversation]) -> VoiceCandidate? {
    guard owner == nil else { return nil }
    let now = Date()
    var groups: [(center: [Float], talks: Set<UUID>, seconds: Double, sample: VoiceCandidate)] = []
    for talk in talks.reversed() where !talk.speakers.isEmpty && !expiredEvidence(in: talk, at: now) {
      for voice in talk.speakers where !talk.rejected.contains(voice.local) {
        guard let line = talk.lines.filter({ $0.cluster == voice.local && $0.canPlay })
          .max(by: { $0.duration < $1.duration }) else { continue }
        if let index = groups.firstIndex(where: { WorkerLogic.cosine($0.center, voice.centroid) >= 0.6 }) {
          groups[index].talks.insert(talk.id)
          groups[index].seconds += voice.seconds
        } else {
          let sample = VoiceCandidate(id: line.id, talk: talk.id, cluster: voice.local)
          groups.append((voice.centroid, [talk.id], voice.seconds, sample))
        }
        if let ready = groups.first(where: { PhonePolicy.ask($0.talks.count, $0.seconds) }) { return ready.sample }
      }
    }
    return nil
  }

  func answer(_ candidate: VoiceCandidate, mine: Bool) throws {
    try SegmentLedger.requireUnlocked([candidate.id], vault: vault)
    let now = Date()
    try refreshVoices(at: now)
    guard owner == nil, let i = talks.firstIndex(where: { $0.id == candidate.talk }),
          !expiredEvidence(in: talks[i], at: now),
          let voice = talks[i].speakers.first(where: { $0.local == candidate.cluster }),
          talks[i].lines.contains(where: { $0.id == candidate.id && $0.cluster == voice.local && $0.canPlay })
    else { throw LocalError.changed }
    var revised = talks
    var changed = [Int]()
    if mine {
      for j in revised.indices where !revised[j].speakers.isEmpty && !expiredEvidence(in: revised[j], at: now) {
        revised[j].identify(using: voice.centroid)
        changed.append(j)
      }
    } else {
      for j in revised.indices where !revised[j].speakers.isEmpty && !expiredEvidence(in: revised[j], at: now) {
        for other in talks[j].speakers where WorkerLogic.cosine(voice.centroid, other.centroid) >= 0.6 {
          revised[j].rejected.insert(other.local)
        }
        if revised[j].rejected != talks[j].rejected { changed.append(j) }
      }
    }
    try vault.transaction {
      if mine { try vault.put(voice.centroid, "owner") }
      for j in changed { try vault.put(revised[j], revised[j].key) }
    }
    if mine { owner = voice.centroid }
    talks = revised
  }

  func forgetVoice() throws {
    var revised = talks
    var changed = [Int]()
    for i in revised.indices {
      if revised[i].admitted {
        // Already admitted phone lines can finish their on-device retry.
        // A watch can still produce new phrases from unanalysed blocks.
        let pending = revised[i].pendingWatchAudio
        guard !revised[i].speakers.isEmpty || pending else { continue }
        if pending {
          revised[i].endAutomaticTranscription()
          for j in revised[i].lines.indices { revised[i].lines[j].matched = false }
        }
        revised[i].discardDerivedVoices()
        changed.append(i)
        continue
      }
      guard revised[i].lines.contains(where: { $0.me || $0.matched || (!$0.manual && $0.text != nil) }) else { continue }
      changed.append(i)
      for j in revised[i].lines.indices {
        // Forgetting a voice invalidates private previews. It is not a
        // speaker correction for text the user already chose to publish.
        if !revised[i].lines[j].hasPublishedText(admitted: false) { revised[i].lines[j].me = false }
        revised[i].lines[j].matched = false
        revised[i].lines[j].clearPreview()
      }
    }
    try vault.transaction {
      try vault.remove("owner")
      try vault.remove("threshold")
      try vault.remove(PhoneHandshake.voiceKey)
      for i in changed { try vault.put(revised[i], revised[i].key) }
    }
    owner = nil
    threshold = 0.49
    talks = revised
  }

  func changeRecordingHold(_ selection: RecordingHold, at time: Date? = nil) throws {
    let now = time ?? Date()
    guard let i = talks.firstIndex(where: { $0.id == selection.conversation }),
          selection == talks[i].recordingHold(at: now, days: days),
          selection.canChange(at: now) else { throw LocalError.changed }
    var talk = talks[i]
    try SegmentLedger.requireUnlocked(Set(talk.lines.map(\.id)), vault: vault)
    for j in talk.lines.indices where selection.clips.contains(talk.lines[j].id) {
      // Never report a successful extension for a missing or damaged clip.
      if !selection.applied {
        guard let pcm = try vault.recording(PCM.self, talk.lines[j].audioKey), pcm.hasFrames else { throw LocalError.missing }
      }
      talk.lines[j].audioHold = selection.applied ? nil : AudioHold(until: selection.until)
    }
    // Decrypting every block of a long memo may outlast the old deadline.
    guard selection.canChange(at: time ?? Date()) else { throw LocalError.changed }
    try vault.put(talk, talk.key)
    talks[i] = talk
  }

  // Consent covers only the audio visible when the user confirmed.
  func requestText(talk id: UUID, selected: Set<UUID>) throws {
    let now = Date()
    // Sweep ordinary and extended clips before validating the selection.
    // A stale confirmation must refresh the list without granting consent
    // for just the surviving clips.
    if let talk = talks.first(where: { $0.id == id }) {
      _ = try retireExpiredEvidence(in: talk, at: now)
    }
    guard let i = talks.firstIndex(where: { $0.id == id }) else { throw LocalError.changed }
    var talk = talks[i]
    try SegmentLedger.requireUnlocked(selected, vault: vault)
    guard !selected.isEmpty else { throw LocalError.missing }
    // Segmentation and expiry can both invalidate consent while the sheet
    // is visible. Never promote an expired preview before the next sweep.
    let eligible = talk.lines.filter {
      selected.contains($0.id) && $0.hasAudio && !$0.hasPublishedText(admitted: talk.admitted) &&
        now <= $0.audioDeadline(days: days)
    }
    guard Set(eligible.map(\.id)) == selected else { throw LocalError.changed }
    for j in talk.lines.indices where selected.contains(talk.lines[j].id) {
      talk.lines[j].manual = true
      talk.lines[j].failed = false
      if !talk.lines[j].hasUsableText { talk.lines[j].text = nil }
    }
    try vault.put(talk, talk.key)
    talks[i] = talk
    // An explicit on-device request supersedes only the selected retries.
    for line in talk.lines where selected.contains(line.id) && line.hasAudio {
      cloudSpeechRetry.removeValue(forKey: line.id)
    }
  }

  // A stopped, offline recording may not have a conversation yet. Use the
  // latest committed take, never the mic clock, a queued count or cached text.
  // Do not expose the raw block as a clip before the normal privacy checks.
  func queuedRecordingEnd(at now: Date = Date()) throws -> Date? {
    guard makeEngine == nil,
          let key = try vault.keys("take/", limit: 1, newestFirst: true).first,
          let take = try readableTake(key),
          !PhonePolicy.expired(age: now.timeIntervalSince(take.start), days: days) else { return nil }
    return take.end
  }

  func missingSpeechBytes() async throws -> Int {
    try await installer.missingBytes()
  }

  func prepareSpeech() async throws {
    guard makeEngine == nil else { return }
    let files = try await installer.prepare()
    makeEngine = { try OfflineSpeech(folder: files.directory, enableMusic: files.music) }
  }

  private func speech() throws -> SpeechEngine {
    if let engine { return engine }
    guard let makeEngine else { throw SpeechSetupError.needed }
    let ready = try makeEngine()
    engine = ready
    return ready
  }

  func releaseModels() { engine = nil }

  // Never download a model or contact the transcription service to name a voice.
  func prepareVoiceComparison() async throws {
    if engine == nil && makeEngine == nil {
      let local = try await installer.installed()
      try Task.checkCancellation()
      if engine == nil { engine = try OfflineSpeech(folder: local.directory, enableMusic: local.music) }
    }
  }

  func voiceVector(_ clip: PCM) throws -> [Float] {
    guard let vector = try FamiliarVoice.unit(speech().voiceEmbedding(clip.samples)) else { throw LocalError.speech }
    return vector
  }

  // Reuse the serialized native engine without entering the microphone's
  // download, identification, cloud transcription or publishing paths.
  func mediaSpeech(_ samples: [Float], final: Bool, startingAt frame: Int) async throws -> (Int, [MediaCue]) {
    if engine == nil && makeEngine == nil {
      let local: SpeechInstaller.Installation
      do { local = try await installer.installed() }
      catch SpeechSetupError.needed { throw MediaFailure.missingModel }
      try Task.checkCancellation()
      if engine == nil { engine = try OfflineSpeech(folder: local.directory, enableMusic: local.music) }
    }
    let recognizer = try speech()
    let result = try recognizer.detectMedia(samples, final: final)
    var cues = [MediaCue]()
    for clip in try result.phoneClips(sampleCount: samples.count) {
      try Task.checkCancellation()
      let text = try SpokenLine.recognizedText(recognizer.text(Array(samples[clip.range])))
      if !text.isEmpty {
        // The recognizer also gets onset padding, but the cue points to speech.
        let onset = clip.voice?.interval.lowerBound ?? clip.range.lowerBound
        let start = max(0, (frame + onset) * 1000 / PCM.rate)
        let end = (frame + clip.range.upperBound) * 1000 / PCM.rate
        if end > start { cues.append(MediaCue(kind: .speech, atMS: start, endMS: end, text: text)) }
      }
    }
    return (result.consumed, cues)
  }

  func cloudSpeechLocalText(_ audio: PCM, for line: SpokenLine,
                            edges: (before: TimeInterval?, followsSpeech: Bool) = (nil, false)) throws -> String {
    let samples = audio.samples
    // Judge only the selected clip. No samples from a neighbouring voice
    // are used for recognition, and neither case discards the original.
    if line.isQuietReply {
      return try SpokenLine.recognizedText(speech().replyText(samples, before: edges.before, followsSpeech: edges.followsSpeech))
    }
    if line.cluster == WatchRecording.preserved || (line.heldLocally && line.cluster == WatchRecording.pending) {
      guard !SpeechWindow.backgroundOnly(samples) else { return "" }
      return try SpokenLine.recognizedText(speech().unconfirmedText(samples))
    }
    return try SpokenLine.recognizedText(speech().text(samples))
  }

  func cancelAutomaticCloudSpeech() {
    automaticCloudSpeech?.cancel()
    cloudSpeechRetry.removeAll()
  }

  // Only one bounded unit per turn, so delete/stop and memory pressure can interleave.
  func step(activeRun: UUID?, cloudClient: CloudSpeechClient = .live) async throws -> Bool {
    // Start on the first durable block. Do not decode a growing backlog on every
    // microphone callback while models are downloading or the phone is offline.
    if makeEngine == nil, try !vault.keys("take/", limit: 1).isEmpty { throw SpeechSetupError.needed }
    if preferRecognition {
      preferRecognition = false
      if try await recognize(cloudClient: cloudClient) { return true }
    }
    if try analyzeNext(activeRun: activeRun) || analyzeWatch(speech: speech, threshold: threshold) {
      preferRecognition = true
      return true
    }
    return try await recognize(cloudClient: cloudClient)
  }

  private func readableTake(_ key: String) throws -> Take? {
    guard let take = try vault.recording(Take.self, key), take.isReadable else { return nil }
    return take
  }

  private func analyzeNext(activeRun: UUID?, joining talk: Conversation? = nil) throws -> Bool {
    // A broken block is a hard boundary, never silence to remove from the clock.
    // Page past it without rewriting the row or hiding it from deletion checks.
    var batch: [(String, Take)] = []
    var count = 0, offset = 0
    var closed = false
    var brokenEnd = false
    var damaged = false
    scan: while true {
      let keys = try vault.keys("take/", limit: 32, offset: offset)
      for key in keys {
        guard let take = try readableTake(key) else {
          if talk != nil { throw LocalError.unreadableTake }
          damaged = true
          if !batch.isEmpty { closed = true; brokenEnd = true; break scan }
          continue
        }
        if let talk {
          // A separate recorder can enqueue work before the tail we sealed.
          // Leave its blocks untouched, even when it was imported more recently.
          guard take.session == talk.session else { continue }
          if batch.isEmpty, !PhonePolicy.joins(max(0, take.start.timeIntervalSince(talk.phoneJoinEnd)), sameSession: true) {
            return false
          }
        }
        if let last = batch.last?.1, take.run != last.run || take.session != last.session ||
            abs(take.start.timeIntervalSince(last.end)) > 0.5 / Double(PCM.rate) {
          closed = true
          brokenEnd = take.run == last.run
          break scan
        }
        batch.append((key, take))
        count += take.audio.count
        if count >= PCM.rate * 30 || batch.count == 32 { break scan }
      }
      if keys.count < 32 { closed = batch.first?.1.run != activeRun; break }
      offset += keys.count
    }
    if talk == nil { unreadableTakes = damaged }
    guard let first = batch.first?.1, closed || count >= PCM.rate * 30 || batch.count == 32 else { return false }
    // A long backlog can cross the deadline after the worker's last sweep.
    if PhonePolicy.expired(age: Date().timeIntervalSince(first.start), days: days) {
      try maintain(at: Date())
      return true
    }
    try analyze(batch, first: first, final: closed, brokenEnd: brokenEnd)
    return true
  }

  private func analyze(_ batch: [(String, Take)], first: Take, final: Bool, brokenEnd: Bool) throws {
    let samples = batch.flatMap { $0.1.audio.samples }
    let result = try speech().detectPhone(samples, final: final)
    let clips = try result.phoneClips(sampleCount: samples.count)
    let now = Date()
    if PhonePolicy.expired(age: now.timeIntervalSince(first.start), days: days) {
      try maintain(at: now)
      return
    }
    var latest = talks.lastIndex { $0.session == first.session }
    if let latest, talks[latest].canAppendPhoneAudio,
       try retireExpiredEvidence(in: talks[latest], at: now) { return }
    var revised = talks
    var changed = Set<Int>()
    var recordings: [(String, PCM)] = []
    var segmentCaptures: [(String, SegmentCapture)] = []
    let sampleOrigin = SegmentCapture.microseconds(first.start)
    var elapsedFrames = 0
    // Splitting an interrupted stream must not create evidence for a destructive edit.
    let hasSampleClock = !brokenEnd && batch.allSatisfy { _, take in
      defer { elapsedFrames += take.audio.count }
      return take.run == first.run &&
        abs(SegmentCapture.microseconds(take.start) - sampleOrigin - SegmentCapture.sampleTime(elapsedFrames)) <= 1
    }
    // A later arrival from another session doesn't end a local conversation.
    // Within a session, preserve capture order even if the clock moved back.
    for clip in clips {
      let interval = clip.voice?.interval ?? clip.range
      let start = first.start.addingTimeInterval(Double(interval.lowerBound) / Double(PCM.rate))
      let i: Int
      if let index = latest, changed.contains(index) || revised[index].canAppendPhoneAudio,
         PhonePolicy.joins(start.timeIntervalSince(revised[index].end), sameSession: true),
         PhonePolicy.joins(start.timeIntervalSince(revised[index].phoneJoinEnd), sameSession: true) {
        i = index
      } else {
        i = revised.count
        revised.append(Conversation(id: UUID(), session: first.session))
        latest = i
      }
      let audio = PCM(Array(samples[clip.range]))
      let seconds = Double(interval.count) / Double(PCM.rate)
      let cluster = clip.voice.map { revised[i].assignSpeaker($0.vector, seconds: seconds) } ?? SpokenLine.quietReply
      let id = clip.voice == nil ? SpokenLine.quietReplyID() : UUID()
      var line = SpokenLine(id: id, start: start, duration: seconds, cluster: cluster)
      // Leave no pending automatic job, even for an older reader of a
      // backup. A local request resets an empty text for its selected rows.
      if line.isQuietReply { line.text = "" }
      if hasSampleClock {
        let at = sampleOrigin + SegmentCapture.sampleTime(clip.range.lowerBound)
        if let head = revised[i].lines.first {
          let key = SegmentCapture.key(head.id)
          let original = segmentCaptures.first { $0.0 == key }?.1
          if let origin = try original ?? vault.load(SegmentCapture.self, key), origin.scene == revised[i].id,
             at >= origin.epoch {
            segmentCaptures.append((SegmentCapture.key(line.id),
                                    .capture(scene: origin.scene, epoch: origin.epoch, start: at, audio: audio)))
          }
        } else {
          segmentCaptures.append((SegmentCapture.key(line.id),
                                  .capture(scene: revised[i].id, epoch: nil, start: at, audio: audio)))
        }
      }
      revised[i].lines.append(line)
      recordings.append((line.audioKey, audio))
      changed.insert(i)
    }
    for i in changed { revised[i].identify(using: owner, threshold: threshold) }
    // Replace the queue head in the same transaction. A crash can recover either
    // the unprocessed samples or their final utterances, never both.
    var pending = queuedStarts
    try vault.transaction {
      for (key, audio) in recordings { try vault.put(audio, key) }
      for (key, capture) in segmentCaptures { try vault.put(capture, key) }
      for i in changed { try vault.put(revised[i], revised[i].key) }
      var used = result.consumed
      for (key, take) in batch where used > 0 {
        // Usually the first item. The system clock can move backwards between runs.
        let index = pending.firstIndex(of: take.start)
        if let index {
          if index == pending.startIndex { pending.removeFirst() }
          else { pending.remove(at: index) }
        }
        if used >= take.audio.count {
          used -= take.audio.count
          try vault.remove(key)
        } else {
          var remaining = take
          remaining.start.addTimeInterval(Double(used) / Double(PCM.rate))
          remaining.audio = PCM(Array(take.audio.samples.dropFirst(used)))
          try vault.put(remaining, key)
          if index != nil {
            let next = pending.firstIndex { $0 >= remaining.start } ?? pending.endIndex
            pending.insert(remaining.start, at: next)
          }
          used = 0
        }
      }
    }
    pendingSwitch?.observe(first)
    if !changed.isEmpty { talks = revised }
    queuedStarts = pending
  }

  private func recognize(cloudClient: CloudSpeechClient) async throws -> Bool {
    guard automaticCloudSpeech == nil else { return false }
    let now = Date()
    cloudSpeechRetry = cloudSpeechRetry.filter { $0.value > now }
    let locked = try SegmentLedger.lockedLines(vault)
    func pending(_ line: SpokenLine, _ talk: Conversation) -> Bool {
      line.hasAudio && !line.failed && line.text == nil && line.permitsRecognition(admitted: talk.admitted) &&
        cloudSpeechRetry[line.id] == nil && !locked.contains(line.id) &&
        now <= line.audioDeadline(days: days)
    }
    guard let i = talks.lastIndex(where: { talk in talk.lines.contains { pending($0, talk) } }),
          let j = talks[i].lines.firstIndex(where: { pending($0, talks[i]) }) else { return false }
    if try retireExpiredEvidence(in: talks[i], at: now) { return true }
    let source = CloudSpeechSource(talk: talks[i], line: talks[i].lines[j])
    guard let audio = try vault.recording(PCM.self, source.line.audioKey), audio.hasFrames else {
      var talk = talks[i]
      talk.lines[j].failed = true
      try vault.put(talk, talk.key)
      talks[i] = talk
      return true
    }
    var position = (talk: i, line: j)
    var result: String?
    var cloudFailed = false
    // The existing explicit “transcribe on this iPhone” action and matches
    // below the publication threshold are always handled on-device.
    if source.permitsUpload, !source.line.manual, let voice = owner,
       let config = try? CloudSpeechSettings.load(vault), let target = config.target,
       cloudSpeechLine(source, now: now) != nil {
      let attempt = Task {
        try await cloudClient.recognize(audio, using: target) {
          try await self.confirmCloudSpeechSource(source, version: config.version, voice: voice, audio: audio)
        }
      }
      automaticCloudSpeech = attempt
      result = try? await withTaskCancellationHandler { try await attempt.value } onCancel: { attempt.cancel() }
      automaticCloudSpeech = nil
      try Task.checkCancellation()
      guard let current = cloudSpeechLine(source),
            (try? confirmCloudSpeechSource(source, version: config.version, voice: voice, audio: audio)) != nil else {
        // Permission or source changed. Select work again using only live state.
        return true
      }
      position = current
      cloudFailed = result?.isEmpty != false
      if cloudFailed { result = nil }
    }
    var talk = talks[position.talk]
    let line = position.line
    do {
      let text = try result ?? cloudSpeechLocalText(audio, for: source.line, edges: talk.quietEdges(at: line))
      talk.lines[line].text = RecordRedaction.string(text).text
      talk.lines[line].failed = text.isEmpty
    } catch SpeechSetupError.needed {
      // Missing assets are temporary. Never turn a playable queued line into
      // a failed transcript or repeatedly send a failed cloud request.
      if cloudFailed { cloudSpeechRetry[source.line.id] = Date().addingTimeInterval(speechRetryInterval) }
      throw SpeechSetupError.needed
    } catch {
      if cloudFailed {
        cloudSpeechRetry[source.line.id] = Date().addingTimeInterval(speechRetryInterval)
        return true
      }
      talk.lines[line].failed = true
    }
    if try retireExpiredEvidence(in: talks[position.talk]) { return true }
    try vault.put(talk, talk.key)
    talks[position.talk] = talk
    return true
  }

  func retentionImpact(_ proposed: Int, at now: Date) throws -> RetentionImpact {
    var impact = RetentionImpact()
    guard proposed > 0 && (days == 0 || proposed < days) else { return impact }
    for talk in talks {
      for line in talk.lines where line.hasAudio && now > line.audioDeadline(days: proposed) {
        impact.clips.insert(line.id)
        if !line.hasPublishedText(admitted: talk.admitted) { impact.unpublished.insert(line.id) }
      }
    }
    for key in try vault.keys("take/") {
      let take = try vault.require(Take.self, key)
      if PhonePolicy.expired(age: now.timeIntervalSince(take.start), days: proposed) { impact.takes.insert(key) }
    }
    return impact
  }

  func maintain(at now: Date, retention: Int? = nil, approved: RetentionImpact = RetentionImpact(), opening: Bool = false) throws {
    let locked = try SegmentLedger.lockedLines(vault)
    let newDays = retention ?? days
    guard (0...36500).contains(newDays) else { throw LocalError.changed }
    let shortening = newDays > 0 && (days == 0 || newDays < days)
    if shortening, try !approved.includes(retentionImpact(newDays, at: now)) { throw LocalError.changed }
    var ids = Set<String>()
    var handoffs = WatchContinuation.Removal()
    var pending = Set<UUID>()
    var starts: [Date] = []
    // Enforce expiry on visible clips before showing them. Scan the raw backlog
    // in the worker, before inference, so it cannot block startup or capture.
    let scanQueue = !opening || retention != nil
    var damaged = false
    if scanQueue {
      for key in try vault.keys("take/") {
        guard let take = try readableTake(key) else {
          if retention != nil { throw LocalError.unreadableTake }
          damaged = true
          continue
        }
        pendingSwitch?.observe(take)
        if PhonePolicy.expired(age: now.timeIntervalSince(take.start), days: newDays) {
          // The recorder writes to the queue independently of this actor.
          if shortening && !approved.takes.contains(key) { throw LocalError.changed }
          ids.insert(key)
          try handoffs.include(take, in: vault, pending: pendingSwitch)
        } else {
          pending.insert(take.session)
          if newDays > 0 { starts.append(take.start) }
        }
      }
    }
    var revised: [Conversation] = []
    var updates: [Conversation] = []
    var unpublished = Set<UUID>()
    for var talk in talks {
      if talk.lines.contains(where: { locked.contains($0.id) }) { revised.append(talk); continue }
      var changed = talk.hasStaleAdmission
      for j in talk.lines.indices where talk.lines[j].hasAudio {
        // Changing the global deadline may occur between sweeps. In that
        // case an existing extension already crossed into local-only use.
        let crossed = retention != nil && talk.lines[j].audioHold != nil &&
          talk.lines[j].needsAudioSweep(at: now, days: days)
        guard crossed || talk.lines[j].needsAudioSweep(at: now, days: newDays) else { continue }
        if now <= talk.lines[j].audioDeadline(days: newDays) {
          talk.lines[j].retireVoice(admitted: talk.admitted)
        } else {
          ids.insert(talk.lines[j].audioKey)
          talk.lines[j].hasAudio = false
        }
        changed = true
      }
      if changed {
        let event = talk.watchInterruption
        let first = talk.lines.first?.id
        talk.removeExpiredClips(unpublished: &unpublished)
        handoffs.includeLoss(of: event, first: first, in: talk)
        talk.recheckAfterCut()
      }
      if talk.lines.isEmpty {
        ids.insert(talk.key)
        continue
      }
      if scanQueue && !damaged && owner != nil && !talk.speakers.isEmpty && !talk.pendingWatchAudio &&
          !pending.contains(talk.session) && now.timeIntervalSince(talk.phoneJoinEnd) > 600 {
        talk.discardDerivedVoices()
        changed = true
      }
      revised.append(talk)
      if changed { updates.append(talk) }
    }
    if !ids.isEmpty || !updates.isEmpty || newDays != days {
      if newDays != days {
        // Stop outstanding writes before a shorter deadline can make a clip
        // local-only. Changing the setting back must not revive the old plan.
        backupPolicy.invalidate()
        backupPolicy = StorageAudioPolicy()
      }
      try withSwitchRemoval(handoffs) { _ in
        try StorageLedger.forgetUnpublished(unpublished, in: vault)
        for id in ids { try vault.remove(id) }
        for talk in updates { try vault.put(talk, talk.key) }
        try vault.put(newDays, "days")
      }
      days = newDays
      talks = revised
      if !ids.isEmpty { try vault.checkpoint() }
    }
    if scanQueue {
      unreadableTakes = damaged
      queuedStarts = starts.sorted()[...]
    }
    if damaged { throw LocalError.unreadableTake }
  }

  // The timeline sorts by date and removes speaker vectors for display.
  // Only the latest conversation from this session can accept another phrase.
  func growingSession(of id: UUID) throws -> UUID? {
    guard let target = talks.first(where: { $0.id == id }) else { throw LocalError.changed }
    guard target.canAppendPhoneAudio,
          talks.last(where: { $0.session == target.session })?.id == id else { return nil }
    // A live run can follow ten quiet minutes without producing its first
    // phrase yet. Check for an earlier queued block that could bridge the
    // interval before treating the selected conversation as already closed.
    if let marker = try vault.load(Date.self, RecordingJournal.marker),
       !PhonePolicy.joins(max(0, marker.timeIntervalSince(target.phoneJoinEnd)), sameSession: true) {
      for key in try vault.keys("take/") {
        guard let take = try readableTake(key) else { throw LocalError.unreadableTake }
        guard take.session == target.session else { continue }
        let gap = max(0, take.start.timeIntervalSince(target.phoneJoinEnd))
        return PhonePolicy.joins(gap, sameSession: true) ? target.session : nil
      }
      return nil
    }
    return target.session
  }

  // Recent removal happens only after the recorder has sealed its last input.
  // Remove whole overlapping utterances so no deleted phrase remains playable.
  @discardableResult
  func erase(_ selection: Erasure, through now: Date = .now) async throws -> ErasureResult {
    let plan = try await prepareWatchCut(selection, through: now)
    return try commitErasure(selection, plan: plan)
  }

  @discardableResult
  func commitErasure(_ selection: Erasure, plan: WatchCut, sealedTakes: SealedCapture? = nil) throws -> ErasureResult {
    let result: ErasureResult
    do { result = try applyErasure(selection, plan: plan, sealedTakes: sealedTakes) }
    catch {
      try abandonWatchCut(plan)
      throw error
    }
    // Published parts no longer have a reservation. A delivery that won
    // during preparation left separate sealed rows. Report a failed cleanup
    // without hiding the committed deletion from backup and sync.
    do { try abandonWatchCut(plan) }
    catch { return .cleanupPending }
    return result
  }

  private func applyErasure(_ selection: Erasure, plan: WatchCut, sealedTakes: SealedCapture?) throws -> ErasureResult {
    let now = plan.through
    let freshness = max(plan.checkedAt, Date())
    try Task.checkCancellation()
    // Drain only the selected session's sealed tail, without transcribing it.
    // Stop as soon as the normal grouping rules create another conversation.
    if case .conversation(let id) = selection, let session = try growingSession(of: id) {
      while let last = talks.last(where: { $0.session == session }), last.id == id, last.canAppendPhoneAudio {
        guard try analyzeNext(activeRun: nil, joining: last) else { break }
      }
    }
    var revised: [Conversation] = []
    var updates: [Conversation] = []
    var ids = Set<String>()
    var erased = Set<UUID>()
    var affectedTalks = Set<UUID>()
    var handoffs = WatchContinuation.Removal()
    var slices = [WatchAudioSlice]()
    for var talk in talks {
      let affected = talk.lines.filter { selection.matches(talk: talk.id, line: $0, before: now) }
      if !affected.isEmpty {
        ids.formUnion(affected.map(\.audioKey))
        erased.formUnion(affected.map(\.id))
        affectedTalks.insert(talk.id)
        handoffs.includeDeletion(in: talk, removing: erased)
        talk.activityDescription = nil
        // A trimmed boundary cannot attest to an original recording gap.
        talk.resumedFromWatch = nil
        talk.watchInterruption = nil
        talk.lines.removeAll { erased.contains($0.id) }
        if case .since(let cutoff) = selection, talk.watchRecording != nil {
          for line in affected {
            let parts = try WatchAudioSlice.retaining(line, outside: cutoff..<now, at: freshness, days: days)
            slices.append(contentsOf: parts)
            talk.lines.append(contentsOf: parts.map(\.kept))
          }
          talk.lines.sort { $0.start < $1.start }
        }
        if talk.lines.isEmpty { ids.insert(talk.key); continue }
        talk.recheckAfterCut()
        updates.append(talk)
      }
      revised.append(talk)
    }
    var retained: [Date] = []
    var interval: Range<Date>?
    if case .since(let cutoff) = selection {
      if cutoff < now { interval = cutoff..<now }
      try watchInbox?.finishErasure(vault)
      for key in try vault.keys("take/") {
        let take = try vault.require(Take.self, key)
        pendingSwitch?.observe(take)
        let inScope = sealedTakes?.includes(take, key: key, through: now) ?? (take.start < now)
        if cutoff < now, take.end > cutoff, inScope {
          ids.insert(key)
          try handoffs.include(take, in: vault, pending: pendingSwitch)
        } else if days > 0, take.isReadable { retained.append(take.start) }
      }
    }
    try withSwitchRemoval(handoffs, during: interval) { handoffs in
      if case .since(let cutoff) = selection, let watchInbox {
        let inbox = try eraseWatchInbox(watchInbox, since: cutoff, plan: plan)
        revised.insert(contentsOf: inbox.kept, at: 0)
        handoffs.events.formUnion(inbox.interruptions)
      }
      try SegmentLedger.requireUnlocked(erased, vault: vault)
      for slice in slices { try slice.save(vault) }
      for id in erased { try vault.remove(SegmentCapture.key(id)) }
      try PhoneLedger.erased(erased, vault: vault)
      try vault.intelligenceErase(affectedTalks)
      try StorageLedger.recordErasure(vault: vault, lineIDs: Array(erased))
      for id in ids { try vault.remove(id) }
      for talk in updates { try vault.put(talk, talk.key) }
    }
    talks = revised
    if case .since = selection { queuedStarts = retained.sorted()[...] }
    // Published deletions already have tombstones. A failed directory unlink
    // or checkpoint must not suppress revocation of backups and device sync.
    var result = ErasureResult.complete
    if case .since = selection {
      do { try watchInbox?.finishErasure(vault) }
      catch { result = .cleanupPending }
    }
    do { try vault.checkpoint() }
    catch { result = .cleanupPending }
    return result
  }
}

enum ErasureResult { case complete, cleanupPending }

/// The stopped run can flush a few final resampler frames with a sample
/// clock ahead of wall time. Include those frames, but never take audio
/// from a replacement writer even when its clock overlaps the cut.
struct SealedCapture: Sendable {
  private let keys: Set<String>
  private let lastRun: UUID?

  // Copy the keys while the old input is sealed and its replacement is
  // suspended. Do not tie the UI to another transaction or a speech job.
  static func snapshot(in vault: Vault, lastRun: UUID?) async throws -> Self {
    try await withCheckedThrowingContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        continuation.resume(with: Result { try Self(in: vault, lastRun: lastRun) })
      }
    }
  }

  init(in vault: Vault, lastRun: UUID?) throws {
    keys = Set(try vault.keys("take/"))
    self.lastRun = lastRun
  }

  func includes(_ take: Take, key: String, through end: Date) -> Bool {
    keys.contains(key) && (take.start < end || take.run == lastRun)
  }
}

enum Erasure {
  case conversation(UUID)
  case since(Date)

  func matches(talk: UUID, line: SpokenLine, before upperBound: Date) -> Bool {
    switch self {
    case .conversation(let id): return id == talk
    case .since(let cutoff):
      return cutoff < upperBound && line.start < upperBound && line.end > cutoff
    }
  }
}
