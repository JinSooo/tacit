import CollectorCore
import SwiftUI

struct VisionModelSettings: View {
  let root: URL
  @AppStorage(VisualOptions.cloudKey) private var cloud = false
  @AppStorage(VisualCapture.issue) private var failed = false
  @State private var confirmCloud = false
  @State private var configured = false

  private func invalidate() {
    UserDefaults.standard.set(UUID().uuidString, forKey: VisualOptions.generationKey)
  }

  var body: some View {
    Section {
      Picker(L10n.text(zh: "图片理解", en: "Image understanding"), selection: Binding(
        get: { cloud }, set: { value in
          if value { confirmCloud = true } else { cloud = false; invalidate() }
        })) {
        Text(L10n.text(zh: "关闭", en: "Off")).tag(false)
        Text(MiniMaxVision.model).tag(true).disabled(!configured)
      }
        .alert(L10n.text(zh: "允许将窗口截图发给 MiniMax？", en: "Send window screenshots to MiniMax?"), isPresented: $confirmCloud) {
          Button(L10n.text(zh: "允许上传", en: "Allow uploads")) { cloud = true; invalidate() }
          Button(L10n.text(zh: "取消", en: "Cancel"), role: .cancel) {}
        } message: {
          Text(L10n.text(zh: "即使本机不保存截图，开启后也会将截图发给 api.minimax.cn。截图可能包含私人信息，识图可能收费。采用的描述会长期保留。", en: "Even without local storage, images go to api.minimax.cn. They may contain private information and incur charges. Filtered descriptions are retained."))
        }
      if failed && cloud {
        SettingsMessage(text: L10n.text(zh: "图片处理失败，请检查模型连接、钥匙串和本机空间。", en: "Check the model connection, Keychain and storage."), warning: true)
      }
    } footer: {
      if configured {
        Text(L10n.text(zh: "开启后，Tacit 会把当前窗口的截图发给 MiniMax 生成文字描述。", en: "Tacit sends screenshots of the active window to MiniMax for a description."))
      } else {
        Text(L10n.text(zh: "请先在整理模型中配置 MiniMax-M3.1-Flash。当前不会发送截图。", en: "Configure MiniMax-M3.1-Flash for summaries first. No images will be sent."))
      }
    }
    .onAppear {
      configured = (try? MiniMaxVision.account(Data(contentsOf: root.appendingPathComponent("models.json")))) != nil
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
