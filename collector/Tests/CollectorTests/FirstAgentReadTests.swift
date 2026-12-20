import Foundation
import Testing
import CollectorCore
@testable import Collector

/// “AI 第一次来查你的记录”：哪一次算第一次、怎么说它查了什么。用例和 Windows 共用。
@Suite struct FirstAgentReadTests {
  private let shared: [String: Any]

  init() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/timeline-top-notice.json").standardizedFileURL
    let fixture = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    shared = try #require(fixture["first_read"] as? [String: Any])
  }

  @Test func picksTheFirstLookupOfTheLocalDay() throws {
    let now = try #require((shared["now"] as? String).flatMap(ViewerTime.parse))
    var calendar = Calendar(identifier: .gregorian)
    let offset = try #require(shared["utc_offset_minutes"] as? Int)
    calendar.timeZone = try #require(TimeZone(secondsFromGMT: offset * 60))
    for item in try #require(shared["selections"] as? [[String: Any]]) {
      let name = item["name"] as? String ?? ""
      let reads = try #require(item["reads"] as? [[String]]).map { try read($0[0], at: $0[1], ["kind": $0.count > 2 ? $0[2] : "get"]) }
      switch FirstAgentRead.select(reads, now: now, calendar: calendar) {
      case .previousDay: #expect(item["previous_day"] as? Bool == true, "\(name)")
      case .today(let read): #expect(item["selected"] as? String == read.id, "\(name)")
      case .none: #expect(item["previous_day"] == nil && item["selected"] == nil, "\(name)")
      }
    }
  }

  /// 没找到时也写它搜了什么，用平和的话说“这次没找到”，不报“没有匹配”（2026-12-11 界面走查）。
  @Test func saysWhatItLookedForAndFound() throws {
    for item in try #require(shared["details"] as? [[String: Any]]) {
      let read = try read("read", at: "2026-12-05T00:00:00Z", #require(item["read"] as? [String: Any]))
      #expect(FirstAgentRead.detail(read, lang: .zh) == item["zh"] as? String)
      #expect(FirstAgentRead.detail(read, lang: .en) == item["en"] as? String)
    }
  }

  private func read(_ id: String, at: String, _ fields: [String: Any]) throws -> AuditRead {
    let base: [String: Any] = ["id": id, "at": at, "tool": "codex", "args": [String: String](), "result_ids": [String](), "bytes": 0, "ok": true]
    return try HubJSON.decoder().decode(AuditRead.self, from: JSONSerialization.data(withJSONObject: base.merging(fields) { $1 }))
  }
}
