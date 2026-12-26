import Foundation
import XCTest
@testable import CollectorCore

/// Mac and Android fold minor segments and show focus blocks by the same rows (docs/rules/timeline.md).
final class TimelineFoldTests: XCTestCase {
  private struct Expected: Decodable {
    let type: String
    let id: String?
    let ids: [String]?
    let dim: Bool?
    let start: String?
    let end: String?
    let count: Int?
  }
  private struct Case {
    let name: String
    let segments: [[String: Any]]
    let rows: [Expected]
  }

  private func load() throws -> [Case] {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/timeline-quiet-focus.json").standardizedFileURL
    let root = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    return try XCTUnwrap(root["cases"] as? [[String: Any]]).map { raw in
      let rows = try JSONDecoder().decode([Expected].self, from: JSONSerialization.data(withJSONObject: raw["rows"] as Any))
      return Case(name: raw["name"] as? String ?? "", segments: raw["segments"] as? [[String: Any]] ?? [], rows: rows)
    }
  }

  private func item(_ segment: [String: Any]) throws -> DayDiary.Item {
    // The shared samples only carry the fields the rule reads.
    var fields = segment
    fields["active_seconds"] = fields["active_seconds"] ?? 0
    fields["sources"] = fields["sources"] ?? [String]()
    fields["evidence"] = fields["evidence"] ?? [Any]()
    return try HubJSON.decoder().decode(DayDiary.Item.self, from: JSONSerialization.data(withJSONObject: fields))
  }

  private func clock(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(secondsFromGMT: 8 * 3600)
    formatter.dateFormat = "HH:mm"
    return formatter.string(from: date)
  }

  func testReadingBothDaysKeepsOwnershipAndShowsLatestResult() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/timeline-reading.json").standardizedFileURL
    let root = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: try XCTUnwrap(root["zone"] as? String)))
    let items = try XCTUnwrap(root["items"] as? [[String: Any]]).map { raw in
      try item(raw.merging(["description": "", "record_ids": [raw["id"] as! String]]) { a, _ in a })
    }
    let byDay = Dictionary(grouping: items) { TimelineDay.key($0.start!, calendar: calendar) }
    let diaries = byDay.map { key, originals in
      DayDiary(date: key, detail: .init(summary: nil, timeline: nil, items: originals, omittedRecordIds: nil, cutoff: nil),
               drafts: nil, needsRegen: nil, failed: nil)
    }
    for (key, expected) in try XCTUnwrap(root["days"] as? [String: [[String]]]) {
      let day = LocalTimelineDay(try XCTUnwrap(TimelineDay.date(key, calendar: calendar)), calendar: calendar)
      let projected = try XCTUnwrap(day.project(diaries, now: day.interval.end))
      let owned = try XCTUnwrap(projected.detail?.reviewedItems)
      XCTAssertEqual(Set(owned.map(\.id)), Set(byDay[key]!.map(\.id)))
      let groups = TimelineReadingGroup.groups(owned + (projected.adjacentItems ?? []), in: day.interval, item: { $0 })
      XCTAssertEqual(groups.map { $0.members.map(\.id) }, expected)
      XCTAssertEqual(groups.first(where: { $0.members.first?.id == "before" })?.latest.id, "after")
    }
  }

  func testUnrelatedThreadsDoNotRevisitEveryEarlierSegment() throws {
    let time = "2026-05-10T12:00:00+08:00"
    let items = try (0..<400).map { n in
      try item(["id": "s\(n)", "title": "校对", "description": "", "t_start": time, "t_end": time,
                "thread_id": "thread\(n)", "sources": ["codex.session"]])
    }
    let day = DateInterval(start: try XCTUnwrap(items.first?.start), duration: 86400)
    var reads = 0
    let groups = TimelineReadingGroup.groups(items, in: day) { reads += 1; return $0 }
    XCTAssertEqual(groups.count, items.count)
    XCTAssertLessThanOrEqual(reads, 4 * items.count)
  }

  func testRowsMatchSharedFixture() throws {
    for sample in try load() {
      let items = try sample.segments.map(item)
      let rows = TimelineFold.rows(items) { $0 }
      XCTAssertEqual(rows.count, sample.rows.count, sample.name)
      for (row, expected) in zip(rows, sample.rows) {
        switch row {
        case .segment(let item, let dim):
          XCTAssertEqual(expected.type, "segment", sample.name)
          XCTAssertEqual(item.id, expected.id, sample.name)
          XCTAssertEqual(dim, expected.dim ?? false, sample.name)
        case .focus(let item):
          XCTAssertEqual(expected.type, "focus", sample.name)
          XCTAssertEqual(item.id, expected.id, sample.name)
        case .folded(let folded):
          XCTAssertEqual(expected.type, "folded", sample.name)
          XCTAssertEqual(folded.map(\.id), expected.ids, sample.name)
          XCTAssertEqual(folded.count, expected.count, sample.name)
          let span = try XCTUnwrap(TimelineFold.span(of: folded), sample.name)
          XCTAssertEqual(clock(span.start), expected.start, sample.name)
          XCTAssertEqual(clock(span.end), expected.end, sample.name)
        }
      }
    }
  }

  func testInputOrderDoesNotChangeFoldingAndTiesKeepInputOrder() throws {
    let sample = try XCTUnwrap(load().first)
    let items = try sample.segments.map(item)
    let shuffled = TimelineFold.rows(items.reversed()) { $0 }
    XCTAssertEqual(shuffled, TimelineFold.rows(items) { $0 })

    var tied = sample.segments
    tied[0]["t_start"] = tied[1]["t_start"]
    let tiedItems = try tied.map(item)
    guard case .folded(let folded) = TimelineFold.rows(tiedItems, item: { $0 })[0] else { return XCTFail("expected a folded row") }
    XCTAssertEqual(folded.map(\.id), ["s1", "s2", "s3"])
  }

  func testOldPayloadsWithoutTheNewFieldsStayNormalSegments() throws {
    let plain = try item(["id": "a", "t_start": "2026-11-05T10:00:00+08:00",
                          "t_end": "2026-11-05T10:30:00+08:00", "title": "t", "description": "d"])
    XCTAssertFalse(plain.isQuiet)
    XCTAssertFalse(plain.isFocus)
    XCTAssertEqual(TimelineFold.rows([plain]) { $0 }, [.segment(plain, dim: false)])
  }

  func testFoldedCopyMatchesFixtureTemplates() {
    XCTAssertEqual(L10n.minorItemsCount(3, lang: .zh), "3 段零碎内容")
    XCTAssertEqual(L10n.minorItemsCount(3, lang: .en), "3 minor items")
  }

  func testDraftsCarryQuietAndFocusIntoTheirItems() throws {
    let json = #"""
    {"id":"d","title":"Notion · 灯塔周报","excerpt":"在前台约 67 分钟","t_start":"2026-11-03T13:00:00+08:00",
     "t_end":"2026-11-03T14:07:00+08:00","active_seconds":4020,"sources":[],"apps":[],"record_ids":[],"kind":"focus"}
    """#
    let draft = try HubJSON.decoder().decode(DayDiary.Draft.self, from: Data(json.utf8))
    XCTAssertTrue(draft.item.isFocus)
    XCTAssertFalse(draft.item.isQuiet)
  }
}
