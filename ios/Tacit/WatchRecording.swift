import CryptoKit
import Foundation

/// Backups, including previously shipped readers, keep the conversation and
/// session UUIDs. Use an application-defined UUIDv8 over the complete random
/// memo ID so the source survives a restore without a new archive field.
/// This is a classification, never proof that a transfer was authorised.
struct WatchRecording: Equatable {
  let interrupted: Bool
  static let pending = "watch.pending"
  static let preserved = "watch.audio"

  /// Calculating the end again from segmented durations can round a zero
  /// gap up or a 120-second gap down. Keep the authenticated sample endpoint
  /// only as long as the row containing the last sample survives.
  struct Tail: Codable {
    let line: UUID
    let end: Date
  }

  /// Clock proximity alone doesn't establish that two clips were one take.
  /// File delivery can be out of order and either side can be removed later.
  /// Only join retained, visible neighbours that the watch explicitly linked.
  static func gaps(in talks: [Conversation], vault: Vault) throws -> [CaptureGap] {
    let prior = talks.filter { $0.watchTail != nil && $0.isPrivate != true &&
      $0.watchRecording?.interrupted == true }
    guard !prior.isEmpty else { return [] }
    let privateSessions = Set(talks.lazy.filter { $0.isPrivate == true }.map(\.session))
    var phone = [UUID: Date]()
    for item in try WatchContinuation.saved(in: vault) where !privateSessions.contains(item.session) {
      phone[item.event] = item.start
    }
    var watch = [UUID: Date]()
    for talk in talks where talk.isPrivate != true && !talk.lines.isEmpty {
      if let id = talk.linkedWatchMemo, talk.watchRecording != nil { watch[id] = talk.start }
    }
    return prior.compactMap { source in
      guard let prior = source.linkedWatchInterruption, let next = watch[source.id] ?? phone[prior.event],
            next > prior.end, next.timeIntervalSince(prior.end) < 120 else { return nil }
      return CaptureGap(id: prior.event, start: prior.end, end: next, reason: watch[source.id] == nil ? .handoff : .watch)
    }
  }

  func session(for id: UUID) -> UUID {
    let domain = interrupted ? "interrupted" : "complete"
    let bytes = Data("top.jinso.tacit/wrist/v1/\(domain)/\(id.uuidString)".utf8)
    var uuid = Array(SHA256.hash(data: bytes).prefix(16))
    uuid[6] = (uuid[6] & 0x0f) | 0x80
    uuid[8] = (uuid[8] & 0x3f) | 0x80
    return uuid.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)) }
  }

  static func origin(id: UUID, session: UUID) -> Self? {
    guard session.uuid.6 >> 4 == 8 else { return nil }
    for interrupted in [false, true] {
      let origin = Self(interrupted: interrupted)
      if origin.session(for: id) == session { return origin }
    }
    return nil
  }
}

extension SpokenLine {
  var needsWatchAnalysis: Bool { hasAudio && !failed && !heldLocally && cluster == WatchRecording.pending }

  func permitsRecognition(admitted: Bool) -> Bool {
    if heldLocally { return manual }
    return cluster != WatchRecording.pending && (manual || (!requiresConfirmation && (matched || admitted)))
  }
}

extension Conversation {
  var watchRecording: WatchRecording? { WatchRecording.origin(id: id, session: session) }

  /// Published conversations retain their sentence-by-sentence listening
  /// scope. An offline memo is one deliberate recording, even when stored in
  /// several chunks. Only offer full playback when every chunk is available.
  var continuousPlaybackIDs: [UUID] {
    let visible = transcript
    return visible.isEmpty ? watchMemoPlaybackIDs : visible.filter(\.canPlay).map(\.id)
  }

  var watchMemoPlaybackIDs: [UUID] {
    guard watchRecording != nil, lines.allSatisfy(\.canPlay),
          zip(lines, lines.dropFirst()).allSatisfy({
            abs($1.start.timeIntervalSince($0.end)) <= 0.5 / Double(PCM.rate)
          }) else { return [] }
    return lines.map(\.id)
  }

  var pendingWatchAudio: Bool {
    watchRecording != nil && lines.contains(where: \.needsWatchAnalysis)
  }
}

/// Not-yet-analysed rows are fixed-size containers, not phrases. An arbitrary
/// 30 s boundary must not decide how much earlier audio is erased. A watch
/// clock can also be ahead of the phone, leaving samples after the cut.
struct WatchAudioSlice {
  let source: SpokenLine
  let kept: SpokenLine
  private let frames: Range<Int>

  static func position(_ date: Date, from start: Date, count: Int, rounding: FloatingPointRoundingRule) -> Int {
    let frame = date.timeIntervalSince(start) * Double(PCM.rate)
    if frame <= 0 { return 0 }
    if frame >= Double(count) { return count }
    // Date loses a small fraction of a sample at contemporary epochs.
    if abs(frame - frame.rounded()) < 0.005 { return Int(frame.rounded()) }
    return Int(frame.rounded(rounding))
  }

  static func outside(_ cut: Range<Date>, start: Date, count: Int) -> [Range<Int>] {
    let first = position(cut.lowerBound, from: start, count: count, rounding: .down)
    let last = position(cut.upperBound, from: start, count: count, rounding: .up)
    return [0..<first, last..<count].filter { !$0.isEmpty }
  }

  static func retaining(_ line: SpokenLine, outside cut: Range<Date>, at now: Date, days: Int) throws -> [Self] {
    // The replacement starts later. Never use that newer timestamp to
    // resurrect an expired source or to renew its manual consent.
    guard now <= line.audioDeadline(days: days) else { return [] }
    // Old versions also persisted punctuation-only results. Neither those
    // nor an empty failed attempt supply a sentence boundary. A user edit
    // or a real word still follows the whole-utterance deletion rule.
    guard line.canPlay, line.textCorrection == nil,
          SpokenLine.recognizedText(line.originalText ?? "").isEmpty,
          line.cluster.isEmpty || line.cluster == WatchRecording.pending || line.cluster == WatchRecording.preserved else { return [] }
    // Watch archives do not store live cluster identifiers. Keep the
    // surviving samples local and require a new request to recognize them.
    let cluster = line.cluster.isEmpty ? WatchRecording.preserved : line.cluster
    guard line.duration > 0, line.duration <= 30 else { throw LocalError.unreadableTake }
    let count = Int((line.duration * Double(PCM.rate)).rounded())
    return outside(cut, start: line.start, count: count).map { frames in
      let start = line.start.addingTimeInterval(Double(frames.lowerBound) / Double(PCM.rate))
      var kept = SpokenLine(id: UUID(), start: start, duration: Double(frames.count) / Double(PCM.rate),
                            cluster: cluster, audioHold: line.audioHold, manual: !line.cluster.isEmpty && line.manual,
                            failed: line.failed || line.originalText != nil)
      if PhonePolicy.expired(age: now.timeIntervalSince(line.start), days: days) {
        kept.retireVoice(admitted: false)
      }
      return Self(source: line, kept: kept, frames: frames)
    }
  }

  func save(_ vault: Vault) throws {
    let pcm = try vault.require(PCM.self, source.audioKey)
    guard pcm.hasFrames, pcm.count >= frames.upperBound, pcm.seconds == source.duration else { throw LocalError.unreadableTake }
    let bytes = pcm.bytes.subdata(in: (frames.lowerBound * 2)..<(frames.upperBound * 2))
    try vault.put(PCM(bytes: bytes), kept.audioKey)
  }
}

extension Library {
  private static let recipientKey = "watch/recipient"
  private static let receipts = "watch/received/"
  private static let removals = "watch/removed/"

  private func watchKey(create: Bool) throws -> Curve25519.KeyAgreement.PrivateKey {
    if let bytes = try vault.load(Data.self, Self.recipientKey) {
      return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: bytes)
    }
    guard create, try vault.keys(Self.receipts, limit: 1).isEmpty,
          try vault.keys(Self.removals, limit: 1).isEmpty else { throw LocalError.key }
    let key = Curve25519.KeyAgreement.PrivateKey()
    try vault.put(key.rawRepresentation, Self.recipientKey)
    return key
  }

  func watchPublicKey() throws -> Data { try watchKey(create: true).publicKey.rawRepresentation }

  // A resend always lands in a fresh directory. Inspect the small headers
  // once per batch, so a damaged one cannot permanently block recent erase.
  func unreadableWatchHeaders(in folders: [URL]) -> [URL] {
    guard !folders.isEmpty, let key = try? watchKey(create: false) else { return [] }
    return folders.filter { (try? WatchInbox.header(in: $0).open(using: key)) == nil }
  }

  func verifiedWatchManifest(_ envelope: WristEnvelope, receipt: WristReceipt) throws -> WristManifest {
    let manifest = try envelope.open(using: watchKey(create: false))
    guard try watchStatus(manifest, now: .now, inquiry: receipt.inquiry) == receipt else { throw LocalError.changed }
    return manifest
  }

  func hasLocalWatchRecordings() -> Bool {
    if talks.contains(where: { $0.watchRecording != nil }) { return true }
    guard let watchInbox else { return false }
    // A temporarily inaccessible inbox does not rule out a second copy.
    return (try? watchInbox.hasDeliveredAudio()) ?? true
  }

  private func watchResolution(_ manifest: WristManifest) throws -> WristReceipt? {
    let marker = Self.receipts + manifest.id.uuidString
    let receipt = manifest.receipt(.saved)
    if let previous = try vault.load(Data.self, marker) {
      guard previous == receipt.proof else { throw LocalError.changed }
      return receipt
    }
    if let previous = try vault.load(Data.self, Self.removals + manifest.id.uuidString) {
      let removed = manifest.receipt(.removed)
      guard previous == removed.proof else { throw LocalError.changed }
      return removed
    }
    return nil
  }

  private func watchStatus(_ manifest: WristManifest, now: Date, inquiry: UUID? = nil) throws -> WristReceipt? {
    if let resolution = try watchResolution(manifest) { return resolution }
    guard manifest.start.timeIntervalSince1970 > 0, manifest.start.addingTimeInterval(manifest.duration) <= now.addingTimeInterval(600)
    else { return manifest.receipt(.retry) }
    guard !PhonePolicy.expired(age: now.timeIntervalSince(manifest.start), days: days) else {
      return manifest.receipt(.expired, inquiry: inquiry, retention: days)
    }
    return nil
  }

  func checkWatch(_ inquiry: WristInquiry, now: Date = .now) throws -> WristReceipt {
    let manifest = try inquiry.envelope.open(using: watchKey(create: false))
    return try watchStatus(manifest, now: now, inquiry: inquiry.token) ?? manifest.receipt(.missing, inquiry: inquiry.token)
  }

  /// A WC file callback, a successful move and a transfer completion are all
  /// too early to acknowledge. Publish the completed audio rows, talk and
  /// receipt atomically. A replay after erasure only re-sends the receipt.
  func receiveWatch(_ envelope: WristEnvelope, file: URL, now: Date? = nil) async throws -> WristReceipt {
    guard !receivingWatch else { throw LocalError.unavailable }
    receivingWatch = true
    defer { receivingWatch = false }
    let manifest = try envelope.open(using: watchKey(create: false))
    if let reply = try watchStatus(manifest, now: now ?? .now) {
      if try WatchImport.checkpoint(vault)?.proof == manifest.receipt(.saved).proof {
        try WatchImport.recover(vault, protecting: talks)
      }
      return reply
    }
    let marker = Self.receipts + manifest.id.uuidString
    let receipt = manifest.receipt(.saved)
    let talk: Conversation
    do {
      var transfer = try WatchImport(manifest, file: file, in: vault, protecting: talks)
      defer { transfer.close() }
      while try autoreleasepool(invoking: { try transfer.appendNext(in: vault) }) {
        await Task.yield()
        try Task.checkCancellation()
        // A concurrent recent deletion owns its tombstones and retained
        // fragments. Never republish a stale copy of the original afterward.
        if try vault.keys(WatchImport.pendingKey, limit: 1).isEmpty {
          if let reply = try watchResolution(manifest) { return reply }
          throw LocalError.storage
        }
      }
      if let reply = try watchStatus(manifest, now: now ?? .now) {
        try WatchImport.recover(vault, protecting: talks)
        return reply
      }
      talk = transfer.talk
      try vault.transaction {
        guard try vault.load(Conversation.self, talk.key) == nil else { throw LocalError.changed }
        try vault.put(talk, talk.key)
        try vault.put(receipt.proof, marker)
        try WatchImport.clear(vault)
      }
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      try WatchImport.recover(vault, protecting: talks)
      throw error
    }
    // Leave the last phone conversation at the tail for live mic grouping.
    talks.insert(talk, at: 0)
    return receipt
  }

  /// Prepare sealed watch fragments while the phone records a new session.
  /// Each write holds the vault only for its own row. A concurrent import
  /// can win and publish first, in which case the ordinary erasure owns it.
  func prepareWatchCut(_ selection: Erasure, through now: Date = .now, checkedAt: Date? = nil) async throws -> WatchCut {
    var plan = WatchCut(through: now, checkedAt: checkedAt)
    guard case .since(let cutoff) = selection, cutoff < now, let watchInbox else { return plan }
    try watchInbox.finishErasure(vault)
    let files = try watchInbox.delivered()
    guard !files.isEmpty else { return plan }
    let recipient = try watchKey(create: false)
    do {
      for (folder, envelope) in files {
        let memo = try envelope.open(using: recipient)
        let end = memo.start.addingTimeInterval(memo.duration)
        guard memo.start < now, cutoff < end, plan.parts[memo.id] == nil,
              try watchResolution(memo) == nil,
              !PhonePolicy.expired(age: plan.checkedAt.timeIntervalSince(memo.start), days: days) else { continue }
        guard memo.start.timeIntervalSince1970 > 0, end <= plan.checkedAt.addingTimeInterval(600) else { throw LocalError.unreadableTake }
        let ranges = WatchAudioSlice.outside(cutoff..<now, start: memo.start, count: memo.frames)
        guard !ranges.isEmpty else { continue }
        var cut = try WatchImport(memo, file: folder.appending(path: "voice.sealed"), in: vault, protecting: talks, keeping: ranges)
        defer { cut.close() }
        let key = WatchCut.prefix + UUID().uuidString
        try vault.put(cut.ids, key)
        plan.keys.append(key)
        while try autoreleasepool(invoking: { try cut.appendNext(in: vault, checkpoint: false) }) {
          await Task.yield()
          try Task.checkCancellation()
        }
        plan.parts[memo.id] = WatchCut.Part(proof: memo.receipt(.removed).proof, ranges: ranges, conversation: cut.talk, key: key)
      }
      return plan
    } catch {
      try plan.discardUnused(in: vault, protecting: talks)
      throw error
    }
  }

  func abandonWatchCut(_ plan: WatchCut) throws {
    try plan.discardUnused(in: vault, protecting: talks)
  }

  /// Runs within the same transaction as the phone's recent deletion. Scope
  /// the tombstone to each authenticated, locally staged recording. A future
  /// file with the same timestamp, or a watch-only copy, is outside this cut.
  func eraseWatchInbox(_ inbox: WatchInbox, since cutoff: Date, plan: WatchCut) throws
    -> (kept: [Conversation], interruptions: Set<UUID>) {
    let now = plan.through
    // Preparing the retained ranges yields to capture and can cross a
    // retention boundary. Recheck the original start before publishing.
    let freshness = max(plan.checkedAt, Date())
    let files = try inbox.delivered()
    guard !files.isEmpty, cutoff < now else { return ([], []) }
    let recipient = try watchKey(create: false)
    var kept = [Conversation]()
    var interruptions = Set<UUID>()
    var cleanup = [UUID]()
    for (directory, envelope) in files {
      let manifest = try envelope.open(using: recipient)
      let end = manifest.start.addingTimeInterval(manifest.duration)
      guard manifest.start < now, end > cutoff else { continue }
      guard let folder = UUID(uuidString: directory.deletingPathExtension().lastPathComponent) else { throw LocalError.damaged }
      cleanup.append(folder)
      // A duplicate of a committed memo already has a durable receipt. Its
      // visible rows are handled by the ordinary conversation erasure.
      if try watchResolution(manifest) != nil { continue }
      guard manifest.start.timeIntervalSince1970 > 0, end <= plan.checkedAt.addingTimeInterval(600) else { throw LocalError.unreadableTake }
      let removed = manifest.receipt(.removed)
      try vault.put(removed.proof, Self.removals + manifest.id.uuidString)
      if manifest.interrupted, let event = manifest.interruption { interruptions.insert(event) }

      // Before detection there is no utterance boundary to extrapolate.
      // Preserve only complete samples outside the requested interval.
      if PhonePolicy.expired(age: freshness.timeIntervalSince(manifest.start), days: days) { continue }
      let ranges = WatchAudioSlice.outside(cutoff..<now, start: manifest.start, count: manifest.frames)
      guard !ranges.isEmpty else { continue }
      // Reject a changed source or a new overlapping partial delivery.
      // Never approximate the boundary or decode a long file under the lock.
      guard let part = plan.parts[manifest.id], part.proof == removed.proof, part.ranges == ranges,
            try vault.load([UUID].self, part.key) == part.conversation.lines.map(\.id) else { throw LocalError.changed }
      let talk = part.conversation
      try vault.put(talk, talk.key)
      try vault.remove(part.key)
      kept.append(talk)
    }
    if let folder = try WatchImport.checkpoint(vault)?.folder {
      if cleanup.contains(folder) { try WatchImport.recover(vault, protecting: talks) }
    } else if !receivingWatch {
      try WatchImport.recover(vault, protecting: talks)
    }
    if !cleanup.isEmpty { try vault.put(cleanup, WatchInbox.cleanupKey) }
    return (kept, interruptions)
  }

  /// Process one bounded window. A watch memo is one user-initiated session,
  /// even if phone audio overlaps it or it arrives days later. Keep all of the
  /// original samples, including phrases the ambient detector didn't mark.
  func analyzeWatch(speech: () throws -> SpeechEngine, threshold: Double) throws -> Bool {
    let playing = playingMemo
    guard let i = talks.firstIndex(where: { $0.id != playing && $0.pendingWatchAudio }) else { return false }
    var talk = talks[i]
    guard let j = talk.lines.firstIndex(where: \.needsWatchAnalysis)
    else { return false }
    let first = talk.lines[j]
    if try retireExpiredEvidence(in: talk) { return true }
    func flag(_ index: Int) throws -> Bool {
      var unchanged = talks[i]
      unchanged.lines[index].failed = true
      try vault.put(unchanged, unchanged.key)
      talks[i] = unchanged
      return true
    }
    guard let audio = try vault.recording(PCM.self, first.audioKey), audio.hasFrames,
          audio.count <= PCM.rate * 30 else { return try flag(j) }
    let engine = try speech()
    var bytes = audio.bytes
    var end = j + 1
    func continues(_ index: Int) -> Bool {
      guard talk.lines.indices.contains(index) else { return false }
      let next = talk.lines[index]
      return next.needsWatchAnalysis && next.manual == first.manual && next.audioHold == first.audioHold &&
        abs(next.start.timeIntervalSince(talk.lines[index - 1].end)) <= 0.5 / Double(PCM.rate)
    }
    if bytes.count < PCM.rate * 30 * 2, continues(end) {
      guard let next = try vault.recording(PCM.self, talk.lines[end].audioKey), next.hasFrames,
            next.count <= PCM.rate * 30 else { return try flag(end) }
      bytes.append(next.bytes)
      end += 1
    }
    let result: Detection
    do { result = try engine.detect(PCM(bytes: bytes).samples, final: !continues(end)) }
    catch SpeechSetupError.needed { throw SpeechSetupError.needed }
    catch { return try flag(j) }
    guard (1...bytes.count / 2).contains(result.consumed) else { return try flag(j) }

    var replacements = [(SpokenLine, PCM)]()
    func add(_ span: Range<Int>, voice: Range<Int>? = nil, cluster: String) {
      guard !span.isEmpty else { return }
      let start = first.start.addingTimeInterval(Double(span.lowerBound) / Double(PCM.rate))
      let line = SpokenLine(id: UUID(), start: start, duration: Double(span.count) / Double(PCM.rate),
                            cluster: cluster, audioHold: first.audioHold, manual: first.manual, watchSpeechFrames: voice?.count)
      replacements.append((line, PCM(bytes: bytes.subdata(in: (span.lowerBound * 2)..<(span.upperBound * 2)))))
    }
    func retain(_ range: Range<Int>, as cluster: String) {
      let limit = PCM.rate * 30
      if cluster == WatchRecording.preserved && range.count > limit {
        // Use the same cut as a direct desktop import. Never look into
        // pending input or a neighbouring clip with different consent.
        let clips = SpeechWindow.preservedRanges(range, limit: limit) { part in
          PCM(bytes: bytes.subdata(in: (part.lowerBound * 2)..<(part.upperBound * 2))).samples
        }
        for clip in clips { add(clip, cluster: cluster) }
      } else {
        for start in stride(from: range.lowerBound, to: range.upperBound, by: limit) {
          add(start..<min(range.upperBound, start + limit), cluster: cluster)
        }
      }
    }
    var cursor = 0
    for phrase in result.phrases {
      let interval = phrase.interval
      guard !interval.isEmpty, interval.lowerBound >= cursor, interval.upperBound <= result.consumed,
            (0...(interval.lowerBound - cursor)).contains(phrase.leadingSamples) else { return try flag(j) }
      let seconds = Double(interval.count) / Double(PCM.rate)
      let cluster = talk.assignSpeaker(phrase.vector, seconds: seconds)
      let lower = interval.lowerBound - cursor <= PCM.rate ? cursor : phrase.recording.lowerBound
      retain(cursor..<lower, as: WatchRecording.preserved)
      let tail = result.consumed - interval.upperBound
      // Keep a short release with the last utterance, within the phone's
      // existing one-second allowance for playback padding.
      let includeTail = interval.upperBound == result.phrases.last?.interval.upperBound &&
        tail + interval.lowerBound - lower <= PCM.rate
      cursor = includeTail ? result.consumed : interval.upperBound
      add(lower..<cursor, voice: interval, cluster: cluster)
    }
    retain(cursor..<result.consumed, as: WatchRecording.preserved)
    retain(result.consumed..<(bytes.count / 2), as: WatchRecording.pending)
    let original = talk.lines[j..<end]
    // Analysis replaces row IDs but accounts for every sample, including
    // silence and the unfinished tail. Both recording edges remain intact.
    let resumed = talk.linkedWatchMemo
    let interrupted = talk.linkedWatchInterruption
    talk.lines.replaceSubrange(j..<end, with: replacements.map(\.0))
    talk.resumedFromWatch = resumed
    if let interrupted { talk.bindWatchInterruption(interrupted.event, at: interrupted.end) }
    // Detection can outlive an earlier preview's deadline. Retry from the
    // retained rows if the underlying recording changed during that work.
    if try retireExpiredEvidence(in: talks[i]) { return true }
    talk.identify(using: owner, threshold: threshold)
    // A request may have arrived during detection. Keep its source IDs.
    guard playingMemo != talk.id else { return false }
    try vault.transaction {
      try SegmentLedger.requireUnlocked(Set(original.map(\.id)), vault: vault)
      for line in original { try vault.remove(line.audioKey) }
      for (line, audio) in replacements { try vault.put(audio, line.audioKey) }
      try vault.put(talk, talk.key)
    }
    talks[i] = talk
    return true
  }
}
