import Foundation
import Synchronization

struct StorageLedger: Codable {
  static let key = "storage/ledger"
  var source = UUID()
  var generation = 0
  var observed = Set<UUID>()
  var removed = Set<UUID>()
  var imported = [UUID: Int]()

  mutating func erase(_ ids: Set<UUID>) throws {
    let additional = ids.subtracting(removed)
    guard !additional.isEmpty else { return }
    guard generation < Int.max - 1 else { throw StorageError.invalid }
    generation += 1
    observed.subtract(additional)
    removed.formUnion(additional)
  }

  // Call within the same Vault transaction that deletes the corresponding text.
  static func recordErasure(vault: Vault, lineIDs: [UUID]) throws {
    guard !lineIDs.isEmpty else { return }
    var ledger = try vault.load(Self.self, key) ?? Self()
    try ledger.erase(Set(lineIDs))
    try vault.put(ledger, key)
  }

  // An audio-only purge is not a text deletion. Retire these observations
  // atomically with the clips, without changing the generation or tombstones.
  static func forgetUnpublished(_ ids: Set<UUID>, in vault: Vault) throws {
    guard !ids.isEmpty, var ledger = try vault.load(Self.self, key),
          !ledger.observed.isDisjoint(with: ids) else { return }
    ledger.observed.subtract(ids)
    try vault.put(ledger, key)
  }
}

// A transport retry and a coordinated folder write may run off the library
// actor. Both can check the same in-memory policy at the point of the write.
final class StorageAudioPolicy: Sendable {
  private let invalidated = Atomic(false)
  func invalidate() { invalidated.store(true, ordering: .releasing) }
  var isCurrent: Bool { !invalidated.load(ordering: .acquiring) }
}

struct StorageCloudPlan {
  let text: StoragePayload
  let audio: [UUID]
  // The local extension never lengthens the window for exporting a byte.
  let policy: StorageAudioPolicy
  let audioDeadline: Date?

  func checkAudioWindow() throws {
    guard !audio.isEmpty else { return }
    guard policy.isCurrent, Date() <= (audioDeadline ?? .distantFuture) else { throw StorageError.changed }
  }
}

struct StorageLocalPreview: Equatable {
  let lines: Int
  let clips: Int
  // Stop as soon as the file cannot fit. No need to decode the rest of a long recording.
  let contentBytes: Int?
  var exceedsLimit: Bool { contentBytes == nil }
}

struct StorageImportResult: Equatable {
  let imported: Int
  let skipped: Int
  let audio: Int
}

struct StorageCleanupPreview: Equatable {
  fileprivate let sizes: [UUID: Int64]
  var ids: Set<UUID> { Set(sizes.keys) }
  var bytes: Int64 { sizes.values.reduce(0, +) }
}

struct StorageCleanupResult: Equatable {
  let bytes: Int64
  let compacted: Bool
}


extension Library {
  private func storageLedger() throws -> StorageLedger {
    var ledger = try vault.load(StorageLedger.self, StorageLedger.key) ?? StorageLedger()
    let live = try Set(talks.flatMap { $0.lines.map(\.id) }).union(weChatRowIDs())
    try ledger.erase(ledger.observed.subtracting(live))
    return ledger
  }

  private func storageRecord(_ talk: Conversation, includeAudio: Bool, at now: Date,
                             budget: inout Int, audio: (SpokenLine) throws -> Data? = { _ in nil }) throws -> StorageRecord? {
    let lines = talk.transcript.filter { !$0.failed && $0.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false }
    guard !lines.isEmpty else { return nil }
    let original = lines.compactMap(\.text)
    let individual = original.map(StorageLine.redact)
    let acrossLines = StorageLine.redact(original.joined(separator: "\n")) != individual.joined(separator: "\n")
    let texts = acrossLines ? Array(repeating: "[已脱敏:凭据]", count: lines.count) : individual
    let raw = lines.map { $0.originalText ?? $0.text ?? "" }
    let sanitized = raw.map(StorageLine.redact)
    let rawSpansLines = StorageLine.redact(raw.joined(separator: "\n")) != sanitized.joined(separator: "\n")
    // A redaction anywhere in confirmed speech blocks exporting that conversation's audio.
    let redacted = rawSpansLines || (texts + sanitized).contains { $0.contains("[已脱敏:") }
    let allowed = includeAudio && !redacted
    let exported = try lines.indices.map { i in
      let line = lines[i], text = texts[i]
      let prior = !rawSpansLines && !acrossLines && !sanitized[i].isEmpty && sanitized[i] != text ? sanitized[i] : nil
      let pcm: Data?
      if allowed, line.canPlay, !line.heldLocally, !PhonePolicy.expired(age: now.timeIntervalSince(line.start), days: days) {
        pcm = try audio(line)
      } else { pcm = nil }
      budget -= text.utf8.count + (pcm?.count ?? 0) + (prior?.utf8.count ?? 0)
      guard budget >= 0 else { throw StorageError.tooLarge }
      let speaker = talk.effectiveSpeaker(for: line)
      var number: Int?
      if case .numbered(_, let value) = speaker { number = value }
      return StorageLine(id: line.id, start: line.start, duration: line.duration,
                         text: text, mine: speaker == .me, number: number, pcm: pcm,
                         speakerName: talk.speakerName(speaker), original: prior, importedID: line.importedID)
    }
    let description = talk.activityDescription.map(StorageLine.redact)
    budget -= description?.utf8.count ?? 0
    guard budget >= 0 else { throw StorageError.tooLarge }
    return StorageRecord(id: talk.id, session: talk.session, isPrivate: talk.isPrivate == true,
                         excluded: talk.excludedFromSummary == true, pinned: talk.pinned == true, lines: exported, activityDescription: description)
  }

  func storageSnapshot(includePrivate: Bool, includeAudio: Bool, at now: Date = Date()) throws -> StoragePayload {
    try storageSnapshot(includePrivate: includePrivate, includeAudio: includeAudio, at: now) {
      try vault.require(PCM.self, $0.audioKey).bytes
    }.payload
  }

  // A preview is a read. It cannot make a future deletion look like a change to a published backup.
  // Assess exactly the same sanitized text and eligible clips as the writer. A stored row may be
  // compressed and the playback lead-in can make the decoded length differ from speech duration.
  func storageLocalPreview(at now: Date = Date()) async throws -> StorageLocalPreview {
    var clips = Set<UUID>()
    let (payload, textBytes) = try storageSnapshot(includePrivate: true, includeAudio: true, at: now, track: false) { line in
      clips.insert(line.id)
      return nil
    }
    let count = payload.summary.lines
    var total = textBytes
    for record in payload.records {
      for line in record.lines where clips.contains(line.id) {
        try Task.checkCancellation()
        let bytes = try storageCloudClip(line.id)
        try line.checkAudio(bytes)
        total += bytes.count
        if total > StorageArchive.contentLimit { return StorageLocalPreview(lines: count, clips: clips.count, contentBytes: nil) }
        await Task.yield()
      }
    }
    return StorageLocalPreview(lines: count, clips: clips.count, contentBytes: total)
  }

  // The cloud path keeps just the eligible IDs. Open each immutable audio row
  // only when its block is ready to upload, outside the capture transaction.
  func storageCloudPlan(at now: Date = Date()) throws -> StorageCloudPlan {
    var ids: [UUID] = []
    var earliest: Date?
    let text = try storageSnapshot(includePrivate: true, includeAudio: true, at: now) { line in
      ids.append(line.id)
      earliest = min(earliest ?? line.start, line.start)
      return nil
    }
    let deadline = days > 0 ? earliest?.addingTimeInterval(Double(days) * 86_400) : nil
    return StorageCloudPlan(text: text.payload, audio: ids, policy: backupPolicy, audioDeadline: deadline)
  }

  func storageCloudClip(_ id: UUID) throws -> Data {
    try vault.require(PCM.self, "audio/\(id)").bytes
  }

  func storageVerifyCloud(_ plan: StorageCloudPlan) throws {
    try plan.checkAudioWindow()
    try storageVerify(plan.text)
    let current = try storageCloudPlan()
    guard Set(plan.audio).isSubset(of: Set(current.audio)) else { throw StorageError.changed }
  }

  private func storageSnapshot(includePrivate: Bool, includeAudio: Bool, at now: Date, track: Bool = true,
                               audio: (SpokenLine) throws -> Data?) throws -> (payload: StoragePayload, contentBytes: Int) {
    var ledger = try storageLedger()
    var budget = StorageArchive.contentLimit
    var records: [StorageRecord] = []
    let pending = includeAudio ? try storagePendingConversations() : []
    let active = includeAudio ? try storageActiveConversation(capturing: false, at: now) : nil
    for talk in try unlockedTalks() where includePrivate || talk.isPrivate != true {
      try Task.checkCancellation()
      // A conversation with live input or a recognition backlog only contributes saved text.
      let watch = talk.watchRecording != nil
      let unfinished = talk.lines.contains { line in
        guard line.hasAudio else { return false }
        if line.failed || line.needsWatchAnalysis { return true }
        // A completed on-device preview is not a pending job. It still
        // stays out of the published transcript used by storageRecord.
        if line.hasUsableText { return false }
        // An unrequested clip is not a job in the queue. storageRecord
        // reads only published lines, even in a partially confirmed memo.
        if line.cluster == WatchRecording.preserved && !watch { return true }
        return line.permitsRecognition(admitted: talk.admitted)
      }
      let safeAudio = includeAudio && !unfinished && talk.id != active && !pending.contains(talk.id)
      if let record = try storageRecord(talk, includeAudio: safeAudio, at: now, budget: &budget, audio: audio) {
        records.append(record)
        ledger.observed.formUnion(record.lines.map(\.id))
      }
    }
    let stamp = StorageStamp(source: ledger.source, generation: ledger.generation, created: now,
                             removed: includeAudio ? ledger.removed.sorted { $0.uuidString < $1.uuidString } : [])
    let messages = try weChatEntries(includePrivate: includePrivate).map { $0.forArchive() }
    ledger.observed.formUnion(messages.map(\.id))
    let payload = StoragePayload(stamp: stamp, records: records, messages: messages)
    let size = try payload.check(allowAudio: includeAudio)
    if track { try vault.put(ledger, StorageLedger.key) }
    return (payload, size)
  }

  func storageGeneration() throws -> (source: UUID, generation: Int) {
    let ledger = try storageLedger()
    try vault.put(ledger, StorageLedger.key)
    return (ledger.source, ledger.generation)
  }

  func storageVerify(_ payload: StoragePayload) throws {
    let generation = try storageGeneration()
    guard generation.source == payload.stamp.source, generation.generation == payload.stamp.generation else { throw StorageError.changed }
    if let messages = payload.messages {
      let present = Dictionary(uniqueKeysWithValues: try weChatEntries().map { ($0.id, $0.forArchive()) })
      guard messages.allSatisfy({ present[$0.id] == $0 }) else { throw StorageError.changed }
    }
    var live: [UUID: Conversation] = [:]
    for talk in try unlockedTalks() { live[talk.id] = talk }
    for item in payload.records {
      guard let talk = live[item.id], (talk.isPrivate == true) == item.isPrivate,
            talk.activityDescription.map(StorageLine.redact) == item.activityDescription, (talk.pinned == true) == item.pinned,
            (talk.excludedFromSummary == true) == item.excluded else { throw StorageError.changed }
      var budget = StorageArchive.contentLimit
      guard let sanitized = try storageRecord(talk, includeAudio: false, at: Date(), budget: &budget) else { throw StorageError.changed }
      let texts = Dictionary(sanitized.lines.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      let lines = Dictionary(talk.lines.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      for line in item.lines {
        guard let current = lines[line.id], current.start == line.start, current.duration == line.duration,
              texts[line.id]?.speakerName == line.speakerName, texts[line.id]?.original == line.original,
              texts[line.id]?.text == line.text, texts[line.id]?.mine == line.mine, texts[line.id]?.number == line.number,
              line.pcm == nil || (current.canPlay && !current.heldLocally &&
                                   !PhonePolicy.expired(age: Date().timeIntervalSince(current.start), days: days))
        else { throw StorageError.changed }
      }
    }
  }

  private func storageCheckRecovery(source: UUID, generation: Int, ledger: StorageLedger) throws {
    if ledger.source == source {
      guard generation == ledger.generation else { throw StorageError.changed }
    } else if let known = ledger.imported[source], generation < known {
      throw StorageError.changed
    }
  }

  func storageCheckRecovery(source: UUID, generation: Int) throws {
    try storageCheckRecovery(source: source, generation: generation, ledger: storageLedger())
  }

  func storageAudioForExport(_ payload: StoragePayload) throws -> Set<UUID> {
    let ledger = try storageLedger()
    try storageCheckRecovery(source: payload.stamp.source, generation: payload.stamp.generation, ledger: ledger)
    var permitted = Set<UUID>()
    for record in payload.records {
      guard !record.lines.contains(where: { ledger.removed.contains($0.id) }),
            !StorageLine.redact(record.lines.map(\.text).joined(separator: "\n")).contains("[已脱敏:"),
            !StorageLine.redact(record.lines.map { $0.original ?? $0.text }.joined(separator: "\n")).contains("[已脱敏:") else { continue }
      permitted.formUnion(record.lines.map(\.id))
    }
    return permitted
  }

  func storageRestore(_ payload: StoragePayload, staged: StorageStagedAudio? = nil) throws -> StorageImportResult {
    try payload.check(allowAudio: true)
    var ledger = try storageLedger()
    let source = payload.stamp.source, generation = payload.stamp.generation
    try storageCheckRecovery(source: source, generation: generation, ledger: ledger)

    let existingTalks = Dictionary(uniqueKeysWithValues: talks.indices.map { (talks[$0].id, $0) })
    let locked = try SegmentLedger.lockedLines(vault)
    var updates = [Int: Conversation]()
    var importedLines = 0
    var occupied = try Set(talks.flatMap { $0.lines.map(\.id) }).union(weChatRowIDs())
    // Carry tombstones across transfers, including a later restore from a
    // different phone. Merging an archive never deletes a live local record.
    try ledger.erase(Set(payload.stamp.removed).subtracting(occupied))
    let blocked = ledger.removed
    var existingIDs = try Set(talks.flatMap { $0.lines.map(\.recordID) }).union(weChatRecordIDs())
    var additions: [Conversation] = []
    var recordings: [StorageLine] = []
    var skipped = payload.skippedLegacy
    for record in payload.records {
      let existing = existingTalks[record.id]
      var talk: Conversation
      if let existing {
        talk = talks[existing]
        // Only extend an earlier import. Never admit a live voice cluster or mix
        // different privacy scopes just because a file supplied the same scene ID.
        let known = Dictionary(uniqueKeysWithValues: talk.lines.map { ($0.id, $0.recordID) })
        guard talk.admitted, talk.session == record.session, talk.speakers.isEmpty,
              talk.lines.allSatisfy({ $0.cluster.isEmpty }), locked.isDisjoint(with: known.keys),
              (talk.isPrivate == true) == record.isPrivate, (talk.excludedFromSummary == true) == record.excluded,
              record.lines.contains(where: { known[$0.id] != nil }),
              record.lines.allSatisfy({ line in known[line.id].map { $0 == line.recordID } ?? true }) else {
          skipped += record.lines.count
          continue
        }
      } else {
        talk = Conversation(id: record.id, session: record.session)
        talk.admitted = true
        talk.isPrivate = record.isPrivate
        talk.excludedFromSummary = record.excluded
        talk.pinned = record.pinned
        talk.activityDescription = record.activityDescription.map(StorageLine.redact)
      }
      let originalCount = talk.lines.count
      let original = record.lines.map(\.text)
      let individual = original.map(StorageLine.redact)
      let acrossLines = StorageLine.redact(original.joined(separator: "\n")) != individual.joined(separator: "\n")
      let beforeEdit = record.lines.map { $0.original ?? $0.text }
      let raw = beforeEdit.map(StorageLine.redact)
      let redactedOriginal = StorageLine.redact(beforeEdit.joined(separator: "\n")) != raw.joined(separator: "\n")
      let safeAudio = !acrossLines && !redactedOriginal && !(individual + raw).contains { $0.contains("[已脱敏:") } &&
        !record.lines.contains { blocked.contains($0.id) }
      for (line, safeText) in zip(record.lines, individual) {
        guard !blocked.contains(line.id), !occupied.contains(line.id),
              try vault.load(PCM.self, "audio/\(line.id)") == nil else { skipped += 1; continue }
        guard existingIDs.insert(line.recordID).inserted else { skipped += 1; continue }
        let text = acrossLines ? "[已脱敏:凭据]" : safeText
        let prior = acrossLines || redactedOriginal ? nil : line.original.map(StorageLine.redact)
        let canKeepAudio = safeAudio && prior?.contains("[已脱敏:") != true &&
          !PhonePolicy.expired(age: Date().timeIntervalSince(line.start), days: days)
        let hasAudio = canKeepAudio && (line.pcm != nil || staged?.ids.contains(line.id) == true)
        talk.lines.append(SpokenLine(id: line.id, start: line.start, duration: line.duration, cluster: "",
                                    me: line.mine, number: line.number, hasAudio: hasAudio, originalText: prior ?? text,
                                    textCorrection: prior == nil ? nil : text, importedID: line.importedID))
        if let number = line.number, let name = line.speakerName {
          let participant = "legacy:\(number)"
          if talk.speakerNames?[participant] == nil && talk.localAliasRevisions?[participant] == nil {
            talk.speakerNames = (talk.speakerNames ?? [:]).merging([participant: name]) { current, _ in current }
            talk.localAliasRevisions = (talk.localAliasRevisions ?? [:]).merging([participant: ULID.make(Date())]) { current, _ in current }
          }
        }
        occupied.insert(line.id)
        ledger.observed.insert(line.id)
        if hasAudio { recordings.append(line) }
      }
      guard talk.lines.count > originalCount else { continue }
      talk.preserveLegacyPhoneText()
      importedLines += talk.lines.count - originalCount
      if let existing {
        talk.lines.sort { $0.start < $1.start }
        updates[existing] = talk
      } else {
        if talk.lines.count != record.lines.count { talk.activityDescription = nil }
        additions.append(talk)
      }
    }

    if source != ledger.source { ledger.imported[source] = generation }
    var importedMessages = 0
    try vault.transaction {
      let messages = payload.messages ?? []
      let added = try restoreMessages(messages.filter { !existingIDs.contains($0.wireID) }, blocked: blocked, occupied: &occupied)
      ledger.observed.formUnion(added)
      importedMessages = added.count
      skipped += messages.count - importedMessages
      for line in recordings {
        try Task.checkCancellation()
        try autoreleasepool {
          guard let bytes = try line.pcm ?? staged?.bytes(line.id) else { throw StorageError.invalid }
          try line.checkAudio(bytes)
          try vault.put(PCM(bytes: bytes), "audio/\(line.id)")
        }
      }
      try Task.checkCancellation()
      try vault.intelligenceErase(Set(updates.values.map(\.id)))
      for talk in updates.values { try vault.put(talk, talk.key) }
      for talk in additions { try vault.put(talk, talk.key) }
      try Task.checkCancellation()
      try vault.put(ledger, StorageLedger.key)
    }
    for (index, talk) in updates { talks[index] = talk }
    if !additions.isEmpty { talks.insert(contentsOf: additions, at: 0) }
    if importedMessages > 0 { messagesChanged() }
    return StorageImportResult(imported: importedLines + importedMessages, skipped: skipped, audio: recordings.count)
  }

  private func storagePendingConversations() throws -> Set<UUID> {
    var starts: [UUID: [Date]] = [:]
    for key in try vault.keys("take/") {
      try Task.checkCancellation()
      let take = try vault.require(StorageTake.self, key)
      starts[take.session, default: []].append(take.start)
    }
    let ordered = starts.mapValues { $0.sorted() }
    var protected = Set<UUID>()
    for talk in talks {
      guard !talk.lines.isEmpty, let dates = ordered[talk.session] else { continue }
      // A continuous recording session can span days. Pending input only
      // protects conversations it can still overlap or extend.
      var low = dates.startIndex
      var high = dates.endIndex
      while low < high {
        let mid = (low + high) / 2
        if dates[mid] < talk.start { low = mid + 1 }
        else { high = mid }
      }
      if low < dates.endIndex, dates[low].timeIntervalSince(talk.end) <= 600 {
        protected.insert(talk.id)
      }
    }
    return protected
  }

  private func storageActiveConversation(capturing: Bool, at now: Date) throws -> UUID? {
    let marker = try vault.load(Date.self, RecordingJournal.marker)
    guard capturing || marker != nil else { return nil }
    // A received watch memo is already sealed and can never grow from
    // microphone input, even when it is the only conversation on this phone.
    return talks.last(where: { $0.watchRecording == nil }).flatMap {
      !$0.lines.isEmpty && now.timeIntervalSince($0.end) <= 600 ? $0.id : nil
    }
  }

  private func storageCleanupIDs(capturing: Bool, at now: Date) throws -> [UUID] {
    let pending = try storagePendingConversations()
    let activeID = try storageActiveConversation(capturing: capturing, at: now)
    var ids = [UUID]()
    for talk in try unlockedTalks() where talk.id != activeID && !pending.contains(talk.id) {
      // A reply awaiting the user's decision has no transcript and stays
      // on the phone. A requested or failed job still protects the whole
      // conversation, including when it changed after the preview.
      let clips = talk.lines.lazy.filter(\.hasAudio)
      let protected = clips.contains { line in
        if line.failed { return true }
        if line.hasPublishedText(admitted: talk.admitted) { return false }
        return !line.isQuietReply || line.manual
      }
      guard !protected else { continue }
      ids.append(contentsOf: clips.filter { $0.hasPublishedText(admitted: talk.admitted) }.map(\.id))
    }
    return ids
  }

  func storageCleanupPreview(capturing: Bool, at now: Date = Date()) throws -> StorageCleanupPreview {
    var sizes = [UUID: Int64]()
    for id in try storageCleanupIDs(capturing: capturing, at: now) {
      try Task.checkCancellation()
      if let pcm = try vault.load(PCM.self, "audio/\(id)"), !pcm.bytes.isEmpty {
        sizes[id] = try vault.storedBytes("audio/\(id)")
      }
    }
    return StorageCleanupPreview(sizes: sizes)
  }

  func storageCleanup(_ preview: StorageCleanupPreview, capturing: Bool, at now: Date = Date()) throws -> StorageCleanupResult {
    var revised = talks
    var bytes: Int64 = 0
    var changed = false
    try vault.transaction {
      let candidates = Set(try storageCleanupIDs(capturing: capturing, at: now))
      // Only sizes witnessed in the preview can be removed. The recorder only
      // adds take/ entries; this actor owns all writes to derived audio rows.
      let audioKeys = Set(try vault.keys("audio/"))
      for i in revised.indices {
        var affected = false
        for j in revised[i].lines.indices {
          let line = revised[i].lines[j]
          guard let count = preview.sizes[line.id], candidates.contains(line.id), audioKeys.contains(line.audioKey)
          else { continue }
          try vault.remove(line.audioKey)
          revised[i].lines[j].hasAudio = false
          bytes += count
          affected = true
        }
        if affected {
          revised[i].recheckAfterCut()
          try vault.put(revised[i], revised[i].key)
          changed = true
        }
      }
    }
    guard changed else { return StorageCleanupResult(bytes: 0, compacted: false) }
    talks = revised
    // VACUUM can hold the Vault lock, so never run it while the recorder is
    // enabled or still sealing its last input.
    if !capturing {
      do {
        if try vault.load(Date.self, RecordingJournal.marker) == nil {
          try vault.checkpoint()
          try vault.compactStorage()
          return StorageCleanupResult(bytes: bytes, compacted: true)
        }
      } catch {
        // Audio removal is already committed and freed pages can be reused.
      }
    }
    return StorageCleanupResult(bytes: bytes, compacted: false)
  }
}

private struct StorageTake: Decodable {
  let session: UUID
  let start: Date
}
