import Foundation
import Testing
@testable import CollectorCore

// 2026-12-14 用户报告：模型服务过载时点“现在整理”，页首只说“请检查地址、网络或代理”，也不说要等到几点。
@Test func organizeNowWaitingSaysWhyAndWhenItContinues() throws {
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = try #require(TimeZone(secondsFromGMT: 8 * 3600))
  let until = try #require(calendar.date(from: .init(year: 2026, month: 12, day: 14, hour: 12, minute: 36)))
  let line = { (kind: String?) in OrganizeNowNotice.waiting(kind: kind, until: until, lang: .zh, calendar: calendar) }
  #expect(line("server_error") == "模型服务这会儿太忙，12:36 自动接着整理。")
  #expect(line("timeout") == "模型服务这会儿太忙，12:36 自动接着整理。")
  #expect(line("network") == "暂时连不上模型服务，12:36 自动接着整理。")
  #expect(line("rate_limited") == "模型服务暂时限流，12:36 自动接着整理。")
  #expect(line("quota") == "模型服务的额度用完了，12:36 自动接着整理。")
  // 用量上限和设置有误要用户自己看，沿用原来的说法。
  #expect(line("budget") == nil)
  #expect(line("config_error") == nil)
  #expect(line(nil) == nil)
}

@Test func organizeNowFinishedOnlySpeaksWhenDraftsAreLeft() {
  #expect(OrganizeNowNotice.unfinished(nil, lang: .zh) == nil)
  #expect(OrganizeNowNotice.unfinished(0, lang: .zh) == nil)
  #expect(OrganizeNowNotice.unfinished(2, lang: .zh) == "2 段没整理成，下一轮自动再试。")
  #expect(OrganizeNowNotice.unfinished(1, lang: .en) == "1 draft wasn't organized. Tacit will try again soon.")
}
