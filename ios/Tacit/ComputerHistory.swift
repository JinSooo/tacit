import Foundation

extension ComputerTimeline {
  private struct HistoryDayPage: Decodable {
    let days: [ComputerDay]
    let next: String?
    enum CodingKeys: String, CodingKey { case days; case next = "next_cursor" }
  }

  private struct HistoryRecordPage: Decodable {
    struct Header: Decodable {
      let id: String
      let version: String
      let source: String
      let device: String?
      let date: String
      enum CodingKeys: String, CodingKey { case id, source, device, date; case version = "version_id" }
    }
    let records: [Header]
    let through: Int
    let next: String?
    enum CodingKeys: String, CodingKey { case records, through; case next = "next_cursor" }
  }

  // Call only on an authenticated direct connection after pulling. The sender for this method never falls back to a mailbox.
  static func prefetch(vault: Vault, localDevice: String, send: @escaping Send) async throws {
    guard let initial = try position(vault), initial.epoch > 0, initial.originalPrefetch else { return }
    let oldest = windowStart(Date())
    var recent = Set<String>()
    for (date, bounds) in initial.days where bounds.last > oldest {
      if let day = try readDay(date, state: initial, vault: vault) { recent.formUnion(day.all.flatMap { $0.recordIds ?? [] }) }
    }
    try vault.transaction {
      var state = try requireCurrent(initial, vault: vault)
      let retained = state.previewAttempted.intersection(recent)
      if state.previewAttempted != retained {
        state.previewAttempted = retained
        try save(state, vault)
      }
    }
    let missing = try recent.subtracting(initial.previewAttempted).sorted()
      .filter { try vault.load(ComputerOriginal.self, originalKey($0, initial)) == nil }
    // Bound foreground wake-up work. Authorized history has a separate durable page checkpoint.
    for offset in stride(from: 0, to: min(missing.count, 200), by: 50) {
      _ = try requireCurrent(initial, vault: vault)
      let ids = Set(missing[offset..<min(offset + 50, missing.count)])
      let reply = try await readOriginals(ids, localDevice: localDevice, prefetch: true, send: send)
      try commitOriginals(reply, vault: vault, state: initial, prefetch: true)
      try vault.transaction {
        var state = try requireCurrent(initial, vault: vault)
        state.previewAttempted.formUnion(ids)
        try save(state, vault)
      }
    }
    guard initial.sharedHistory else { return }
    let awaiting = try requireCurrent(initial, vault: vault).withdrawn.sorted()
    if !awaiting.isEmpty {
      let reply = try await readOriginals(Set(awaiting.prefix(50)), localDevice: localDevice, send: send)
      try commitOriginals(reply, vault: vault, state: initial, prefetch: false, archive: true)
    }
    var moreRecords = true
    for _ in 0..<8 {
      if moreRecords {
        let previous = try requireCurrent(initial, vault: vault)
        var args: [String: Any] = ["kind": "records", "epoch": initial.epoch, "since": previous.historySince, "limit": 200]
        args["cursor"] = previous.historyCursor
        let page: HistoryRecordPage = try await request("history.shared", args, using: send)
        guard page.through >= previous.historySince, page.next == nil || page.next != previous.historyCursor else {
          throw SyncError.invalidPage
        }
        _ = try requireCurrent(previous, vault: vault)
        let missing = try page.records.filter { header in
          guard !isOwnPhone(source: header.source, device: header.device, localDevice: localDevice) else { return false }
          let original = try vault.load(ComputerOriginal.self, originalKey(header.id, previous))
          return original?.version != header.version || original?.truncated == true || original?.archived != true
        }
        let dates = Set(page.records.map(\.date).filter { $0 < ComputerCalendar.key(oldest, in: ComputerCalendar.gregorian) })
        if !dates.isEmpty, previous.historySince > 0 {
          try vault.transaction {
            var state = try requireCurrent(previous, vault: vault)
            state.repairDays.formUnion(dates)
            try save(state, vault)
          }
        }
        for offset in stride(from: 0, to: missing.count, by: 50) {
          _ = try requireCurrent(previous, vault: vault)
          let batch = missing[offset..<min(offset + 50, missing.count)]
          let reply = try await readOriginals(Set(batch.map(\.id)), localDevice: localDevice, send: send)
          guard !reply.originals.contains(where: { $0.truncated && reply.cacheable.contains($0.id) }) else { throw SyncError.invalidPage }
          try commitOriginals(reply, vault: vault, state: previous, prefetch: false, archive: true)
        }
        var coverageChanged = false
        try vault.transaction {
          let stored = try requireCurrent(previous, vault: vault)
          var state = stored
          guard state.historyCursor == previous.historyCursor, state.historySince == previous.historySince else { throw LocalError.changed }
          state.historyCursor = page.next
          if page.next == nil { state.historySince = page.through }
          if previous.historySince == 0, previous.historyCursor == nil, !page.records.isEmpty {
            state.archiveDone = false
            state.archiveBefore = nil
          }
          try save(state, vault, replacing: stored)
          coverageChanged = stored.searchCoverage != state.searchCoverage
        }
        // A final page can contain no new originals and still complete the search scope.
        if coverageChanged { notify(vault) }
        moreRecords = page.next != nil
      }
      let previous = try requireCurrent(initial, vault: vault)
      if let repair = previous.repairDays.sorted().first {
        try await archiveDays(vault: vault, previous: previous, before: nil, repair: repair, send: send)
      }
      let current = try requireCurrent(initial, vault: vault)
      if !current.archiveDone {
        let before = current.archiveBefore ?? ComputerCalendar.key(oldest, in: ComputerCalendar.gregorian)
        try await archiveDays(vault: vault, previous: current, before: before, repair: nil, send: send)
      } else if !moreRecords && current.repairDays.isEmpty { return }
    }
  }

  private static func archiveDays(vault: Vault, previous: Position, before: String?, repair: String?, send: Send) async throws {
    var args: [String: Any] = ["kind": "days", "epoch": previous.epoch]
    args["before"] = before
    if let repair { args["dates"] = [repair] }
    let page: HistoryDayPage = try await request("history.shared", args, using: send)
    if let repair {
      guard page.next == nil, page.days.allSatisfy({ $0.date == repair }) else { throw SyncError.invalidPage }
    } else if let before {
      guard page.days.allSatisfy({ $0.date < before }), page.next.map({ $0 < before }) ?? true else { throw SyncError.invalidPage }
    }
    try vault.transaction {
      try Task.checkCancellation()
      var state = try requireCurrent(previous, vault: vault, sameCursor: true)
      guard state.archiveBefore == previous.archiveBefore else { throw LocalError.changed }
      if let repair {
        try removeDay(repair, state: &state, vault: vault)
        state.repairDays.remove(repair)
      } else {
        state.archiveBefore = page.next
        state.archiveDone = page.next == nil
      }
      for day in page.days { try saveDay(day, state: &state, vault: vault) }
      try save(state, vault)
    }
    if repair != nil || !page.days.isEmpty || (!previous.archiveDone && page.next == nil) { notify(vault) }
  }

  // Only the foreground's current-day view should call this. Scheduling subsequent pulls belongs to its coordinator.
  static func catchUp(vault: Vault, now: Date = Date(), send: Send) async throws -> Bool {
    struct Reply: Decodable {
      struct Request: Decodable { let id: String }
      let request: Request?
    }
    guard let state = try position(vault), state.epoch > 0 else { return false }
    var target: ComputerDay?
    for (key, bounds) in state.days where bounds.first <= now && now <= bounds.last {
      guard let day = try readDay(key, state: state, vault: vault), let span = day.ranges().live, now >= span.start, now < span.end,
            shouldCatchUp(drafts: day.drafts?.count ?? 0, cutoff: day.detail?.cutoff?.date, last: state.lastCatchUp, now: now) else { continue }
      if target == nil || day.date > target!.date { target = day }
    }
    guard let target else { return false }
    try vault.transaction {
      try Task.checkCancellation()
      var current = try requireCurrent(state, vault: vault, sameCursor: true)
      guard current.lastCatchUp == state.lastCatchUp else { throw LocalError.changed }
      current.lastCatchUp = now
      try save(current, vault)
    }
    let reply: Reply = try await request("timeline.catch-up", ["date": target.date], using: send)
    return reply.request != nil
  }

  static func shouldCatchUp(drafts: Int, cutoff: Date?, last: Date?, now: Date) -> Bool {
    drafts > 0 && [cutoff, last].allSatisfy { value in value.map { now.timeIntervalSince($0) >= 1800 } ?? true }
  }
}
