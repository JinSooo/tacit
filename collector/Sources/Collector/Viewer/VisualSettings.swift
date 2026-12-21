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
        .alert(L10n.text(zh: "允许上传前台窗口截图？", en: "Allow uploading foreground window images?"), isPresented: $confirmCloud) {
          Button(L10n.text(zh: "允许上传", en: "Allow uploads")) { cloud = true; invalidate() }
          Button(L10n.text(zh: "取消", en: "Cancel"), role: .cancel) {}
        } message: {
          Text(L10n.text(zh: "即使不在本机保存，截图也会发送至 api.minimax.cn，可能含私人内容并产生费用。筛选后的描述长期保留。", en: "Even without local storage, images go to api.minimax.cn. They may contain private information and incur charges. Filtered descriptions are retained."))
        }
      if failed && cloud {
        SettingsMessage(text: L10n.text(zh: "图片处理失败，请检查模型连接、钥匙串和本机空间。", en: "Check the model connection, Keychain and storage."), warning: true)
      }
    } footer: {
      if configured {
        Text(L10n.text(zh: "复用整理模型的连接。开启后将前台窗口的关键截图发送给 MiniMax。", en: "Uses the existing model connection to send key foreground window images to MiniMax."))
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
    alert.messageText = L10n.text(zh: "在这台 Mac 上保存关键截图？", en: "Save key screenshots on this Mac?")
    alert.informativeText = L10n.text(zh: "此前只保存屏幕文字。开启后，记录屏幕时会加密保存前台窗口的关键截图，默认保留 30 天。截图可能包含私人信息。可在“数据与维护”中调整，在线识图需另行授权。", en: "Previously only text was saved. Screen activity can now keep encrypted foreground window images for 30 days. They may contain private information. Change this in Data and maintenance. Online processing requires separate permission.")
    alert.addButton(withTitle: L10n.text(zh: "不保存", en: "Don’t save"))
    alert.addButton(withTitle: L10n.text(zh: "加密保存", en: "Save encrypted images"))
    alert.beginSheetModal(for: window) { response in
      guard defaults.object(forKey: VisualOptions.saveKey) == nil else { return }
      defaults.set(response == .alertSecondButtonReturn, forKey: VisualOptions.saveKey)
    }
  }

  let app: AppDelegate
  let local: Bool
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
    let root = app.config.dataDir, keep = days
    Task {
      do {
        try await Task.detached { try FrameVault(root: root).purge(days: keep, all: all) }.value
        notice = L10n.text(zh: "已清理图片，文字记录保留。", en: "Images cleared. Text records were kept.")
      } catch {
        notice = L10n.text(zh: "部分图片未能清理。", en: "Some images could not be cleared.")
      }
    }
  }

  var body: some View {
    Section {
      Toggle(L10n.text(zh: "在本机加密保存关键截图", en: "Keep encrypted key screenshots on this Mac"),
             isOn: Binding(get: { save }, set: { save = $0; invalidate() })).disabled(!local && !save)
      if save || hasFrames {
        HStack {
          Text(L10n.text(zh: "截图保留天数", en: "Days to keep images"))
          Spacer()
          TextField(L10n.text(zh: "天数", en: "Days"), text: $draft)
            .labelsHidden().textFieldStyle(.roundedBorder).frame(width: 70).disabled(days == 0)
          Button(L10n.text(zh: "应用", en: "Apply")) {
            guard let n = Int(draft), n > 0 else { return }
            if days == 0 || n < days { confirmDays = true } else { days = n }
          }.disabled(days == 0 || (Int(draft) ?? 0) <= 0 || Int(draft) == days)
        }
        Toggle(L10n.text(zh: "不自动清除截图", en: "Keep screenshots indefinitely"),
               isOn: Binding(get: { days == 0 }, set: { value in
                 if value { days = 0 } else { draft = "30"; confirmDays = true }
               }))
          .alert(L10n.text(zh: "清除超过保留期限的截图？", en: "Remove images older than the new limit?"), isPresented: $confirmDays) {
            Button(L10n.text(zh: "清除", en: "Remove"), role: .destructive) {
              if let n = Int(draft), n > 0 { days = n; clean(all: false) }
            }
            Button(L10n.text(zh: "取消", en: "Cancel"), role: .cancel) {}
          } message: {
            Text(L10n.text(zh: "保留最近 \(draft) 天的截图，文字描述不受影响。", en: "Keep the last \(draft) days of images. Descriptions will remain."))
          }
        Button(L10n.text(zh: "清除本机全部关键截图…", en: "Clear all key screenshots on this Mac…"), role: .destructive) { confirmClear = true }
          .buttonStyle(.borderless).foregroundStyle(Palette.attention)
          .alert(L10n.text(zh: "永久清除本机全部关键截图？", en: "Permanently remove all local key screenshots?"), isPresented: $confirmClear) {
            Button(L10n.text(zh: "清除图片，保留文字", en: "Delete images and keep text"), role: .destructive) { clean(all: true) }
            Button(L10n.text(zh: "取消", en: "Cancel"), role: .cancel) {}
          }
      }
      if !notice.isEmpty { Text(notice) }
      if failed && save {
        SettingsMessage(text: L10n.text(zh: "截图处理失败，请检查本机空间、钥匙串和图片理解设置。", en: "Check storage, Keychain and image understanding settings."), warning: true)
      }
    } header: { Text(L10n.text(zh: "关键截图", en: "Key screenshots")) }
    footer: {
      Text(L10n.text(zh: "跟随屏幕记录，需要录屏权限和本机后台。关闭保存不会删除已有图片，也不会关闭 AI 中的图片理解。", en: "Requires screen activity, screen recording permission and a local hub. Turning off storage keeps existing images and does not disable image understanding in AI."))
    }.onAppear { draft = String(days == 0 ? 30 : days) }
  }
  private var hasFrames: Bool { FileManager.default.fileExists(atPath: FrameVault(root: app.config.dataDir).folder.path) }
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
