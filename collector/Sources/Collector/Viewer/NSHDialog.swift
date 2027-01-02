import AppKit
import SwiftUI
import CollectorCore

/// A native sheet or service panel must not construct a reader, start hub
/// polling, or inherit the reader's command table. The caller owns its actions.
@MainActor enum NSHDialog {
  static func parameters(_ name: String, preferences: UserDefaults = .standard) -> NSHSurface.Object {
    let appearance = ViewerAppearance.saved(in: preferences).rawValue
    return ["mac": true, "form": name, "language": AppLanguage.current.rawValue,
            "appearance": appearance, "preferences": [
              "tacit.appearance": appearance,
              "tacit.accent": ViewerTheme(preference: preferences.string(forKey: ViewerTheme.preferenceKey)).rawValue
            ]]
  }
}

struct MacFirstUse: NSViewRepresentable {
  let downloadsSpeechModel: Bool
  let action: @MainActor (String) async throws -> String?

  @MainActor final class Coordinator {
    var action: @MainActor (String) async throws -> String?
    var surface: NSHSurface?
    init(_ view: MacFirstUse) { action = view.action }
  }
  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeNSView(context: Context) -> NSView {
    var params = NSHDialog.parameters("welcome")
    if downloadsSpeechModel { params["speech"] = L10n.Settings.firstSpeechModelDownload }
    let coordinator = context.coordinator
    let surface = NSHSurface(params: params, control: { _ in AnyView(EmptyView()) }) { [weak coordinator] command, args in
      guard let coordinator, !WindowVisibility.sessionLocked, command == "mac_welcome",
            let choice = args["choice"] as? String else { throw NSHFailure.denied }
      return try await coordinator.action(choice)
    }
    coordinator.surface = surface
    return surface.view
  }

  func updateNSView(_ nsView: NSView, context: Context) { context.coordinator.action = action }
  static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
    coordinator.surface?.stop()
    coordinator.surface = nil
  }
}
