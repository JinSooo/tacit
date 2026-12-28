import SwiftUI
import UniformTypeIdentifiers

extension Notification.Name {
  static let weChatLibraryChanged = Notification.Name("tacit.wechat.libraryChanged")
}

struct WeChatImportPage: View {
  @Environment(Phone.self) private var phone
  @State private var picker = false
  @State private var status = Status.idle
  @State private var ownerIndex: Int?
  @State private var chatName = ""
  @State private var openedInitialURL = false
  private let url: URL?

  init(url: URL? = nil) { self.url = url }

  private enum Status {
    case idle, loading, review(WeChatImportDraft), saving, saved(WeChatImportCounts), message(String)

    var busy: Bool {
      switch self {
      case .loading, .saving: return true
      default: return false
      }
    }

    var reviewing: Bool {
      if case .review = self { return true }
      return false
    }
  }

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 20) {
        switch status {
        case .idle:
          if url == nil {
            VStack(alignment: .leading, spacing: 12) {
              Label(words("微信合并转发", "Merged WeChat messages"), systemImage: "bubble.left.and.bubble.right")
                .font(.headline).foregroundStyle(Paper.ink)
              SwiftUI.Text(words("选择从合并转发中导出的 ZIP 文件。只读取你选中的文件，跳过纯图片和视频消息。",
                                 "Choose the ZIP exported from a merged WeChat forward. Tacit reads only that file and skips image-only and video-only messages."))
                .foregroundStyle(Paper.text).lineSpacing(6)
            }
          }
        case .loading, .saving:
          PaperLoading(words("正在处理微信记录…", "Processing WeChat history…"))
        case .review(let draft):
          review(draft)
        case .saved(let counts):
          result(counts)
        case .message(let message):
          SwiftUI.Text(message).foregroundStyle(Paper.warning)
        }
        if !status.busy {
          Button { picker = true } label: {
            Label(words("选择 ZIP 文件", "Choose ZIP file"), systemImage: "folder")
          }
            .buttonStyle(PaperActionStyle(primary: !status.reviewing))
            .disabled(!phone.ready)
        }
      }
      .padding(20)
    }
    .scrollDismissesKeyboard(.interactively)
    .font(Paper.body).page(words("导入微信记录", "Import WeChat history"))
    .fileImporter(isPresented: $picker, allowedContentTypes: [.zip]) { result in
      switch result {
      case .success(let file):
        Task { await load(file) }
      case .failure:
        status = .message(words("无法读取这个文件。", "Couldn’t read this file."))
      }
    }
    .task(id: phone.ready) {
      guard let url, phone.ready, !openedInitialURL else { return }
      await load(url)
      if !Task.isCancelled { openedInitialURL = true }
    }
  }

  @ViewBuilder private func review(_ draft: WeChatImportDraft) -> some View {
    let owner = choice(draft)
    let naming = draft.naming(owner)
    let suggestion = naming.speakers.prefix(3).joined(separator: words("、", ", "))
    let cleanName = RecordRedaction.string(naming.remembered ?? suggestion).text
    SwiftUI.Text(words("\(draft.previews.count) 条消息", "Messages to import: \(draft.previews.count)"))
      .font(.headline).foregroundStyle(Paper.ink)
    if draft.asksWho {
      Picker(words("哪位是你？", "Which person are you?"), selection: $ownerIndex) {
        SwiftUI.Text(words("请选择", "Select")).tag(Int?.none)
        ForEach(draft.speakers.indices, id: \.self) { index in
          SwiftUI.Text(RecordRedaction.string(draft.speakers[index]).text).tag(Optional(index))
        }
        SwiftUI.Text(words("都不是", "None of these")).tag(Optional(-1))
      }.onChange(of: ownerIndex) { _, _ in chatName = "" }
    }
    if !draft.asksWho || owner != nil {
      if naming.asksName {
        VStack(alignment: .leading, spacing: 6) {
          SwiftUI.Text(words("群名", "Group name")).font(.footnote).foregroundStyle(Paper.muted)
          TextField(words("群名", "Group name"), text: $chatName, prompt: SwiftUI.Text(cleanName))
            .textFieldStyle(.roundedBorder)
        }
      } else {
        SwiftUI.Text(cleanName).font(.headline).foregroundStyle(Paper.ink)
      }
      Button(words("存入", "Save")) {
        let entered = WeChatForward.trimChatName(chatName)
        let name = naming.remembered != nil ? "" : (entered.isEmpty ? suggestion : entered)
        Task { await save(draft, owner: owner, name: name) }
      }.buttonStyle(PaperActionStyle(primary: true))
    }
    if draft.skipped > 0 { skipped(draft.skipped) }
    ForEach(draft.previews) { message in
      VStack(alignment: .leading, spacing: 8) {
        TimelineByline(start: message.start, end: nil, showsDate: true) {
          SwiftUI.Text(message.sender)
        }
        SwiftUI.Text(message.body).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
      }.frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  @ViewBuilder private func result(_ counts: WeChatImportCounts) -> some View {
    if counts.saved > 0 {
      SwiftUI.Text(words("已存入 \(counts.saved) 条消息", "Messages saved: \(counts.saved)"))
        .font(.headline).foregroundStyle(Paper.ink)
    }
    if counts.previous > 0 {
      SwiftUI.Text(words("\(counts.previous) 条消息已导入过", "Previously imported: \(counts.previous)"))
        .foregroundStyle(Paper.muted)
    }
    if counts.skipped > 0 { skipped(counts.skipped) }
  }

  private func skipped(_ count: Int) -> some View {
    SwiftUI.Text(words("跳过 \(count) 条纯图片或视频消息", "Image or video messages skipped: \(count)"))
      .font(.footnote).foregroundStyle(Paper.muted)
  }

  private func choice(_ draft: WeChatImportDraft) -> WeChatOwnerChoice? {
    guard let ownerIndex else { return nil }
    return ownerIndex == -1 ? .nobody : .sender(draft.speakers[ownerIndex])
  }

  private func load(_ file: URL) async {
    guard !status.busy, let library = phone.library else { return }
    status = .loading
    ownerIndex = nil
    chatName = ""
    let read = Task.detached(priority: .userInitiated) { WeChatPickedArchive.read(file) }
    let batch = await withTaskCancellationHandler(operation: { await read.value }, onCancel: { read.cancel() })
    guard !Task.isCancelled else { status = .idle; return }
    guard let batch else {
      status = .message(words("不是微信聊天记录。", "This isn’t a WeChat chat archive."))
      return
    }
    do {
      let preparation = try await library.prepareWeChatImport(batch)
      guard !Task.isCancelled else { status = .idle; return }
      switch preparation {
      case .review(let draft): status = .review(draft)
      case .previous(let counts): status = .saved(counts)
      case .onlyMedia: status = .message(words("这份记录里只有图片或视频。", "This history contains only images or videos."))
      }
    } catch {
      status = .message(words("无法读取本机微信记录。", "Couldn’t read local WeChat history."))
    }
  }

  private func save(_ draft: WeChatImportDraft, owner: WeChatOwnerChoice?, name: String) async {
    guard case .review = status, let library = phone.library else { return }
    status = .saving
    do {
      let counts = try await library.importWeChat(draft, owner: owner, name: name)
      status = .saved(counts)
      if counts.saved > 0 {
        NotificationCenter.default.post(name: .weChatLibraryChanged, object: nil)
        await phone.refresh()
      }
    } catch {
      // Keep the selections and preview so a storage failure can be retried.
      status = .review(draft)
      phone.error = words("无法保存微信记录。", "Couldn’t save WeChat history.")
    }
  }
}
