import AppKit
import CollectorCore
import Testing
@testable import Collector

private final class MicrophoneControls: CaptureControlling {
  var permission = SourcePermission.notDetermined
  var capture = CaptureSnapshot()

  func captureSnapshot() -> CaptureSnapshot {
    var snapshot = capture
    snapshot.sources = [.init(id: "audio", title: "录音", kind: .builtin, enabled: true,
                              permission: permission, permissionName: "麦克风", lastRun: nil,
                              detail: "", ok: true, canRunNow: false)]
    return snapshot
  }

  func perform(_ action: CaptureAction) { Issue.record("Returning to Tacit must not request access again") }
  func pluginCommand(_ request: PluginRequest) async throws -> PluginResponse { throw CancellationError() }
}

@MainActor @Test func closingTheWindowDescribesTheCurrentCaptureState() throws {
  let suite = "test.tacit.window-action.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let controls = MicrophoneControls()
  controls.permission = .granted
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: controls, preferences: preferences)
  let viewer = ViewerWindow(store: store)
  let menu = NSMenu(title: "Tacit")
  let item = NSMenuItem(title: "", action: #selector(ViewerWindow.closeWindow), keyEquivalent: "q")
  item.target = viewer
  menu.addItem(item)
  func openMenu() -> String {
    viewer.menuNeedsUpdate(menu)
    #expect(viewer.validateMenuItem(item))
    return item.title
  }
  let active = L10n.text(zh: "关闭窗口（继续在后台记录）", en: "Close Window and Keep Recording")
  let background = L10n.text(zh: "关闭窗口（后台运行）", en: "Close Window and Keep Tacit Running")
  controls.capture.audioCapture.mic.phase = .receiving
  #expect(openMenu() == active)
  // The status item can pause recording between the viewer's refresh ticks.
  controls.capture.state = .paused(.distantFuture)
  #expect(openMenu() == L10n.text(zh: "关闭窗口（保持暂停）", en: "Close Window and Stay Paused"))
  controls.capture.state = .notStarted
  #expect(openMenu() == background)
  controls.capture.state = .recording
  controls.capture.audioCapture.mic.phase = .preparing
  controls.capture.audioCapture.sys.phase = .preparing
  #expect(openMenu() == background)
  controls.capture.audioCapture.mic.phase = .denied
  #expect(openMenu() == background)
  controls.capture.audioCapture.mic.phase = .receiving
  #expect(openMenu() == active)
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
