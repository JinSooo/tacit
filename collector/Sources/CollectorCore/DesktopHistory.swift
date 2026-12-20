import Foundation

/// Only a human viewer may read this snapshot. No write, AI or source-detail endpoint uses it.
package enum DesktopHistory {
  package typealias Row = [String: DeviceJSON]
  private static let allowed: Set<String> = [
    "id", "version_id", "device", "source", "t_start", "t_end", "title", "body", "body_expired", "kind", "sensitivity",
  ]

  static func visible(_ record: Row) -> Row? {
    guard record["sensitivity"] == .string("normal"), record["id"]?.stringValue != nil,
          let source = record["source"]?.stringValue, record["t_start"]?.stringValue != nil,
          record["redacted_private"] != .bool(true) else { return nil }
    var row = record.filter { allowed.contains($0.key) }
    if source.hasSuffix(".screen") || source.hasSuffix(".browser") || row["body_expired"] == .bool(true) {
      row["body"] = nil
      row["body_expired"] = .bool(true)
    }
    return row
  }

  static func merged(_ saved: [Row], pending: [Row] = []) -> [String: Row] {
    var rows: [String: Row] = [:]
    for row in (pending + saved).compactMap(visible) {
      if let id = row["id"]?.stringValue { rows[id] = row }
    }
    return rows
  }

  static func query(_ rows: [String: Row], op: String, params: Row) throws -> Row {
    let from = params["from"]?.stringValue.flatMap(ViewerTime.parse)
    let to = params["to"]?.stringValue.flatMap(ViewerTime.parse)
    let sourcesOnly = op == "records.sources"
    let filterByDate = from != nil || to != nil || sourcesOnly
    func dateInRange(_ row: Row) -> Date? {
      guard let date = row["t_start"]?.stringValue.flatMap(ViewerTime.parse),
            (from ?? .distantPast) <= date, date <= (to ?? .distantFuture) else { return nil }
      return date
    }

    let terms = (params["q"]?.stringValue ?? "").lowercased().split(whereSeparator: \.isWhitespace)
    var matches: [(date: Date, id: String)] = []
    var sources = Set<String>()
    for (id, row) in rows {
      guard params["device"] == nil || params["device"] == row["device"],
            params["source"] == nil || params["source"] == row["source"] else { continue }
      let boundedDate = filterByDate ? dateInRange(row) : nil
      if filterByDate && boundedDate == nil { continue }
      if sourcesOnly {
        if let name = row["source"]?.stringValue { sources.insert(name) }
        continue
      }
      if !terms.isEmpty {
        let text = [row["title"], row["body"]].compactMap { $0?.stringValue }.joined(separator: "\n").lowercased()
        guard terms.allSatisfy({ text.contains($0) }) else { continue }
      }
      // Across many years, only parse timestamps of text matches for an unbounded search.
      guard let date = boundedDate ?? dateInRange(row) else { continue }
      matches.append((date, id))
    }
    if sourcesOnly { return ["sources": .array(sources.sorted().map(DeviceJSON.string))] }
    matches.sort { ($0.date, $0.id) > ($1.date, $1.id) }
    let start: Int
    if let token = params["cursor"]?.stringValue {
      guard token.hasPrefix("offline."), let index = matches.firstIndex(where: { $0.id == token.dropFirst(8) })
      else { throw DeviceClientError.invalidRequest("请刷新离线搜索结果") }
      start = index + 1
    } else { start = 0 }
    let page = matches.dropFirst(start).prefix(min(500, max(1, Int(params["limit"]?.intValue ?? 200))))
    var result: Row = ["offline": .bool(true), "records": .array(page.compactMap { rows[$0.id].map(DeviceJSON.object) })]
    if start + page.count < matches.count, let id = page.last?.id { result["next_cursor"] = .string("offline." + id) }
    return result
  }
}
