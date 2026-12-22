import CollectorCore
import SwiftUI

// A previous selection may have used any of the three text models. Preserve
// that choice until the user edits the unified or per-task configuration.
extension ModelSettingsInfo {
  func tasks(remote: Bool) -> [String] {
    ModelSettingsView.tiers + (!remote && tierInfo["vision"] != nil ? ["vision"] : [])
  }

  func editorModels(remote: Bool, root: URL?) -> [String: ModelTierConfig] {
    guard tasks(remote: remote).contains("vision"), tiers["vision"] == nil else { return tiers }
    var result = tiers
    let selected = root.flatMap { VisionModel.selected($0, options: VisualOptions()) }
    result["vision"] = selected.flatMap { item in tiers.values.first(where: item.matches) } ?? tiers["minute"]
    return result
  }
}

extension VisionModel {
  func matches(_ config: ModelTierConfig) -> Bool {
    provider == config.provider && model == config.model &&
      (provider == "codex-cli" || ModelDestination(config, includeLoopback: true)?.address == base)
  }
}

struct VisionAccess: View {
  let config: ModelTierConfig
  @Binding var requestConsent: Bool
  let root: URL
  @Environment(ViewerStore.self) private var store
  @AppStorage(VisualCapture.issue) private var failed = false
  @State private var target: VisionModel?
  @State private var authorized = false
  @State private var pending: VisionModel?
  @State private var checking: VisionModel?
  @State private var rejected: VisionModel?

  private func reload() {
    target = VisionModel.available(root).first(where: { $0.matches(config) })
    authorized = target != nil && target == VisionModel.selected(root, options: VisualOptions())
  }

  private func save(_ model: VisionModel?) {
    let prefs = UserDefaults.standard
    prefs.set(false, forKey: VisualOptions.cloudKey)
    prefs.set(model?.id, forKey: VisualOptions.selectionKey)
    prefs.set(UUID().uuidString, forKey: VisualOptions.generationKey)
    failed = false
    rejected = nil
    reload()
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let target {
        SettingsRow {
          if authorized {
            Button(L10n.text(zh: "撤回授权", en: "Revoke consent")) { save(nil) }
          } else {
            Button(L10n.text(zh: "验证并授权…", en: "Verify and authorize…")) { pending = target }
          }
        } label: {
          Text(L10n.text(zh: "发送窗口截图", en: "Send window screenshots"))
          Text(authorized ? L10n.text(zh: "已授权", en: "Allowed") : L10n.text(zh: "待确认", en: "Awaiting consent"))
            .foregroundStyle(Palette.muted)
        }
      } else {
        SettingsMessage(text: L10n.text(zh: "图片理解已暂停。请为这项任务选择 Codex 账号或支持图片的 API 模型。",
          en: "Image understanding is paused. Choose Codex or a vision API model for this task."), warning: true)
      }
    }
    .disabled(checking != nil)
    .alert(item: $pending) { item in
      let destination = item.provider == "codex-cli"
        ? L10n.text(zh: "使用已登录的 Codex 账号，直接发送到 ChatGPT，不经过自定义中转。会消耗账号额度。", en: "Uses your signed-in Codex account and quota. Images go directly to ChatGPT, not a custom relay.")
        : L10n.text(zh: "服务地址 \(item.base)", en: "Endpoint \(item.base)")
      return Alert(title: Text(L10n.text(zh: "允许将窗口截图发给 \(item.model)？", en: "Send window screenshots to \(item.model)?")),
        message: Text(L10n.text(zh: "\(destination)\n先发送一张随机色块图，验证通过后才会发送截图。即使不保存截图也会发送。截图可能含私人信息，调用可能收费，采用的描述会长期保留。",
          en: "\(destination)\nTacit first checks a generated color chart. If it passes, screenshots are sent even when storage is off. They may contain private information. Calls may incur charges. Accepted descriptions are retained.")),
        primaryButton: .default(Text(L10n.text(zh: "验证并允许上传", en: "Verify and allow uploads"))) { checking = item },
        secondaryButton: .cancel())
    }
    .task(id: requestConsent) {
      reload()
      if requestConsent {
        requestConsent = false
        if !authorized { pending = target }
      }
    }
    .task(id: checking) {
      guard let item = checking else { return }
      defer { checking = nil }
      let original = VisualOptions()
      do {
        try await item.verify(root: root) { VisualOptions() == original }
        guard !Task.isCancelled, store.api.currentBinding.map({ $0.remote == nil }) == true,
              VisualOptions() == original, VisionModel.available(root).contains(item) else { throw CancellationError() }
        save(item)
      } catch { rejected = item; reload() }
    }
    Group {
      if checking != nil {
        ProgressView(L10n.text(zh: "正在验证识图能力…", en: "Checking image support…"))
      } else if rejected != nil || (authorized && failed) {
        SettingsMessage(text: L10n.text(zh: "图片理解暂不可用。请检查连接或更换支持图片的模型。其他任务照常运行。",
          en: "Image understanding is unavailable. Check your connection or choose a vision model. Other tasks continue."), warning: true)
      }
    }
  }
}

struct VisualRetentionSettings: View {
  static func askBeforeUpgradeStorage(on window: NSWindow, defaults: UserDefaults = .standard) {
    let alert = NSAlert()
    alert.messageText = L10n.text(zh: "在这台 Mac 上保存窗口截图？", en: "Save window screenshots on this Mac?")
    alert.informativeText = L10n.text(zh: "截图可能包含私人信息。Tacit 会在本机加密保存当前窗口的截图，默认保留 30 天。你可以在「记录 → 屏幕和网页」调整期限。发给 AI 前会另行询问。", en: "Screenshots may contain private information. Tacit encrypts screenshots of the active window on this Mac and keeps them for 30 days by default. Change this in Sources → Screen and web. Sending screenshots to AI requires separate permission.")
    alert.addButton(withTitle: L10n.text(zh: "不保存", en: "Don’t save"))
    alert.addButton(withTitle: L10n.text(zh: "加密保存", en: "Save encrypted images"))
    alert.beginSheetModal(for: window) { response in
      guard defaults.object(forKey: VisualOptions.saveKey) == nil else { return }
      defaults.set(response == .alertSecondButtonReturn, forKey: VisualOptions.saveKey)
    }
  }

  let root: URL
  @AppStorage(VisualOptions.saveKey) private var save = false
  @AppStorage(VisualOptions.daysKey) private var days = 30
  @AppStorage(VisualCapture.issue) private var failed = false
  @State private var draft = ""
  @State private var confirmClear = false
  @State private var confirmDays = false
  @State private var notice = ""

  private func invalidate() {
    UserDefaults.standard.set(UUID().uuidString, forKey: VisualOptions.generationKey)
  }

  private func clean(all: Bool) {
    invalidate()
    let keep = days
    Task { [root] in
      do {
        try await Task.detached { try FrameVault(root: root).purge(days: keep, all: all) }.value
        notice = L10n.text(zh: "已清理截图，文字记录保留。", en: "Screenshots cleared. Text records were kept.")
      } catch {
        notice = L10n.text(zh: "部分截图未能清理。", en: "Some screenshots could not be cleared.")
      }
    }
  }

  var body: some View {
    if save || hasFrames {
      Section {
        let retention = L10n.text(zh: "截图保留天数", en: "Days to keep screenshots")
        let keep = L10n.text(zh: "不自动清除截图", en: "Keep screenshots indefinitely")
        SettingsRow(retention) {
          HStack(spacing: 8) {
            TextField(retention, text: $draft)
              .labelsHidden().textFieldStyle(.roundedBorder).frame(width: 70).disabled(days == 0)
            Button(L10n.text(zh: "应用", en: "Apply")) {
              guard let n = Int(draft), n > 0 else { return }
              if days == 0 || n < days { confirmDays = true } else { days = n }
            }.disabled(days == 0 || (Int(draft) ?? 0) <= 0 || Int(draft) == days)
          }
        }
        SettingsRow(keep) {
          Toggle(keep, isOn: Binding(get: { days == 0 }, set: { value in
            if value { days = 0 } else { draft = "30"; confirmDays = true }
          }))
          .labelsHidden().toggleStyle(.switch).accessibilityLabel(keep)
        }
          .alert(L10n.text(zh: "清除超过保留期限的截图？", en: "Remove screenshots older than the new limit?"), isPresented: $confirmDays) {
            Button(L10n.text(zh: "清除", en: "Remove"), role: .destructive) {
              if let n = Int(draft), n > 0 { days = n; clean(all: false) }
            }
            Button(L10n.text(zh: "取消", en: "Cancel"), role: .cancel) {}
          } message: {
            Text(L10n.text(zh: "保留最近 \(draft) 天的截图，文字描述不受影响。", en: "Keep the last \(draft) days of screenshots. Descriptions will remain."))
          }
        Button(L10n.text(zh: "清除本机截图…", en: "Clear all saved screenshots on this Mac…"), role: .destructive) { confirmClear = true }
          .buttonStyle(.borderless).foregroundStyle(Palette.attention)
          .alert(L10n.text(zh: "永久清除 Tacit 在本机保存的全部截图？", en: "Permanently remove all screenshots Tacit saved on this computer?"), isPresented: $confirmClear) {
            Button(L10n.text(zh: "清除截图", en: "Remove screenshots"), role: .destructive) { clean(all: true) }
            Button(L10n.text(zh: "取消", en: "Cancel"), role: .cancel) {}
          } message: {
            Text(L10n.text(zh: "文字记录和已有备份会保留。", en: "Text records and existing backups will remain."))
          }
        if !notice.isEmpty { Text(notice) }
        if failed && save {
          SettingsMessage(text: L10n.text(zh: "截图处理失败，请检查本机空间、钥匙串和图片理解设置。", en: "Check storage, Keychain and image understanding settings."), warning: true)
        }
      }
      .onAppear { draft = String(days == 0 ? 30 : days) }
    }
  }

  private var hasFrames: Bool { FileManager.default.fileExists(atPath: FrameVault(root: root).folder.path) }
}

struct FramePreview: View {
  let root: URL
  let recordID: String
  @State private var image: NSImage?
  @State private var enlarged = false
  var body: some View {
    Group {
      if let image {
        Button { enlarged = true } label: {
          Image(nsImage: image).resizable().scaledToFit().frame(maxHeight: 240)
        }.buttonStyle(.plain).accessibilityLabel(L10n.text(zh: "查看截图", en: "View screenshot"))
          .sheet(isPresented: $enlarged) {
            VStack(alignment: .trailing) {
              Button(L10n.text(zh: "关闭", en: "Close")) { enlarged = false }.keyboardShortcut(.cancelAction)
              ScrollView([.horizontal,.vertical]) { Image(nsImage: image) }
            }.padding().frame(minWidth: 540, idealWidth: 850, minHeight: 360, idealHeight: 580)
          }
      } else { Color.clear.frame(height: 0) }
    }.task(id: recordID) {
      let vault = FrameVault(root: root)
      guard let url = try? vault.file(recordID), FileManager.default.fileExists(atPath: url.path) else { return }
      let id = recordID
      let bytes = await Task.detached { try? vault.read(id, days: VisualOptions().days) }.value
      if !Task.isCancelled, let bytes { image = NSImage(data: bytes) }
    }
  }
}
