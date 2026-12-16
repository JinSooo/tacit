import AppKit
import CollectorCore
import CryptoKit
import Testing
@testable import Collector

@Suite struct CaptureStatePublishingTests {
  @Test func localCollectorCanObserveBeforeItsDeviceLinkExists() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    let config = Config(dataDir: directory, bun: "")
    #expect(CaptureStatePublishing.recorder(for: config) == nil)
    let token = "synthetic-loopback-token"
    try Data(token.utf8).write(to: directory.appendingPathComponent("token"))
    let expected = OperationRecorder.scope(route: .local, device: config.device, identity: token)
    #expect(CaptureStatePublishing.recorder(for: config)?.scope == expected)
  }

  @MainActor @Test func launchControlsAndPermissionRechecksProduceOnlyObservedChanges() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("capture-state-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    let key = SymmetricKey(size: .bits256)
    let first = try makeRecorder(root, key: key, identity: "first-hub")
    let second = try makeRecorder(root, key: key, identity: "second-hub")
    var destination = first
    var permission = CaptureStateObservation.Permission.denied
    var now = Date()
    var applied: [Bool] = []
    let delegate = AppDelegate(config: Config(dataDir: root, bun: ""), settings: MemorySettings(), pauseClock: { now })
    delegate.captureStatePublishing = CaptureStatePublishing(resolveRecorder: { destination }, permissions: { _ in
      [.permission(.screen, permission)]
    })
    delegate.sources = DataSourceRegistry(toggles: SourceToggles(store: MemorySettings()))
    delegate.sources.register(BlockSource("screen") { $0.onApply = { applied.append($0) } })

    delegate.startRecordingCaptureState()
    delegate.setSource("screen", false)
    delegate.setSource("screen", false)
    delegate.setSource("screen", true)
    let deadline = now.addingTimeInterval(1)
    delegate.pause(until: deadline)
    delegate.pause(until: deadline)
    now = deadline
    #expect(!delegate.paused)
    delegate.resume()
    #expect(applied == [false, true, false, false, true, true])

    permission = .granted
    let activation = Notification(name: NSApplication.didBecomeActiveNotification)
    delegate.applicationDidBecomeActive(activation)
    delegate.applicationDidBecomeActive(activation)

    let original = try await events(first)
    #expect(original.compactMap { $0["attrs"]?.objectValue?["value"]?.stringValue } ==
      ["resumed", "enabled", "denied", "disabled", "enabled", "paused", "resumed", "granted"])
    let automaticResume = try #require(original.dropFirst(6).first)
    #expect(automaticResume["at_ms"] == .int(Int64(deadline.timeIntervalSince1970 * 1_000)))
    destination = second
    delegate.observeCaptureState(checkPermissions: false)
    let replacement = try await events(second)
    #expect(replacement.compactMap { $0["attrs"]?.objectValue?["value"]?.stringValue } ==
      ["resumed", "enabled", "granted"])
    let originalKeys = Set(original.compactMap { $0["trace_key"]?.stringValue })
    let replacementKeys = replacement.compactMap { $0["trace_key"]?.stringValue }
    #expect(originalKeys.isDisjoint(with: replacementKeys))
  }

  private func makeRecorder(_ directory: URL, key: SymmetricKey, identity: String) throws -> OperationRecorder {
    let scope = OperationRecorder.scope(route: .local, device: "test-mac", identity: identity)
    return try #require(OperationRecorder(directory: directory, scope: scope) { key })
  }

  private func events(_ recorder: OperationRecorder) async throws -> [[String: DeviceJSON]] {
    let page = try #require(await recorder.batch())
    let envelope = try JSONDecoder().decode([String: DeviceJSON].self, from: JSONEncoder().encode(page))
    return try #require(envelope["events"]?.arrayValue).compactMap(\.objectValue)
  }
}
