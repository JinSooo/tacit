import Foundation
import Testing
@testable import CollectorCore

private func segment(_ id: String, project: String?) throws -> DayDiary.Item {
  let value: [String: Any] = ["id": id, "title": "修复示例", "description": "更新了示例页面",
    "t_start": "2026-11-17T09:00:00+09:00", "t_end": "2026-11-17T09:30:00+09:00",
    "active_seconds": 1800, "sources": [], "evidence": [], "project_id": project as Any? ?? NSNull()]
  return try HubJSON.decoder().decode(DayDiary.Item.self, from: JSONSerialization.data(withJSONObject: value))
}

@Test func labelsOnlyDisambiguateMultipleProjectsWithinOneDay() throws {
  let a = try segment("a", project: "atlas"), b = try segment("b", project: "harbor")
  let unassigned = try segment("c", project: nil), blank = try segment("d", project: "")
  #expect(!TimelineProjectLabels.showsNames(in: []))
  #expect(!TimelineProjectLabels.showsNames(in: [unassigned, blank]))
  #expect(!TimelineProjectLabels.showsNames(in: [a, a, unassigned]))
  #expect(TimelineProjectLabels.showsNames(in: [a, b, unassigned]))
  #expect(!TimelineProjectLabels.showsNames(in: [a, b], projectFiltered: true))
}

@Test func dedicatedSourcesResolveInstalledAppIdentityWithoutOverridingExplicitApps() {
  #expect(SourceApplication.bundle(app: nil, source: "codex.session") == "com.openai.codex")
  #expect(SourceApplication.bundle(app: "Claude", source: "claude_code.session") == "com.anthropic.claudefordesktop")
  #expect(SourceApplication.bundle(app: nil, source: "mac.wechat") == "com.tencent.xinWeChat")
  // 采集端实际写入的应用名是 claude-code / codex（2026-11-17 真实数据）
  #expect(SourceApplication.bundle(app: "claude-code", source: "claude_code.session") == "com.anthropic.claudefordesktop")
  #expect(SourceApplication.bundle(app: "codex", source: "codex.session") == "com.openai.codex")
  #expect(SourceApplication.bundle(app: "腾讯会议", source: "mac.audio") == "com.tencent.meeting")
  #expect(SourceApplication.bundle(app: "org.example.unknown", source: "codex.session") == "org.example.unknown")
  #expect(SourceApplication.bundle(app: nil, source: "mac.audio") == nil)
}

@Test func auditDoesNotBorrowAnotherToolsIcon() {
  let unknown = AgentTools.auditTool(id: "synthetic-unknown-tool")
  #expect(unknown.label == "synthetic-unknown-tool")
  #expect(unknown.bundle == nil)
  #expect(unknown.symbol == "circle-dashed")

  #expect(SourceApplication.bundle(app: nil, source: "antigravity.session") == "com.google.antigravity")
  #expect(SourceApplication.bundle(app: "synthetic-unknown-tool", source: "antigravity.session") == "synthetic-unknown-tool")
}

@Test func genericMCPAuditLabelUsesTheAppLanguage() {
  AppLanguage.$scopedLanguage.withValue(.zh) { #expect(AgentTools.auditTool(id: "mcp").label == "其他 AI 工具") }
  AppLanguage.$scopedLanguage.withValue(.en) { #expect(AgentTools.auditTool(id: "mcp").label == "Other AI tool") }
}

@Test func compactActivityStripUsesOnlyConfirmedPresence() throws {
  let day = try #require(TimelineDay.date("2026-12-02"))
  let calendar = Calendar.current
  func date(_ hour: Int, _ minute: Int) throws -> Date {
    try #require(calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day))
  }
  func item(_ id: String, _ start: Date, _ end: Date, _ seconds: Double) throws -> DayDiary.Item {
    let format = ISO8601DateFormatter()
    let json: [String: Any] = ["id": id, "title": id, "description": "", "t_start": format.string(from: start),
      "t_end": format.string(from: end), "active_seconds": seconds, "sources": [], "evidence": [],
      "record_ids": [id]]
    return try HubJSON.decoder().decode(DayDiary.Item.self, from: JSONSerialization.data(withJSONObject: json))
  }

  let morningStart = try date(8, 0), morningEnd = try date(9, 25)
  let afternoonStart = try date(14, 0), afternoonEnd = try date(14, 35)
  let late = try date(23, 50)
  let tomorrow = late.addingTimeInterval(600)
  let items = try [
    item("afternoon", afternoonStart, afternoonEnd, 2100),
    item("sparse conversation", date(10, 0), date(13, 0), 1200),
    item("morning", morningStart, date(9, 0), 3600),
    item("overlap", date(8, 45), morningEnd, 2400),
    item("automatic", date(16, 0), date(17, 0), 0),
    item("instant", date(18, 0), date(18, 0), 0),
    item("crosses midnight", late, tomorrow.addingTimeInterval(120), 720),
  ]
  #expect(TimelineActivity.confirmedIntervals(for: items, on: day) == [
    DateInterval(start: morningStart, end: morningEnd),
    DateInterval(start: afternoonStart, end: afternoonEnd),
    DateInterval(start: late, end: tomorrow),
  ])
  #expect(TimelineActivity.confirmedIntervals(for: Array(items[1...1]), on: day).isEmpty)
  #expect(TimelineActivity.confirmedIntervals(for: [], on: day).isEmpty)
}
