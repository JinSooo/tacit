import SwiftUI
import UniformTypeIdentifiers

struct WeChatImportPage: View {
  @Environment(Phone.self) private var phone
  @State private var picker = false
  @State private var status = Status.idle
  @State private var ownerIndex: Int?
  @State private var chatName = ""
  @State private var openedInitialURL = false
  @State private var query = ""
  private let url: URL?

  init(url: URL? = nil) { self.url = url }

  private var receipt: WeChatImportCounts? {
    if case .saved(let counts) = status { return counts }
    return nil
  }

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
          if url == nil && phone.book.weChatDays.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
              Image(systemName: "bubble.left.and.bubble.right")
                .font(.title2).foregroundStyle(Paper.accent).accessibilityHidden(true)
              SwiftUI.Text(words("保存一段微信聊天", "Save a WeChat conversation"))
                .font(Paper.title).foregroundStyle(Paper.ink).accessibilityAddTraits(.isHeader)
              SwiftUI.Text(words("在微信里多选消息，点「合并转发」和「转发到其他应用」，再选 Tacit。",
                                 "Select messages in WeChat, merge and forward them to another app, then choose Tacit."))
                .foregroundStyle(Paper.text).lineSpacing(6)
              PreferenceNote(words("也可以选择已导出的 ZIP。核对后只保存聊天文字。",
                                   "You can also choose an exported ZIP. Review the messages before saving text only."))
            }
          }
        case .loading, .saving:
          PaperLoading(words("正在处理微信记录…", "Processing WeChat history…"))
        case .review(let draft):
          WeChatImportReview(draft: draft, ownerIndex: $ownerIndex, chatName: $chatName) { owner, name in
            Task { await save(draft, owner: owner, name: name) }
          }
        case .saved(let counts):
          if phone.book.weChatDays.isEmpty { WeChatReceipt(counts: counts) }
        case .message(let message):
          SwiftUI.Text(message).foregroundStyle(Paper.warning)
        }
        if !status.busy && !status.reviewing {
          if phone.book.weChatDays.isEmpty {
            Button { picker = true } label: {
              Label(words("选择微信聊天 ZIP", "Choose WeChat ZIP"), systemImage: "square.and.arrow.down")
            }.buttonStyle(PaperActionStyle(primary: true)).disabled(!phone.ready)
          } else {
            SavedWeChatChats(query: $query, receipt: receipt)
          }
        }
      }
      .padding(20)
    }
    .scrollDismissesKeyboard(.interactively)
    .font(Paper.body).page(status.reviewing ? words("导入微信聊天", "Import from WeChat") : words("微信记录", "WeChat history")) {
      if status.reviewing && url == nil {
        Button(words("重选文件", "Change file")) { picker = true }
          .frame(minHeight: 44).padding(.trailing, 12)
      } else if !status.busy && !status.reviewing && !phone.book.weChatDays.isEmpty {
        Button { picker = true } label: {
          Label(words("导入", "Import"), systemImage: "square.and.arrow.down")
            .font(.body).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }.padding(.trailing, 12).disabled(!phone.ready)
          .accessibilityHint(words("选择微信聊天 ZIP", "Choose a WeChat ZIP"))
      }
    }
    .fileImporter(isPresented: $picker, allowedContentTypes: [.zip]) { result in
      switch result {
      case .success(let file):
        Task { await load(file) }
      case .failure(let error):
        guard (error as? CocoaError)?.code != .userCancelled else { return }
        let message = words("无法读取这个文件。", "Couldn’t read this file.")
        if status.reviewing { phone.error = message } else { status = .message(message) }
      }
    }
    .task(id: phone.ready) {
      guard let url, phone.ready, !openedInitialURL else { return }
      await load(url)
      if !Task.isCancelled { openedInitialURL = true }
    }
  }

  fileprivate static func skipped(_ count: Int) -> some View {
    SwiftUI.Text(words("跳过 \(count) 条纯图片或视频消息", "Image or video messages skipped: \(count)"))
      .font(.footnote).foregroundStyle(Paper.muted)
  }

  private func load(_ file: URL) async {
    guard !status.busy, let library = phone.library else { return }
    status = .loading
    ownerIndex = nil
    chatName = ""
    query = ""
    let read = Task.detached(priority: .userInitiated) { WeChatPickedArchive.read(file) }
    let batch = await withTaskCancellationHandler(operation: { await read.value }, onCancel: { read.cancel() })
    guard !Task.isCancelled else { status = .idle; return }
    guard let batch else {
      status = .message(words("不是微信聊天记录。", "This isn’t a WeChat chat archive."))
      return
    }
    await review(batch, in: library)
  }

  private func review(_ batch: WeChatForwardBatch, in library: Library) async {
    do {
      let preparation = try await library.prepareWeChatImport(batch)
      guard !Task.isCancelled else { status = .idle; return }
      switch preparation {
      case .review(let draft): status = .review(draft)
      case .previous(let counts): status = .saved(counts)
      case .onlyMedia: status = .message(words("这份记录里只有图片或视频。", "This history contains only images or videos."))
      }
    } catch StorageError.invalid {
      status = .message(words("有消息为空，或消息、发言人名字过长。请检查文件后重新选择，未存入这批记录。",
                              "A message is empty or a message or sender name is too long. Check the file and try again. Nothing was saved."))
    } catch {
      status = .message(words("无法读取本机微信记录。", "Couldn’t read local WeChat history."))
    }
  }

  private func save(_ draft: WeChatImportDraft, owner: WeChatOwnerChoice?, name: String) async {
    guard case .review = status, let library = phone.library else { return }
    status = .saving
    do {
      let counts = try await library.importWeChat(draft, owner: owner, name: name)
      if counts.saved > 0 { await phone.refresh() }
      status = .saved(counts)
    } catch LocalError.changed {
      ownerIndex = nil
      chatName = ""
      await review(draft.batch, in: library)
      if status.reviewing {
        phone.error = words("发言人或群名已有变化，请重新核对后再存入。",
                            "The sender or chat name changed. Review the updated messages before saving.")
      }
    } catch StorageError.tooLarge {
      status = .review(draft)
      phone.error = words("群名过长，请缩短后再试。", "Shorten the group name and try again.")
    } catch {
      // Keep the selections and preview so a storage failure can be retried.
      status = .review(draft)
      phone.error = words("无法保存微信记录。", "Couldn’t save WeChat history.")
    }
  }
}

struct WeChatReceipt: View {
  let counts: WeChatImportCounts

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if let first = counts.firstAdded {
        NavigationLink {
          WeChatConversationPage(id: first, query: "")
        } label: {
          HStack(spacing: 8) {
            ConfirmationMark()
            SwiftUI.Text(words("新增 \(counts.saved) 条消息", counts.saved == 1 ? "1 new message" : "\(counts.saved) new messages"))
              .font(.headline).foregroundStyle(Paper.ink)
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.footnote).foregroundStyle(Paper.muted).accessibilityHidden(true)
          }.frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(words("从本次新增的第一条开始看", "Read from the first new message"))
      }
      if counts.previous > 0 {
        SwiftUI.Text(words("\(counts.previous) 条消息未重复存入", "Repeat messages skipped: \(counts.previous)"))
          .font(counts.firstAdded == nil ? Paper.body : .footnote)
          .foregroundStyle(counts.firstAdded == nil ? Paper.ink : Paper.muted)
      }
      if counts.skipped > 0 { WeChatImportPage.skipped(counts.skipped) }
    }
  }
}

struct WeChatImportReview: View {
  let draft: WeChatImportDraft
  @Binding var ownerIndex: Int?
  @Binding var chatName: String
  let save: (WeChatOwnerChoice?, String) -> Void

  var body: some View {
    let owner = choice(draft)
    let naming = draft.naming(owner)
    let suggestion = naming.speakers.prefix(3).joined(separator: words("、", ", "))
    let cleanName = RecordRedaction.string(naming.remembered ?? suggestion).text
    let entered = WeChatForward.trimChatName(chatName)
    let name = naming.remembered != nil ? "" : (entered.isEmpty ? suggestion : entered)
    let tooLong = name.utf8.count > WeChatEntry.nameByteLimit
    VStack(alignment: .leading, spacing: 6) {
      SwiftUI.Text(words("\(draft.previews.count) 条消息", draft.previews.count == 1 ? "1 message" : "\(draft.previews.count) messages"))
        .font(Paper.title).foregroundStyle(Paper.ink)
      if let span = draft.span { dateRange(span) }
    }
    VStack(alignment: .leading, spacing: 12) {
      if draft.asksWho {
        let who = words("哪位是你？", "Which person are you?")
        let selected = selectedSender
        Menu {
          ForEach(draft.speakers.indices, id: \.self) { index in
            senderOption(RecordRedaction.string(draft.speakers[index]).text, index: index)
          }
          senderOption(words("都不是", "None of these"), index: -1)
        } label: {
          LabeledContent {
            HStack(spacing: 6) {
              SwiftUI.Text(selected).multilineTextAlignment(.trailing)
              Image(systemName: "chevron.up.chevron.down").font(.footnote.weight(.medium))
                .accessibilityHidden(true)
            }.foregroundStyle(Paper.accent)
          } label: {
            SwiftUI.Text(who).foregroundStyle(Paper.ink)
          }.frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityLabel(who).accessibilityValue(selected)
        .onChange(of: ownerIndex) { _, _ in chatName = "" }
        if owner == nil {
          PreferenceNote(words("Tacit 会记住你的选择，把你发的消息标为「我」。",
                               "Tacit remembers your choice and marks your messages as “Me”."))
        }
      }
      if !draft.asksWho || owner != nil {
        if naming.asksName {
          VStack(alignment: .leading, spacing: 6) {
            SwiftUI.Text(words("群名（留空用发言人名字）", "Group name (defaults to the speakers’ names)"))
              .font(.footnote).foregroundStyle(Paper.muted)
            TextField(words("群名", "Group name"), text: $chatName, prompt: SwiftUI.Text(cleanName).foregroundColor(Paper.muted))
              .textFieldStyle(.plain).submitLabel(.done)
              .padding(.horizontal, 12).frame(minHeight: 44)
              .background(Paper.ink.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
              .accessibilityLabel(words("群名", "Group name"))
            if tooLong {
              SwiftUI.Text(words("群名过长，请换一个短些的名字。", "The group name is too long. Enter a shorter name."))
                .font(.footnote).foregroundStyle(Paper.warning)
            }
          }
        } else {
          SwiftUI.Text(cleanName).font(.headline).foregroundStyle(Paper.ink)
        }
        Button(words("存入 Tacit", "Save to Tacit")) {
          save(owner, name)
        }.buttonStyle(PaperActionStyle(primary: true)).disabled(tooLong)
      }
      if draft.skipped > 0 { WeChatImportPage.skipped(draft.skipped) }
    }
    Divider()
    ForEach(draft.previews.indices, id: \.self) { index in
      let message = draft.previews[index]
      VStack(alignment: .leading, spacing: 6) {
        if index == 0 || draft.previews[index - 1].start.day != message.start.day {
          WeChatDateLabel(date: message.start)
        }
        WeChatByline(start: message.start, name: message.sender, mine: draft.isMine(message, owner: owner))
        SwiftUI.Text(message.body).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
      }.frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func dateRange(_ span: ClosedRange<Date>) -> some View {
    let start = span.lowerBound, end = span.upperBound
    let first = start.calendarLabel + " " + start.clock
    let last = (start.day == end.day ? "" : end.calendarLabel + " ") + end.clock
    return ViewThatFits(in: .horizontal) {
      SwiftUI.Text(start == end ? first : first + words(" 至 ", " to ") + last).fixedSize()
      VStack(alignment: .leading, spacing: 4) {
        SwiftUI.Text(first)
        if start != end { SwiftUI.Text(words("至 ", "to ") + last) }
      }
    }.font(.footnote).monospacedDigit().foregroundStyle(Paper.muted)
  }

  private func choice(_ draft: WeChatImportDraft) -> WeChatOwnerChoice? {
    guard let ownerIndex else { return nil }
    if ownerIndex == -1 { return .nobody }
    guard draft.speakers.indices.contains(ownerIndex) else { return nil }
    return .sender(draft.speakers[ownerIndex])
  }

  private var selectedSender: String {
    switch choice(draft) {
    case .sender(let sender): RecordRedaction.string(sender).text
    case .nobody: words("都不是", "None of these")
    case nil: words("请选择", "Select")
    }
  }

  private func senderOption(_ label: String, index: Int) -> some View {
    Button { ownerIndex = index } label: {
      if ownerIndex == index { Label(label, systemImage: "checkmark") }
      else { SwiftUI.Text(label) }
    }.accessibilityAddTraits(ownerIndex == index ? .isSelected : [])
  }
}
