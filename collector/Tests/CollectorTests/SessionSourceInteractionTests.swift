import Foundation
import Testing
@testable import Collector
@testable import CollectorCore

@MainActor @Test func sessionSourceImportDoesNotTransferStatusToAnotherBackend() async throws {
  final class Control: CaptureControlling, SessionHistoryImporting {
    var started: (@MainActor () async -> Void)?
    var imports: [String] = []

    func captureSnapshot() -> CaptureSnapshot {
      var capture = CaptureSnapshot()
      capture.sources = [.init(id: "agent-sessions", title: "AI", kind: .plugin, enabled: true,
                               permission: .notNeeded, permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: true)]
      return capture
    }
    func perform(_ action: CaptureAction) { Issue.record("An import must not change capture settings") }
    func pluginCommand(_ request: PluginRequest) async throws -> PluginResponse { throw CancellationError() }

    @MainActor func importRecentSession(_ source: String) async -> SessionImportReceipt? {
      imports.append(source)
      let callback = started
      started = nil
      await callback?()
      return .init(accepted: 1, duplicates: 0, failed: false, skippedLines: false, scan: "found")
    }
  }

  let suite = "test.tacit.source.binding.\(UUID())"
  let prefs = try #require(UserDefaults(suiteName: suite))
  defer { prefs.removePersistentDomain(forName: suite) }
  let control = Control()
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "mac-example", controls: control, preferences: prefs)
  store.refreshCapture()
  control.started = {
    #expect(store.sessionImport?.running == true)
    await store.importRecentSession("codex.session")
    store.clearViewerCacheState()
  }
  await store.importRecentSession("workbuddy.session")
  #expect(control.imports == ["workbuddy.session"])
  #expect(store.sessionImport == nil)
}
