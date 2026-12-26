import Foundation

struct WeChatEntry: Codable, Identifiable, Sendable, Equatable {
  let id: UUID
  let wireID: String
  let start: Date
  let sourceRef: String
  let chat: String
  let sender: String
  let fromMe: Bool
  let group: Bool
  let body: String
  let redactions: Int
  var isPrivate: Bool? = nil

  // Sync owns source registration and the device identity; the wire ID is stable across retries.
  func record(device: String, source: String) -> Record {
    var record = Record(
      device: device, source: source, kind: "event", start: start,
      context: RecordContext(app: "com.tencent.mm", chat: chat, extra: [
        "sender": .string(sender), "from_me": .integer(fromMe ? 1 : 0),
        "group": .integer(group ? 1 : 0), "import": .string("forward"),
      ]),
      title: "微信 · \(chat) · \(sender)", body: body,
      capture: Capture(method: "file"), sourceRef: sourceRef
    )
    record.id = wireID
    record.redactions = redactions
    if isPrivate == true { record.sensitivity = "private" }
    else if redactions > 0 { record.sensitivity = "redacted" }
    return record
  }
}

struct WeChatImportCounts: Equatable, Sendable {
  let saved: Int
  let skipped: Int
  let previous: Int
}

enum WeChatOwnerChoice: Equatable, Sendable {
  case sender(String)
  case nobody
}

struct WeChatImportDraft: Sendable {
  fileprivate let batch: WeChatForwardBatch
  fileprivate let memory: WeChatMemory
  let previews: [WeChatPreview]

  var speakers: [String] { batch.speakers }
  var asksWho: Bool { memory.asksWho(speakers) }
  var skipped: Int { batch.skipped }

  func naming(_ choice: WeChatOwnerChoice?) -> (speakers: [String], remembered: String?, asksName: Bool) {
    let owners = memory.applying(choice, speakers: speakers).owners
    let others = batch.otherSpeakers(ownerKeys: owners)
    let remembered = memory.match(others)?.name
    return (others.isEmpty ? speakers : others, remembered, others.count > 1 && remembered == nil)
  }
}

struct WeChatPreview: Identifiable, Sendable {
  let id: Int
  let start: Date
  let sender: String
  let body: String
  let senderRedactions: Int
  let bodyRedactions: Int
}

enum WeChatImportPreparation: Sendable {
  case review(WeChatImportDraft)
  case previous(WeChatImportCounts)
  case onlyMedia
}

private struct WeChatMemory: Codable, Sendable {
  struct Chat: Codable, Sendable {
    var speakers: Set<String>
    let name: String
    // Keep the shared identity when a user-entered name itself required redaction.
    let nameKey: String
  }

  var owners: Set<String> = []
  var others: Set<String> = []
  var chats: [Chat] = []

  func asksWho(_ speakers: [String]) -> Bool {
    let keys = Set(speakers.map(WeChatForward.speakerKey))
    return owners.isDisjoint(with: keys) && !keys.isSubset(of: others)
  }

  func applying(_ choice: WeChatOwnerChoice?, speakers: [String]) -> Self {
    guard let choice else { return self }
    var updated = self
    let keys = Set(speakers.map(WeChatForward.speakerKey))
    updated.owners.subtract(keys)
    updated.others.formUnion(keys)
    if case .sender(let name) = choice {
      let key = WeChatForward.speakerKey(name)
      updated.owners.insert(key)
      updated.others.remove(key)
    }
    return updated
  }

  func match(_ speakers: [String]) -> Chat? {
    let keys = Set(speakers.map(WeChatForward.speakerKey))
    guard !keys.isEmpty else { return nil }
    let ranked = chats.compactMap { chat -> (Chat, Int)? in
      let common = chat.speakers.intersection(keys).count
      if keys.count == 1 { return chat.speakers == keys ? (chat, 1) : nil }
      return common >= 2 && common * 2 >= keys.count ? (chat, common) : nil
    }
    guard let score = ranked.map(\.1).max() else { return nil }
    let candidates = ranked.filter { $0.1 == score }.map(\.0)
    guard Set(candidates.map(\.nameKey)).count == 1 else { return nil }
    return candidates.last
  }

  mutating func remember(_ speakers: [String], name: String, nameKey: String) {
    guard !speakers.isEmpty else { return }
    var keys = Set(speakers.map(WeChatForward.speakerKey))
    if let matched = match(speakers), matched.nameKey == nameKey {
      keys.formUnion(matched.speakers)
      chats.removeAll { $0.speakers == matched.speakers && $0.nameKey == nameKey }
    }
    chats.append(Chat(speakers: keys, name: name, nameKey: nameKey))
  }
}

private struct WeChatIndex: Codable {
  static let key = "wechat/index-v1"
  static func key(_ id: UUID) -> String { "wechat/entry/\(id)" }

  struct Row: Codable {
    let id: UUID
    let start: Date
    var wireID: String? = nil
    var isPrivate: Bool? = nil
  }

  var rows: [Row] = []
  var references: Set<String> = []
  var batches: Set<String> = []
  var memory = WeChatMemory()

  init(vault: Vault) throws {
    if let saved = try vault.load(Self.self, Self.key) { self = saved }
  }
}

extension Library {
  func prepareWeChatImport(_ batch: WeChatForwardBatch) throws -> WeChatImportPreparation {
    let index = try WeChatIndex(vault: vault)
    let textCount = batch.messages.count - batch.skipped
    if textCount == 0 { return .onlyMedia }
    if index.batches.contains(batch.identity) {
      return .previous(WeChatImportCounts(saved: 0, skipped: batch.skipped, previous: textCount))
    }
    let previews = batch.messages.enumerated().compactMap { index, message -> WeChatPreview? in
      guard !WeChatForward.skipsMedia(message.body) else { return nil }
      let sender = RecordRedaction.string(message.sender)
      let body = RecordRedaction.string(message.body)
      return WeChatPreview(id: index, start: message.time, sender: sender.text, body: body.text,
                           senderRedactions: sender.count, bodyRedactions: body.count)
    }
    return .review(WeChatImportDraft(batch: batch, memory: index.memory, previews: previews))
  }

  func importWeChat(_ draft: WeChatImportDraft, owner choice: WeChatOwnerChoice?,
                    name: String) throws -> WeChatImportCounts {
    let batch = draft.batch
    let identity = batch.identity
    let textCount = draft.previews.count
    var saved = 0
    try vault.transaction {
      var index = try WeChatIndex(vault: vault)
      guard !index.batches.contains(identity) else { return }
      if case .sender(let selected) = choice,
         !batch.speakers.contains(where: { $0.utf8.elementsEqual(selected.utf8) }) { throw LocalError.changed }
      guard choice != nil || !index.memory.asksWho(batch.speakers) else { throw LocalError.changed }
      let memory = index.memory.applying(choice, speakers: batch.speakers)
      let others = batch.otherSpeakers(ownerKeys: memory.owners)
      let entered = WeChatForward.trimChatName(name)
      let matched = memory.match(others)
      let chat = entered.isEmpty ? (matched?.name ?? "") : entered
      guard !chat.isEmpty else { throw LocalError.changed }
      let cleanChat = RecordRedaction.string(chat)
      // Separate different names that become identical after masking a secret.
      let nameKey = if entered.isEmpty, let matched {
        matched.nameKey
      } else if cleanChat.count > 0 {
        cleanChat.text + "#" + WeChatForward.speakerKey(chat)
      } else {
        chat
      }
      var occurrences: [String: Int] = [:]
      for preview in draft.previews {
        let message = batch.messages[preview.id]
        let fromMe = memory.owners.contains(WeChatForward.speakerKey(message.sender))
        let first = WeChatForward.sourceRef(chat: nameKey, sender: message.sender, fromMe: fromMe,
                                            minute: message.localMinute, body: message.body, occurrence: 0)
        let occurrence = occurrences[first, default: 0]
        occurrences[first] = occurrence + 1
        let ref = occurrence == 0 ? first : WeChatForward.sourceRef(
          chat: nameKey, sender: message.sender, fromMe: fromMe,
          minute: message.localMinute, body: message.body, occurrence: occurrence
        )
        guard index.references.insert(ref).inserted else { continue }
        let entry = WeChatEntry(
          id: UUID(), wireID: ULID.make(message.time), start: message.time, sourceRef: ref,
          chat: cleanChat.text, sender: fromMe ? "我" : preview.sender, fromMe: fromMe,
          group: others.count > 1, body: preview.body,
          redactions: RecordRedaction.screenMarkerCount(cleanChat.text) +
            (fromMe ? 0 : preview.senderRedactions) + preview.bodyRedactions
        )
        try vault.put(entry, WeChatIndex.key(entry.id))
        index.rows.append(.init(id: entry.id, start: entry.start, wireID: entry.wireID, isPrivate: entry.isPrivate))
        saved += 1
      }
      index.memory = memory
      index.memory.remember(others, name: cleanChat.text, nameKey: nameKey)
      index.batches.insert(identity)
      try vault.put(index, WeChatIndex.key)
    }
    if saved > 0 { touch() }
    return WeChatImportCounts(saved: saved, skipped: batch.skipped, previous: textCount - saved)
  }

  func weChatEntries(limit: Int = .max, includePrivate: Bool = true,
                     matching include: (UUID) -> Bool = { _ in true }) throws -> [WeChatEntry] {
    // Consult the index before opening any message bodies, including on idle sync.
    try WeChatIndex(vault: vault).rows.filter { (includePrivate || $0.isPrivate != true) && include($0.id) }.sorted { $0.start < $1.start }
      .prefix(max(0, limit)).map { try vault.require(WeChatEntry.self, WeChatIndex.key($0.id)) }
  }

  func weChatRowIDs() throws -> Set<UUID> {
    try Set(WeChatIndex(vault: vault).rows.map(\.id))
  }

  func weChatRecordIDs() throws -> Set<String> {
    try Set(WeChatIndex(vault: vault).rows.map { row in
      try row.wireID ?? vault.require(WeChatEntry.self, WeChatIndex.key(row.id)).wireID
    })
  }

  func weChatDates(calendar: Calendar = .current) throws -> [Date] {
    try Set(WeChatIndex(vault: vault).rows.map { calendar.startOfDay(for: $0.start) }).sorted()
  }

  func weChatEntries(on date: Date, calendar: Calendar = .current) throws -> [WeChatEntry] {
    guard let day = calendar.dateInterval(of: .day, for: date) else { return [] }
    return try WeChatIndex(vault: vault).rows.filter { $0.start >= day.start && $0.start < day.end }
      .sorted { $0.start < $1.start }
      .map { try vault.require(WeChatEntry.self, WeChatIndex.key($0.id)) }
  }

  func searchWeChat(_ query: String) throws -> [WeChatEntry] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !needle.isEmpty else { return [] }
    return try WeChatIndex(vault: vault).rows.sorted { $0.start > $1.start }.compactMap { row in
      try Task.checkCancellation()
      let entry = try vault.require(WeChatEntry.self, WeChatIndex.key(row.id))
      return [entry.body, entry.chat, entry.sender].contains {
        $0.range(of: needle, options: [.literal, .caseInsensitive]) != nil
      } ? entry : nil
    }
  }

  // Keep the encrypted fingerprints after removing the entries so reimport cannot restore them.
  func eraseWeChat(wireIDs: Set<String>) throws -> Set<UUID> {
    guard !wireIDs.isEmpty else { return [] }
    var index = try WeChatIndex(vault: vault)
    var removed = Set<UUID>()
    for row in index.rows {
      let key = WeChatIndex.key(row.id)
      if try wireIDs.contains(vault.require(WeChatEntry.self, key).wireID) {
        try vault.remove(key)
        removed.insert(row.id)
      }
    }
    if !removed.isEmpty {
      try StorageLedger.recordErasure(vault: vault, lineIDs: Array(removed))
      index.rows.removeAll { removed.contains($0.id) }
      try vault.put(index, WeChatIndex.key)
    }
    return removed
  }

  func eraseWeChat(since cutoff: Date) throws {
    var removed = false
    try vault.transaction {
      var index = try WeChatIndex(vault: vault)
      let affected = index.rows.filter { $0.start > cutoff }
      guard !affected.isEmpty else { return }
      try StorageLedger.recordErasure(vault: vault, lineIDs: affected.map(\.id))
      try PhoneLedger.erased(Set(affected.map(\.id)), vault: vault)
      for row in affected { try vault.remove(WeChatIndex.key(row.id)) }
      index.rows.removeAll { $0.start > cutoff }
      try vault.put(index, WeChatIndex.key)
      removed = true
    }
    if removed { touch(); try vault.checkpoint() }
  }
}

extension WeChatEntry {
  func forArchive() -> WeChatEntry {
    let safeSender = fromMe ? "我" : StorageLine.redact(sender)
    let safeChat = StorageLine.redact(chat)
    let safeBody = StorageLine.redact(body)
    let count = [safeSender, safeChat, safeBody].reduce(0) { $0 + RecordRedaction.screenMarkerCount($1) }
    return WeChatEntry(id: id, wireID: wireID, start: start, sourceRef: sourceRef, chat: safeChat,
                       sender: safeSender, fromMe: fromMe, group: group, body: safeBody, redactions: count, isPrivate: isPrivate)
  }
}

extension Library {
  // Part of the same transaction as restored audio. Import history and inferred
  // identities are intentionally not rebuilt from a backup's display names.
  func restoreMessages(_ saved: [WeChatEntry], blocked: Set<UUID>, occupied: inout Set<UUID>) throws -> [UUID] {
    guard !saved.isEmpty else { return [] }
    var index = try WeChatIndex(vault: vault)
    var wires = try weChatRecordIDs()
    occupied.formUnion(index.rows.map(\.id))
    var added: [UUID] = []
    for entry in saved {
      guard !blocked.contains(entry.id), !occupied.contains(entry.id), !wires.contains(entry.wireID),
            index.references.insert(entry.sourceRef).inserted else { continue }
      try vault.put(entry.forArchive(), WeChatIndex.key(entry.id))
      index.rows.append(.init(id: entry.id, start: entry.start, wireID: entry.wireID, isPrivate: entry.isPrivate))
      occupied.insert(entry.id)
      wires.insert(entry.wireID)
      added.append(entry.id)
    }
    if !added.isEmpty { try vault.put(index, WeChatIndex.key) }
    return added
  }
}
