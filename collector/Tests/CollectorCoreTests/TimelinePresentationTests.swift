import Foundation
import Testing
@testable import CollectorCore

private func segment(_ id: String, project: String?, devices: [String]? = nil) throws -> DayDiary.Item {
  let value: [String: Any] = ["id": id, "title": "修复示例", "description": "更新了示例页面",
    "t_start": "2026-11-17T09:00:00+09:00", "t_end": "2026-11-17T09:30:00+09:00",
    "active_seconds": 1800, "sources": [], "evidence": [], "project_id": project as Any? ?? NSNull()]
  var encoded = value
  if let devices { encoded["devices"] = devices }
  return try HubJSON.decoder().decode(DayDiary.Item.self, from: JSONSerialization.data(withJSONObject: encoded))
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

@Test func deviceFilterListsAndMatchesProjectedDevices() throws {
  let computer = try segment("computer", project: nil, devices: ["win-computer"])
  let mixed = try segment("mixed", project: nil, devices: ["android-phone", "win-computer"])
  let legacy = try segment("legacy", project: nil)

  #expect(TimelineDeviceFilter.devices(in: [computer, mixed]) == ["android-phone", "win-computer"])
  #expect(TimelineDeviceFilter.matches(computer, selection: nil))
  #expect(TimelineDeviceFilter.matches(computer, selection: "win-computer"))
  #expect(!TimelineDeviceFilter.matches(computer, selection: "android-phone"))
  #expect(TimelineDeviceFilter.matches(mixed, selection: "android-phone"))
  #expect(TimelineDeviceFilter.matches(legacy, selection: "android-phone"))
}

@Test func retiredAndUnidentifiedMacRecordsNeverFollowTheRemainingMac() throws {
  let old = try segment("old", project: nil, devices: ["mac-bcde3456"])
  let current = try segment("new", project: nil, devices: ["mac-abcd2345"])
  let legacy = try segment("legacy", project: nil, devices: ["mac"])
  let all = [current, old, legacy]
  #expect(TimelineDeviceFilter.devices(in: all) == ["mac", "mac-abcd2345", "mac-bcde3456"])
  #expect(all.filter { TimelineDeviceFilter.matches($0, selection: "mac-abcd2345") }.map(\.id) == ["new"])
  #expect(all.filter { TimelineDeviceFilter.matches($0, selection: "mac") }.map(\.id) == ["legacy"])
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

@Test(arguments: [false, true])
func compactActivityStripUsesExactPolishedAndDraftIntervals(draft: Bool) throws {
  struct Period: Decodable { let start, end: String }
  struct Example: Decodable {
    let tStart, tEnd: String
    let activeSeconds: Int
    let activeIntervals, expected: [Period]
  }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/timeline-presence.json")
  let example = try HubJSON.decoder().decode(Example.self, from: Data(contentsOf: file))
  func instant(_ clock: String) -> String { "2026-12-02T\(clock):00+08:00" }
  let calendar = try stripCalendar("Asia/Taipei")
  let day = try stripDate(instant("00:00"))
  let diary = try stripDiary(
    draft: draft, activeIntervals: example.activeIntervals.map { ["start": instant($0.start), "end": instant($0.end)] },
    activeSeconds: example.activeSeconds, start: instant(example.tStart), end: instant(example.tEnd)
  )
  let selection = TimelineDaySelection(diary: diary, isToday: draft)
  let items = (selection.reviewedItems ?? []) + selection.drafts
  #expect(items.map(\.description) == ["Checked the lighthouse log."])
  let expected = try example.expected.map {
    try DateInterval(start: stripDate(instant($0.start)), end: stripDate(instant($0.end)))
  }
  #expect(TimelineActivity.confirmedIntervals(for: items, on: day, calendar: calendar) == expected)
  let snapshot = WidgetSnapshot(diary: diary, now: day.addingTimeInterval(12 * 3600), calendar: calendar)
  let encoded = try JSONEncoder().encode(snapshot)
  #expect(try JSONDecoder().decode(WidgetSnapshot.self, from: encoded).activityIntervals == expected)
}

@Test(arguments: [false, true])
func compactActivityStripFallsBackOnlyForMissingIntervals(draft: Bool) throws {
  let calendar = try stripCalendar("Asia/Taipei")
  let day = try stripDate("2026-12-02T00:00:00+08:00")
  let full = try DateInterval(start: stripDate("2026-12-02T09:00:00+08:00"),
                              end: stripDate("2026-12-02T11:00:00+08:00"))

  func rendered(_ value: Any?, activeSeconds: Int) throws -> [DateInterval] {
    let diary = try stripDiary(draft: draft, activeIntervals: value, activeSeconds: activeSeconds)
    let selection = TimelineDaySelection(diary: diary, isToday: draft)
    let items = (selection.reviewedItems ?? []) + selection.drafts
    #expect(items.map(\.description) == ["Checked the lighthouse log."])
    let intervals = TimelineActivity.confirmedIntervals(for: items, on: day, calendar: calendar)
    #expect(WidgetSnapshot(diary: diary, now: day, calendar: calendar).activityIntervals == intervals)
    return intervals
  }

  #expect(try rendered(nil, activeSeconds: 7200) == [full])
  #expect(try rendered(NSNull(), activeSeconds: 7200) == [full])
  #expect(try rendered(nil, activeSeconds: 1200).isEmpty)
  #expect(try rendered([], activeSeconds: 7200).isEmpty)
  #expect(try rendered(["start": 0], activeSeconds: 7200).isEmpty)
  let invalid: [Any] = [
    ["start": "2026-12-02T09:02:00+08:00", "end": "2026-12-02T09:01:00+08:00"],
    ["start": "2026-12-02T09:02:00+08:00", "end": "2026-12-02T09:02:00+08:00"],
    ["start": "2026-11-31T09:00:00+08:00", "end": "2026-12-02T09:00:00+08:00"],
    ["start": "2026-12-02T09:00:00+08:00x", "end": "2026-12-02T10:00:00+08:00"],
    ["start": "2026-12-02T09:00:00", "end": "2026-12-02T10:00:00Z"],
    ["start": 0, "end": "2026-12-02T09:00:00+08:00"],
    NSNull(),
  ]
  #expect(try rendered(invalid, activeSeconds: 7200).isEmpty)
  let subsecond = [["start": "2026-12-02T09:00:00.234Z", "end": "2026-12-02T09:00:00.456Z"]]
  #expect(try rendered(subsecond, activeSeconds: 0).isEmpty)
}

@Test func compactActivityStripPreservesPrecisionAtTheRealLocalDayBounds() throws {
  // Santiago advances from midnight to 01:00 on this 23-hour day.
  let calendar = try stripCalendar("America/Santiago")
  let dayStart = try stripDate("2026-09-06T04:00:00Z")
  let dayEnd = try stripDate("2026-09-07T03:00:00Z")
  let diary = try stripDiary(
    draft: false, activeIntervals: [
      ["start": "2026-09-06T03:59:59.9Z", "end": "2026-09-06T01:00:00.123456-03:00"],
      ["start": "2026-09-07T02:59:59.75Z", "end": "2026-09-07T00:00:00.5-03:00"],
      ["start": "2026-09-07T03:00:00Z", "end": "2026-09-07T03:10:00Z"],
    ],
    activeSeconds: 1, dayKey: "2026-09-06",
    start: "2026-09-06T04:00:00Z", end: "2026-09-07T02:59:59Z"
  )
  let items = try #require(TimelineDaySelection(diary: diary, isToday: false).reviewedItems)
  let rendered = TimelineActivity.confirmedIntervals(for: items, on: dayStart, calendar: calendar)
  #expect(rendered == [
    DateInterval(start: dayStart, end: dayStart.addingTimeInterval(0.123456)),
    DateInterval(start: dayEnd.addingTimeInterval(-0.25), end: dayEnd),
  ])
}

private func stripCalendar(_ zone: String) throws -> Calendar {
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = try #require(TimeZone(identifier: zone))
  return calendar
}

private func stripDate(_ value: String) throws -> Date {
  try #require(ISO8601DateFormatter().date(from: value))
}

private func stripDiary(
  draft: Bool, activeIntervals: Any?, activeSeconds: Int = 1200, dayKey: String = "2026-12-02",
  start: String = "2026-12-02T09:00:00+08:00", end: String = "2026-12-02T11:00:00+08:00"
) throws -> DayDiary {
  var item: [String: Any] = [
    "id": "lighthouse", "title": "Lighthouse log", "t_start": start, "t_end": end,
    "active_seconds": activeSeconds, "sources": ["manual.note"], "record_ids": ["note-1"],
    "description": "Checked the lighthouse log.", "evidence": [],
    "excerpt": "Checked the lighthouse log.", "apps": [],
  ]
  item["active_intervals"] = activeIntervals
  let wire: [String: Any] = draft ? ["date": dayKey, "drafts": [item]] : ["date": dayKey, "detail": ["items": [item]]]
  return try HubJSON.decoder().decode(DayDiary.self, from: JSONSerialization.data(withJSONObject: wire))
}
