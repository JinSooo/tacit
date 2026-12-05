import AppKit
import ApplicationServices
import SwiftUI
import Testing
@testable import Collector
@testable import CollectorCore

@Test func savedSettingsGroupsFromTheSevenPageLayoutOpenTheirNewPage() {
  #expect(SettingsGroup(preference: "models") == .ai)
  #expect(SettingsGroup(preference: "agents") == .ai)
  #expect(SettingsGroup(preference: "hub") == .devices)
  #expect(SettingsGroup(preference: "maintenance") == .advanced)
  #expect(SettingsGroup(preference: "privacy") == .privacy)
  #expect(SettingsGroup(preference: "sources") == .sources)
  #expect(SettingsGroup(preference: "unknown") == .general)
  #expect(SettingsGroup(preference: nil) == .general)
}

@MainActor @Test func oldSavedGroupIsMappedWhenTheWindowOpens() throws {
  let suite = "test.tacit.settings.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  preferences.set("maintenance", forKey: SettingsGroup.preferenceKey)
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
  #expect(store.settingsGroup == .advanced)

  store.openModelSettings()
  #expect(store.settingsGroup == .ai)
  #expect(store.path == [.settings(.models)])
  store.openBackendSettings()
  #expect(store.settingsGroup == .advanced)
  #expect(store.path == [.settings(.backend)])
}

@Test func aiToolsThatAreNotInstalledOrConnectedAreNotListed() {
  let tools = [
    AgentToolState(id: "claude-code", label: "Claude Code", installed: true, connected: false, partial: false),
    AgentToolState(id: "codex", label: "Codex", installed: false, connected: false, partial: false),
    AgentToolState(id: "claude-desktop", label: "Claude Desktop", installed: false, connected: true, partial: false),
    AgentToolState(id: "antigravity", label: "Antigravity", installed: false, connected: false, partial: true),
  ]
  #expect(AgentToolRows.listed(tools).map(\.id) == ["claude-code", "claude-desktop", "antigravity"])
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect the hosted checklist"))
func setupChecklistExposesCompletionValuesAndKeepsItsActionSeparate() async throws {
  NSApplication.shared.finishLaunching()
  let frame = NSRect(x: -4000, y: -4000, width: 480, height: 140)
  let window = NSWindow(contentRect: frame, styleMask: .titled, backing: .buffered, defer: false)
  let title = "Checklist accessibility fixture \(UUID())"
  window.title = title
  defer {
    window.orderOut(nil)
    window.contentView = nil
  }
  let host = NSHostingView(rootView: VStack {
    SetupStepLabel(done: true, title: "Prepare a sketch", detail: nil)
    HStack {
      SetupStepLabel(done: false, title: "Check the samples", detail: "Samples are ready to review.")
      Button("Open samples") {}
    }
  })
  window.contentView = host
  host.frame.size = frame.size
  window.orderBack(nil)
  host.layoutSubtreeIfNeeded()

  // Query this process from a worker so AppKit can service the request on the main actor.
  let tree = await Task.detached {
    func read(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
      var value: CFTypeRef?
      AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
      return value
    }
    func elements(_ element: AXUIElement, depth: Int = 0) -> [(role: String?, label: String?, value: String?)] {
      guard depth < 12 else { return [] }
      let role = read(element, kAXRoleAttribute) as? String
      let label = read(element, kAXDescriptionAttribute) as? String ?? read(element, kAXTitleAttribute) as? String
      let value = read(element, kAXValueAttribute) as? String
      let children = read(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
      return [(role, label, value)] + children.flatMap { elements($0, depth: depth + 1) }
    }
    let app = AXUIElementCreateApplication(ProcessInfo.processInfo.processIdentifier)
    let windows = read(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    return windows.first { read($0, kAXTitleAttribute) as? String == title }.map { elements($0) }
  }.value
  let elements = try #require(tree)
  #expect(elements.contains { $0.label == "Prepare a sketch" && $0.value == L10n.Settings.setupStepStatus(true) })
  #expect(elements.contains { $0.label?.contains("Check the samples") == true && $0.value == L10n.Settings.setupStepStatus(false) })
  #expect(elements.contains { $0.role == kAXButtonRole && $0.label == "Open samples" })
}
