import Foundation

struct WeChatEntry: Codable, Identifiable, Sendable, Equatable {
  static let nameByteLimit = 8192
  static let messageByteLimit = 256_000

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

  var fitsArchive: Bool {
    !body.isEmpty && body.utf8.count <= Self.messageByteLimit &&
      chat.utf8.count <= Self.nameByteLimit && sender.utf8.count <= Self.nameByteLimit
  }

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
  var firstAdded: UUID? = nil
}

struct SavedWeChatChat: Identifiable, Sendable {
  let id: String
  let latest: UUID
  let name: String
  let group: Bool
  let lastSpeaker: String
  let lastMessage: Date
  let count: Int
}

struct WeChatContext: Sendable {
  let entries: [WeChatEntry]
  let earlier: Int
  let later: Int
}

enum WeChatOwnerChoice: Equatable, Sendable {
  case sender(String)
  case nobody
}

struct WeChatImportDraft: Sendable {
  let batch: WeChatForwardBatch
  fileprivate let memory: WeChatMemory
  let previews: [WeChatPreview]
  let span: ClosedRange<Date>?

  var speakers: [String] { batch.speakers }
  var asksWho: Bool { memory.asksWho(speakers) }
  var skipped: Int { batch.skipped }

  func isMine(_ preview: WeChatPreview, owner: WeChatOwnerChoice?) -> Bool {
    let speaker = batch.messages[preview.id].sender
    switch owner {
    case .nobody: return false
    case .sender(let name): return name.utf8.elementsEqual(speaker.utf8)
    case nil: return memory.owners.contains(WeChatForward.speakerKey(speaker))
    }
  }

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
    // Local, encrypted provenance. Old or restored rows have no verified grouping.
    var conversation: String? = nil
    var reference: String? = nil
    // Digest of the masked author, local clock and text exactly as forwarded.
    // The public record says "Me" and cannot recover this distinction later.
    var origin: String? = nil
  }

  var rows: [Row] = []
  var references: Set<String> = []
  var batches: Set<String> = []
  var memory = WeChatMemory()
  // Hashed peers for exact groups only. A subset may be a shorter export.
  var groupPeers: [String: Set<String>]?
  // A narrower forward can lose the chat name. Keep a second, content-free
  // marker for removed and private rows only. Never use it to infer a chat.
  var restricted: Set<String>?

  init(vault: Vault) throws {
    if let saved = try vault.load(Self.self, Self.key) { self = saved }
  }

  mutating func protectPrivateRows(in vault: Vault) throws {
    guard restricted == nil else { return }
    restricted = []
    for row in rows where row.isPrivate == true {
      protect(try vault.require(WeChatEntry.self, Self.key(row.id)), origin: row.origin)
    }
  }

  static func marker(_ minute: String, sender: String?, body: String) -> String {
    WeChatForward.sourceRef(chat: "", sender: sender ?? "", fromMe: sender == nil,
                            minute: minute, body: body, occurrence: 0)
  }

  private static func absoluteMinute(_ date: Date) -> String {
    String((date.timeIntervalSince1970 / 60).rounded(.down).bitPattern)
  }

  mutating func protect(_ entry: WeChatEntry, origin: String? = nil) {
    restricted?.insert(origin ?? Self.marker(Self.absoluteMinute(entry.start),
                                             sender: entry.fromMe ? nil : entry.sender, body: entry.body))
  }

  func protects(_ message: WeChatPreview, origin: String) -> Bool {
    guard let restricted, !restricted.isEmpty else { return false }
    if restricted.contains(origin) { return true }
    // Restored and legacy rows lack the export's wall clock and may also
    // lack the original nickname. Never infer that an unknown author is new.
    let minute = Self.absoluteMinute(message.start)
    return restricted.contains(Self.marker(minute, sender: message.sender, body: message.body)) ||
      restricted.contains(Self.marker(minute, sender: nil, body: message.body))
  }

  mutating func forgetRows(_ removed: Set<UUID>) {
    rows.removeAll { removed.contains($0.id) }
    guard groupPeers != nil else { return }
    let active = Set(rows.compactMap(\.conversation))
    groupPeers = groupPeers?.filter { active.contains($0.key) }
  }

  // A forward only has minute precision. Keep its order when a newly imported
  // prefix ends at an existing message. Move only slots from this chat so
  // reverse traversal still reflects the latest import across conversations.
  mutating func align(_ before: [UUID: [Row]], in conversation: String) {
    guard !before.isEmpty else { return }
    let moved = Set(before.values.flatMap { $0.map(\.id) })
    let slots = rows.indices.filter { rows[$0].conversation == conversation }
    var ordered = [Row]()
    for index in slots where !moved.contains(rows[index].id) {
      let row = rows[index]
      ordered.append(contentsOf: before[row.id] ?? [])
      ordered.append(row)
    }
    for (index, row) in zip(slots, ordered) { rows[index] = row }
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
    var span: ClosedRange<Date>?
    let previews = try batch.messages.enumerated().compactMap { index, message -> WeChatPreview? in
      guard !WeChatForward.skipsMedia(message.body) else { return nil }
      guard !message.body.isEmpty, message.body.utf8.count <= WeChatEntry.messageByteLimit,
            message.sender.utf8.count <= WeChatEntry.nameByteLimit else { throw StorageError.invalid }
      span = min(span?.lowerBound ?? message.time, message.time)...max(span?.upperBound ?? message.time, message.time)
      let sender = RecordRedaction.string(message.sender)
      let body = RecordRedaction.string(message.body)
      return WeChatPreview(id: index, start: message.time, sender: sender.text, body: body.text,
                           senderRedactions: sender.count, bodyRedactions: body.count)
    }
    return .review(WeChatImportDraft(batch: batch, memory: index.memory, previews: previews, span: span))
  }

  func importWeChat(_ draft: WeChatImportDraft, owner choice: WeChatOwnerChoice?,
                    name: String) throws -> WeChatImportCounts {
    let batch = draft.batch
    let identity = batch.identity
    let textCount = draft.previews.count
    var saved = 0
    var firstAdded: UUID?
    try vault.transaction {
      var index = try WeChatIndex(vault: vault)
      guard !index.batches.contains(identity) else { return }
      if case .sender(let selected) = choice,
         !batch.speakers.contains(where: { $0.utf8.elementsEqual(selected.utf8) }) { throw LocalError.changed }
      guard choice != nil || !index.memory.asksWho(batch.speakers) else { throw LocalError.changed }
      var memory = index.memory.applying(choice, speakers: batch.speakers)
      let others = batch.otherSpeakers(ownerKeys: memory.owners)
      let entered = WeChatForward.trimChatName(name)
      let matched = memory.match(others)
      // An outside share may have changed the remembered speakers while this
      // review was open. Confirm the exact attribution the user reviewed.
      let reviewed = draft.memory.applying(choice, speakers: batch.speakers)
      guard batch.otherSpeakers(ownerKeys: reviewed.owners) == others,
            !entered.isEmpty || matched?.nameKey == reviewed.match(others)?.nameKey else { throw LocalError.changed }
      let chat = entered.isEmpty ? (matched?.name ?? "") : entered
      guard !chat.isEmpty else { throw LocalError.changed }
      guard chat.utf8.count <= WeChatEntry.nameByteLimit else { throw StorageError.tooLarge }
      let cleanChat = RecordRedaction.string(chat)
      // Separate different names that become identical after masking a secret.
      let nameKey = if entered.isEmpty, let matched {
        matched.nameKey
      } else if cleanChat.count > 0 {
        cleanChat.text + "#" + WeChatForward.speakerKey(chat)
      } else {
        chat
      }
      memory.remember(others, name: cleanChat.text, nameKey: nameKey)
      // Name suggestions can match a subset of a group. For reading, require the
      // exact set of other speakers as well, independently of later suggestions.
      let peers = Set(others.map(WeChatForward.speakerKey))
      let conversation = peers.isEmpty ? UUID().uuidString :
        WeChatForward.speakerKey(WeChatForward.speakerKey(nameKey) + peers.sorted().joined())
      try index.protectPrivateRows(in: vault)
      var prior: [String: WeChatIndex.Row] = [:]
      for row in index.rows {
        if let ref = row.reference, prior.updateValue(row, forKey: ref) != nil { throw StorageError.invalid }
      }
      var newAtMinute = [Date: [WeChatIndex.Row]]()
      var before = [UUID: [WeChatIndex.Row]]()
      var occurrences: [String: Int] = [:]
      for preview in draft.previews {
        let message = batch.messages[preview.id]
        let fromMe = memory.owners.contains(WeChatForward.speakerKey(message.sender))
        let first = WeChatForward.sourceRef(chat: nameKey, sender: message.sender, fromMe: fromMe,
                                            minute: message.localMinute, body: message.body, occurrence: 0)
        var occurrence = occurrences[first, default: 0]
        // Two same-name groups can share a speaker and a short reply.
        // Allocate another occurrence in the existing shared wire format.
        func reference() -> String {
          occurrence == 0 ? first : WeChatForward.sourceRef(
            chat: nameKey, sender: message.sender, fromMe: fromMe,
            minute: message.localMinute, body: message.body, occurrence: occurrence
          )
        }
        var ref = reference()
        while peers.count > 1, let known = prior[ref]?.conversation, known != conversation,
              let group = index.groupPeers?[known], !peers.isSubset(of: group), !group.isSubset(of: peers) {
          occurrence += 1
          ref = reference()
        }
        occurrences[first] = occurrence + 1
        if let anchor = prior[ref], anchor.conversation == conversation, anchor.start == preview.start,
           let prefix = newAtMinute.removeValue(forKey: preview.start) { before[anchor.id] = prefix }
        let origin = WeChatIndex.marker(message.localMinute, sender: preview.sender, body: preview.body)
        guard !index.protects(preview, origin: origin), index.references.insert(ref).inserted else { continue }
        let entry = WeChatEntry(
          id: UUID(), wireID: ULID.make(message.time), start: message.time, sourceRef: ref,
          chat: cleanChat.text, sender: fromMe ? "我" : preview.sender, fromMe: fromMe,
          group: others.count > 1, body: preview.body,
          redactions: RecordRedaction.screenMarkerCount(cleanChat.text) +
            (fromMe ? 0 : preview.senderRedactions) + preview.bodyRedactions
        )
        guard entry.fitsArchive && entry.forArchive().fitsArchive else { throw StorageError.invalid }
        try vault.put(entry, WeChatIndex.key(entry.id))
        let row = WeChatIndex.Row(id: entry.id, start: entry.start, wireID: entry.wireID,
                                 conversation: conversation, reference: ref, origin: origin)
        index.rows.append(row)
        newAtMinute[entry.start, default: []].append(row)
        if firstAdded == nil { firstAdded = entry.id }
        saved += 1
      }
      index.align(before, in: conversation)
      if saved > 0 {
        index.memory = memory
        if peers.count > 1 {
          if index.groupPeers == nil { index.groupPeers = [:] }
          index.groupPeers?[conversation] = peers
        }
      }
      index.batches.insert(identity)
      try vault.put(index, WeChatIndex.key)
    }
    if saved > 0 { messagesChanged() }
    return WeChatImportCounts(saved: saved, skipped: batch.skipped, previous: textCount - saved, firstAdded: firstAdded)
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

  /// Order by most recent import, including when the user adds an older conversation.
  /// Only the latest row of each displayed chat needs to be opened.
  func savedWeChatChats(limit: Int = 8) throws -> [SavedWeChatChat] {
    let rows = try WeChatIndex(vault: vault).rows
    var chats: [String: (latest: WeChatIndex.Row, count: Int)] = [:]
    var order: [String] = []
    for row in rows.reversed() {
      guard row.isPrivate != true, let id = row.conversation else { continue }
      if var chat = chats[id] {
        if row.start > chat.latest.start { chat.latest = row }
        chat.count += 1
        chats[id] = chat
      } else if order.count < limit {
        order.append(id)
        chats[id] = (row, 1)
      }
    }
    return try order.compactMap { id in
      try Task.checkCancellation()
      guard let chat = chats[id] else { return nil }
      let latest = try vault.require(WeChatEntry.self, WeChatIndex.key(chat.latest.id))
      guard latest.isPrivate != true else { return nil }
      return SavedWeChatChat(id: id, latest: latest.id, name: latest.chat, group: latest.group,
                             lastSpeaker: latest.displaySender, lastMessage: latest.start, count: chat.count)
    }
  }

  func weChatContext(around id: UUID, before: Int = 12, after: Int = 12) throws -> WeChatContext? {
    let index = try WeChatIndex(vault: vault)
    guard let anchor = index.rows.first(where: { $0.id == id }) else { return nil }
    let selected = try vault.require(WeChatEntry.self, WeChatIndex.key(id))
    guard let conversation = anchor.conversation, anchor.isPrivate != true, selected.isPrivate != true else {
      return WeChatContext(entries: [selected], earlier: 0, later: 0)
    }
    let rows = index.rows.filter { $0.conversation == conversation && $0.isPrivate != true }
      .sorted { $0.start < $1.start }
    guard let focus = rows.firstIndex(where: { $0.id == id }) else { return nil }
    let start = focus - min(focus, max(0, before))
    let end = focus + 1 + min(rows.count - focus - 1, max(0, after))
    let entries = try rows[start..<end].compactMap { row -> WeChatEntry? in
      try Task.checkCancellation()
      if row.id == id { return selected }
      let message = try vault.require(WeChatEntry.self, WeChatIndex.key(row.id))
      guard message.isPrivate != true, message.group == selected.group, message.chat == selected.chat else { return nil }
      return message
    }
    return WeChatContext(entries: entries, earlier: start, later: rows.count - end)
  }

  func weChatEntries(on date: Date, calendar: Calendar = .current) throws -> [WeChatEntry] {
    guard let day = calendar.dateInterval(of: .day, for: date) else { return [] }
    return try WeChatIndex(vault: vault).rows.filter { $0.start >= day.start && $0.start < day.end }
      .sorted { $0.start < $1.start }
      .map { row in
        try Task.checkCancellation()
        return try vault.require(WeChatEntry.self, WeChatIndex.key(row.id))
      }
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
    try index.protectPrivateRows(in: vault)
    var removed = Set<UUID>()
    for row in index.rows {
      let key = WeChatIndex.key(row.id)
      let entry = try vault.require(WeChatEntry.self, key)
      if wireIDs.contains(entry.wireID) {
        index.protect(entry, origin: row.origin)
        try vault.remove(key)
        removed.insert(row.id)
      }
    }
    if !removed.isEmpty {
      try StorageLedger.recordErasure(vault: vault, lineIDs: Array(removed))
      index.forgetRows(removed)
      try vault.put(index, WeChatIndex.key)
      messagesChanged()
    }
    return removed
  }

  func eraseWeChat(since cutoff: Date) throws {
    var removed = false
    try vault.transaction {
      var index = try WeChatIndex(vault: vault)
      let affected = index.rows.filter { $0.start > cutoff }
      guard !affected.isEmpty else { return }
      try index.protectPrivateRows(in: vault)
      try StorageLedger.recordErasure(vault: vault, lineIDs: affected.map(\.id))
      try PhoneLedger.erased(Set(affected.map(\.id)), vault: vault)
      for row in affected {
        let key = WeChatIndex.key(row.id)
        index.protect(try vault.require(WeChatEntry.self, key), origin: row.origin)
        try vault.remove(key)
      }
      index.forgetRows(Set(affected.map(\.id)))
      try vault.put(index, WeChatIndex.key)
      removed = true
    }
    if removed { messagesChanged(); try vault.checkpoint() }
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
    try index.protectPrivateRows(in: vault)
    var wires = try weChatRecordIDs()
    occupied.formUnion(index.rows.map(\.id))
    var added: [UUID] = []
    for entry in saved {
      guard !blocked.contains(entry.id), !occupied.contains(entry.id), !wires.contains(entry.wireID),
            index.references.insert(entry.sourceRef).inserted else { continue }
      let stored = entry.forArchive()
      if stored.isPrivate == true { index.protect(stored) }
      try vault.put(stored, WeChatIndex.key(entry.id))
      index.rows.append(.init(id: entry.id, start: entry.start, wireID: entry.wireID, isPrivate: entry.isPrivate))
      occupied.insert(entry.id)
      wires.insert(entry.wireID)
      added.append(entry.id)
    }
    if !added.isEmpty { try vault.put(index, WeChatIndex.key) }
    return added
  }
}
