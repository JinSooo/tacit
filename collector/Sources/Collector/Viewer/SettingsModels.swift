import SwiftUI
import CollectorCore

/// AI 模型：三档分别选提供方、模型、地址；API key 只写进钥匙串，界面只显示是否已设置（docs/rules/distill.md）。
struct ModelSettingsView: View {
  @Environment(ViewerStore.self) private var store
  @State private var info: ModelSettingsInfo?
  @State private var saved: [String: ModelTierConfig] = [:]
  @State private var draft: [String: ModelTierConfig] = [:]
  @State private var error: String?
  @State private var saving = false
  @State private var tests: [String: TestState] = [:]
  @State private var testingConnection = false
  @State private var localModels: [String: [String]] = [:]
  @State private var localModelErrors: [String: String] = [:]
  @State private var localModelLoading: Set<String> = []
  @State private var editingKey: KeyTarget?
  @State private var catalogModels: [String: [String]] = [:]
  @State private var catalogKeyPreset: String?
  @State private var catalogRevision = 0
  @State private var workspaceInputs: [String: String] = [:]
  @State private var removingKey: String?
  @State private var health: DistillHealth?
  @State private var healthUnavailable = false
  @State private var summaryFailureDetail: String?
  /// 三档的提供商、地址和思考强度一样时合成一组显示；用户点“按任务分别设置”后才展开三档。
  @State private var splitTiers = false
  /// 合成一组时各任务的模型名不同，每个任务占一行。只在读到设置或撤销时判断，打字时不会突然折起或展开。
  @State private var modelPerTask = false

  enum TestState: Equatable { case running, ok(Double?), failed(String, detail: String?) }

  private struct SummaryFailureDetails: Decodable {
    let lastFailureDetail: [String: String?]?
  }

  private struct ConnectionTestPayload: Decodable {
    let ok: Bool
    let ms: Double?
    let error: String?
    let detail: String?
  }

  static let tiers = ["minute", "hour", "day"]
  private static let showsLocalModelOptions = false
  /// 本机模型服务走 OpenAI 兼容接口，不需要 key。
  static var presets: [(id: String, label: String, url: String)] { [
    ("ollama", L10n.Settings.localOllama, "http://127.0.0.1:11434/v1"),
    ("lmstudio", L10n.Settings.localLMStudio, "http://127.0.0.1:1234/v1"),
  ] }

  var body: some View {
    SettingsForm {
      if let info {
        if info.configError != nil {
          SettingsMessage(text: store.isRemoteBackend ? L10n.Settings.remoteModelRequired : L10n.Settings.invalidModelSettings)
        }
        if sharesConnection {
          tierSection(Self.tiers[0], info: info, together: true).disabled(saving)
        } else {
          ForEach(Self.tiers, id: \.self) { tier in tierSection(tier, info: info) }.disabled(saving)
        }
        otherKeysSection(info)
        if draft != saved {
          HStack {
            Spacer()
            Button(L10n.Settings.revertChanges) {
              draft = saved
              workspaceInputs = [:]
              splitTiers = !Self.sameConnection(saved); modelPerTask = !Self.sameModel(saved)
            }.disabled(saving)
            Button(saving ? L10n.Settings.saving : L10n.Settings.save) { Task { await save() } }.keyboardShortcut(.defaultAction).disabled(saving || !canSaveModels)
          }
        }
      } else if error == nil {
        ProgressView().frame(maxWidth: .infinity)
      }
      if let error { SettingsMessage(text: error) }
    }
    .task {
      // 整理状态和用量自己跟上，不让人点“刷新”；第一次没读到的设置也在这里重试。
      while !Task.isCancelled {
        if info == nil { await load() }
        await loadHealth()
        await WindowVisibility.pause(.seconds(30))
      }
    }
    .task(id: CatalogRequest(presets: catalogsToLoad, revision: catalogRevision)) { await loadCatalogs() }
    .sheet(item: $editingKey) { target in
      KeyEntrySheet(provider: target.id, label: target.name) {
        if target.id == "openai-compatible" {
          catalogKeyPreset = target.preset ?? ""
          catalogRevision += 1
        }
        await load()
      }
    }
    .confirmationDialog(L10n.Settings.deleteAPIKeyQuestion, isPresented: Binding(get: { removingKey != nil }, set: { if !$0 { removingKey = nil } })) {
      if let provider = removingKey { Button(L10n.Settings.delete, role: .destructive) { Task { await removeKey(provider); removingKey = nil } } }
      Button(L10n.Settings.cancel, role: .cancel) { removingKey = nil }
    } message: {
      if let provider = removingKey, !draft.values.contains(where: { $0.provider == provider && !Self.isLoopback($0.baseUrl) }) {
        Text(L10n.Settings.unusedAPIKey)
      } else {
        Text(L10n.Settings.apiKeyDeletionNote)
      }
    }
  }

  private struct KeyTarget: Identifiable { let id: String; let name: String; let preset: String? }
  private struct CatalogRequest: Equatable { let presets: [String]; let revision: Int }

  private var catalogsToLoad: [String] {
    guard let info, (info.keys["openai-compatible"] ?? nil) == true else { return [] }
    // The existing key slot is shared. Only look up a saved service, or the one whose key was just entered.
    let savedServices = Set(saved.values.filter { $0.provider == "openai-compatible" && !Self.isLoopback($0.baseUrl) }
      .map { openAIPreset($0)?.id ?? "" })
    let authorized = catalogKeyPreset ?? (savedServices.count == 1 ? savedServices.first : nil)
    return Set(draft.values.compactMap { config -> String? in
      guard let preset = openAIPreset(config), preset.supportsModels, preset.id == authorized else { return nil }
      return preset.id
    }).sorted()
  }

  private func loadCatalogs() async {
    let targets = catalogsToLoad
    catalogModels = [:]
    for id in targets {
      if let models = try? await store.api.presetModels(id), !Task.isCancelled {
        catalogModels[id] = models
      }
    }
  }

  // MARK: 每一档

  /// 没有分开时只显示一组，提供商、地址和思考强度的改动同时写进三档。是否分开由 splitTiers 决定：
  /// 读到的三档不一样时自动分开，只有点“全部任务都用这一组”才合回去。
  private var sharesConnection: Bool { !splitTiers && Self.sameConnection(draft) }

  private static func same<Value: Equatable>(_ tiers: [String: ModelTierConfig], _ value: (ModelTierConfig) -> Value) -> Bool {
    let values = Self.tiers.compactMap { tiers[$0].map(value) }
    return values.allSatisfy { $0 == values.first }
  }
  private static func sameModel(_ tiers: [String: ModelTierConfig]) -> Bool { same(tiers, \.model) }
  private static func sameConnection(_ tiers: [String: ModelTierConfig]) -> Bool {
    same(tiers, \.provider) && same(tiers, \.baseUrl) && same(tiers, \.reasoningEffort)
  }

  @ViewBuilder func tierSection(_ tier: String, info: ModelSettingsInfo, together: Bool = false) -> some View {
    let remote = store.isRemoteBackend
    let scope = together ? Self.tiers : [tier]
    let c = tierConfig(tier)
    let provider = info.providers.first { $0.id == c.provider }
    let local = Self.isLoopback(c.baseUrl)
    let preset = openAIPreset(c)
    let localOptions = !remote && Self.showsLocalModelOptions && local
    Section {
      Picker(L10n.Settings.provider, selection: Binding(get: { choice(c) }, set: { id in choose(id, for: scope, info: info) })) {
        if remote && c.provider.isEmpty { Text(L10n.Settings.selectProvider).tag("") }
        ForEach(info.openaiPresets) { Text($0.name).tag($0.id) }
        let available = info.availableProviders(remote: remote)
        ForEach(["anthropic", "openai-compatible", "claude-cli", "codex-cli"].compactMap { id in
          available.first { $0.id == id }
        }, id: \.id) { entry in
          Text(entry.id == "openai-compatible" ? L10n.Settings.customOpenAIProvider : label(entry.id, info: info)).tag(entry.id)
        }
        if !remote && Self.showsLocalModelOptions {
          Divider()
          ForEach(Self.presets, id: \.id) { Text($0.label).tag($0.id) }
        }
      }
      .valueMenuTint()
      if together, modelPerTask {
        ForEach(Self.tiers, id: \.self) { task in
          SettingsRow { modelField([task], localOptions: localOptions) } label: {
            Text(taskName(task, info))
            if let note = L10n.Settings.tierDescription(task, fallback: info.tierInfo[task]?.description) { caption(note) }
          }
        }
      } else {
        SettingsRow(L10n.Settings.model) { modelField(scope, localOptions: localOptions) }
      }
      if let preset, preset.workspacePlaceholder != nil {
        workspaceRow(preset, scope: scope, config: c)
        if !workspaceMissing(c), let address = c.baseUrl {
          SettingsRow(L10n.Settings.address) { Text(verbatim: address).textSelection(.enabled) }
        }
      } else if provider?.baseUrl == true {
        SettingsRow(L10n.Settings.address, alignment: .firstTextBaseline) {
          VStack(alignment: .trailing, spacing: 4) {
            TextField(L10n.Settings.address, text: Binding(get: { c.baseUrl ?? "" }, set: { url in update(scope) { $0.baseUrl = url.isEmpty ? nil : url } }),
                      prompt: Text(c.provider == "anthropic" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"))
              .labelsHidden().textFieldStyle(.roundedBorder).frame(maxWidth: 320)
            if let note = addressNote(c.baseUrl, local: local, remote: remote) {
              Text(note).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
        if localOptions, c.provider == "openai-compatible", let url = c.baseUrl {
          HStack {
            if localModelLoading.contains(url) { Text(L10n.Settings.loadingLocalModels).foregroundStyle(Palette.muted) }
            else if let error = localModelErrors[url] { SettingsMessage(text: error) }
            else if localModels[url] == [] { Text(L10n.Settings.noLocalModels).foregroundStyle(Palette.muted) }
            Spacer()
            Button(L10n.Settings.refreshModels) { Task { await loadLocalModels(url) } }.disabled(localModelLoading.contains(url))
          }
        }
      }
      // key 跟着用它的模型放：同一个提供商共用一个 key，分开设置时每一档都显示同一个。
      if let provider, provider.needsKey, !local { keyRow(provider, info: info, preset: preset) }
      if c.provider == "openai-compatible", preset == nil {
        Picker(L10n.Settings.thinkingEffort, selection: Binding(get: { c.reasoningEffort ?? "" }, set: { effort in update(scope) { $0.reasoningEffort = effort.isEmpty ? nil : effort } })) {
          Text(L10n.Settings.modelDefault).tag("")
          Text(L10n.Settings.off).tag("none")
          Text(L10n.Settings.low).tag("low")
          Text(L10n.Settings.medium).tag("medium")
          Text(L10n.Settings.high).tag("high")
        }
        .valueMenuTint()
      }
      statusRow(scope, info: info, first: together || tier == Self.tiers[0])
    } header: {
      // 合成一组时页标题已经写着“整理用的模型”，不再重复一个组标题。
      if !together { Text(taskName(tier, info)) }
    } footer: {
      if together {
        HStack(alignment: .firstTextBaseline) {
          // 三行模型各自写着用在哪里，不再重复。
          if !modelPerTask { Note(L10n.Settings.sharedModelNote) }
          Spacer()
          Button(modelPerTask ? L10n.Settings.separateProviders : L10n.Settings.separateModels) { splitTiers = true }.buttonStyle(.neutral)
        }
      } else if tier == Self.tiers[0] {
        HStack(alignment: .firstTextBaseline) {
          if let detail = L10n.Settings.tierDescription(tier, fallback: info.tierInfo[tier]?.description) { Note(detail) }
          Spacer()
          // 分开后能合回去：三个任务都改成这一组，没保存前可以撤销。
          Button(L10n.Settings.shareModel) {
            for t in Self.tiers { draft[t] = c }
            workspaceInputs = [:]
            tests = [:]
            splitTiers = false
            modelPerTask = false
          }.buttonStyle(.neutral)
        }
      } else if let detail = L10n.Settings.tierDescription(tier, fallback: info.tierInfo[tier]?.description) { Note(detail) }
    }
    .task(id: c.baseUrl) { if localOptions, c.provider == "openai-compatible", let url = c.baseUrl { await loadLocalModels(url) } }
    .onChange(of: scope.map(tierConfig)) { for t in scope { tests[t] = nil } }
  }

  private func workspaceRow(_ preset: ModelSettingsInfo.OpenAIPreset, scope: [String], config: ModelTierConfig) -> some View {
    let tier = scope[0]
    return SettingsRow(L10n.Settings.workspaceID) {
      VStack(alignment: .trailing, spacing: 4) {
        TextField(L10n.Settings.workspaceID, text: Binding(
          get: { workspaceInputs[tier] ?? preset.workspaceID(in: config.baseUrl ?? "") ?? "" },
          set: { value in
            workspaceInputs[tier] = value
            update(scope) { $0.baseUrl = preset.address(workspaceID: value) }
          }
        )).labelsHidden().textFieldStyle(.roundedBorder).frame(maxWidth: 240)
        if workspaceMissing(config) { caption(L10n.Settings.workspaceRequired) }
      }
    }
  }

  private func workspaceMissing(_ config: ModelTierConfig) -> Bool {
    guard let url = config.baseUrl else { return false }
    return info?.openaiPresets.contains { $0.workspacePlaceholder.map(url.contains) == true } == true
  }

  private func taskName(_ tier: String, _ info: ModelSettingsInfo) -> String {
    L10n.Settings.tierName(tier, fallback: info.tierInfo[tier]?.label ?? tier)
  }

  private func tierConfig(_ tier: String) -> ModelTierConfig {
    draft[tier] ?? ModelTierConfig(provider: store.isRemoteBackend ? "" : "codex-cli", model: "")
  }

  private func update(_ scope: [String], _ change: (inout ModelTierConfig) -> Void) {
    for tier in scope {
      var config = tierConfig(tier)
      change(&config)
      draft[tier] = config
    }
  }

  private func modelField(_ scope: [String], localOptions: Bool) -> some View {
    let c = tierConfig(scope[0])
    return HStack(spacing: 8) {
      TextField(L10n.Settings.model, text: Binding(get: { c.model }, set: { name in update(scope) { $0.model = name } }),
                prompt: Text(placeholder(c.provider)))
        // 带框的输入框：没框、靠右的字看着像只读的值，不知道能改。
        .labelsHidden().textFieldStyle(.roundedBorder)
      if let preset = openAIPreset(c) {
        Menu(L10n.Settings.chooseModel) {
          ForEach(catalogModels[preset.id] ?? preset.recommended, id: \.self) { model in
            Button(model) { update(scope) { $0.model = model } }
          }
        }.fixedSize()
      } else if localOptions, let models = localModels[c.baseUrl ?? ""], !models.isEmpty {
        Menu(L10n.Settings.localModels) { ForEach(models, id: \.self) { m in Button(m) { update(scope) { $0.model = m } } } }
          .fixedSize()
      }
    }
    .frame(maxWidth: 240)
  }

  private func caption(_ text: String) -> some View {
    Text(text).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
  }

  private func addressNote(_ url: String?, local: Bool, remote: Bool) -> String? {
    if remote { return L10n.Settings.remoteModelAddressNote }
    if local { return L10n.Settings.localModelAddressNote }
    if let url, !url.isEmpty { return L10n.Settings.modelAddressNote }
    return nil
  }

  /// 卡片最后一行：最近整理时间（或出的问题）和测试连接。整理状态是整体的，只放在第一组；问题放在出问题的那一档。
  @ViewBuilder private func statusRow(_ scope: [String], info: ModelSettingsInfo, first: Bool) -> some View {
    let state = health?.state
    let failingHere: String? = {
      guard case .failing(let reason)? = state else { return nil }
      let target = health?.failingTier.flatMap { Self.tiers.contains($0) ? $0 : nil } ?? Self.tiers[0]
      return scope.contains(target) ? reason : nil
    }()
    let testing = scope.contains { tests[$0] == .running }
    let button = Button(testing ? L10n.Settings.testing : L10n.Settings.testConnection) {
      store.noteDiagnosticButton(.testModel)
      Task { await test(scope) }
    }
      .disabled(testingConnection || scope.map(tierConfig).contains { $0.provider.isEmpty || $0.model.isEmpty || workspaceMissing($0) })
    if let failingHere {
      SettingsMessage(text: L10n.Settings.modelFailure(failingHere, fallback: L10n.Settings.summaryFailure))
      if let summaryFailureDetail { ModelFailureDetail(text: summaryFailureDetail).id(summaryFailureDetail) }
    }
    if first, healthUnavailable {
      SettingsRow(L10n.Settings.latestSummary) { HStack(spacing: 12) { Text(L10n.Settings.currentlyUnavailable).foregroundStyle(Palette.attention); button } }
    } else if first, let time = health?.lastOkAt.flatMap(ViewerTime.parse) {
      SettingsRow(L10n.Settings.latestSummary) { HStack(spacing: 12) { Text(Fmt.dateTime(time)).foregroundStyle(Palette.muted); button } }
    } else if first, state == .waiting {
      SettingsRow(L10n.Settings.latestSummary) { HStack(spacing: 12) { Text(L10n.Settings.awaitingFirstSummary).foregroundStyle(Palette.muted); button } }
    } else {
      SettingsRow(L10n.Settings.connection) { button }
    }
    testResult(scope, info: info, testing: testing)
  }

  /// 几个任务一起测时，没通过的写明是哪个任务。
  @ViewBuilder private func testResult(_ scope: [String], info: ModelSettingsInfo, testing: Bool) -> some View {
    let named = scope.count > 1 && modelPerTask
    let failures: [(tier: String, message: String, detail: String?)] = scope.compactMap { tier in
      guard case .failed(let message, let detail)? = tests[tier] else { return nil }
      return (tier, message, detail)
    }
    let passed: [Double?] = scope.compactMap { if case .ok(let ms)? = tests[$0] { return .some(ms) }; return nil }
    if testing {
      Text(L10n.Settings.connectionTestNote).foregroundStyle(Palette.muted)
    } else if !failures.isEmpty {
      ForEach(named ? failures : Array(failures.prefix(1)), id: \.tier) { failure in
        SettingsMessage(text: named ? L10n.Settings.taskConnection(taskName(failure.tier, info), failure.message) : failure.message)
        if let detail = failure.detail { ModelFailureDetail(text: detail).id(detail) }
      }
    } else if passed.count == scope.count {
      if scope.contains(where: { draft[$0] != saved[$0] }) {
        HStack(spacing: 12) {
          Text(L10n.Settings.connectionNeedsSave).foregroundStyle(Palette.muted)
          Button(L10n.Settings.save) { Task { await save() } }.disabled(saving || !canSaveModels)
        }
      } else {
        Text(passed.compactMap { $0 }.max().map { L10n.Settings.connectionDuration($0 / 1000) } ?? L10n.Settings.connectionOK).foregroundStyle(Palette.muted)
      }
    }
  }

  // MARK: API key

  @ViewBuilder private func keyRow(_ p: ModelSettingsInfo.ProviderInfo, info: ModelSettingsInfo, preset: ModelSettingsInfo.OpenAIPreset?) -> some View {
    let remote = store.isRemoteBackend
    SettingsRow("API key") {
      HStack(spacing: 8) {
        switch info.keys[p.id] ?? nil {
        case true?: Text(L10n.Settings.configured).foregroundStyle(Palette.muted)
        case false?: Text(L10n.Settings.notConfigured).foregroundStyle(Palette.attention)
        case nil: Text(remote ? L10n.Settings.apiKeyStatusUnavailable : L10n.Settings.keychainUnavailable).foregroundStyle(Palette.attention)
        }
        if let preset { Link(L10n.Settings.getAPIKey, destination: preset.keyUrl).buttonStyle(.accentLink) }
        Button((info.keys[p.id] ?? nil) == true ? L10n.Settings.replaceEllipsis : L10n.Settings.setEllipsis) {
          editingKey = KeyTarget(id: p.id, name: preset?.name ?? label(p.id, info: info), preset: preset?.id)
        }
        if (info.keys[p.id] ?? nil) == true { Button(L10n.Settings.deleteEllipsis, role: .destructive) { removingKey = p.id } }
      }
    }
  }

  /// 存了 key、但现在没有哪一档在用的提供商，单独列出来方便删除；平时没有这一组。
  @ViewBuilder func otherKeysSection(_ info: ModelSettingsInfo) -> some View {
    let used = Set(draft.values.filter { !Self.isLoopback($0.baseUrl) }.map(\.provider))
    let others = info.availableProviders(remote: store.isRemoteBackend).filter {
      $0.needsKey && !used.contains($0.id) && (info.keys[$0.id] ?? nil) == true
    }
    if !others.isEmpty {
      Section(L10n.Settings.otherAPIKeys) {
        ForEach(others, id: \.id) { p in
          SettingsRow(L10n.Settings.providerName(p.id, fallback: p.label)) {
            HStack(spacing: 8) {
              Button(L10n.Settings.deleteEllipsis, role: .destructive) { removingKey = p.id }
            }
          }
        }
      }
    }
  }

  // MARK: 逻辑

  static func isLoopback(_ url: String?) -> Bool {
    guard let url, let u = URL(string: url), let host = u.host, ["http", "https"].contains(u.scheme ?? ""), u.user == nil, u.password == nil else { return false }
    if ["localhost", "::1", "[::1]"].contains(host) { return true }
    let parts = host.split(separator: ".")
    return parts.count == 4 && parts.first == "127" && parts.allSatisfy { Int($0).map { (0...255).contains($0) } ?? false }
  }

  func loadLocalModels(_ url: String) async {
    guard !localModelLoading.contains(url) else { return }
    localModelLoading.insert(url); localModelErrors[url] = nil; localModels[url] = nil
    defer { localModelLoading.remove(url) }
    do {
      let models = try await store.api.localModels(baseURL: url)
      try Task.checkCancellation()
      localModels[url] = models
    } catch is CancellationError {} catch {
      if !Task.isCancelled { localModelErrors[url] = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
    }
  }

  private func openAIPreset(_ config: ModelTierConfig) -> ModelSettingsInfo.OpenAIPreset? {
    guard config.provider == "openai-compatible", let url = config.baseUrl else { return nil }
    return info?.openaiPresets.first { $0.matches(url) }
  }

  func choice(_ c: ModelTierConfig) -> String {
    if let preset = openAIPreset(c) { return preset.id }
    if Self.showsLocalModelOptions, c.provider == "openai-compatible", let p = Self.presets.first(where: { $0.url == c.baseUrl }) { return p.id }
    return c.provider
  }

  /// 换提供商：换回已保存的那个就恢复原来的设置，换成新的就填上推荐的模型。
  private func choose(_ id: String, for scope: [String], info: ModelSettingsInfo) {
    let preset = info.openaiPresets.first { $0.id == id }
    let localPreset = Self.showsLocalModelOptions ? Self.presets.first { $0.id == id } : nil
    let provider = info.providers.first { $0.id == id }
    for tier in scope {
      workspaceInputs[tier] = nil
      if let kept = saved[tier], choice(kept) == id {
        draft[tier] = kept
      } else if let preset {
        draft[tier] = ModelTierConfig(provider: "openai-compatible", model: preset.models[tier] ?? "", baseUrl: preset.baseUrl)
      } else if let localPreset {
        draft[tier] = ModelTierConfig(provider: "openai-compatible", model: "", baseUrl: localPreset.url)
      } else {
        let current = tierConfig(tier)
        let url = openAIPreset(current) == nil ? current.baseUrl : nil
        draft[tier] = ModelTierConfig(provider: id, model: provider?.models?[tier] ?? "",
                                      baseUrl: provider?.baseUrl == true && !Self.isLoopback(url) ? url : nil)
      }
    }
    modelPerTask = !Self.sameModel(draft)
    tests = [:]
  }

  func placeholder(_ provider: String) -> String {
    switch provider {
    case "anthropic": return L10n.Settings.anthropicModelExample
    case "codex-cli": return L10n.Settings.codexModelExample
    case "claude-cli": return L10n.Settings.claudeModelExample
    default: return L10n.Settings.modelName
    }
  }

  func label(_ provider: String, info: ModelSettingsInfo?) -> String {
    L10n.Settings.providerName(provider, fallback: info?.providers.first { $0.id == provider }?.label ?? provider)
  }

  func load() async {
    guard store.canManageBackend, !Task.isCancelled else { return }
    do {
      let i = try await store.api.modelSettings()
      info = i
      // 只在没有未保存改动时刷新草稿，免得设置 key 后把正在改的内容冲掉。
      if draft == saved {
        draft = i.tiers
        if !Self.sameConnection(i.tiers) { splitTiers = true }
        if !Self.sameModel(i.tiers) { modelPerTask = true }
      }
      saved = i.tiers
      error = nil
    }
    catch is CancellationError {}
    catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }

  func loadHealth() async {
    do {
      let current = try await store.api.distillHealth()
      healthUnavailable = false
      var detail: String?
      if let tier = current.failingTier, store.canManageBackend, !store.isRemoteBackend {
        let payload = try? await store.api.get(SummaryFailureDetails.self, "/v1/settings/models", device: .init("settings.models.get"))
        detail = payload?.lastFailureDetail?[tier] ?? nil
      }
      guard !Task.isCancelled else { return }
      health = current
      summaryFailureDetail = detail
    } catch is CancellationError {} catch {
      healthUnavailable = true
      summaryFailureDetail = nil
    }
  }

  private var canSaveModels: Bool {
    guard !draft.values.contains(where: workspaceMissing) else { return false }
    return !store.isRemoteBackend || draft == saved || Self.tiers.allSatisfy { tier in
      guard let config = draft[tier], !config.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
      return info?.availableProviders(remote: true).contains(where: { $0.id == config.provider }) == true
    }
  }

  func save() async {
    guard store.canManageBackend, canSaveModels else { return }
    saving = true; defer { saving = false }
    error = nil
    do {
      if draft != saved {
        let i = try await store.api.saveModels(draft)
        info = i; saved = i.tiers; draft = i.tiers; workspaceInputs = [:]
      }
    } catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }

  /// 远端后台同一时间只接受一次连接测试，本页也只放行一个；几个任务用同一个模型时只测一次。
  func test(_ scope: [String]) async {
    guard store.canManageBackend, !testingConnection else { return }
    testingConnection = true
    defer { testingConnection = false }
    var tested: [(config: ModelTierConfig, tier: String)] = []
    for tier in scope { tests[tier] = .running }
    for tier in scope {
      let config = tierConfig(tier)
      if let same = tested.first(where: { $0.config == config }) { tests[tier] = tests[same.tier] }
      else {
        await test(tier)
        tested.append((config, tier))
      }
    }
  }

  private func test(_ tier: String) async {
    guard let c = draft[tier] else { tests[tier] = nil; return }
    defer { if tests[tier] == .running { tests[tier] = nil } }
    do {
      let r = try await store.api.call(ConnectionTestPayload.self, "POST", "/v1/settings/models/test",
        ["tier": tier, "config": HubAPI.tierJSON(c)], timeout: 75, device: .init("settings.models.test"))
      guard draft[tier] == c else { return }
      let message = r.error.map { L10n.Settings.modelFailure($0, fallback: L10n.Settings.connectionFailed) } ?? L10n.Settings.connectionFailed
      tests[tier] = r.ok ? .ok(r.ms) : .failed(message, detail: store.isRemoteBackend ? nil : r.detail)
    } catch is CancellationError {} catch {
      if draft[tier] == c {
        tests[tier] = .failed(UserFacingError.message(for: error, fallback: L10n.Settings.connectionFailed), detail: nil)
      }
    }
  }

  func removeKey(_ provider: String) async {
    guard store.canManageBackend else { return }
    do { try await store.api.deleteKey(provider: provider); await load() }
    catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

private struct ModelFailureDetail: View {
  let text: String

  var body: some View {
    DisclosureGroup(L10n.Settings.viewModelFailure) {
      VStack(alignment: .leading, spacing: 4) {
        Text(verbatim: text)
          .font(.system(size: TextSize.caption, design: .monospaced))
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
        Text(L10n.Settings.modelFailureLocalNote)
          .font(.system(size: TextSize.caption))
          .foregroundStyle(Palette.muted)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.top, 4)
    }
    .disclosureGroupStyle(SettingsDisclosureStyle())
  }
}

/// 输入 API key：只写不读，输入框关掉就清空。
private struct KeyEntrySheet: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  let provider: String
  let label: String
  let done: () async -> Void
  @State private var key = ""
  @State private var error: String?
  @State private var busy = false

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.Settings.setAPIKey(label)).font(.system(size: TextSize.title, weight: .semibold))
      SecureField("API key", text: $key)
      Text(store.isRemoteBackend ? L10n.Settings.remoteKeyNote : L10n.Settings.localKeyNote)
        .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      if let error { SettingsMessage(text: error) }
      HStack {
        Spacer()
        Button(L10n.Settings.cancel, role: .cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(busy ? L10n.Settings.saving : L10n.Settings.save) { Task { await save() } }
          .keyboardShortcut(.defaultAction).disabled(busy || key.trimmingCharacters(in: .whitespaces).isEmpty)
      }
    }
    .padding(24)
    .frame(width: 400)
    .fixedSize(horizontal: false, vertical: true)
  }

  func save() async {
    guard store.canManageBackend else { return }
    busy = true; defer { busy = false }
    do {
      try await store.api.setKey(provider: provider, key: key.trimmingCharacters(in: .whitespaces))
      key = ""
      await done()
      dismiss()
    } catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}

/// 高级 › 整理：时间线润色的时机改完就存；每天用量上限沿用“保存 / 撤销”。
struct SummaryScheduleSection: View {
  @Environment(ViewerStore.self) private var store
  @State private var settings: GeneralSettingsInfo?
  @State private var polish: GeneralSettingsInfo.PolishTiming?
  /// nil 是不限。
  @State private var limitText: String?
  @State private var savingTiming = false
  @State private var savingLimit = false
  @State private var error: String?

  private var savedLimit: String? { settings?.dailyTokenLimit.map(DailyTokenLimit.inputText) }

  var body: some View {
    Section {
      if !store.canManageBackend {
        SettingsMessage(text: RemoteBackendSettingsModel.modelsNotice, warning: false)
      } else if settings != nil, let polish {
        Picker(selection: Binding(get: { polish }, set: { value in
          self.polish = value
          Task { await saveTiming(["timeline_polish": value.rawValue]) }
        })) {
          Text(L10n.Settings.afterActivity).tag(GeneralSettingsInfo.PolishTiming.afterSegment)
          Text(L10n.Settings.hourly).tag(GeneralSettingsInfo.PolishTiming.hourly)
          Text(L10n.Settings.nightly).tag(GeneralSettingsInfo.PolishTiming.nightly)
        } label: {
          Text(L10n.Settings.summarizeTimeline)
          Text(L10n.Settings.timelinePolishNote)
        }.disabled(savingTiming).valueMenuTint()
        Picker(L10n.Settings.dailyUsageLimit, selection: Binding(
          get: { limitText != nil },
          set: { limitText = $0 ? savedLimit ?? "" : nil }
        )) {
          Text(L10n.Settings.unlimited).tag(false)
          Text(L10n.Settings.custom).tag(true)
        }.disabled(savingLimit).valueMenuTint()
        if limitText != nil {
          SettingsRow {
            HStack(spacing: 8) {
              TextField(L10n.Settings.dailyMaximum, text: Binding(get: { limitText ?? "" }, set: { limitText = $0 }),
                        prompt: Text(L10n.Settings.limitExample)).labelsHidden().textFieldStyle(.roundedBorder).multilineTextAlignment(.trailing)
                .monospacedDigit().frame(width: 120).disabled(savingLimit)
              Text(L10n.Settings.tenThousandTokens).foregroundStyle(Palette.muted)
            }
          } label: {
            Text(L10n.Settings.dailyMaximum)
            Text(L10n.Settings.dailyUsageLimitNote).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        if limitText != savedLimit {
          HStack {
            Spacer()
            Button(L10n.Settings.revertChanges) { limitText = savedLimit; error = nil }.disabled(savingLimit)
            Button(savingLimit ? L10n.Settings.saving : L10n.Settings.save) { Task { await saveLimit() } }
              .keyboardShortcut(.defaultAction).disabled(savingLimit)
          }
        }
        if let error { SettingsMessage(text: error) }
      } else if let error {
        SettingsMessage(text: error)
      } else {
        ProgressView().frame(maxWidth: .infinity)
      }
    } header: {
      Text(L10n.Settings.summaries)
    } footer: {
      let usage = settings.flatMap { L10n.Settings.usageLine($0.modelUsage) }
      let details = store.isRemoteBackend ? nil : store.api.statusPageURL(section: "usage")
      if store.canManageBackend, usage != nil || details != nil {
        HStack(alignment: .firstTextBaseline) {
          if let line = usage { Note(line).monospacedDigit() } else { Spacer() }
          if let details {
            Button(L10n.Settings.viewDetailedUsage) { NSWorkspace.shared.open(details) }.buttonStyle(.accentLink)
          }
        }
      }
    }
    .task(id: store.canManageBackend) {
      // 用量自己跟上，不让人点“刷新”。
      while !Task.isCancelled, store.canManageBackend {
        await load()
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }

  private func apply(_ latest: GeneralSettingsInfo) {
    let previousLimit = savedLimit
    settings = latest
    if !savingTiming {
      polish = latest.timelinePolish
    }
    // 正在改的上限不被刷新冲掉。
    if limitText == previousLimit { limitText = savedLimit }
  }

  private func load() async {
    guard store.canManageBackend, !savingLimit else { return }
    do {
      let latest = try await store.api.generalSettings()
      guard !Task.isCancelled else { return }
      apply(latest)
      error = nil
    }
    catch is CancellationError {}
    catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }

  private func saveTiming(_ values: [String: Any]) async {
    guard store.canManageBackend else { return }
    savingTiming = true
    error = nil
    defer { savingTiming = false }
    do {
      let latest = try await store.api.saveGeneral(values)
      settings = latest
      polish = latest.timelinePolish
    } catch {
      polish = settings?.timelinePolish
      self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }

  private func saveLimit() async {
    guard store.canManageBackend else { return }
    error = nil
    let value: Any
    if let text = limitText {
      guard let range = settings?.ranges["daily_token_limit"], range.count == 2, range[0] <= range[1],
            let tokens = DailyTokenLimit.tokens(from: text, range: range[0]...range[1]) else {
        error = L10n.Settings.invalidTokenLimit
        return
      }
      value = tokens
    } else {
      value = NSNull()
    }
    savingLimit = true
    defer { savingLimit = false }
    do {
      let latest = try await store.api.saveGeneral(["daily_token_limit": value])
      settings = latest
      limitText = savedLimit
    } catch { self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }
}
