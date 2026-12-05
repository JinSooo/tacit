import Foundation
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
