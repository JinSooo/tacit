import Foundation

private extension Take {
  var isReadable: Bool {
    audio.hasFrames && start.timeIntervalSince1970.isFinite && audio.count <= PCM.rate * 30
  }
}

// One serialized owner of derived state. The recorder only appends independent
// encrypted takes and never waits for inference, search or a model to load.
actor Library {
  let vault: Vault
  private var makeEngine: (() throws -> SpeechEngine)?
  private let installer: SpeechInstaller
  private var engine: SpeechEngine?
  private var revision = 0
  var talks: [Conversation] {
    didSet { revision &+= 1 }
  }
  private(set) var owner: [Float]?
  private(set) var days: Int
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

  init(vault: Vault, speechRetryInterval: TimeInterval = 60, installer: SpeechInstaller = .shared,
       makeEngine: (() throws -> SpeechEngine)? = nil) throws {
    self.vault = vault
    self.installer = installer
    self.makeEngine = makeEngine
    self.speechRetryInterval = speechRetryInterval
    talks = try vault.keys("talk/").map { try vault.require(Conversation.self, $0) }
    owner = try vault.load([Float].self, "owner")
    threshold = try vault.load(Double.self, "threshold") ?? 0.49
    days = try vault.load(Int.self, "days") ?? 7
  }

  func touch() { revision &+= 1 }

  func discardQueuedReminders(before cutoff: Date) {
    queuedStarts = queuedStarts.drop(while: { $0 < cutoff })
  }

  // Use the pairing seed once. A phone confirmation always takes precedence.
  func consumeSeed() throws {
    guard let seed = try vault.load(PhoneVoiceSeed.self, PhoneHandshake.voiceKey) else { return }
    guard owner == nil else { try vault.remove(PhoneHandshake.voiceKey); return }
    var revised = talks
    try vault.transaction {
      for i in revised.indices where !revised[i].speakers.isEmpty {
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
    let local = view ? try Set(talks.flatMap { $0.transcript.map(\.recordID) }).union(weChatRecordIDs()) : []
    return Daybook(computerDays: shared, localRecordIDs: local, weChatDays: try weChatDates(), revision: revision, talks: visible.map { $0.renderable() }.sorted { $0.start > $1.start },
                   gaps: gaps, candidate: candidate(in: visible), confirmed: owner != nil, days: days,
                   queuedStarts: queuedStarts, delayedSpeech: Set(cloudSpeechRetry.keys))
  }

  func audio(_ id: UUID) throws -> PCM {
    try SegmentLedger.requireUnlocked([id], vault: vault)
    guard talks.contains(where: { talk in talk.lines.contains { $0.id == id && $0.canPlay } })
    else { throw LocalError.missing }
    return try vault.require(PCM.self, "audio/\(id)")
  }

  private func candidate(in talks: [Conversation]) -> VoiceCandidate? {
    guard owner == nil else { return nil }
    var groups: [(center: [Float], talks: Set<UUID>, seconds: Double, sample: VoiceCandidate)] = []
    for talk in talks.reversed() {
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
    guard owner == nil, let i = talks.firstIndex(where: { $0.id == candidate.talk }),
          let voice = talks[i].speakers.first(where: { $0.local == candidate.cluster }),
          talks[i].lines.contains(where: { $0.id == candidate.id && $0.cluster == voice.local && $0.canPlay })
    else { throw LocalError.changed }
    var revised = talks
    var changed = [Int]()
    if mine {
      for j in revised.indices where !revised[j].speakers.isEmpty {
        revised[j].identify(using: voice.centroid)
        changed.append(j)
      }
    } else {
      for j in revised.indices {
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
        // New speech after a revocation must qualify on its own.
        guard !revised[i].speakers.isEmpty else { continue }
        revised[i].discardDerivedVoices()
        changed.append(i)
        continue
      }
      guard revised[i].lines.contains(where: { $0.me || $0.matched || (!$0.manual && $0.text != nil) }) else { continue }
      changed.append(i)
      for j in revised[i].lines.indices {
        revised[i].lines[j].me = false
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

  // Consent covers only the audio visible when the user confirmed.
  func requestText(talk id: UUID, selected: Set<UUID>) throws {
    guard let i = talks.firstIndex(where: { $0.id == id }) else { throw LocalError.changed }
    var talk = talks[i]
    try SegmentLedger.requireUnlocked(selected, vault: vault)
    var found = false
    for j in talk.lines.indices where selected.contains(talk.lines[j].id) && talk.lines[j].hasAudio {
      found = true
      talk.lines[j].manual = true
      talk.lines[j].failed = false
      if talk.lines[j].text?.isEmpty == true { talk.lines[j].text = nil }
    }
    guard found else { throw LocalError.missing }
    try vault.put(talk, talk.key)
    talks[i] = talk
    // An explicit on-device request supersedes only the selected retries.
    for line in talk.lines where selected.contains(line.id) && line.hasAudio {
      cloudSpeechRetry.removeValue(forKey: line.id)
    }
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

  func cloudSpeechLocalText(_ audio: PCM) throws -> String {
    try speech().text(audio.samples)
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
    if try analyzeNext(activeRun: activeRun) {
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
        if batch.isEmpty, let talk,
           !PhonePolicy.joins(max(0, take.start.timeIntervalSince(talk.end)), sameSession: take.session == talk.session) {
          return false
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
    let result = try speech().detect(samples, final: final)
    guard (1...samples.count).contains(result.consumed) else { throw LocalError.speech }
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
    for phrase in result.phrases {
      guard !phrase.interval.isEmpty, phrase.interval.lowerBound >= 0,
            (0...phrase.interval.lowerBound).contains(phrase.leadingSamples),
            phrase.interval.upperBound <= result.consumed else { throw LocalError.damaged }
      let start = first.start.addingTimeInterval(Double(phrase.interval.lowerBound) / Double(PCM.rate))
      if let last = revised.last, !last.speakers.isEmpty,
         PhonePolicy.joins(start.timeIntervalSince(last.end), sameSession: last.session == first.session) {
        // Preserve the existing conversation across short microphone interruptions.
      } else {
        revised.append(Conversation(id: UUID(), session: first.session))
      }
      let i = revised.count - 1
      let audio = PCM(Array(samples[phrase.recording]))
      let speechSeconds = Double(phrase.interval.count) / Double(PCM.rate)
      let cluster = WorkerLogic.assign(vector: phrase.vector, track: .mic, seconds: speechSeconds,
                                       speakers: &revised[i].speakers)
      let line = SpokenLine(id: UUID(), start: start, duration: speechSeconds, cluster: cluster)
      if hasSampleClock {
        let at = sampleOrigin + SegmentCapture.sampleTime(phrase.recording.lowerBound)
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
    if !changed.isEmpty { talks = revised }
    queuedStarts = pending
  }

  private func recognize(cloudClient: CloudSpeechClient) async throws -> Bool {
    guard automaticCloudSpeech == nil else { return false }
    let now = Date()
    cloudSpeechRetry = cloudSpeechRetry.filter { $0.value > now }
    let locked = try SegmentLedger.lockedLines(vault)
    func pending(_ line: SpokenLine, _ talk: Conversation) -> Bool {
      line.hasAudio && !line.failed && line.text == nil && (talk.admitted || line.manual || line.matched) &&
        cloudSpeechRetry[line.id] == nil && !locked.contains(line.id) &&
        !PhonePolicy.expired(age: now.timeIntervalSince(line.start), days: days)
    }
    guard let i = talks.lastIndex(where: { talk in talk.lines.contains { pending($0, talk) } }),
          let j = talks[i].lines.firstIndex(where: { pending($0, talks[i]) }) else { return false }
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
      let text = try result ?? cloudSpeechLocalText(audio)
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
    guard !PhonePolicy.expired(age: Date().timeIntervalSince(source.line.start), days: days) else {
      try maintain(at: Date())
      return true
    }
    try vault.put(talk, talk.key)
    talks[position.talk] = talk
    return true
  }

  func retentionImpact(_ proposed: Int, at now: Date) throws -> Int {
    guard proposed > 0 && (days == 0 || proposed < days) else { return 0 }
    var count = talks.reduce(0) { total, talk in
      total + talk.lines.filter { $0.hasAudio && PhonePolicy.expired(age: now.timeIntervalSince($0.start), days: proposed) }.count
    }
    for key in try vault.keys("take/") {
      let take = try vault.require(Take.self, key)
      if PhonePolicy.expired(age: now.timeIntervalSince(take.start), days: proposed) { count += 1 }
    }
    return count
  }

  func maintain(at now: Date, retention: Int? = nil, approved: Int = 0, opening: Bool = false) throws {
    let locked = try SegmentLedger.lockedLines(vault)
    let newDays = retention ?? days
    guard (0...36500).contains(newDays) else { throw LocalError.changed }
    if retention != nil, try retentionImpact(newDays, at: now) > approved { throw LocalError.changed }
    var ids = Set<String>()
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
        if PhonePolicy.expired(age: now.timeIntervalSince(take.start), days: newDays) { ids.insert(key) }
        else {
          pending.insert(take.session)
          if newDays > 0 { starts.append(take.start) }
        }
      }
    }
    var revised: [Conversation] = []
    var updates: [Conversation] = []
    for var talk in talks {
      if talk.lines.contains(where: { locked.contains($0.id) }) { revised.append(talk); continue }
      var changed = false
      for j in talk.lines.indices where talk.lines[j].hasAudio &&
        PhonePolicy.expired(age: now.timeIntervalSince(talk.lines[j].start), days: newDays) {
        ids.insert(talk.lines[j].audioKey)
        talk.lines[j].hasAudio = false
        changed = true
      }
      if changed {
        let published = talk.admitted
        talk.lines.removeAll { !$0.hasAudio && ((!published && !$0.manual) || $0.text?.isEmpty != false) }
        talk.discardDerivedVoices()
      }
      if talk.lines.isEmpty { ids.insert(talk.key); continue }
      if scanQueue && !damaged && owner != nil && !talk.speakers.isEmpty && !pending.contains(talk.session) && now.timeIntervalSince(talk.end) > 600 {
        talk.discardDerivedVoices()
        changed = true
      }
      revised.append(talk)
      if changed { updates.append(talk) }
    }
    if !ids.isEmpty || !updates.isEmpty || newDays != days {
      try vault.transaction {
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

  // Recent removal happens only after the recorder has sealed its last input.
  // Remove whole overlapping utterances so no deleted phrase remains playable.
  func erase(_ selection: Erasure) throws {
    // Only the last conversation can still grow. Classify its sealed tail with
    // the normal grouping rules before erasing, without transcribing it. A later
    // conversation (even in the same session) has its own ID and must survive.
    if case .conversation(let id) = selection {
      while let last = talks.last, last.id == id, !last.speakers.isEmpty {
        guard try analyzeNext(activeRun: nil, joining: last) else { break }
      }
    }
    var revised: [Conversation] = []
    var updates: [Conversation] = []
    var ids = Set<String>()
    var erased = Set<UUID>()
    var affectedTalks = Set<UUID>()
    for var talk in talks {
      let affected = talk.lines.filter { selection.matches(talk: talk.id, end: $0.end) }
      if !affected.isEmpty {
        ids.formUnion(affected.map(\.audioKey))
        erased.formUnion(affected.map(\.id))
        affectedTalks.insert(talk.id)
        let talkID = talk.id
        talk.activityDescription = nil
        talk.lines.removeAll { selection.matches(talk: talkID, end: $0.end) }
        talk.discardDerivedVoices()
        if talk.lines.isEmpty { ids.insert(talk.key); continue }
        updates.append(talk)
      }
      revised.append(talk)
    }
    var retained: [Date] = []
    if case .since(let cutoff) = selection {
      for key in try vault.keys("take/") {
        let take = try vault.require(Take.self, key)
        if take.end > cutoff { ids.insert(key) }
        else if days > 0, take.isReadable { retained.append(take.start) }
      }
    }
    try vault.transaction {
      try SegmentLedger.requireUnlocked(erased, vault: vault)
      for id in erased { try vault.remove(SegmentCapture.key(id)) }
      try PhoneLedger.erased(erased, vault: vault)
      try vault.intelligenceErase(affectedTalks)
      try StorageLedger.recordErasure(vault: vault, lineIDs: Array(erased))
      for id in ids { try vault.remove(id) }
      for talk in updates { try vault.put(talk, talk.key) }
    }
    talks = revised
    if case .since = selection { queuedStarts = retained.sorted()[...] }
    try vault.checkpoint()
  }
}

enum Erasure {
  case conversation(UUID)
  case since(Date)

  func matches(talk: UUID, end: Date) -> Bool {
    switch self {
    case .conversation(let id): return id == talk
    case .since(let cutoff): return end > cutoff
    }
  }
}
