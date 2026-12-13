import Foundation
import Testing
@testable import Collector
import CollectorCore

/// 时间线页首的准备清单、待确认和首次查询共用一个提示位。
@MainActor struct TimelineNoticeSlotTests {
  private func health(_ json: String) throws -> DistillHealth {
    try JSONDecoder().decode(DistillHealth.self, from: Data(json.utf8))
  }

  @Test func setupNeedingYouComesBeforeWaitingForTheFirstSummary() throws {
    let waiting = try health("{}")
    let working = try health(#"{"lastOkAt":"2026-01-01T00:00:00Z"}"#)

    // 只剩等第一次整理：没有要你做的事。
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false, health: waiting, modelMissing: false) == .waiting)
    // 必要权限和后台优先，缺少整理工具单独提示。
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: true, health: waiting, modelMissing: false) == .needsYou)
    #expect(SetupChecklist.slot(backend: .failed("x"), backendChecked: true, missingPermissions: false, health: nil, modelMissing: false) == .needsYou)
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false, health: waiting, modelMissing: true) == .configureModel)
    // 后台还没查完时不抢位置；整理在跑就什么都不占。
    #expect(SetupChecklist.slot(backend: nil, backendChecked: false, missingPermissions: false, health: waiting, modelMissing: false) == .none)
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false, health: working, modelMissing: false) == .none)
  }

  @Test func voiceConfirmationYieldsToModelSetupOnlyAfterResolution() throws {
    let model = ModelTierConfig(provider: "claude-cli", model: "fixture")
    let tools = [AgentToolState(id: "claude-code", label: "Fixture", installed: false, connected: false, partial: false)]
    for state in [try health("{}"), try health(#"{"lastError":{"error":"cli_missing","recovered":false}}"#)] {
      let missing = SetupChecklist.modelMissing(health: state, remote: false, minuteModel: model, tools: tools)
      #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false,
                                  health: state, modelMissing: missing, hasPending: true) == .pending)
      #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false,
                                  health: state, modelMissing: missing, hasPending: false) == .configureModel)
    }
  }

  @Test func requiredSetupStillPrecedesVoiceConfirmation() throws {
    let waiting = try health("{}")
    let failing = try health(#"{"lastError":{"error":"auth","recovered":false}}"#)
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: true,
                                health: waiting, modelMissing: true, hasPending: true) == .needsYou)
    #expect(SetupChecklist.slot(backend: .failed("fixture"), backendChecked: true, missingPermissions: false,
                                health: nil, modelMissing: false, hasPending: true) == .needsYou)
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false,
                                health: failing, modelMissing: true, hasPending: true) == .needsYou)
    #expect(SetupChecklist.slot(backend: nil, backendChecked: true, missingPermissions: false,
                                health: waiting, modelMissing: false, hasPending: true) == .pending)
  }
}
