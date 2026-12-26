import SwiftUI

struct ComputerOffer: CustomStringConvertible {
  let binding: PhoneBinding
  let summary: IntelligenceService?
  struct SpeechOffer: CustomStringConvertible {
    let service: CloudSpeechService
    let key: String
    var description: String { "SpeechOffer" }
  }
  let speech: SpeechOffer?
  var description: String { "ComputerOffer" }

  init?(_ body: DeviceBody, binding: PhoneBinding) {
    guard binding.role == "view" else { return nil }
    func validKey(_ item: DeviceBody) -> String? {
      guard let key = item["key"]?.stringValue, !key.isEmpty, key.utf8.count <= 8192,
            key.utf8.allSatisfy({ (33...126).contains($0) }) else { return nil }
      return key
    }
    self.binding = binding
    summary = body["summary"]?.objectValue.flatMap { item in
      guard let key = validKey(item), let base = item["base_url"]?.stringValue,
            let model = item["model"]?.stringValue, !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            model.rangeOfCharacter(from: .controlCharacters) == nil,
            let url = try? IntelligenceService.endpoint(base), url.scheme == "https" else { return nil }
      return IntelligenceService(address: base, model: model, key: key)
    }
    speech = body["transcription"]?.objectValue.flatMap { item in
      guard let key = validKey(item), let preset = item["preset"]?.stringValue,
            let provider = CloudSpeechProvider(rawValue: preset),
            let workspace = item["workspace_id"]?.stringValue,
            let base = item["base_url"]?.stringValue, let model = item["model"]?.stringValue else { return nil }
      let service = CloudSpeechService(provider: provider, workspace: workspace, base: base, model: model)
      guard service.endpoint?.scheme == "https" else { return nil }
      guard CloudSpeechTarget(service: service, key: key) != nil else { return nil }
      return SpeechOffer(service: service, key: key)
    }
    if speech == nil && summary == nil { return nil }
  }
}

extension PhoneBinding {
  func requireView(_ vault: Vault) throws {
    guard let current = try Self.load(vault), matches(current), current.role == "view" else { throw PhoneLinkError.noAccess }
  }
}

struct ComputerSettings: View {
  @Environment(Phone.self) private var phone
  @State private var offer: ComputerOffer?
  @State private var message: String?
  @State private var busy = false
  @State private var applying: Task<Void, Never>?
  @State private var section: SectionKind?
  private enum SectionKind: Identifiable {
    case summary, speech
    var id: Self { self }
  }

  var body: some View {
    Form {
      if let offer, phone.connection.canView, offer.binding.device == phone.connection.lastDevice {
        Section {
          if let service = offer.summary {
            Button { section = .summary } label: {
              LabeledContent(words("手机对话总结", "Summaries"), value: service.model)
            }
          }
          if let speech = offer.speech {
            Button { section = .speech } label: {
              LabeledContent(words("云端转写", "Cloud transcription"), value: speech.service.provider.label)
            }
          }
        } footer: {
          SwiftUI.Text(words("选择要沿用的设置。测试通过后会替换手机上的对应设置和密钥。", "Choose a service. A successful test replaces its settings and key on this iPhone."))
        }.disabled(busy)
      }
      if busy { ProgressView() }
      if let message { SwiftUI.Text(message).foregroundStyle(Paper.muted) }
    }
    .scrollContentBackground(.hidden).page(words("使用电脑的设置", "Use computer settings"))
    .task(id: phone.connection.changed) {
      offer = nil
      guard let vault = phone.library?.vault, let send = phone.connection.viewerRequest(phone) else { return }
      busy = true
      defer { busy = false }
      do {
        guard let link = try PhoneBinding.load(vault) else { throw PhoneLinkError.notConnected }
        let response = try await send("settings.copy", Data("{}".utf8))
        try Task.checkCancellation()
        try link.requireView(vault)
        offer = ComputerOffer(try JSONDecoder().decode(DeviceBody.self, from: response), binding: link)
        message = offer == nil ? words("电脑上没有可沿用的 HTTPS 模型设置。", "No compatible HTTPS service is available.") : nil
      } catch { message = Connection.explanation(error) }
    }
    .onDisappear { applying?.cancel(); offer = nil }
    .alert(item: $section) { chosen in
      let host = chosen == .speech ? offer?.speech?.service.endpoint?.host : (try? offer?.summary?.endpoint.host)
      let detail = chosen == .speech
        ? words("启用后，符合条件的录音会发往该服务转写。", "Eligible recordings will be sent here for transcription.")
        : words("启用后，符合条件的原文会发往该服务生成总结。", "Eligible transcripts will be sent here for summaries.")
      return Alert(title: SwiftUI.Text(words("测试并启用？", "Test and enable?")),
                   message: SwiftUI.Text((host ?? "") + "\n" + detail),
                   primaryButton: .default(SwiftUI.Text(words("测试并启用", "Test and enable"))) { apply(chosen) },
                   secondaryButton: .cancel())
    }
  }

  private func apply(_ chosen: SectionKind) {
    guard let offer, !busy, let library = phone.library else { return }
    busy = true
    applying = Task {
      defer { busy = false }
      do {
        try offer.binding.requireView(library.vault)
        switch chosen {
        case .summary:
          guard let service = offer.summary else { throw LocalError.changed }
          let revision = try library.vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key)?.revision
          try await IntelligenceClient(service: service).test()
          try await phone.intelligence.apply(.init(service: service, enabled: true), expected: revision,
                                             tested: true, to: phone, copiedFrom: offer.binding)
        case .speech:
          guard let speech = offer.speech else { throw LocalError.changed }
          let revision = try CloudSpeechSettings.load(library.vault).version
          _ = try await library.testCloudSpeech(speech.service, newKey: speech.key, version: revision,
                                               activate: true, copiedFrom: offer.binding)
        }
        message = words("已启用。", "Enabled.")
      } catch {
        message = words("测试未通过或连接已变化，手机设置没有更改。", "Test failed or connection changed. Settings are unchanged.")
      }
    }
  }
}
