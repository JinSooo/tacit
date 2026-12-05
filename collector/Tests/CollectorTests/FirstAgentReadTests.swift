import Foundation
import Testing
import CollectorCore
@testable import Collector

@Suite struct FirstAgentReadTests {
  private var calendar: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 9 * 3600)!
    return calendar
  }

  private var now: Date { ViewerTime.parse("2026-12-05T01:00:00Z")! }

  @Test func anEarlierLocalDaySuppressesTheNotice() throws {
    let today = try read("today", at: "2026-12-04T15:00:00Z")
    let yesterday = try read("yesterday", at: "2026-12-04T14:59:59Z")
    #expect(FirstAgentRead.select([today, yesterday], now: now, calendar: calendar) == .previousDay)
  }

  @Test func picksTheEarliestReadFromTodayOnly() throws {
    let first = try read("first", at: "2026-12-04T15:00:00Z")
    let later = try read("later", at: "2026-12-05T00:00:00Z")
    let tomorrow = try read("tomorrow", at: "2026-12-05T15:00:00Z")
    let invalid = try read("invalid", at: "invalid")
    #expect(FirstAgentRead.select([tomorrow, later, invalid, first], now: now, calendar: calendar) == .today(first))
    #expect(FirstAgentRead.select([tomorrow, invalid], now: now, calendar: calendar) == .none)
  }

  @Test func searchUsesTheQueryUnlessItFoundNothingOrHasNoQuery() throws {
    let query = "abcdefghijklmnopq"
    let found = try read("search", kind: "search", query: query, results: ["record-a", "record-b"])
    let empty = try read("empty", kind: "search", query: query)
    let noQuery = try read("no-query", kind: "search", results: ["record-a"])
    #expect(FirstAgentRead.detail(found, lang: .en) == "It searched “abcdefghijklmnop…” and read 2.")
    #expect(FirstAgentRead.detail(found, lang: .zh) == "它搜了“abcdefghijklmnop…”，读到 2 条。")
    #expect(FirstAgentRead.detail(empty, lang: .en) == "It found nothing.")
    #expect(FirstAgentRead.detail(noQuery, lang: .en) == "It read 1 record.")
  }

  @Test func projectAndOtherReadsHaveTheirOwnCopy() throws {
    let project = try read("project", kind: "project")
    let one = try read("one", results: ["record-a"])
    let many = try read("many", results: ["record-a", "record-b"])
    #expect(FirstAgentRead.detail(project, lang: .en) == "It looked at this project’s progress.")
    #expect(FirstAgentRead.detail(one, lang: .en) == "It read 1 record.")
    #expect(FirstAgentRead.detail(many, lang: .en) == "It read 2 records.")
  }

  private func read(_ id: String, at: String = "2026-12-05T00:00:00Z", kind: String = "get",
                    query: String? = nil, results: [String] = []) throws -> AuditRead {
    let data = try JSONSerialization.data(withJSONObject: [
      "id": id, "at": at, "tool": "codex", "kind": kind,
      "args": query.map { ["q": $0] } ?? [:], "result_ids": results, "bytes": 0, "ok": true,
    ])
    return try HubJSON.decoder().decode(AuditRead.self, from: data)
  }
}
