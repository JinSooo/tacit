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

  /// “AI 工具今天第一次来查你的记录”只算查记录，看状态和标完成不算。
  @Test func commandsThatLookNothingUpAreNotTheFirstRead() throws {
    let status = try read("status", at: "2026-12-04T15:00:00Z", kind: "status")
    let finished = try read("finished", at: "2026-12-04T15:01:00Z", kind: "task_status", results: ["task-a"])
    let search = try read("search", at: "2026-12-04T15:02:00Z", kind: "search")
    #expect(FirstAgentRead.select([status, finished], now: now, calendar: calendar) == .none)
    #expect(FirstAgentRead.select([status, finished, search], now: now, calendar: calendar) == .today(search))
  }

  /// 没找到时也写它搜了什么，用平和的话说“这次没找到”，不报“没有匹配”（2026-12-11 界面走查）。
  @Test func searchUsesTheQueryUnlessItHasNoQuery() throws {
    let query = "abcdefghijklmnopq"
    let found = try read("search", kind: "search", query: query, results: ["record-a", "record-b"])
    let empty = try read("empty", kind: "search", query: query)
    let noQuery = try read("no-query", kind: "search", results: ["record-a"])
    #expect(FirstAgentRead.detail(found, lang: .en) == "It searched “abcdefghijklmnop…” and found 2 results.")
    #expect(FirstAgentRead.detail(found, lang: .zh) == "它搜了“abcdefghijklmnop…”，找到 2 个结果。")
    #expect(FirstAgentRead.detail(empty, lang: .en) == "It searched “abcdefghijklmnop…” and found nothing related this time.")
    #expect(FirstAgentRead.detail(empty, lang: .zh) == "它搜了“abcdefghijklmnop…”，这次没找到相关记录。")
    #expect(FirstAgentRead.detail(noQuery, lang: .en) == "It found 1 result.")
  }

  @Test func onlyVerifiedOriginalRecordReadsUseReadLanguage() throws {
    let project = try read("project", kind: "context", results: ["project-a"])
    let brief = try read("brief", results: ["record-a"], args: ["target_kind": "record", "level": "brief"])
    let full = try read("full", results: ["record-a", "version-a"], args: ["target_kind": "record", "level": "detail"])
    let failed = try read("failed", kind: "search", ok: false)
    #expect(FirstAgentRead.detail(project, lang: .en) == "It viewed the project’s progress.")
    #expect(FirstAgentRead.detail(brief, lang: .en) == "It found 1 result.")
    #expect(FirstAgentRead.detail(full, lang: .en) == "It read an original record.")
    #expect(FirstAgentRead.detail(failed, lang: .en) == "This request couldn't be completed.")
  }

  private func read(_ id: String, at: String = "2026-12-05T00:00:00Z", kind: String = "get",
                    query: String? = nil, results: [String] = [],
                    args: [String: String] = [:], ok: Bool = true) throws -> AuditRead {
    var args = args
    if let query { args["q"] = query }
    let data = try JSONSerialization.data(withJSONObject: [
      "id": id, "at": at, "tool": "codex", "kind": kind,
      "args": args, "result_ids": results, "bytes": 0, "ok": ok,
    ])
    return try HubJSON.decoder().decode(AuditRead.self, from: data)
  }
}
