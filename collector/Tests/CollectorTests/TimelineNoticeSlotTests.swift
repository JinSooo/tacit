import Foundation
import Testing
@testable import Collector
import CollectorCore

/// 时间线页首的准备清单、待确认和首次查询共用一个提示位。用例和 Windows 共用。
@MainActor struct TimelineNoticeSlotTests {
  private struct Fixture: Decodable {
    struct Case: Decodable {
      let name: String
      let backend: String
      let missingPermission: Bool?
      let health: DistillHealth?
      let modelMissing: Bool?
      let pending: Bool?
      let slot: String
    }
    let slots: [Case]
  }

  @Test func oneSlotFollowsTheSharedOrder() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/timeline-top-notice.json").standardizedFileURL
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    let slots: [String: SetupChecklist.Slot] = [
      "needs_you": .needsYou, "pending": .pending, "configure_model": .configureModel, "waiting": .waiting, "none": .none,
    ]
    for item in try decoder.decode(Fixture.self, from: Data(contentsOf: file)).slots {
      let backend: AppSetup.ChecklistStep? = switch item.backend {
      case "preparing": .preparing
      case "failed": .failed("fixture")
      default: nil
      }
      let slot = SetupChecklist.slot(
        backend: backend, backendChecked: item.backend != "unknown", missingPermissions: item.missingPermission ?? false,
        health: item.health, modelMissing: item.modelMissing ?? false, hasPending: item.pending ?? false)
      #expect(slot == slots[item.slot], "\(item.name)")
    }
  }

  /// 选了命令行工具、那个工具没装，才算缺整理模型。
  @Test func aMissingToolIsOnlyReportedForTheChosenCommandLineModel() throws {
    let health = try JSONDecoder().decode(DistillHealth.self, from: Data("{}".utf8))
    let tools = [AgentToolState(id: "claude-code", label: "Fixture", installed: false, connected: false, partial: false)]
    let cli = ModelTierConfig(provider: "claude-cli", model: "fixture")
    #expect(SetupChecklist.modelMissing(health: health, remote: false, minuteModel: cli, tools: tools))
    #expect(!SetupChecklist.modelMissing(health: health, remote: true, minuteModel: cli, tools: tools))
    #expect(!SetupChecklist.modelMissing(health: health, remote: false, minuteModel: ModelTierConfig(provider: "codex-cli", model: "fixture"), tools: tools))
  }
}
