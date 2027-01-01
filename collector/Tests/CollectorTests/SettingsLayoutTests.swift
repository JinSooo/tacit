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

@Test @MainActor func appearanceSamplesCenterTheTimelineAndSplitOnlyAtTheMidpoint() throws {
  func render(_ mode: ViewerAppearance) throws -> NSBitmapImageRep {
    let renderer = ImageRenderer(content: AppearanceThumbnail(mode: mode, theme: .ultramarine)
      .frame(width: 68, height: 44))
    renderer.scale = 2
    return NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
  }
  let light = try render(.light), dark = try render(.dark), system = try render(.system)
  // A blank sidebar used to shift the drawing on all three samples.
  for bitmap in [light, dark] {
    let paper = try #require(bitmap.colorAt(x: bitmap.pixelsWide - 1, y: 0))
    let ink = (0..<bitmap.pixelsWide).filter { x in
      (0..<bitmap.pixelsHigh).contains { y in bitmap.colorAt(x: x, y: y) != paper }
    }
    let left = try #require(ink.first), right = bitmap.pixelsWide - 1 - (try #require(ink.last))
    #expect(left > 0 && abs(left - right) <= 1)
  }
  for y in 0..<system.pixelsHigh {
    let matches = (0..<system.pixelsWide).allSatisfy { x in
      let reference = x < system.pixelsWide / 2 ? light : dark
      guard let a = system.colorAt(x: x, y: y), let b = reference.colorAt(x: x, y: y) else { return false }
      // Compositing the mask can round a capsule's antialiased edge by one 8-bit level.
      let delta = max(abs(a.redComponent - b.redComponent), abs(a.greenComponent - b.greenComponent),
                      abs(a.blueComponent - b.blueComponent), abs(a.alphaComponent - b.alphaComponent))
      return (delta * 255).rounded() <= 1
    }
    #expect(matches, "Follow system diverged from the two standalone previews at row \(y)")
  }
}

@Test @MainActor func sessionToolsHaveDistinctLocalIconsInBothAppearances() throws {
  // SwiftPM's test host lacks the app's Resources directory, even in Release.
  let resources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("Resources")
  for scheme in [ColorScheme.light, .dark] {
    func rendered(_ id: String) throws -> Data {
      let image = ImageRenderer(content: ServiceIcon(id: id, size: 24, resources: resources).environment(\.colorScheme, scheme))
      image.scale = 2
      let bitmap = NSBitmapImageRep(cgImage: try #require(image.cgImage))
      return try #require(bitmap.representation(using: .png, properties: [:]))
    }
    var icons = try Set([rendered("unknown")])
    for source in AgentTools.sessionSources {
      let tool = try #require(AgentTools.session(source: source))
      let unique = try icons.insert(rendered(tool.id)).inserted
      #expect(unique, "Missing or repeated icon for \(tool.label) in \(scheme)")
    }
  }
}

@Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to measure session switches"))
@MainActor func sessionToolsShowAllSwitchesInStableOrderWithRoomBetweenRows() async throws {
  let count = AgentTools.sessionSources.count
  let rows = try await inspectSettings(width: 460, height: 1100, waitFor: { elements in
    elements.filter { $0.role == kAXCheckBoxRole }.count == count
  }) {
    SettingsForm {
      Section {
        SessionToolRows(sessions: .init(), health: nil, installed: ["workbuddy.session"], recording: true, open: { _ in }) { _, _ in }
      }
    }
  }
  let switches = rows.filter { $0.role == kAXCheckBoxRole }.sorted { $0.y < $1.y }
  try #require(switches.count == count)
  // Detecting WorkBuddy must not move it above the other tools or hide their switches.
  let labels = try AgentTools.sessionSources.map { source in
    let tool = try #require(AgentTools.session(source: source))
    return L10n.Settings.enableSource(tool.label)
  }
  #expect(switches.compactMap(\.label) == labels)
  let positions = switches.map(\.y)
  // A nested disclosure previously packed one-line rows just 30 pt apart.
  for (top, bottom) in zip(positions, positions.dropFirst()) { #expect(bottom - top >= 40) }
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect the hosted checklist"))
func setupChecklistExposesCompletionValuesAndKeepsItsActionSeparate() async throws {
  let elements = try await inspectSettings(width: 480, height: 140) {
    VStack {
      SetupStepLabel(done: true, title: "Prepare a sketch", detail: nil)
      HStack {
        SetupStepLabel(done: false, title: "Check the samples", detail: "Samples are ready to review.")
        Button("Open samples") {}
      }
    }
  }
  #expect(elements.contains { $0.label == "Prepare a sketch" && $0.value == L10n.Settings.setupStepStatus(true) })
  #expect(elements.contains { $0.label?.contains("Check the samples") == true && $0.value == L10n.Settings.setupStepStatus(false) })
  #expect(elements.contains { $0.role == kAXButtonRole && $0.label == "Open samples" })
}

// Render the same background as hover, using the stronger pressed tint so the test needs no pointer.
@MainActor @Test func settingsRowHighlightReachesBothEdgesOfTheGroupedFormRow() throws {
  _ = NSApplication.shared
  let row = Color.clear.frame(width: 140, height: 32)
    .modifier(SettingsRowHighlight(pressed: true))
    .background(Color.white).environment(\.colorScheme, .light)
  let bitmap = NSBitmapImageRep(cgImage: try #require(ImageRenderer(content: row).cgImage))
  #expect(bitmap.pixelsHigh == 52)
  for y in [2, bitmap.pixelsHigh - 3] {
    let color = try #require(bitmap.colorAt(x: bitmap.pixelsWide / 2, y: y)?.usingColorSpace(.sRGB))
    #expect(color.redComponent < 0.98)
  }
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect the settings controls"))
func generalSettingsExposeOneLanguageMenuAndTheBackupState() async throws {
  let suite = "test.tacit.general.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let config = Config(dataDir: FileManager.default.temporaryDirectory.appendingPathComponent(suite), bun: "")
  let controller = AppDelegate(config: config)
  defer { withExtendedLifetime(controller) {} }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: controller, preferences: preferences)
  let language = LanguageStore(defaults: preferences)
  language.preference = .en
  store.autoBackup = .off
  let elements = try await inspectSettings(width: 700, height: 540) {
    GeneralSettingsView().environment(store).environmentObject(language)
  }
  let menus = elements.filter { $0.role == kAXPopUpButtonRole }
  #expect(menus.count == 1)
  #expect(menus.first?.label == L10n.Settings.displayLanguage)
  #expect(menus.first?.value == "English")
  let backup = try #require(elements.first {
    $0.role == kAXButtonRole && $0.label?.contains(L10n.Settings.automaticBackup) == true
  })
  #expect(backup.label?.contains(L10n.text(zh: "未开启", en: "Off")) == true)
  #expect(elements.contains { $0.role == kAXButtonRole && $0.label == L10n.Settings.spaceCleanup })
  #expect(elements.contains { $0.value == L10n.Settings.softwareUpdate })
  #expect(!elements.contains { $0.value == "Tacit" })
  let removed = ["文字大小", "主题色", "Text size", "Theme color"]
  #expect(!elements.contains { removed.contains($0.value ?? "") || removed.contains($0.label ?? "") })
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect model cleanup controls"))
func idleModelCleanupShowsASeparateButtonOnlyForTheUnselectedModel() async throws {
  let suite = "test.tacit.idle-models.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  let physical = try #require(realpath(FileManager.default.temporaryDirectory.path, nil))
  defer { free(physical) }
  let directory = URL(fileURLWithPath: String(cString: physical)).appendingPathComponent(suite)
  defer {
    preferences.removePersistentDomain(forName: suite)
    try? FileManager.default.removeItem(at: directory)
  }
  var settings = CloudTranscriptionSettings(mode: .cloud)
  settings.quality = "high"
  try settings.save(in: directory)
  for quality in [TranscriptionQuality.precise, .high] {
    let model = try #require(quality.model)
    let folder = directory.appendingPathComponent("models/" + model.directory)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    for file in model.files {
      let url = folder.appendingPathComponent(file.file)
      try Data(repeating: 1, count: 4096).write(to: url)
      let handle = try FileHandle(forWritingTo: url)
      try handle.truncate(atOffset: UInt64(file.bytes))
      try handle.close()
    }
  }
  let delegate = AppDelegate(config: Config(dataDir: directory, bun: ""), settings: preferences)
  #expect(IdleModelCleanup(in: directory).previews().map(\.quality) == [.precise])
  let rows = try await inspectSettings(width: 560, height: 230, waitFor: { elements in
    elements.contains { $0.role == kAXButtonRole && $0.label?.contains("Qwen3-ASR") == true }
  }) {
    SettingsForm {
      Section { IdleModelCleanupRows(delegate: delegate) { Issue.record("Unexpected model removal") } }
    }
  }
  let buttons = rows.filter { $0.role == kAXButtonRole }.compactMap(\.label)
  #expect(buttons.count == 1)
  #expect(buttons.first?.contains("Qwen3-ASR 0.6B") == true)
  #expect(!rows.contains { ($0.value ?? "").contains("Qwen3-ASR 1.7B") })
}

@Test(arguments: [AppLanguage.zh, .en])
func cloudRecordingDisclosesTheDestinationWithoutExposingCustomAddresses(_ language: AppLanguage) throws {
  try AppLanguage.$scopedLanguage.withValue(language) {
    let cloud = CloudTranscriptionSettings(mode: .cloud)
    let provider = try #require(cloud.provider)
    let local = CloudTranscriptionSettings()
    #expect(cloud.recordingNotice.contains(language == .zh ? provider.label : provider.labelEN))
    #expect(!cloud.recordingNotice.contains(language == .zh ? "在本机转成文字" : "transcribed and stored"))
    #expect(local.recordingNotice.contains(language == .zh ? "在本机转成文字" : "transcribed and stored"))
    let customProvider = CloudTranscriptionPreset.all.first(where: \.needsCustomEndpoint)
    let custom = try #require(customProvider)
    let service = CloudTranscriptionSettings(mode: .cloud, preset: custom.id, baseURL: "https://example.test/team-7", model: "demo")
    #expect(!service.recordingNotice.contains("team-7"))
    #expect(service.recordingNotice.contains(language == .zh ? "所选服务商" : "selected provider"))
  }
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect recording settings"))
func returningFromTranscriptionRefreshesTheMountedListAndDetail() async throws {
  let suite = "test.tacit.transcription.\(UUID().uuidString)"
  let directory = FileManager.default.temporaryDirectory.appendingPathComponent(suite)
  let preferences = try #require(UserDefaults(suiteName: suite))
  let controller = AppDelegate(config: Config(dataDir: directory, bun: ""))
  defer {
    withExtendedLifetime(controller) {}
    preferences.removePersistentDomain(forName: suite)
    try? FileManager.default.removeItem(at: directory)
  }
  try CloudTranscriptionSettings(mode: .cloud).save(in: directory)
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: controller, preferences: preferences)
  let audio = DataSourceStatus(id: "audio", title: "Audio", kind: .builtin, enabled: true, permission: .granted,
                               permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: false)
  store.capture.microphones = MicrophoneChoices.list(devices: [], setting: "builtin")
  store.showSettings(.sources)
  store.path = [.source("audio"), .settings(.transcription)]
  // Keep both views mounted, as NavigationStack does on macOS. Saving while away must update both on return.
  func shows(_ mode: CloudTranscriptionSettings.Mode, in rows: [SettingsElement]) -> Bool {
    let buttons = rows.filter { $0.role == kAXButtonRole }.compactMap(\.label)
    return buttons.contains { $0.contains(mode.summary) } && buttons.contains {
      $0.hasPrefix(TranscriptionSettingsView.title) && $0.hasSuffix(TranscriptionSettingsView.label(mode))
    }
  }
  let rows = try await inspectSettings(width: 700, height: 680, waitFor: { elements in
    if !store.path.isEmpty, shows(.cloud, in: elements) {
      try CloudTranscriptionSettings(mode: .local).save(in: directory)
      store.path.removeAll()
    }
    return store.path.isEmpty && shows(.local, in: elements)
  }) {
    VStack {
      SourceListRow(source: audio)
      SourceDetail(source: audio)
    }.environment(store)
  }
  #expect(store.path.isEmpty)
  #expect(shows(.local, in: rows))
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect privacy rules"))
func privacyRulesExplainThatConnectedToolsCannotReadPrivateText() async throws {
  let elements = try await inspectSettings(width: 700, height: 300) { PrivacyRulesView() }
  let notice = L10n.text(zh: "AI 工具读不到私密记录", en: "AI tools can’t read private records")
  #expect(elements.contains { $0.value?.contains(notice) == true })
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect screenshot cleanup"),
                 arguments: [true, false])
func screenshotCleanupPreservesCaptureConsent(saving: Bool) async throws {
  let name = "test.screenshot-cleanup.\(UUID())"
  let prefs = try #require(UserDefaults(suiteName: name))
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(name)
  defer {
    prefs.removePersistentDomain(forName: name)
    try? FileManager.default.removeItem(at: root)
  }
  prefs.set(saving, forKey: VisualOptions.saveKey)
  prefs.set(14, forKey: VisualOptions.daysKey)
  // Existing screenshots must remain manageable even when storage was previously turned off.
  if !saving { try FileManager.default.createDirectory(at: FrameVault(root: root).folder, withIntermediateDirectories: true) }
  let before = VisualOptions(prefs)
  let rows = try await inspectSettings(width: 460, height: 218, snapshot: saving ? "screenshot-cleanup.png" : nil, waitFor: {
    $0.contains { $0.role == kAXTextFieldRole && $0.value == "14" }
  }) {
    SettingsForm { VisualRetentionSettings(root: root) }
      .defaultAppStorage(prefs).background(Palette.paper).environment(\.colorScheme, .light)
  }
  let keep = L10n.text(zh: "不自动清除截图", en: "Keep screenshots indefinitely")
  let clear = L10n.text(zh: "清除本机截图…", en: "Clear all saved screenshots on this Mac…")
  let switches = rows.filter { $0.role == kAXCheckBoxRole }
  #expect(switches.count == 1 && switches.first?.label == keep)
  #expect(rows.contains { $0.role == kAXButtonRole && $0.label == clear })
  #expect(rows.contains { $0.role == kAXTextFieldRole && $0.value == "14" })
  #expect(VisualOptions(prefs) == before)
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect source actions"),
                 arguments: [false, true])
func sourcesKeepWeChatAndExistingPluginsWithoutOfferingLocalInstallation(alreadyAdded: Bool) async throws {
  final class Fixture: CaptureControlling {
    var alreadyAdded = false
    func captureSnapshot() -> CaptureSnapshot {
      var snapshot = CaptureSnapshot()
      snapshot.pluginsAvailable = true
      let ids = alreadyAdded ? ["agent-sessions", "wechat", "ext-notes"] : ["agent-sessions"]
      snapshot.sources = ids.map {
        DataSourceStatus(id: $0, title: $0, kind: .plugin, enabled: $0 != "wechat", permission: .notNeeded,
                         permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: false)
      }
      return snapshot
    }
    func perform(_ action: CaptureAction) {
      if case .setSource = action { Issue.record("Opening Sources must not activate a source") }
    }
    func pluginCommand(_ request: PluginRequest) async throws -> PluginResponse { throw CancellationError() }
  }
  let controls = Fixture()
  controls.alreadyAdded = alreadyAdded
  defer { withExtendedLifetime(controls) {} }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: controls)
  store.refreshCapture()
  let elements = try await inspectSettings(width: 700, height: 540) { SourcesSettingsView().environment(store) }
  let buttons = elements.filter { $0.role == kAXButtonRole }
  let hidden = [L10n.Settings.addSource, L10n.Settings.addLocalPlugin, L10n.Settings.installFromFolder,
                L10n.text(zh: "插件开发文档", en: "Plugin developer guide")]
  #expect(!elements.contains { hidden.contains($0.label ?? "") || hidden.contains($0.value ?? "") })
  let addWeChat = L10n.text(zh: "添加并开启微信对话", en: "Add and enable WeChat conversations")
  #expect(buttons.contains { $0.label == addWeChat } == !alreadyAdded)
  if !alreadyAdded {
    #expect(elements.contains { $0.value == L10n.Settings.wechatSourceNote || $0.label == L10n.Settings.wechatSourceNote })
  }
  if alreadyAdded {
    #expect(buttons.filter { $0.label?.contains("wechat") == true }.count == 1)
    #expect(buttons.contains { $0.label?.contains("ext-notes") == true })
  }
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect the data actions"))
func textRecordImportAndExportRemainSeparateActions() async throws {
  let config = Config(dataDir: FileManager.default.temporaryDirectory, bun: "")
  let elements = try await inspectSettings(width: 600, height: 160) {
    SettingsForm { Section { UserExportSettingsRow(config: config) } }
  }
  #expect(elements.contains { $0.value == L10n.Settings.textRecords })
  for action in [L10n.Settings.importAction, L10n.Settings.exportAction] {
    #expect(elements.contains { $0.role == kAXButtonRole && $0.label == action })
  }
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect the model editor"))
func perTaskModelSettingsOnlyExposeOneEditorAndKeepTheProviderCatalogClosed() async throws {
  let data = try modelFixture()
  let api = HubAPI(base: { URL(string: "http://fixture.invalid")! }, token: { nil }, deviceAction: { action, _, _, _ in
    let payload: Data
    switch action {
    case "settings.models.get": payload = data
    case "settings.models.catalog": payload = Data(#"{"models":["deepseek-flash"]}"#.utf8)
    case "status.get": payload = Data(#"{"distill":{"last_ok_at":"2026-01-05T10:00:00Z"}}"#.utf8)
    default: throw CancellationError()
    }
    return DeviceResponsePayload(status: 200, body: [:], bodyData: payload)
  })
  let suite = "test.tacit.model-layout.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: api, device: "fixture", controls: nil, preferences: preferences)
  let resources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("Resources/Phosphor")
  CTFontManagerRegisterFontsForURL(resources.appendingPathComponent("Phosphor.ttf") as CFURL, .process, nil)
  let elements = try await inspectSettings(width: 580, height: 530, snapshot: "model-editor-task.png") {
    ModelSettingsView(page: .modelTask("hour")).environment(store).background(Palette.paper)
      .environment(\.colorScheme, .light)
  }
  #expect(elements.filter { $0.role == kAXTextFieldRole && $0.value == "deepseek-flash" }.count == 1)
  #expect(elements.filter { $0.role == kAXButtonRole && $0.label == L10n.Settings.testConnection }.count == 1)
  #expect(!elements.contains { $0.label == "MiniMax" || $0.value == "MiniMax" })
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect backup actions"))
func priorBackupCountsDoNotExpandTheCurrentSelection() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  let suite = "test.tacit.backup-layout.\(UUID().uuidString)"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer {
    preferences.removePersistentDomain(forName: suite)
    try? FileManager.default.removeItem(at: root)
  }
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  let cli = root.appendingPathComponent("test-backup")
  let selection = String(repeating: "ab", count: 32)
  let script = """
  #!/bin/sh
  test "$RA_BACKUP_SELECTION" = inspect || exit 1
  test "$4" = status || exit 1
  echo '{"path":"S3 · storage.example","cloud":true,"selection_id":"\(selection)","last":{"created_at":"2026-10-20T10:00:00.000Z","records":1,"media":{"recordings":1,"frames":1,"pending":1}}}'
  """
  try script.write(to: cli, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: cli.path)
  let config = Config(dataDir: root, repo: root.path, bun: cli.path)
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
  let add = try #require(IncrementalBackup.Scope.text.addition) + "…"
  let rows = try await inspectSettings(width: 530, height: 460, snapshot: "backup-text-only.png", waitFor: {
    $0.contains { $0.role == kAXButtonRole && $0.label == add }
  }) {
    SettingsForm { IncrementalBackupSettingsRows(config: config) }
      .environment(store).background(Palette.paper).environment(\.colorScheme, .light)
  }
  let body = rows.flatMap { [$0.label, $0.value].compactMap { $0 } }.joined(separator: "\n")
  #expect(body.contains(IncrementalBackup.Scope.text.description))
  #expect(!body.contains(IncrementalBackup.Scope.all.description))
  #expect(!body.contains(L10n.text(zh: "下次会自动重试", en: "will be retried")))
  #expect(rows.contains { $0.role == kAXButtonRole && $0.label == add })
}

@MainActor @Test(.enabled(if: AXIsProcessTrusted(), "Requires Accessibility access to inspect storage actions"))
func storageUsageExposesDetailsSeparatelyFromCleanup() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  try Data(repeating: 3, count: 12_000).write(to: root.appendingPathComponent("history.db"))
  let vault = root.appendingPathComponent("imported-media")
  try FileManager.default.createDirectory(at: vault, withIntermediateDirectories: true)
  try Data(repeating: 4, count: 40_000).write(to: vault.appendingPathComponent("sample.tmedia"))
  let paired = root.appendingPathComponent("remote-abcdefghijklmnopqrstuvwxyz/audio-generation-7/audio")
  try FileManager.default.createDirectory(at: paired, withIntermediateDirectories: true)
  try Data(repeating: 5, count: 8192).write(to: paired.appendingPathComponent("sample.enc"))
  let remoteAudio = L10n.text(zh: "连接其他电脑时的录音", en: "Recordings made while connected to another computer")
  let scope = L10n.text(zh: "不包含在这台 Mac 的自动备份中", en: "Excluded from automatic backups on this Mac")
  let show = L10n.text(zh: "查看明细", en: "Show details")
  let hide = L10n.text(zh: "收起明细", en: "Hide details")
  let history = L10n.text(zh: "历史记录与索引", en: "History and indexes")
  let imports = L10n.text(zh: "导入的文件", en: "Imported files")
  let initial = try await inspectSettings(width: 460, height: 150, waitFor: {
    $0.contains { $0.role == kAXButtonRole && $0.label == show }
  }) {
    SettingsForm { LocalStorageSection(directory: root, revision: 0) }
  }
  #expect(initial.contains { $0.role == kAXButtonRole && $0.label == show })
  #expect(!initial.contains { $0.label == history || $0.value == history })
  #expect(!initial.contains { $0.label == imports || $0.value == imports })
  #expect(!initial.contains { $0.label == remoteAudio || $0.value == remoteAudio })
  let rows = try await inspectSettings(width: 460, height: 310, snapshot: "storage-usage.png", waitFor: {
    $0.contains { $0.label == imports || $0.value == imports }
  }) {
    SettingsForm { LocalStorageSection(directory: root, revision: 0, expanded: true) }
      .background(Palette.paper).environment(\.colorScheme, .light)
  }
  #expect(rows.contains { $0.role == kAXButtonRole && $0.label == hide })
  #expect(rows.contains { $0.label == history || $0.value == history })
  #expect(rows.contains { $0.label == imports || $0.value == imports })
  #expect(rows.contains { $0.label == remoteAudio || $0.value == remoteAudio })
  #expect(rows.contains { $0.label == scope || $0.value == scope })
  let models = L10n.text(zh: "本机模型", en: "Local models")
  #expect(!rows.contains { $0.label == models || $0.value == models })
  #expect(!rows.contains { $0.role == kAXButtonRole && $0.label == L10n.Settings.deleteEllipsis })
}

private typealias SettingsElement = (role: String?, label: String?, value: String?, y: CGFloat)

// Read the same accessibility attributes from this test's own hosting
// view. SwiftUI nodes expose the selectors without protocol conformance.
@MainActor private func hostedSettings(_ object: Any, depth: Int = 0) -> [SettingsElement] {
  guard depth < 12 else { return [] }
  let node = object as AnyObject
  let role = node.accessibilityRole?()?.rawValue
  // The in-process SwiftUI fallback can return attributed menu titles,
  // despite the Objective-C accessibility selectors declaring NSString.
  func text(_ name: String) -> String? {
    let selector = NSSelectorFromString(name)
    guard let element = object as? NSObject, element.responds(to: selector),
          let result = element.perform(selector)?.takeUnretainedValue() else { return nil }
    return (result as? NSAttributedString)?.string ?? (result as? String)
  }
  let label = text("accessibilityLabel") ?? text("accessibilityTitle")
  let value: Any? = node.accessibilityValue?()
  // AppKit measures screen coordinates up from the bottom. The assertions
  // use AX's top-to-bottom order and relative distances.
  let y = -(node.accessibilityFrame?().maxY ?? 0)
  let children = node.accessibilityChildren?() ?? []
  return [(role, label, value as? String, y)] + children.flatMap { hostedSettings($0, depth: depth + 1) }
}

@MainActor private func inspectSettings<Content: View>(
  width: CGFloat, height: CGFloat, snapshot: String? = nil,
  waitFor: (([SettingsElement]) throws -> Bool)? = nil, @ViewBuilder content: () -> Content
) async throws -> [SettingsElement] {
  NSApplication.shared.finishLaunching()
  let frame = NSRect(x: -4000, y: -4000, width: width, height: height)
  let window = NSWindow(contentRect: frame, styleMask: .titled, backing: .buffered, defer: false)
  let title = "Settings accessibility fixture \(UUID())"
  window.title = title
  defer {
    window.orderOut(nil)
    window.contentView = nil
  }
  let host = NSHostingView(rootView: content())
  window.contentView = host
  host.frame.size = frame.size
  if snapshot != nil { window.appearance = NSAppearance(named: .aqua) }
  window.orderBack(nil)
  host.layoutSubtreeIfNeeded()
  // Query this process from a worker so AppKit can service the request on the main actor.
  func readTree() async -> [SettingsElement]? {
    let (tree, selfReference) = await Task.detached { () -> ([SettingsElement]?, Bool) in
      func read(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        return value
      }
      func elements(_ element: AXUIElement, depth: Int = 0) -> [SettingsElement] {
        guard depth < 12 else { return [] }
        let role = read(element, kAXRoleAttribute) as? String
        let label = read(element, kAXDescriptionAttribute) as? String ?? read(element, kAXTitleAttribute) as? String
        let value = read(element, kAXValueAttribute) as? String
        let children = read(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
        var position = CGPoint.zero
        if role == kAXCheckBoxRole, let raw = read(element, kAXPositionAttribute), CFGetTypeID(raw) == AXValueGetTypeID() {
          AXValueGetValue(raw as! AXValue, .cgPoint, &position)
        }
        return [(role, label, value, position.y)] + children.flatMap { elements($0, depth: depth + 1) }
      }
      let app = AXUIElementCreateApplication(ProcessInfo.processInfo.processIdentifier)
      let windows = read(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
      // In a locked session AXWindows can contain only the application
      // itself. Do not hide an ordinary missing window or missing control.
      let loop = !windows.isEmpty && windows.allSatisfy { CFEqual($0, app) }
      let window = windows.first { read($0, kAXTitleAttribute) as? String == title }
      return (window.map { elements($0) }, loop)
    }.value
    return selfReference ? hostedSettings(host) : tree
  }

  // AXWindows may be temporarily unavailable as another fixture closes,
  // even for a static page. Still require this window and all its assertions.
  func ready(_ tree: [SettingsElement]?) throws -> Bool {
    guard let tree else { return false }
    if let waitFor { return try waitFor(tree) }
    return snapshot == nil || tree.contains { $0.role == kAXTextFieldRole }
  }
  var tree = await readTree()
  let deadline = ContinuousClock.now + .seconds(4)
  while try !ready(tree), ContinuousClock.now < deadline {
    try await Task.sleep(for: .milliseconds(50))
    host.layoutSubtreeIfNeeded()
    tree = await readTree()
  }
  if let snapshot {
    host.layoutSubtreeIfNeeded()
    let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    window.effectiveAppearance.performAsCurrentDrawingAppearance { host.cacheDisplay(in: host.bounds, to: bitmap) }
    let data = try #require(bitmap.representation(using: .png, properties: [:]))
    let output = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent(".build/ui-snapshots")
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
    try data.write(to: output.appendingPathComponent(snapshot))
  }
  return try #require(tree)
}
