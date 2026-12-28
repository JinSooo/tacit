import SwiftUI

struct CloudSpeechPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var saved: CloudSpeechStatus?
  @State private var draft = CloudSpeechService()
  @State private var showCloud = false
  @State private var key = ""
  @State private var operation: Task<Void, Never>?
  @State private var message: String?
  @State private var failed = false
  @State private var confirmDelete = false

  private var savedKeyHere: Bool {
    guard let saved else { return false }
    return saved.hasKey && draft.sameAddress(as: saved.service)
  }

  var body: some View {
    Form {
      if let saved {
        Section {
          let mode = Picker(words("转写方式", "Transcription"), selection: Binding(
            get: { showCloud }, set: chooseCloud
          )) {
            SwiftUI.Text(words("本机", "On this iPhone")).tag(false)
            SwiftUI.Text(words("云端", "Cloud")).tag(true)
          }
          if typeSize >= .xxLarge { mode.pickerStyle(.menu) }
          else { mode.pickerStyle(.segmented) }
          if !showCloud {
            VStack(alignment: .leading, spacing: 8) {
              PreferenceLabel(words("在这台 iPhone 上转写", "Transcribe on this iPhone"), "iphone")
                .font(.headline)
              PreferenceNote(words("录音留在本机。语音模型就绪后，离线也能转写。",
                                   "Audio stays on this iPhone. Once the speech models are ready, transcription works offline."))
              if let notice = phone.downloadNotice { PreferenceNote(notice) }
            }.padding(.vertical, 6)
          }
        } footer: {
          if showCloud {
            PreferenceNote(words("启用后，会把需要转写的原声发给所选服务。私密或已撤下的对话不会上传。",
                                 "The selected service receives audio for transcription. Private conversations and those removed from summaries are excluded."))
          }
        }
        if showCloud {
          Section {
            Picker(words("提供商", "Provider"), selection: providerSelection) {
              ForEach(CloudSpeechProvider.allCases, id: \.self) { provider in
                SwiftUI.Text(provider.label).tag(provider)
              }
            }
            if draft.provider == .dashscope {
              input(words("业务空间 ID", "Workspace ID"), value: \.workspace)
            }
            if draft.provider == .compatible {
              input(words("服务地址", "Service address"), value: \.base)
                .keyboardType(.URL)
              input(words("模型", "Model"), value: \.model)
            }
            PreferenceInput(savedKeyHere ? words("API 密钥已设置", "API key is set") : words("API 密钥", "API key"),
                        text: Binding(get: { key }, set: { key = $0; message = nil }), secure: true)
              .textInputAutocapitalization(.never).autocorrectionDisabled()
            if let url = draft.provider.keyURL {
              Link(words("获取 API 密钥", "Get an API key"), destination: url)
            }
            if savedKeyHere {
              Button(words("删除 API 密钥…", "Delete API key…")) { confirmDelete = true }
                .foregroundStyle(Paper.warning)
            }
          }
          Section {
            let newKey = !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let activate = !saved.enabled || draft != saved.service || newKey
            Button(activate ? (saved.enabled ? words("测试并保存", "Test and save") : words("测试并启用", "Test and enable"))
                   : words("测试连接", "Test connection")) {
              let submitted = draft
              let secret = key
              perform { library in
                try await library.testCloudSpeech(submitted, newKey: secret, version: saved.version, activate: activate)
              } success: {
                words("连接成功", "Connection successful")
              }
            }
            .disabled(draft.endpoint == nil || draft.modelName == nil || (!newKey && !savedKeyHere))
          }
        }
      }
      if operation != nil {
        ProgressView().accessibilityLabel(words("正在处理", "Working"))
      }
      if let message {
        SwiftUI.Text(message).foregroundStyle(failed ? Paper.warning : Paper.muted)
      }
    }
    .disabled(operation != nil)
    .scrollContentBackground(.hidden)
    .page(words("转写", "Transcription"))
    .task(id: phone.ready) { await load() }
    .onDisappear { operation?.cancel() }
    .confirmationDialog(words("删除 API 密钥？", "Delete the API key?"), isPresented: $confirmDelete,
                        titleVisibility: .visible) {
      Button(words("删除", "Delete"), role: .destructive) {
        guard let saved else { return }
        perform { try await $0.useLocalSpeech(version: saved.version, removeKey: true) }
      }.tint(Paper.warning)
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(words("删除后会改用本机转写。", "Transcription will switch to this iPhone."))
    }
  }

  private var providerSelection: Binding<CloudSpeechProvider> {
    Binding(get: { draft.provider }, set: { provider in
      guard provider != draft.provider else { return }
      if let saved, saved.service.provider == provider { draft = saved.service }
      else { draft = CloudSpeechService(provider: provider) }
      key = ""
      message = nil
    })
  }

  private func input(_ label: String, value: WritableKeyPath<CloudSpeechService, String>) -> some View {
    PreferenceInput(label, text: Binding(get: { draft[keyPath: value] }, set: { text in
      let before = draft
      draft[keyPath: value] = text
      if before.endpoint != nil && !before.sameAddress(as: draft) { key = "" }
      message = nil
    }))
    .textInputAutocapitalization(.never).autocorrectionDisabled()
  }

  private func load() async {
    guard let library = phone.library else { return }
    do { apply(try await library.cloudSpeechStatus()) }
    catch { show(error) }
  }

  private func chooseCloud(_ cloud: Bool) {
    guard operation == nil, let saved, cloud != showCloud else { return }
    message = nil
    if cloud || !saved.enabled {
      showCloud = cloud
    } else {
      perform { try await $0.useLocalSpeech(version: saved.version) }
    }
  }

  private func apply(_ value: CloudSpeechStatus) {
    saved = value
    draft = value.service
    showCloud = value.enabled
    key = ""
  }

  private func perform(_ action: @escaping (Library) async throws -> CloudSpeechStatus,
                       success: @escaping () -> String? = { nil }) {
    guard operation == nil, let library = phone.library else { return }
    operation = Task {
      defer { operation = nil }
      failed = false
      message = nil
      do {
        let value = try await action(library)
        apply(value)
        message = success()
        phone.schedule()
      } catch is CancellationError {
        key = ""
      } catch {
        if case LocalError.changed = error { await load() }
        show(error)
      }
    }
  }

  private func show(_ error: Error) {
    failed = true
    if case LocalError.changed = error {
      message = words("转写设置已变化，请重新确认。", "Transcription settings changed. Review them again.")
    } else {
      message = (error as? CloudSpeechFailure)?.message ??
        words("未能保存转写设置，请重试。", "Couldn’t save transcription settings. Try again.")
    }
  }
}
