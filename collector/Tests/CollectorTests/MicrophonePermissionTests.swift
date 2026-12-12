import AppKit
import CollectorCore
import Testing
@testable import Collector

private final class MicrophoneControls: CaptureControlling {
  var permission = SourcePermission.notDetermined

  func captureSnapshot() -> CaptureSnapshot {
    var snapshot = CaptureSnapshot()
    snapshot.sources = [.init(id: "audio", title: "录音", kind: .builtin, enabled: true,
                              permission: permission, permissionName: "麦克风", lastRun: nil,
                              detail: "", ok: true, canRunNow: false)]
    return snapshot
  }

  func perform(_ action: CaptureAction) { Issue.record("Returning to Tacit must not request access again") }
  func pluginCommand(_ request: PluginRequest) async throws -> PluginResponse { throw CancellationError() }
}

@MainActor @Test func returningFromMicrophoneAuthorizationRefreshesSettingsAndChecklist() throws {
  let suite = "test.tacit.microphone.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let controls = MicrophoneControls()
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: controls, preferences: preferences)
  let viewer = ViewerWindow(store: store)
  store.refreshCapture()
  #expect(store.capture.source("audio")?.needsPermission == true)
  #expect(TimelineSetup.missingPermissions(in: store.capture.sources).required.map(\.id) == ["audio"])

  controls.permission = .granted
  viewer.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification))
  #expect(store.capture.source("audio")?.permission == .granted)
  #expect(TimelineSetup.missingPermissions(in: store.capture.sources).required.isEmpty)

  controls.permission = .denied
  viewer.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification))
  #expect(store.capture.source("audio")?.needsPermission == true)
  #expect(TimelineSetup.missingPermissions(in: store.capture.sources).required.map(\.id) == ["audio"])
}
