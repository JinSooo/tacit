@testable import CollectorCore
import Foundation
import Testing

private func request(kind: String, status: String) throws -> DistillRequestInfo {
  try HubJSON.decoder().decode(DistillRequestInfo.self, from: Data("""
    {"id":"fixture","kind":"\(kind)","from":"2026-02-07","to":"2026-02-07",
     "status":"\(status)","created_at":"2026-02-07T17:35:00+08:00"}
    """.utf8))
}

/// 2026-12-18 用户报告：打开时间线自动排的补整理在排队，“现在整理”跟着变灰，刚录完的那场等不到整理。
@Test func automaticCatchUpNeverBlocksOrganizeNow() throws {
  for status in ["queued", "running"] {
    #expect(!TimelineCatchUp.isOrganizingNow(try request(kind: "regen_days", status: status)))
    #expect(TimelineCatchUp.isOrganizingNow(try request(kind: "organize_now", status: status)))
  }
  #expect(!TimelineCatchUp.isOrganizingNow(try request(kind: "organize_now", status: "done")))
  #expect(!TimelineCatchUp.isOrganizingNow(nil))
}

@Test func organizeNowSpinsEveryDraftStartedBeforeTheClick() throws {
  let asked = ViewerTime.parse("2026-02-07T17:35:00+08:00")!
  let manual = try request(kind: "organize_now", status: "queued")
  #expect(TimelineCatchUp.covers(manual, draftStart: asked.addingTimeInterval(-2820), isNewest: false))
  #expect(!TimelineCatchUp.covers(manual, draftStart: asked.addingTimeInterval(60), isNewest: true))
  let automatic = try request(kind: "regen_days", status: "running")
  #expect(TimelineCatchUp.covers(automatic, draftStart: asked.addingTimeInterval(-2820), isNewest: true))
  #expect(!TimelineCatchUp.covers(automatic, draftStart: asked.addingTimeInterval(-2820), isNewest: false))
  #expect(!TimelineCatchUp.covers(try request(kind: "organize_now", status: "done"), draftStart: asked, isNewest: true))
}

@Test(ChineseUITrait()) func pageReloadsReportTheBusiestMinuteNotJustTotals() {
  let start = ViewerTime.parse("2026-12-18T17:34:00+08:00")!
  var stats = PageReloadStats(since: start)
  #expect(stats.lines().isEmpty)
  for second in 0..<9 { stats.note(.syncRemoved, at: start.addingTimeInterval(Double(second) * 5)) }
  stats.note(.syncRemoved, at: start.addingTimeInterval(600))
  stats.note(.timelineLoad, at: start.addingTimeInterval(30))
  let lines = stats.lines(timeZone: TimeZone(identifier: "Asia/Shanghai")!)
  #expect(lines.contains("clear.sync_removed  10 次，最多一分钟 9 次，最近 2026-12-18T17:44:00+08:00"))
  #expect(lines.contains("timeline.load  1 次，最多一分钟 1 次，最近 2026-12-18T17:34:30+08:00"))
  #expect(!lines.contains { $0.hasPrefix("position.restore") })
}
