import Foundation
import Testing
@testable import Collector
import CollectorCore

/// 时间线页首只留一个提示位（2026-12-11 用户确认）：要你动手的准备步骤 > 待确认 > 只剩等第一次整理 > AI 第一次来查。
@MainActor struct TimelineNoticeSlotTests {
  private func health(_ json: String) throws -> DistillHealth {
    try JSONDecoder().decode(DistillHealth.self, from: Data(json.utf8))
  }

  @Test func setupNeedingYouComesBeforeWaitingForTheFirstSummary() throws {
    let waiting = try health("{}")
    let working = try health(#"{"lastOkAt":"2026-01-01T00:00:00Z"}"#)

    // 只剩等第一次整理：没有要你做的事。
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false, health: waiting, modelMissing: false) == .waiting)
    // 缺权限、后台没起来、整理用的命令行工具没装，都要你动手。
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: true, health: waiting, modelMissing: false) == .needsYou)
    #expect(SetupChecklist.slot(backend: .failed("x"), backendChecked: true, missingPermissions: false, health: nil, modelMissing: false) == .needsYou)
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false, health: waiting, modelMissing: true) == .needsYou)
    // 后台还没查完时不抢位置；整理在跑就什么都不占。
    #expect(SetupChecklist.slot(backend: nil, backendChecked: false, missingPermissions: false, health: waiting, modelMissing: false) == .none)
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false, health: working, modelMissing: false) == .none)
  }
}
