import Foundation

struct ComputerOriginal: Codable, Identifiable, Sendable {
  struct Edit: Codable, Sendable {
    let lineIndex: Int
    let replacement: String?
    let collapsed: Bool?
    enum CodingKeys: String, CodingKey { case lineIndex = "line_index"; case replacement, collapsed }
  }

  let id: String
  let source: String
  let title: String
  let start: Date
  let end: Date?
  let app: String?
  let body: String
  let expired: Bool
  let truncated: Bool
  let version: String
  let versionDate: Date
  let edits: [Edit]
  var archived: Bool? = nil

  var readable: String {
    guard !edits.isEmpty else { return body }
    let byLine = Dictionary(edits.map { ($0.lineIndex, $0) }, uniquingKeysWith: { _, last in last })
    return body.components(separatedBy: "\n").enumerated().compactMap { i, line in
      guard let edit = byLine[i] else { return line }
      return edit.collapsed == true ? nil : edit.replacement ?? line
    }.joined(separator: "\n")
  }
}

extension ComputerTimeline {
  static let metadataOnly = ["browser", "mac.browser", "mac.screen", "screen", "windows.browser", "windows.screen"]

  struct OriginalReply {
    let originals: [ComputerOriginal]
    let cacheable: Set<String>
    let unavailable: Set<String>
  }

  private struct OriginalPage: Decodable {
    let records: [WireOriginal]
    let missing: [String]?
    let nextCursor: String?
    enum CodingKeys: String, CodingKey { case records, missing; case nextCursor = "next_cursor" }
  }

  private struct WireOriginal: Decodable {
    struct Span: Decodable, Equatable { let start: Int; let end: Int; let total: Int }
    struct Context: Decodable { let app: String? }
    struct Relisten: Decodable {
      let revision: String
      let lines: [ComputerOriginal.Edit]
      enum CodingKeys: String, CodingKey { case revision = "revision_id"; case lines }
    }
    let id: String
    let device: String?
    let source: String?
    let title: String?
    let body: String?
    let start: ComputerTime?
    let end: ComputerTime?
    let context: Context?
    let range: Span?
    let cacheable: Bool?
    let privateRedacted: Bool?
    let sensitivity: String?
    let expired: Bool?
    let omitted: Bool?
    let truncated: Bool?
    let relisten: Relisten?
    let corrections: [WireOriginal]?

    enum CodingKeys: String, CodingKey {
      case id, device, source, title, body, context, cacheable, sensitivity, relisten, corrections
      case start = "t_start", end = "t_end", range = "body_range", privateRedacted = "redacted_private"
      case expired = "body_expired", omitted = "body_omitted", truncated = "body_truncated"
    }
  }

  private struct Version {
    let wire: WireOriginal
    var body = ""
    var length = 0
    var total: Int?
    var edits: [ComputerOriginal.Edit] = []

    mutating func append(_ page: WireOriginal) throws {
      guard let part = page.body else { throw SyncError.invalidPage }
      let count = part.unicodeScalars.count
      if let range = page.range {
        guard range.start == length, range.end == range.start + count, range.end <= range.total,
              total == nil || total == range.total else { throw SyncError.invalidPage }
        total = range.total
      } else {
        guard total == nil else { throw SyncError.invalidPage }
        total = count
      }
      body += part
      length += count
      if let relisten = page.relisten, relisten.revision == page.id {
        edits += relisten.lines.filter { edit in
          guard edit.lineIndex >= 0 else { return false }
          if edit.collapsed == true { return edit.replacement == nil }
          guard let text = edit.replacement, edit.collapsed == nil else { return false }
          return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !text.contains(where: \.isNewline)
        }
      }
    }
  }

  static func isOwnPhone(source: String, device: String?, localDevice: String?) -> Bool {
    if let device, device == localDevice { return true }
    let phone = source.hasPrefix("android.") || source.hasPrefix("ios.")
    return phone && (localDevice == nil || device?.isEmpty != false)
  }

  static func readOriginals(_ ids: Set<String>, localDevice: String? = nil, prefetch: Bool = false,
                            send: Send) async throws -> OriginalReply {
    var output: [ComputerOriginal] = []
    var permitted = Set<String>()
    var unavailable = Set<String>()
    let ordered = ids.sorted()
    for offset in stride(from: 0, to: ordered.count, by: 50) {
      let batch = Array(ordered[offset..<min(offset + 50, ordered.count)])
      let allowed = Set(batch)
      var body: [String: Any] = ["ids": batch, "include_corrections": true, "exclude_body_sources": metadataOnly]
      if prefetch { body["max_body_chars"] = 50_000 }
      var roots: [String: WireOriginal] = [:]
      var versions: [String: [String: Version]] = [:]
      var seenCursors = Set<String>()
      var excluded = Set<String>()
      var uncacheable = Set<String>()
      var cursor: String?
      repeat {
        body["cursor"] = cursor
        let page: OriginalPage = try await request("records.get", body, using: send)
        guard (page.missing ?? []).allSatisfy(allowed.contains) else { throw SyncError.invalidPage }
        excluded.formUnion(page.missing ?? [])
        for row in page.records {
          guard allowed.contains(row.id) else { throw SyncError.invalidPage }
          for version in row.corrections ?? [row] {
            if version.privateRedacted == true || version.sensitivity == "private" { excluded.insert(row.id); continue }
            guard let source = version.source, version.start != nil else { throw SyncError.invalidPage }
            if version.cacheable != true { uncacheable.insert(row.id) }
            if row.corrections == nil {
              if isOwnPhone(source: source, device: version.device, localDevice: localDevice) { excluded.insert(row.id) }
              roots[row.id] = version
            }
            var assembled = versions[row.id]?[version.id] ?? Version(wire: version)
            try assembled.append(version)
            versions[row.id, default: [:]][version.id] = assembled
          }
        }
        cursor = page.nextCursor
        if let cursor, !seenCursors.insert(cursor).inserted { throw SyncError.invalidPage }
      } while cursor != nil
      for id in batch {
        if excluded.contains(id) { unavailable.insert(id); continue }
        guard let root = roots[id], let source = root.source, let start = root.start,
              let family = versions[id], !family.isEmpty, family.values.allSatisfy({ $0.length == $0.total }) else {
          throw SyncError.invalidPage
        }
        // Corrections outrank the root, even when the correction's event time predates it.
        let ranked = family.values.filter { $0.wire.id != id }.sorted {
          ($0.wire.start!.date, $0.wire.id) < ($1.wire.start!.date, $1.wire.id)
        }
        let current = ranked.last ?? family[id]!
        let skeleton = metadataOnly.contains(source) || current.wire.source.map(metadataOnly.contains) == true
        output.append(ComputerOriginal(id: id, source: source, title: root.title ?? "", start: start.date,
          end: root.end?.date, app: root.context?.app, body: skeleton ? "" : current.body,
          expired: skeleton || current.wire.expired == true || current.wire.omitted == true,
          truncated: !skeleton && current.wire.truncated == true, version: current.wire.id,
          versionDate: current.wire.start!.date, edits: skeleton ? [] : current.edits))
        if !uncacheable.contains(id) { permitted.insert(id) }
      }
    }
    return OriginalReply(originals: output, cacheable: permitted, unavailable: unavailable)
  }

  static func cachedOriginals(vault: Vault, ids: Set<String>) throws -> [ComputerOriginal] {
    guard let state = try position(vault) else { return [] }
    let rows = try ids.compactMap { try vault.load(ComputerOriginal.self, originalKey($0, state)) }
      .filter { $0.archived == true || max($0.start, $0.end ?? $0.start) >= windowStart(Date()) }
    _ = try requireCurrent(state, vault: vault)
    return rows.sorted { ($0.start, $0.id) < ($1.start, $1.id) }
  }

  static func refreshOriginals(vault: Vault, ids: Set<String>, localDevice: String? = nil, send: Send) async throws -> [ComputerOriginal] {
    guard let state = try position(vault), state.epoch > 0 else { return [] }
    let reply = try await readOriginals(ids, localDevice: localDevice, send: send)
    try commitOriginals(reply, vault: vault, state: state, prefetch: false)
    return reply.originals.sorted { ($0.start, $0.id) < ($1.start, $1.id) }
  }

  @discardableResult
  static func commitOriginals(_ reply: OriginalReply, vault: Vault, state: Position, prefetch: Bool, archive: Bool = false) throws -> Bool {
    var changed = false
    var removed = false
    try vault.transaction {
      try Task.checkCancellation()
      var current = try requireCurrent(state, vault: vault)
      let oldest = windowStart(Date())
      for id in reply.unavailable.union(Set(reply.originals.map(\.id)).subtracting(reply.cacheable)) {
        let key = originalKey(id, current)
        if try vault.load(ComputerOriginal.self, key) != nil { try vault.remove(key); changed = true; removed = true }
      }
      for var row in reply.originals where reply.cacheable.contains(row.id) {
        let key = originalKey(row.id, current)
        let stored = try vault.load(ComputerOriginal.self, key)
        row.archived = archive || stored?.archived == true
        guard row.archived == true || max(row.start, row.end ?? row.start) >= oldest else { continue }
        if let existing = stored {
          if existing.version == row.version {
            if prefetch || (!existing.truncated && row.truncated) { continue }
            if existing.body == row.body && existing.expired == row.expired && existing.truncated == row.truncated &&
               existing.edits.isEmpty && row.edits.isEmpty && existing.archived == row.archived { continue }
          } else if prefetch && existing.version != existing.id &&
                    (row.version == row.id || (existing.versionDate, existing.version) > (row.versionDate, row.version)) { continue }
        }
        try vault.put(row, key)
        changed = true
      }
      let finished = reply.unavailable.union(reply.cacheable)
      let pending = current.withdrawn.subtracting(finished)
      if pending != current.withdrawn || removed {
        current.withdrawn = pending
        if removed { current.access = UUID() }
        try save(current, vault)
      }
    }
    if removed { try vault.checkpoint() }
    if changed { notify(vault) }
    return changed
  }
}
