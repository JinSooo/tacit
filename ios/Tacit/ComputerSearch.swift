import Foundation

struct ComputerSearchHit: Identifiable, Sendable {
  let id: String
  let date: Date
  let title: String
  let excerpt: String
  let entry: ComputerEntry?
  let original: String?
}

struct ComputerSearchResults: Sendable {
  enum Coverage: Sendable { case cached, pending, caughtUp, failed }
  let hits: [ComputerSearchHit]
  let coverage: Coverage
}

extension ComputerTimeline.Position {
  var searchCoverage: ComputerSearchResults.Coverage {
    guard sharedHistory else { return .cached }
    return !archiveDone || historyCursor != nil || !repairDays.isEmpty ? .pending : .caughtUp
  }
}

extension ComputerTimeline {
  static func search(vault: Vault, query: String, excluding local: Set<String> = [], limit: Int = 50,
                     now: Date = Date()) throws -> ComputerSearchResults {
    let phrase = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !phrase.isEmpty, let current = try position(vault) else { return .init(hits: [], coverage: .cached) }
    let oldest = windowStart(now)
    let options: String.CompareOptions = [.literal, .caseInsensitive]
    var entries: [ComputerEntry] = []
    for date in current.days.keys {
      try Task.checkCancellation()
      guard let day = try readDay(date, state: current, vault: vault) else { continue }
      let span = day.ranges().live
      let live = span.map { now >= $0.start && now < $0.end } == true
      var seen = Set<String>()
      let drafts = (day.drafts ?? []).filter { live || $0.late == true }
      for (segment, draft) in day.items.map({ ($0, false) }) + drafts.map({ ($0, true) }) {
        let roots = Set(segment.recordIds ?? [])
        guard seen.insert(segment.id).inserted, roots.isEmpty || !roots.isSubset(of: local) else { continue }
        entries.append(ComputerEntry(canonicalDate: day.date, segment: segment, draft: draft))
      }
    }
    entries.sort { ($0.segment.tStart.date, $0.id) > ($1.segment.tStart.date, $1.id) }
    var matches: [ComputerSearchHit] = []
    var associated: [String: ComputerEntry] = [:]
    for entry in entries {
      for id in entry.segment.recordIds ?? [] where !local.contains(id) && associated[id] == nil { associated[id] = entry }
      let text = entry.segment.text
      if let range = text.range(of: phrase, options: options) {
        matches.append(ComputerSearchHit(id: entry.id, date: entry.segment.tStart.date, title: entry.title,
                                         excerpt: snippet(text, range), entry: entry, original: nil))
      } else if entry.title.range(of: phrase, options: options) != nil {
        matches.append(ComputerSearchHit(id: entry.id, date: entry.segment.tStart.date, title: entry.title,
                                         excerpt: "", entry: entry, original: nil))
      }
    }
    var matchedSegments = Set(matches.map(\.id))
    for key in try vault.keys(originalPrefix) {
      try Task.checkCancellation()
      guard let row = try vault.load(ComputerOriginal.self, key), !local.contains(row.id),
            row.archived == true || max(row.start, row.end ?? row.start) >= oldest else { continue }
      let entry = associated[row.id]
      if let entry, matchedSegments.contains(entry.id) { continue }
      let body = row.expired ? "" : row.body
      let range = body.range(of: phrase, options: options)
      guard range != nil || row.title.range(of: phrase, options: options) != nil else { continue }
      if let entry { matchedSegments.insert(entry.id) }
      matches.append(ComputerSearchHit(id: entry?.id ?? row.id, date: entry?.segment.tStart.date ?? row.start,
                                       title: entry?.title ?? row.title, excerpt: range.map { snippet(body, $0) } ?? "",
                                       entry: entry, original: row.id))
    }
    _ = try requireCurrent(current, vault: vault)
    let page = matches.sorted { ($0.date, $0.id) > ($1.date, $1.id) }.prefix(limit)
    return .init(hits: Array(page), coverage: current.searchCoverage)
  }

  private static func snippet(_ text: String, _ range: Range<String.Index>) -> String {
    let start = text.index(range.lowerBound, offsetBy: -55, limitedBy: text.startIndex) ?? text.startIndex
    let end = text.index(range.upperBound, offsetBy: 90, limitedBy: text.endIndex) ?? text.endIndex
    return (start > text.startIndex ? "…" : "") + text[start..<end] + (end < text.endIndex ? "…" : "")
  }
}
