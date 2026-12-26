import CryptoKit
import Foundation

enum ComputerTimeline {
  typealias Send = @Sendable (String, Data) async throws -> Data
  static let didChange = Notification.Name("ComputerTimeline.didChange")
  private static let root = "computer/"
  private static let positionKey = root + "position"
  private static let accessKey = root + "access"
  private static let dayPrefix = root + "day/"
  static let originalPrefix = root + "original/"

  struct Bounds: Codable, Equatable, Sendable {
    let first: Date
    let last: Date
  }

  struct Position: Codable, Equatable, Sendable {
    private(set) var scope = UUID()
    var access = UUID()
    var epoch = 0
    var cursor = 0
    var acknowledged = 0
    var days: [String: Bounds] = [:]
    var originalPrefetch = false
    var sharedHistory = false
    var archiveBefore: String?
    var archiveDone = false
    var historyCursor: String?
    var historySince = 0
    var repairDays = Set<String>()
    var withdrawn = Set<String>()
    var lastCatchUp: Date?
    var previewAttempted = Set<String>()
    var prunedBefore: Date?
  }

  struct Change: Decodable, Sendable {
    let seq: Int
    let kind: String
    let id: String
    let op: String
    let data: ComputerDay?

    enum CodingKeys: String, CodingKey { case seq, kind, id, op, data }

    init(from decoder: Decoder) throws {
      let row = try decoder.container(keyedBy: CodingKeys.self)
      seq = try row.decode(Int.self, forKey: .seq)
      kind = try row.decode(String.self, forKey: .kind)
      id = try row.decode(String.self, forKey: .id)
      op = try row.decode(String.self, forKey: .op)
      data = kind == "day" && op == "upsert" ? try row.decode(ComputerDay.self, forKey: .data) : nil
      if let data, data.date != id { throw LocalError.damaged }
    }
  }

  private struct Page: Decodable {
    let epoch: Int
    let cursor: Int
    let reset: Bool
    let more: Bool
    let changes: [Change]
    let kind: String?
    let time: ComputerTime?
    let originalPrefetch: Bool?
    let sharedHistory: Int?
    let sharedRevision: Int64?

    enum CodingKeys: String, CodingKey {
      case epoch, cursor, reset, more, changes, kind
      case sharedRevision = "shared_revision", time = "server_time", originalPrefetch = "original_prefetch", sharedHistory = "shared_history"
    }
  }

  enum SyncError: Error { case revoked, resetLoop, invalidPage }

  static func request<Response: Decodable>(_ op: String, _ body: [String: Any], using send: Send) async throws -> Response {
    try Task.checkCancellation()
    let bytes = try await send(op, JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]))
    try Task.checkCancellation()
    return try JSONDecoder().decode(Response.self, from: bytes)
  }

  static func position(_ vault: Vault) throws -> Position? { try vault.load(Position.self, positionKey) }
  static func access(_ vault: Vault) throws -> UUID? { try vault.load(UUID.self, accessKey) }

  // Compare against the fresh row inside the write transaction. The requesting snapshot can
  // predate a concurrent withdrawal, prefetch or acknowledgement. Repair access independently.
  static func save(_ position: Position, _ vault: Vault, replacing stored: Position? = nil) throws {
    if try access(vault) != position.access { try vault.put(position.access, accessKey) }
    if position != stored { try vault.put(position, positionKey) }
  }
  static func notify(_ vault: Vault) { NotificationCenter.default.post(name: didChange, object: vault) }

  static func hashed(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  static func originalKey(_ id: String, _ state: Position) -> String { originalPrefix + hashed(state.scope.uuidString + "/" + id) }
  private static func dayKey(_ date: String, _ state: Position) -> String { dayPrefix + hashed(state.scope.uuidString + "/" + date) }

  static func pull(vault: Vault, send: @escaping Send) async throws {
    try Task.checkCancellation()
    try vault.transaction {
      try Task.checkCancellation()
      if try position(vault) == nil { try save(Position(), vault) }
    }
    var resets = 0
    while let previous = try position(vault) {
      var body: [String: Any] = ["cursor": previous.cursor, "shared_history": 1]
      if previous.epoch > 0 { body["epoch"] = previous.epoch }
      if previous.cursor == 0 { body["window_days"] = 30 }
      let page: Page = try await request("projection.pull", body, using: send)
      guard page.epoch > 0, page.cursor >= 0 else { throw SyncError.invalidPage }
      if page.reset {
        let revoked = page.kind == "projection.reset" || !page.more
        try discard(vault, replacingWith: revoked ? nil : page.epoch, expected: previous)
        if revoked { throw SyncError.revoked }
        resets += 1
        guard resets < 3 else { throw SyncError.resetLoop }
        continue
      }
      guard previous.epoch == 0 || page.epoch == previous.epoch,
            page.cursor >= previous.cursor, !page.more || page.cursor > previous.cursor else { throw SyncError.invalidPage }
      var last = previous.cursor
      for change in page.changes {
        guard change.seq > last, change.seq <= page.cursor else { throw SyncError.invalidPage }
        last = change.seq
      }
      var grantChanged = false
      try vault.transaction {
        try Task.checkCancellation()
        let stored = try requireCurrent(previous, vault: vault, sameCursor: true)
        var current = stored
        if var link = try PhoneBinding.load(vault), link.role == "view" {
          let revision = page.sharedRevision.flatMap { $0 > 0 ? $0 : nil }
          if link.sharedRevision != revision {
            link.sharedRevision = revision
            try vault.put(link, PhoneBinding.key)
            grantChanged = true
          }
        }
        var withdrawn = Set<String>()
        let now = page.time?.date ?? Date()
        current.originalPrefetch = current.originalPrefetch || page.originalPrefetch == true
        current.sharedHistory = current.sharedHistory || (page.originalPrefetch == true && page.sharedHistory == 1)
        for change in page.changes {
          switch (change.kind, change.op) {
          case ("record_gone", _): withdrawn.insert(change.id)
          case ("day", "upsert"), ("day", "delete"):
            try withdraw(withdrawn, state: &current, vault: vault)
            withdrawn.removeAll()
            if let day = change.data { try saveDay(day, state: &current, vault: vault) }
            else {
              try removeDay(change.id, state: &current, vault: vault)
              current.access = UUID()
            }
          case ("day", _): throw SyncError.invalidPage
          default: break
          }
        }
        try withdraw(withdrawn, state: &current, vault: vault)
        try prune(state: &current, vault: vault, now: now)
        current.epoch = page.epoch
        current.cursor = page.cursor
        try save(current, vault, replacing: stored)
      }
      if grantChanged { try SharedRecords.clear(vault: vault) }
      if grantChanged || page.cursor != previous.cursor ||
          (!previous.sharedHistory && page.originalPrefetch == true && page.sharedHistory == 1) { notify(vault) }
      if page.more { continue }
      try await acknowledge(vault, send: send)
      return
    }
    throw LocalError.changed
  }

  private static func acknowledge(_ vault: Vault, send: Send) async throws {
    struct Ack: Decodable { let ok: Bool }
    guard let current = try position(vault), current.cursor > 0, current.acknowledged != current.cursor else { return }
    // secure_delete rewrites the affected pages; truncate the WAL before confirming withdrawal.
    try vault.checkpoint()
    let ack: Ack = try await request("projection.ack", ["epoch": current.epoch, "cursor": current.cursor], using: send)
    guard ack.ok else { throw SyncError.invalidPage }
    try vault.transaction {
      var state = try requireCurrent(current, vault: vault, sameCursor: true)
      state.acknowledged = current.cursor
      try save(state, vault)
    }
  }

  static func clear(vault: Vault) throws { try discard(vault, replacingWith: nil) }

  private static func discard(_ vault: Vault, replacingWith epoch: Int?, expected: Position? = nil) throws {
    try vault.transaction {
      if let expected { _ = try requireCurrent(expected, vault: vault, sameCursor: true) }
      for key in try vault.keys(root) { try vault.remove(key) }
      if let epoch { try save(Position(epoch: epoch), vault) }
    }
    notify(vault)
    try vault.checkpoint()
  }

  // Handle authenticated urgent messages immediately. A subsequent pull advances the durable cursor.
  static func receive(vault: Vault, data: Data) throws {
    struct Notice: Decodable {
      struct Item: Decodable { let kind: String; let id: String }
      let kind: String
      let epoch: Int
      let toSeq: Int?
      let items: [Item]?
      let changes: [Change]?
      enum CodingKeys: String, CodingKey { case kind, epoch, items, changes; case toSeq = "to_seq" }
    }
    let notice = try JSONDecoder().decode(Notice.self, from: data)
    guard let previous = try position(vault), notice.epoch > 0 else { return }
    if notice.kind == "projection.reset" {
      try discard(vault, replacingWith: nil, expected: previous)
      return
    }
    guard ["projection.invalidate", "projection.hint", "projection.delta"].contains(notice.kind) else { return }
    if previous.epoch != 0, notice.epoch != previous.epoch {
      try discard(vault, replacingWith: notice.epoch, expected: previous)
      return
    }
    guard let to = notice.toSeq, to > previous.cursor else { return }
    let urgent = notice.items ?? (notice.changes ?? []).filter { $0.op == "delete" }.map { Notice.Item(kind: $0.kind, id: $0.id) }
    guard urgent.contains(where: { $0.kind == "day" || $0.kind == "record_gone" }) else { return }
    try vault.transaction {
      var state = try requireCurrent(previous, vault: vault, sameCursor: true)
      for item in urgent where item.kind == "day" {
        if state.sharedHistory { state.repairDays.insert(item.id) }
        try removeDay(item.id, state: &state, vault: vault)
      }
      try withdraw(Set(urgent.filter { $0.kind == "record_gone" }.map(\.id)), state: &state, vault: vault)
      state.access = UUID()
      try save(state, vault)
    }
    notify(vault)
    try vault.checkpoint()
  }

  static func requireCurrent(_ expected: Position, vault: Vault, sameCursor: Bool = false) throws -> Position {
    guard let current = try position(vault), current.access == expected.access, current.epoch == expected.epoch,
          !sameCursor || current.cursor == expected.cursor else { throw LocalError.changed }
    return current
  }

  static func saveDay(_ day: ComputerDay, state: inout Position, vault: Vault) throws {
    let calendar = ComputerCalendar.gregorian
    guard let date = ComputerCalendar.date(day.date, in: calendar) else { throw SyncError.invalidPage }
    let fallback = calendar.dateInterval(of: .day, for: date)!
    let range = day.ranges().day ?? fallback
    let starts = day.all.map { $0.tStart.date }
    state.days[day.date] = Bounds(first: min(range.start, starts.min() ?? range.start), last: max(range.end, starts.max() ?? range.end))
    try vault.put(day, dayKey(day.date, state))
  }

  static func removeDay(_ date: String, state: inout Position, vault: Vault) throws {
    try vault.remove(dayKey(date, state))
    state.days[date] = nil
  }

  static func readDay(_ date: String, state: Position, vault: Vault) throws -> ComputerDay? {
    try vault.load(ComputerDay.self, dayKey(date, state))
  }

  private static func prune(state: inout Position, vault: Vault, now: Date) throws {
    let oldest = windowStart(now)
    guard state.prunedBefore != oldest else { return }
    if !state.sharedHistory {
      for date in state.days.keys.sorted() where state.days[date]!.last <= oldest { try removeDay(date, state: &state, vault: vault) }
    }
    for key in try vault.keys(originalPrefix) {
      guard let row = try vault.load(ComputerOriginal.self, key), row.archived != true,
            max(row.start, row.end ?? row.start) < oldest else { continue }
      try vault.remove(key)
      state.access = UUID()
    }
    state.prunedBefore = oldest
  }

  static func windowStart(_ now: Date) -> Date {
    let calendar = ComputerCalendar.gregorian
    return calendar.date(byAdding: .day, value: -29, to: calendar.startOfDay(for: now)) ?? now
  }

  private static func withdraw(_ ids: Set<String>, state: inout Position, vault: Vault) throws {
    guard !ids.isEmpty else { return }
    state.access = UUID()
    state.previewAttempted.subtract(ids)
    for id in ids {
      if state.sharedHistory, try vault.load(ComputerOriginal.self, originalKey(id, state))?.archived == true {
        state.withdrawn.insert(id)
      }
      try vault.remove(originalKey(id, state))
    }
    for date in state.days.keys.sorted() {
      guard var day = try readDay(date, state: state, vault: vault), !day.references.isDisjoint(with: ids) else { continue }
      if state.sharedHistory, state.days[date]!.last <= windowStart(Date()) { state.repairDays.insert(date) }
      day.withdraw(ids)
      if day.all.isEmpty { try removeDay(date, state: &state, vault: vault) }
      else { try saveDay(day, state: &state, vault: vault) }
    }
  }

  static func days(vault: Vault, dates: [Date], now: Date = Date()) throws -> [ComputerReadingDay] {
    guard let state = try position(vault) else { return [] }
    let calendar = ComputerCalendar.gregorian
    let neighbors = Set(dates.flatMap { date in
      (-1...1).compactMap { calendar.date(byAdding: .day, value: $0, to: calendar.startOfDay(for: date)) }
    })
    let loaded = try state.days.compactMap { key, bounds -> ComputerDay? in
      let intersects = neighbors.contains { date in
        guard let interval = calendar.dateInterval(of: .day, for: date) else { return false }
        return bounds.first < interval.end && bounds.last >= interval.start
      }
      return intersects ? try readDay(key, state: state, vault: vault) : nil
    }
    _ = try requireCurrent(state, vault: vault, sameCursor: true)
    let local = Dictionary(uniqueKeysWithValues: neighbors.map { date in
      (date, ComputerCalendar.localDay(date, rows: loaded, now: now, calendar: calendar))
    })
    return dates.compactMap { date in
      let start = calendar.startOfDay(for: date)
      guard var day = local[start] else { return nil }
      let entries = (-1...1).compactMap { calendar.date(byAdding: .day, value: $0, to: start) }
        .flatMap { local[$0]?.entries ?? [] }
      day.groups = ComputerReadingGroup.arrange(entries, on: start, calendar: calendar)
      return day
    }
  }

  static func availableDates(vault: Vault, now: Date = Date()) throws -> [Date] {
    guard let state = try position(vault) else { return [] }
    let calendar = ComputerCalendar.gregorian
    var results = Set<Date>()
    for canonical in state.days.keys {
      guard let day = try readDay(canonical, state: state, vault: vault) else { continue }
      let ranges = day.ranges()
      if let range = ranges.day, range == calendar.dateInterval(of: .day, for: range.start), let summary = day.summary,
         !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
         range.end <= now || day.detail?.overviewClosed == true { results.insert(range.start) }
      let live = ranges.live.map { now >= $0.start && now < $0.end } == true
      for item in day.items + (day.drafts ?? []).filter({ live || $0.late == true }) {
        results.insert(calendar.startOfDay(for: item.tStart.date))
      }
    }
    _ = try requireCurrent(state, vault: vault, sameCursor: true)
    return results.sorted()
  }
}
