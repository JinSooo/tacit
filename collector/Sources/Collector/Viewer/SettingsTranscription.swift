import CollectorCore
import SwiftUI

extension CloudTranscriptionSettings.Mode {
  var summary: String {
    switch self {
    case .local: L10n.text(zh: "本机转写", en: "On-device transcription")
    case .cloud: L10n.text(zh: "云端转写", en: "Cloud transcription")
    }
  }
}

extension CloudTranscriptionSettings {
  var recordingNotice: String {
    switch mode {
    case .local:
      return L10n.text(zh: "有你说话的对话在本机转成文字，音频加密保存在本机。当面聊天前请先告诉对方。",
                       en: "Conversations you take part in are transcribed and stored as encrypted audio on this Mac. Tell people before recording in person.")
    case .cloud:
      let name = provider.flatMap { $0.needsCustomEndpoint ? nil : L10n.text(zh: $0.label, en: $0.labelEN) }
        ?? L10n.text(zh: "所选服务商", en: "the selected provider")
      return L10n.text(zh: "云端转写会把需要转写的人声片段发给\(name)，原始音频加密保存在本机。当面聊天前请先告诉对方。",
                       en: "Cloud transcription sends speech clips to \(name). Original audio is encrypted on this Mac. Tell people before recording in person.")
    }
  }
}

struct TranscriptionSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  private let config: Config
  private var directory: URL { config.dataDir }
  @State private var pendingQuality: TranscriptionQuality?
  @State private var preparing: TranscriptionQuality?
  private let secrets: CloudTranscriptionSecrets

  @State private var saved: CloudTranscriptionSettings
  @State private var draft: CloudTranscriptionSettings
  @State private var hasKey = false
  @State private var checkingKey = true
  @State private var replacingKey = false
  @State private var keyDraft = ""
  @State private var confirmClear = false
  @State private var working = false
  @State private var testing = false
  @State private var feedback: (text: String, warning: Bool)?

  init(config: Config, secrets: CloudTranscriptionSecrets = .init()) {
    self.config = config
    self.secrets = secrets
    let settings = CloudTranscriptionSettings.load(in: config.dataDir)
    _saved = State(initialValue: settings)
    _draft = State(initialValue: settings)
  }

  static var title: String { L10n.text(zh: "转写", en: "Transcription") }
  static func label(_ mode: CloudTranscriptionSettings.Mode) -> String {
    switch mode {
    case .local: return L10n.text(zh: "本机", en: "On this Mac")
    case .cloud: return L10n.text(zh: "云端", en: "Cloud")
    }
  }

  private var credentialID: String? { saved.mode == .cloud ? saved.provider?.id : nil }
  private var keyValue: String { keyDraft.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var busy: Bool { working || testing }

  var body: some View {
    SettingsForm {
      Section {
        Picker(Self.title, selection: Binding(get: { saved.mode }, set: { mode in
          var settings = saved
          settings.mode = mode
          apply(settings)
        })) {
          Text(Self.label(.local)).tag(CloudTranscriptionSettings.Mode.local)
          Text(Self.label(.cloud)).tag(CloudTranscriptionSettings.Mode.cloud)
        }
        .disabled(working).valueMenuTint()
      }
      if saved.mode == .local {
        Section {
          ForEach(TranscriptionQuality.allCases, id: \.self) { quality in
            let selected = saved.localQuality == quality
            let ready = quality == .fast || quality.isInstalled(config)
            Button {
              if !ready { pendingQuality = quality }
              else if !selected { select(quality, allowDownload: false) }
            } label: {
              HStack(spacing: 12) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                  .foregroundStyle(selected ? accent : Color.secondary)
                VStack(alignment: .leading, spacing: 4) {
                  Text(quality.title)
                  Text(quality.explanation).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if preparing == quality {
                  ProgressView().controlSize(.small)
                  Text(L10n.text(zh: "正在准备…", en: "Preparing…")).font(.caption)
                } else {
                  VStack(alignment: .trailing, spacing: 4) {
                    Text(quality.model?.name ?? "SenseVoice")
                    if !ready {
                      Label(quality.size, systemImage: "arrow.down.circle")
                    }
                  }.font(.caption).foregroundStyle(.secondary)
                }
              }
              .contentShape(Rectangle()).padding(.vertical, 4)
            }
            .buttonStyle(.plain).disabled(busy)
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
        } header: {
          Text(L10n.text(zh: "转写质量", en: "Transcription quality"))
        } footer: {
          Note(L10n.text(zh: "只影响这台 Mac 之后的本机转写，录音不会上传。", en: "Applies to future local transcriptions on this Mac. Audio stays on this Mac."))
        }
        .confirmationDialog(pendingQuality?.downloadTitle ?? "", isPresented: Binding(
          get: { pendingQuality != nil }, set: { if !$0 { pendingQuality = nil } }
        ), titleVisibility: .visible, presenting: pendingQuality) { quality in
          Button(L10n.text(zh: "下载并使用", en: "Download and use")) { select(quality, allowDownload: true) }
          Button(L10n.Settings.cancel, role: .cancel) {}
        }
      } else {
        Section {
          Picker(L10n.Settings.provider, selection: Binding(get: { saved.preset }, set: { preset in
            var settings = saved
            settings.preset = preset
            apply(settings)
          })) {
            ForEach(CloudTranscriptionPreset.all) { preset in
              Text(L10n.text(zh: preset.label, en: preset.labelEN)).tag(preset.id)
            }
          }
          .valueMenuTint()
          if let provider = saved.provider {
            if provider.needsWorkspace {
              field(L10n.Settings.workspaceID, $draft.workspaceID)
            }
            if provider.needsCustomEndpoint {
              field(L10n.text(zh: "服务地址", en: "Service URL"), $draft.baseURL, prompt: "https://…/v1")
              field(L10n.Settings.model, $draft.model)
            }
            if draft != saved {
              HStack {
                Spacer()
                Button(L10n.Settings.cancel) { draft = saved }.buttonStyle(.neutral)
                Button(L10n.Settings.save) { apply(draft) }.buttonStyle(.neutral)
              }
            }
            credentialRow(provider)
          }
          Button(testing ? L10n.Settings.testing : L10n.Settings.testConnection) {
            Task { await testConnection() }
          }
          .disabled(!hasKey || saved.endpoint == nil || draft != saved || replacingKey || busy)
        } footer: {
          Note(L10n.text(zh: "录音会上传到所选提供商转文字", en: "Recordings are uploaded to the selected provider for transcription."))
        }
        .disabled(working)
      }
      if let feedback {
        Section { SettingsMessage(text: feedback.text, warning: feedback.warning) }
      }
    }
    .tint(accent)
    .task(id: credentialID) { await refreshCredential() }
    .onDisappear { keyDraft = "" }
    .confirmationDialog(L10n.Settings.deleteAPIKeyQuestion, isPresented: $confirmClear) {
      Button(L10n.Settings.delete, role: .destructive) {
        guard let preset = credentialID else { return }
        updateKey(preset: preset, newValue: nil)
      }
      Button(L10n.Settings.cancel, role: .cancel) {}
    }
  }

  private func field(_ title: String, _ value: Binding<String>, prompt: String? = nil) -> some View {
    SettingsRow(title) {
      TextField(title, text: value, prompt: prompt.map { Text($0) })
        .labelsHidden().textFieldStyle(.roundedBorder).frame(maxWidth: 320)
        .onSubmit { if draft != saved { apply(draft) } }
    }
  }

  @ViewBuilder private func credentialRow(_ provider: CloudTranscriptionPreset) -> some View {
    SettingsRow("API key") {
      if hasKey && !replacingKey {
        HStack {
          Text(L10n.Settings.configured).foregroundStyle(Palette.muted)
          Button(L10n.Settings.replaceEllipsis) { replacingKey = true }
          Button(L10n.Settings.deleteEllipsis, role: .destructive) { confirmClear = true }
            .buttonStyle(.borderless).foregroundStyle(Palette.attention)
        }
      } else {
        HStack {
          SecureField("API key", text: $keyDraft).labelsHidden()
            .textFieldStyle(.roundedBorder).frame(maxWidth: 230)
            .onSubmit { saveKey(provider.id) }
          if replacingKey {
            Button(L10n.Settings.cancel) { keyDraft = ""; replacingKey = false }.buttonStyle(.neutral)
          }
          Button(L10n.Settings.save) { saveKey(provider.id) }
            .buttonStyle(.neutral).disabled(!CloudTranscriptionSecrets.isValidKey(keyValue))
        }
      }
    }
    .disabled(checkingKey || testing)
    if let url = provider.keyURL {
      Link(L10n.Settings.getAPIKey, destination: url).buttonStyle(.accentLink)
    }
  }

  private func select(_ quality: TranscriptionQuality, allowDownload: Bool) {
    guard !busy else { return }
    preparing = quality
    working = true
    feedback = nil
    Task {
      defer { preparing = nil; working = false }
      do {
        let use = try await AudioModelDownload.prepareTranscription(quality, config: config, allowDownload: allowDownload)
        defer { use?.release() }
        guard CloudTranscriptionSettings.load(in: directory) == saved else { throw CancellationError() }
        var next = saved
        next.quality = quality.rawValue
        apply(next)
      } catch AudioModelDownload.PreparationError.downloadRequired {
        pendingQuality = quality
      } catch {
        feedback = (L10n.text(zh: "模型未就绪，已保留原设置。请检查网络和磁盘空间。", en: "The model could not be prepared. Check network and disk space. Your settings are unchanged."), true)
      }
    }
  }

  private func apply(_ settings: CloudTranscriptionSettings) {
    do {
      try settings.save(in: directory)
      if settings.mode != saved.mode || settings.preset != saved.preset {
        hasKey = false
        checkingKey = true
        keyDraft = ""
        replacingKey = false
      }
      saved = settings
      draft = settings
      feedback = nil
    } catch {
      feedback = (L10n.Settings.settingsRequestFailed, true)
    }
  }

  private func refreshCredential() async {
    guard let preset = credentialID else { return }
    let result = await Task.detached { [secrets] in Result { try secrets.read(for: preset) != nil } }.value
    guard !Task.isCancelled, credentialID == preset else { return }
    checkingKey = false
    switch result {
    case .success(let found): hasKey = found
    case .failure: feedback = (L10n.Settings.apiKeyStatusUnavailable, true)
    }
  }

  private func saveKey(_ preset: String) {
    let key = keyValue
    guard CloudTranscriptionSecrets.isValidKey(key) else { return }
    updateKey(preset: preset, newValue: key)
  }

  private func updateKey(preset: String, newValue: String?) {
    guard !busy else { return }
    working = true
    feedback = nil
    Task {
      defer { working = false }
      do {
        try await Task.detached { [secrets] in
          if let newValue { try secrets.save(newValue, for: preset) }
          else { try secrets.clear(for: preset) }
        }.value
        hasKey = newValue != nil
        replacingKey = false
        keyDraft = ""
      } catch {
        feedback = (L10n.text(zh: "无法更新钥匙串里的 API key。", en: "Couldn’t update the API key in Keychain."), true)
      }
    }
  }

  private func testConnection() async {
    guard !testing, let preset = credentialID, let endpoint = saved.endpoint else { return }
    let tested = saved
    testing = true
    feedback = nil
    defer { testing = false }
    let error = await Task.detached { [secrets] () -> CloudTranscriptionError? in
      guard let key = try? secrets.read(for: preset) else { return .key }
      do {
        try CloudTranscriptionClient().testConnection(endpoint: endpoint, key: key)
        return nil
      } catch {
        return error as? CloudTranscriptionError ?? .response
      }
    }.value
    guard saved == tested else { return }
    feedback = error.map { (Self.message($0), true) } ?? (L10n.Settings.connectionOK, false)
  }

  private static func message(_ error: CloudTranscriptionError) -> String {
    switch error {
    case .key: return L10n.text(zh: "请检查 API key 和账户余额。", en: "Check your API key and account balance.")
    case .busy: return L10n.text(zh: "请求太多，请稍后再试。", en: "Too many requests. Try again shortly.")
    case .server: return L10n.text(zh: "服务商暂时不可用，请稍后再试。", en: "The provider is temporarily unavailable. Try again shortly.")
    case .response: return L10n.text(zh: "服务商的响应无法识别，请检查服务地址和模型。", en: "Unexpected response. Check the service URL and model.")
    case .network: return L10n.text(zh: "连不上服务商，请检查网络。", en: "Can’t reach the provider. Check your network connection.")
    }
  }
}

extension TranscriptionQuality {
  var title: String {
    switch self {
    case .fast: return L10n.text(zh: "快速", en: "Fast")
    case .precise: return L10n.text(zh: "精细", en: "Precise")
    case .high: return L10n.text(zh: "高精度", en: "High accuracy")
    }
  }
  var explanation: String {
    switch self {
    case .fast: return L10n.text(zh: "日常记录，占用更少", en: "Low resource use for everyday conversations")
    case .precise: return L10n.text(zh: "适合普通话和中英混合", en: "For Mandarin and mixed Chinese and English")
    case .high: return L10n.text(zh: "适合多人讨论和专业术语，内存占用较高", en: "For group discussions and terminology. Uses more memory.")
    }
  }
  var size: String { String(format: "%.2f GB", Double(model?.files.reduce(Int64(0)) { $0 + $1.bytes } ?? 0) / 1e9) }
  func isInstalled(_ config: Config) -> Bool { installed(in: config.dataDir.appendingPathComponent("models")) != nil }
  var downloadTitle: String {
    L10n.text(zh: "下载 \(model?.name ?? "")（\(size)）？", en: "Download \(model?.name ?? "") (\(size))?")
  }
}
