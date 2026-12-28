import SwiftUI
import CollectorCore

/// AI 模型：按任务分别选提供方、模型、地址；API key 只写进钥匙串，界面只显示是否已设置（docs/rules/distill.md）。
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
  @Environment(\.viewerAccent) private var accent
  let page: SettingsSubpage
  @State private var pending: [ModelDestination: String] = [:]
  @State private var selectedTask = "minute"
  private struct ServiceSelection: Identifiable { let id: [String] }
  @State private var choosingService: ServiceSelection?
  @State private var customAddress: Set<String> = []
  @State private var operation: Task<Void, Never>?
  @State private var binding: HubBinding.Route?
  init(page: SettingsSubpage = .models) { self.page = page }
  @State private var catalogRevision = 0
  @State private var workspaceInputs: [String: String] = [:]
  @State private var removingKey: String?
  @State private var health: DistillHealth?
  @State private var healthUnavailable = false
  @State private var summaryFailureDetail: String?
  /// 各任务的提供商、地址和思考强度一样时合成一组显示；用户点“按任务分别设置”后才展开任务。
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
  private var tasks: [String] { info?.tasks(remote: store.isRemoteBackend) ?? Self.tiers }
  private var root: URL? { (store.controls as? AppDelegate)?.config.dataDir }
  @State private var requestConsent = false
  private static let showsLocalModelOptions = false
  /// 本机模型服务走 OpenAI 兼容接口，不需要 key。
  static var presets: [(id: String, label: String, url: String)] { [
    ("ollama", L10n.Settings.localOllama, "http://127.0.0.1:11434/v1"),
    ("lmstudio", L10n.Settings.localLMStudio, "http://127.0.0.1:1234/v1"),
  ] }

  private var changed: [String] {
    tasks.filter { draft[$0] != saved[$0] || pendingKey(tierConfig($0)) != nil }
  }

  private var activeScope: [String] { sharesConnection ? tasks : [selectedTask] }
  private var working: Bool { saving || testingConnection }

  var body: some View {
    SettingsForm {
      if let info, info.needsModelFileRecovery {
        SettingsMessage(text: L10n.Settings.restoreModelSettings)
      } else if let info {
        if info.configError != nil {
          SettingsMessage(text: store.isRemoteBackend ? L10n.Settings.remoteModelRequired : L10n.Settings.invalidModelSettings)
        }
        if info.modelKeys == nil {
          SettingsMessage(text: L10n.text(zh: "请先更新后台服务，再更换模型或密钥。", en: "Update the background service before changing models or keys."))
        }
        if !sharesConnection {
          Section {
            ForEach(tasks, id: \.self) { tier in
              let c = tierConfig(tier)
              Button { selectedTask = tier } label: {
                HStack(spacing: 10) {
                  ServiceIcon(id: choice(c), size: 18)
                  Text(taskName(tier, info)).foregroundStyle(Palette.ink)
                  Spacer(minLength: 12)
                  if case .failed = tests[tier] { Text(L10n.Settings.connectionFailed).foregroundStyle(Palette.attention) }
                  Text(verbatim: c.model).lineLimit(1).foregroundStyle(Palette.muted)
                  PhIcon("check", size: 16).foregroundStyle(accent).opacity(tier == selectedTask ? 1 : 0)
                }
              }
              .buttonStyle(SettingsRowButtonStyle()).padding(-SettingsRowHighlight.formInset)
              .accessibilityAddTraits(tier == selectedTask ? .isSelected : [])
            }
          }
        }
        tierSection(activeScope[0], info: info, together: sharesConnection)
        if !changed.isEmpty {
          if let task = changed.first(where: { !activeScope.contains($0) && !ready(tierConfig($0)) }) {
            Button(L10n.text(zh: "请补全「\(taskName(task, info))」的模型和密钥", en: "Complete the model and key for \(taskName(task, info))")) {
              selectedTask = task
            }.buttonStyle(.accentLink)
          }
          HStack {
            if testingConnection { ProgressView().controlSize(.small) }
            Spacer()
            Button(L10n.Settings.revertChanges) { reset(info) }.buttonStyle(.neutral)
            Button(testingConnection ? L10n.Settings.testing : saving ? L10n.Settings.saving :
                   L10n.text(zh: "测试并使用", en: "Test and apply")) { begin(changed, apply: true) }
              .buttonStyle(.accent).keyboardShortcut(.defaultAction)
              .disabled(!canSaveModels)
          }
        }
        if let error { SettingsMessage(text: error) }
        otherKeysSection(info)
      } else if let error {
        SettingsMessage(text: error)
      } else { DelayedProgress().frame(maxWidth: .infinity) }
    }
    .disabled(working)
    .task {
      while !Task.isCancelled {
        if info == nil { await load() }
        await loadHealth()
        await WindowVisibility.pause(.seconds(30))
      }
    }
    .onDisappear { operation?.cancel(); pending = [:] }
    .onChange(of: draft) { old, new in
      let active = Set(new.values.compactMap(ModelDestination.init))
      pending = pending.filter { active.contains($0.key) }
      for tier in tasks where old[tier] != new[tier] { tests[tier] = nil }
      error = nil
    }
    .task(id: CatalogRequest(presets: catalogsToLoad, revision: catalogRevision)) { await loadCatalogs() }
    .sheet(item: $choosingService) { selection in
      if let info {
        let current = Self.sharedService(in: draft, scope: selection.id, info: info)
        ModelServicePicker(services: ModelService.list(info, remote: store.isRemoteBackend), current: current) { id in
          if id != current {
            choose(id, for: selection.id, info: info)
            if selection.id == tasks { splitTiers = !Self.sameConnection(draft) }
          } else if id == "openai-compatible" { customAddress.formUnion(selection.id) }
        }
      }
    }
    .sheet(item: $editingKey) { target in
      KeyEntrySheet(target: target.id, name: target.name, openRouter: target.openRouter, remote: store.isRemoteBackend) { value in
        pending[target.id] = value
        tests = [:]
        error = nil
      }
    }
    .confirmationDialog(L10n.Settings.deleteAPIKeyQuestion, isPresented: Binding(get: { removingKey != nil }, set: { if !$0 { removingKey = nil } })) {
      if let slot = removingKey { Button(L10n.Settings.delete, role: .destructive) { operation = Task { await removeKey(slot) } } }
      Button(L10n.Settings.cancel, role: .cancel) { removingKey = nil }
    } message: {
      if let slot = removingKey, saved.values.contains(where: { info?.savedKey($0)?.slot == slot }) {
        Text(L10n.Settings.apiKeyDeletionNote)
      } else { Text(L10n.Settings.unusedAPIKey) }
    }
  }

  private struct KeyTarget: Identifiable { let id: ModelDestination; let name: String; let openRouter: Bool }
  private struct CatalogRequest: Equatable { let presets: [String]; let revision: Int }

  private var catalogsToLoad: [String] {
    guard let info else { return [] }
    return Set(draft.values.compactMap { config -> String? in
      guard let preset = info.preset(config), preset.supportsModels, info.savedKey(config)?.set == true,
            pendingKey(config) == nil else { return nil }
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

  /// 没有分开时只显示一组，提供商、地址和思考强度的改动同时写进全部任务。是否分开由 splitTiers 决定：
  /// 各项连接不一样时自动分开，只有点“全部任务都用这一组”才合回去。
  private var sharesConnection: Bool { !splitTiers && Self.sameConnection(draft) }

  private static func same<Value: Equatable>(_ tiers: [String: ModelTierConfig], _ value: (ModelTierConfig) -> Value) -> Bool {
    let values = tiers.values.map(value)
    return values.allSatisfy { $0 == values.first }
  }
  private static func sameModel(_ tiers: [String: ModelTierConfig]) -> Bool { same(tiers, \.model) }
  private static func sameConnection(_ tiers: [String: ModelTierConfig]) -> Bool {
    same(tiers, \.provider) && same(tiers, \.baseUrl) && same(tiers, \.reasoningEffort)
  }

  @ViewBuilder func tierSection(_ tier: String, info: ModelSettingsInfo, together: Bool = false) -> some View {
    let remote = store.isRemoteBackend
    let scope = together ? tasks : [tier]
    let c = tierConfig(tier)
    let provider = info.providers.first { $0.id == c.provider }
    let local = Self.isLoopback(c.baseUrl)
    let preset = customAddress.contains(tier) ? nil : openAIPreset(c)
    let localOptions = !remote && Self.showsLocalModelOptions && local
    Section {
      SettingsRow {
        Button(L10n.text(zh: "更换服务…", en: "Change service…")) { choosingService = ServiceSelection(id: scope) }
          .disabled(info.modelKeys == nil)
      } label: {
        HStack(spacing: 12) {
          ServiceIcon(id: choice(c), size: 26)
          VStack(alignment: .leading, spacing: 4) {
            Text(c.provider.isEmpty ? L10n.Settings.selectProvider : info.serviceName(c)).fontWeight(.medium)
            if let preset, !workspaceMissing(c), let host = URL(string: c.baseUrl ?? preset.baseUrl)?.host {
              caption(L10n.text(zh: "整理时将记录发往 \(host)", en: "Sends records to \(host) for summaries"))
            }
          }
        }
      }
      if together, modelPerTask {
        ForEach(tasks, id: \.self) { task in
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
      } else if provider?.baseUrl == true, preset == nil {
        SettingsRow(L10n.Settings.address, alignment: .firstTextBaseline) {
          VStack(alignment: .trailing, spacing: 4) {
            TextField(L10n.Settings.address, text: Binding(get: { c.baseUrl ?? "" }, set: { url in update(scope) { $0.baseUrl = url.isEmpty ? nil : url } }),
                      prompt: Text(c.provider == "anthropic" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"))
              .labelsHidden().textFieldStyle(.roundedBorder).frame(maxWidth: 320)
            if c.baseUrl != nil, !local, ModelDestination(c) == nil {
              caption(L10n.text(zh: "请填写完整的服务地址。", en: "Enter a complete service address."))
            } else if let note = addressNote(c.baseUrl ?? ModelDestination(c)?.address, local: local, remote: remote) {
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
      // A new workspace or custom address needs its own credential.
      if let provider, provider.needsKey, !local { keyRow(c, info: info, preset: preset) }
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
      if tier != "vision" || together { statusRow(scope.filter { $0 != "vision" }, info: info, first: true) }
      if scope.contains("vision"), changed.isEmpty, let root, let config = saved["vision"] {
        VisionAccess(config: config, requestConsent: $requestConsent, root: root)
          .id(info.revision)
      }
    } header: {
      // 合成一组时页标题已经写着“AI 模型”，不再重复一个组标题。
      if !together { Text(taskName(tier, info)) }
    } footer: {
      if together {
        HStack(alignment: .firstTextBaseline) {
          // 各项模型分别写着用在哪里，不再重复。
          if !modelPerTask { Note(L10n.Settings.sharedModelNote) }
          Spacer()
          Button(modelPerTask ? L10n.Settings.separateProviders : L10n.Settings.separateModels) { selectedTask = tier; splitTiers = true }.buttonStyle(.neutral)
        }
      } else {
        HStack(alignment: .firstTextBaseline) {
          if let detail = L10n.Settings.tierDescription(tier, fallback: info.tierInfo[tier]?.description) { Note(detail) }
          Spacer()
          // 分开后能合回去：所有任务都改成这一组，没保存前可以撤销。
          Button(L10n.Settings.shareModel) {
            for t in tasks { draft[t] = c }
            workspaceInputs = [:]
            customAddress = customAddress.contains(tier) ? Set(tasks) : []
            tests = [:]
            splitTiers = false
            modelPerTask = false
          }.buttonStyle(.neutral)
        }
      }
    }
    .task(id: c.baseUrl) { if localOptions, c.provider == "openai-compatible", let url = c.baseUrl { await loadLocalModels(url) } }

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
        ModelNamePicker(models: catalogModels[preset.id] ?? preset.recommended, current: c.model) { name in
          update(scope) { $0.model = name }
        }
      } else if localOptions, let models = localModels[c.baseUrl ?? ""], !models.isEmpty {
        Menu(L10n.Settings.localModels) { ForEach(models, id: \.self) { m in Button(m) { update(scope) { $0.model = m } } } }
          .fixedSize()
      }
    }
    .frame(maxWidth: 320)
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
      let target = health?.failingTier.flatMap { tasks.contains($0) ? $0 : nil } ?? tasks[0]
      return scope.contains(target) ? reason : nil
    }()
    let testing = scope.contains { tests[$0] == .running }
    let button = Group {
      if changed.isEmpty {
        Button(testing ? L10n.Settings.testing : L10n.Settings.testConnection) { begin(scope) }
          .disabled(testingConnection || !scope.map(tierConfig).allSatisfy(ready))
      }
    }
    if let failingHere, changed.isEmpty {
      SettingsMessage(text: L10n.Settings.modelFailure(failingHere, fallback: L10n.Settings.summaryFailure))
      if let summaryFailureDetail { ModelFailureDetail(text: summaryFailureDetail).id(summaryFailureDetail) }
    }
    if first, healthUnavailable {
      SettingsRow(L10n.Settings.latestSummary) { HStack(spacing: 12) { Text(L10n.Settings.currentlyUnavailable).foregroundStyle(Palette.attention); button } }
    } else if first, let time = health?.lastOkAt.flatMap(ViewerTime.parse) {
      SettingsRow(L10n.Settings.latestSummary) { HStack(spacing: 12) { Text(Fmt.dateTime(time)).foregroundStyle(Palette.muted); button } }
    } else if first, state == .waiting {
      SettingsRow(L10n.Settings.latestSummary) { HStack(spacing: 12) { Text(L10n.Settings.awaitingFirstSummary).foregroundStyle(Palette.muted); button } }
    } else if changed.isEmpty {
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
      Text(passed.compactMap { $0 }.max().map { L10n.Settings.connectionDuration($0 / 1000) } ?? L10n.Settings.connectionOK).foregroundStyle(Palette.muted)
    }
  }

  // MARK: API key

  private func pendingKey(_ config: ModelTierConfig) -> String? {
    ModelDestination(config).flatMap { pending[$0] }
  }

  @ViewBuilder private func keyRow(_ c: ModelTierConfig, info: ModelSettingsInfo, preset: ModelSettingsInfo.OpenAIPreset?) -> some View {
    let key = info.savedKey(c)
    let ready = pendingKey(c) != nil
    let router = preset?.id == "openrouter" && ModelDestination(c)?.address == OpenRouterAuthorization.endpoint
    SettingsRow("API key") {
      HStack(spacing: 10) {
        if ready {
          Text(L10n.text(zh: "待测试", en: "Pending test")).foregroundStyle(Palette.muted)
        } else if key?.set == true {
          Text(L10n.Settings.configured).foregroundStyle(Palette.muted)
        } else if key != nil && key?.set == nil {
          Text(store.isRemoteBackend ? L10n.Settings.apiKeyStatusUnavailable : L10n.Settings.keychainUnavailable).foregroundStyle(Palette.attention)
        }
        if let preset, preset.keyUrl.scheme == "https", !ready, key?.set != true {
          Link(L10n.Settings.getAPIKey, destination: preset.keyUrl).buttonStyle(.accentLink)
        }
        Button(ready || key?.set == true ? L10n.Settings.replaceEllipsis : router
               ? L10n.text(zh: "授权连接…", en: "Authorize…") : L10n.Settings.setEllipsis) {
          if let dest = ModelDestination(c) {
            editingKey = KeyTarget(id: dest, name: info.serviceName(c), openRouter: router)
          }
        }.disabled(info.modelKeys == nil || ModelDestination(c) == nil || workspaceMissing(c))
        if let key, key.set == true, changed.isEmpty {
          Button(L10n.Settings.deleteEllipsis, role: .destructive) { removingKey = key.slot }
        }
      }
    }
  }

  @ViewBuilder func otherKeysSection(_ info: ModelSettingsInfo) -> some View {
    let refs = info.modelKeys ?? []
    let used = Set(saved.values.compactMap { info.savedKey($0)?.slot })
    let unused = refs.filter { $0.set == true && !used.contains($0.slot) }
    let unknown = info.providers.filter { p in
      p.needsKey && info.keys[p.id] == true && !refs.contains { $0.slot == p.id }
    }
    if info.modelKeys != nil, changed.isEmpty, !unused.isEmpty || !unknown.isEmpty {
      Section(L10n.Settings.otherAPIKeys) {
        ForEach(unused) { key in
          SettingsRow(key.baseUrl) {
            Button(L10n.Settings.deleteEllipsis, role: .destructive) { removingKey = key.slot }
          }
        }
        ForEach(unknown, id: \.id) { p in
          SettingsRow(L10n.Settings.providerName(p.id, fallback: p.label)) {
            Button(L10n.Settings.deleteEllipsis, role: .destructive) { removingKey = p.id }
          }
          Note(L10n.text(zh: "旧密钥没有绑定服务地址。请为要用的服务重新填写密钥。", en: "This old key has no verified address. Enter a key for the service you want to use."))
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

  private func openAIPreset(_ config: ModelTierConfig) -> ModelSettingsInfo.OpenAIPreset? { info?.preset(config) }

  private static func serviceID(_ config: ModelTierConfig, info: ModelSettingsInfo?) -> String {
    if let preset = info?.preset(config) { return preset.id }
    if showsLocalModelOptions, config.provider == "openai-compatible", let p = presets.first(where: { $0.url == config.baseUrl }) { return p.id }
    return config.provider
  }

  func choice(_ c: ModelTierConfig) -> String { Self.serviceID(c, info: info) }

  // The same provider can serve several unrelated accounts, hosts or workspaces.
  static func sharedService(in tiers: [String: ModelTierConfig], scope: [String], info: ModelSettingsInfo) -> String {
    let selected = tiers.filter { scope.contains($0.key) }
    guard selected.count == scope.count, sameConnection(selected), let first = selected.values.first else { return "" }
    return serviceID(first, info: info)
  }

  static func serviceDefaults(_ id: String, scope: [String], saved: [String: ModelTierConfig],
                              info: ModelSettingsInfo) -> [String: ModelTierConfig] {
    // Restore an earlier choice only if it was one connection for the entire requested scope.
    // Otherwise start from the provider template without picking any one task's credentials.
    if sharedService(in: saved, scope: scope, info: info) == id { return saved.filter { scope.contains($0.key) } }
    let preset = info.openaiPresets.first { $0.id == id }
    let localPreset = showsLocalModelOptions ? presets.first { $0.id == id } : nil
    let provider = info.providers.first { $0.id == id }
    var result: [String: ModelTierConfig] = [:]
    for tier in scope {
      if let preset {
        result[tier] = ModelTierConfig(provider: "openai-compatible", model: preset.models[tier == "vision" ? "minute" : tier] ?? "", baseUrl: preset.baseUrl)
      } else if let localPreset {
        result[tier] = ModelTierConfig(provider: "openai-compatible", model: "", baseUrl: localPreset.url)
      } else {
        result[tier] = ModelTierConfig(provider: id, model: provider?.models?[tier == "vision" ? "minute" : tier] ?? "")
      }
    }
    return result
  }

  private func choose(_ id: String, for scope: [String], info: ModelSettingsInfo) {
    for (tier, config) in Self.serviceDefaults(id, scope: scope, saved: saved, info: info) {
      workspaceInputs[tier] = nil
      if id == "openai-compatible" { customAddress.insert(tier) } else { customAddress.remove(tier) }
      draft[tier] = config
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

  private func reset(_ i: ModelSettingsInfo) {
    info = i; saved = i.editorModels(remote: store.isRemoteBackend, root: root); draft = saved
    workspaceInputs = [:]; customAddress = []; pending = [:]; tests = [:]; error = nil
    splitTiers = !Self.sameConnection(saved)
    modelPerTask = !Self.sameModel(saved)
  }

  func load() async {
    guard store.canManageBackend, !Task.isCancelled, let route = store.api.currentBinding else { return }
    do {
      let i = try await store.api.modelSettings()
      guard !Task.isCancelled, route == store.api.currentBinding else { return }
      let initial = info == nil
      binding = route
      reset(i)
      if initial {
        if case let .modelTask(task) = page, tasks.contains(task) { splitTiers = true; selectedTask = task }
        if i.modelKeys != nil && !i.needsModelFileRecovery && (page == .changeModel || i.tiers.isEmpty) {
          choosingService = ServiceSelection(id: tasks)
        }
      }
    } catch is CancellationError {}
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

  private func ready(_ c: ModelTierConfig) -> Bool {
    guard !c.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !workspaceMissing(c),
          let p = info?.availableProviders(remote: store.isRemoteBackend).first(where: { $0.id == c.provider }) else { return false }
    return !p.needsKey || Self.isLoopback(c.baseUrl) || pendingKey(c) != nil || info?.savedKey(c)?.set == true
  }

  private var canSaveModels: Bool {
    info?.revision != nil && info?.modelKeys != nil && changed.allSatisfy { ready(tierConfig($0)) }
  }

  private func begin(_ scope: [String], apply: Bool = false) {
    guard !working else { return }
    store.noteDiagnosticButton(.testModel)
    operation = Task {
      let textTasks = scope.filter { $0 != "vision" }
      await test(textTasks)
      guard !Task.isCancelled, apply, canSaveModels else { return }
      for tier in textTasks {
        guard case .ok = tests[tier] else { selectedTask = tier; return }
      }
      await save()
    }
  }

  private func save() async {
    guard store.canManageBackend, let binding, binding == store.api.currentBinding, canSaveModels else { return }
    saving = true; defer { saving = false }
    var credentials: [String: String] = [:]
    var sent = Set<ModelDestination>()
    for tier in tasks {
      if let dest = ModelDestination(tierConfig(tier)), let key = pending[dest], sent.insert(dest).inserted { credentials[tier] = key }
    }
    do {
      let verifyImage = changed.contains("vision") || (sharesConnection && tasks.contains("vision"))
      let i = try await store.api.saveModels(draft, credentials: credentials, revision: info?.revision, expectedBinding: binding)
      try Task.checkCancellation()
      info = i; saved = i.editorModels(remote: store.isRemoteBackend, root: root); draft = saved
      if verifyImage && !sharesConnection { selectedTask = "vision" }
      requestConsent = verifyImage
      pending = [:]; customAddress = []; workspaceInputs = [:]; catalogRevision += 1
    } catch is CancellationError {} catch {
      self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }

  /// 远端后台同一时间只接受一次连接测试，本页也只放行一个；几个任务用同一个模型时只测一次。
  func test(_ scope: [String]) async {
    guard store.canManageBackend, !testingConnection, !Task.isCancelled else { return }
    testingConnection = true
    defer {
      testingConnection = false
      for tier in scope where tests[tier] == .running { tests[tier] = nil }
    }
    var tested: [(config: ModelTierConfig, tier: String)] = []
    for tier in scope { tests[tier] = .running }
    for tier in scope {
      guard !Task.isCancelled else { return }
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
      guard let binding, binding == store.api.currentBinding else { return }
      var payload: [String: Any] = ["tier": tier, "config": HubAPI.tierJSON(c)]
      if let key = pendingKey(c) { payload["key"] = key }
      let r = try await store.api.call(ConnectionTestPayload.self, "POST", "/v1/settings/models/test",
        payload, timeout: 75, device: .init("settings.models.test"), expectedBinding: binding)
      try Task.checkCancellation()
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
    guard store.canManageBackend, let binding, binding == store.api.currentBinding else { return }
    saving = true
    defer { saving = false }
    do { try await store.api.deleteKey(provider: provider, expectedBinding: binding); await load() }
    catch is CancellationError {}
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

/// Keep a replacement in the editor until every changed model passes. Dismissal discards it.
struct KeyEntrySheet: View {
  @Environment(\.dismiss) private var dismiss
  let target: ModelDestination
  let name: String
  let openRouter: Bool
  let remote: Bool
  let done: (String) -> Void
  @State private var key = ""
  @State private var error: String?
  @State private var authorizing = false

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.Settings.setAPIKey(name)).font(.system(size: TextSize.title, weight: .semibold))
      Text(verbatim: target.address).foregroundStyle(Palette.muted).textSelection(.enabled)
      if openRouter {
        Button(authorizing ? L10n.text(zh: "等待浏览器授权…", en: "Waiting for authorization…")
                           : L10n.text(zh: "用 OpenRouter 账号授权", en: "Authorize with OpenRouter")) { authorizing = true }
          .buttonStyle(.accent).disabled(authorizing)
      }
      SecureField("API key", text: $key).textFieldStyle(.roundedBorder).disabled(authorizing)
      Text(remote ? L10n.Settings.remoteKeyNote : L10n.Settings.localKeyNote)
        .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      if let error { SettingsMessage(text: error) }
      HStack {
        Spacer()
        Button(L10n.Settings.cancel, role: .cancel) { authorizing = false; dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(L10n.text(zh: "继续", en: "Continue")) {
          done(key.trimmingCharacters(in: .whitespacesAndNewlines))
          key = ""
          dismiss()
        }.buttonStyle(.accent).keyboardShortcut(.defaultAction)
          .disabled(authorizing || key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .padding(24).frame(width: 430).fixedSize(horizontal: false, vertical: true).background(Palette.paper)
    .task(id: authorizing) {
      guard authorizing else { return }
      error = nil
      do {
        let result = try await OpenRouterAuthorization.authorize()
        try Task.checkCancellation()
        guard authorizing else { return }
        done(result)
        dismiss()
      } catch {
        guard !Task.isCancelled else { return }
        self.error = L10n.text(zh: "授权未完成。请重试，或直接填写 API key。", en: "Authorization did not finish. Try again or enter an API key.")
        authorizing = false
      }
    }
  }
}

/// AI › 处理时间与用量。时间线润色的时机改完就存，每天用量上限沿用“保存 / 撤销”。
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
        DelayedProgress().frame(maxWidth: .infinity)
      }
    } header: {
      Text(L10n.Settings.summaries)
    } footer: {
      let usage = settings?.modelUsage
      let details = store.isRemoteBackend ? nil : store.api.statusPageURL(section: "usage")
      if store.canManageBackend {
        VStack(alignment: .leading, spacing: 12) {
          if let usage, let line = L10n.Settings.usageLine(usage),
             let daily = usage.averageDailyTokens, let timeline = usage.averageDailyTimelineTokens {
            let counts = [Double(usage.todayTokens), daily, timeline]
            Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 4) {
              GridRow {
                Text(L10n.text(zh: "今天已用", en: "Today"))
                Text(L10n.text(zh: "近 7 天日均", en: "7-day average"))
                Text(L10n.text(zh: "其中时间线日均", en: "Timeline, daily avg."))
              }
              .foregroundStyle(Palette.muted)
              GridRow {
                ForEach(counts.indices, id: \.self) { index in
                  let count = usage.quantity(counts[index])
                  Text(L10n.text(zh: "\(count) token", en: "\(count) tokens"))
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
              }
              .font(.system(size: TextSize.body, weight: .medium))
              .foregroundStyle(Palette.ink)
            }
            .monospacedDigit().padding(.top, 4)
            .accessibilityElement(children: .ignore).accessibilityLabel(line)
          }
          if let details {
            Button(L10n.Settings.viewDetailedUsage) { NSWorkspace.shared.open(details) }.buttonStyle(.accentLink)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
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
