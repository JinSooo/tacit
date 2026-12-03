import ApplicationServices
import CollectorCore
import CoreGraphics
import Foundation

/// Main-thread sampling of configuration and non-prompting permission checks. The recorder
/// does the key lookup, deduplication and encrypted writes on its utility queue.
final class CaptureStatePublishing {
  typealias Observation = CaptureStateObservation
  typealias Sources = [(source: Observation.Source, enabled: Bool)]

  private let resolveRecorder: () -> OperationRecorder?
  private let permissions: (Sources) -> [Observation]
  private var recorder: OperationRecorder?

  convenience init(config: Config) {
    self.init(resolveRecorder: { Self.recorder(for: config) }, permissions: Self.observePermissions)
  }

  static func recorder(for config: Config) -> OperationRecorder? {
    guard let route = try? config.hubRoute() else { return nil }
    let recorder: OperationRecorder?
    if let scope = OperationPublishing.pairedScope(config: config, route: route) {
      recorder = OperationPublishing.recorder(config: config, scope: scope)
    } else if route.remote == nil, let token = config.token {
      recorder = OperationPublishing.legacyRecorder(config: config, route: route, token: token)
    } else { return nil }
    return (try? config.hubRoute()) == route ? recorder : nil
  }

  init(resolveRecorder: @escaping () -> OperationRecorder?, permissions: @escaping (Sources) -> [Observation]) {
    self.resolveRecorder = resolveRecorder
    self.permissions = permissions
  }

  func record(paused: Bool, sources: Sources, at date: Date, checkPermissions: Bool) {
    guard let current = resolveRecorder() else { recorder = nil; return }
    let newBinding = recorder?.scope != current.scope
    recorder = current
    current.recordCaptureState([.pause(paused)] + sources.map { .source($0.source, enabled: $0.enabled) }, at: date)
    if checkPermissions || newBinding {
      let observed = permissions(sources)
      let observedAt = Date()
      // A backend switch can publish from another queue while probing permissions.
      guard resolveRecorder()?.scope == current.scope else { return }
      current.recordCaptureState(observed, at: observedAt)
    }
  }

  private static func observePermissions(_ sources: Sources) -> [Observation] {
    let screenCapture: Observation.Permission = CGPreflightScreenCaptureAccess() ? .granted : .denied
    return sources.compactMap { source, enabled in
      switch source {
      case .screen: return .permission(source, AXIsProcessTrusted() ? .granted : .denied)
      case .ocr, .wechat: return .permission(source, screenCapture)
      case .audio: return .permission(source, SystemPermissions.microphoneAccess())
      // Full Disk Access has no preflight API. Only probe the Safari file while the source is
      // enabled. The probe checks whether it can be opened and does not read database contents.
      case .browser: return enabled ? .permission(source, SystemPermissions.safariHistoryAccess()) : nil
      case .agentSessions: return .permission(source, .notRequired)
      case .extensionSource: return .permission(source, .unknown)
      }
    }
  }
}
