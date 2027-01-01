import SwiftUI

extension MediaFailure {
  var message: String {
    switch self {
    case .unreadable: words("无法读取这个文件", "Couldn’t read this file")
    case .unsupported: words("不支持这个文件格式", "Unsupported file format")
    case .tooLarge: words("单个文件不能超过 8 GiB", "Each file must be 8 GiB or smaller")
    case .storage: words("保存失败，请检查可用空间", "Couldn’t save. Check free space.")
    case .resultStorage: words("文件已保存，识别结果未能写入。请腾出空间后重试。", "File saved. Free up space and retry to save recognized text.")
    case .missingModel: words("本机语音模型还没就绪。首次处理录音会下载模型，完成后可重试。", "Tacit downloads speech models for the first recording. Retry when they’re ready.")
    case .recognition: words("未能完成识别", "Couldn’t finish recognition")
    case .unavailable: words("记录已变更或不可用，请重新选择。", "The record changed or is unavailable. Select it again.")
    case .selfLink: words("不能将资料关联到自身。", "An item can’t link to itself.")
    }
  }
}

extension MediaItem {
  var status: String {
    switch state {
    case .saving: words("正在保存…", "Saving…")
    case .processing: words("已保存，正在识别…", "Saved. Recognizing…")
    case .ready: words("已保存", "Saved")
    case .failed: words("已保存，识别未完成", "Saved. Recognition incomplete.")
    case .rejected: words("未保存", "Not saved")
    }
  }
}

struct MediaImportPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dismiss) private var dismiss
  let received: [URL]
  let target: MediaTarget?
  @State private var receivedCount = 0
  @State private var photos = false
  @State private var files = false
  @State private var choosingSaved = false
  @State private var selection: [MediaSelection] = []
  @State private var title = ""
  @State private var note = ""
  @State private var occurredAt = Date()
  @State private var isPrivate = false
  @State private var phase = Phase.choosing
  @State private var results: [Result<MediaSave, MediaFailure>] = []
  @State private var pickerError = false

  private enum Phase { case choosing, saving, finished }

  init(received: [URL] = [], target: MediaTarget? = nil) {
    self.received = received
    self.target = target
    _isPrivate = State(initialValue: target?.isPrivate ?? false)
  }

  var body: some View {
    Form {
      if phase == .choosing {
        Section {
          if let target, !target.items(in: phone.book, linked: false).isEmpty {
            Button { choosingSaved = true } label: {
              PreferenceLabel(words("选择已导入的资料", "Choose from imports"), "paperclip")
            }
          }
          Button { photos = true } label: {
            PreferenceLabel(words("从相册选择", "Choose photos and videos"), "photo.on.rectangle")
          }
          Button { files = true } label: {
            PreferenceLabel(words("从文件选择", "Choose files"), "folder")
          }
          if pickerError {
            SwiftUI.Text(words("无法打开文件，请重新选择。", "Couldn’t open the files. Select them again."))
              .font(.footnote).foregroundStyle(Paper.warning)
          }
        } footer: {
          PreferenceNote(storageNotice)
        }
        if selection.contains(where: { $0.savedID == nil }) { options }
      }
      if !selection.isEmpty {
        Section {
          ForEach(Array(selection.enumerated()), id: \.element.id) { index, choice in
            row(choice, at: index)
          }
        } header: {
          switch phase {
          case .choosing: SwiftUI.Text(words("已选 \(selection.count) 项", "\(selection.count) selected"))
          case .saving: SwiftUI.Text(words("正在保存 \(results.count + 1)/\(selection.count)", "Saving \(results.count + 1) of \(selection.count)"))
          case .finished: SwiftUI.Text(target == nil ? words("导入结果", "Import results") : words("关联结果", "Link results"))
          }
        }
      }
      if phase == .finished {
        Button(words("完成", "Done")) { dismiss() }.foregroundStyle(Paper.accent)
      }
    }
    .foregroundStyle(Paper.ink)
    .page(target == nil ? words("导入照片、音频或视频", "Import media") : words("关联资料", "Link media")) {
      if phase == .choosing, !selection.isEmpty {
        Button(target == nil ? words("保存", "Save") : words("关联", "Link")) { save() }
          .font(.body.weight(.semibold)).frame(minWidth: 48, minHeight: 48).padding(.trailing, 8).disabled(!phone.ready)
      }
    }
    .disabled(phase == .saving)
    .interactiveDismissDisabled(phase == .saving)
    .navigationDestination(isPresented: $choosingSaved) {
      if let target { savedItems(target) }
    }
    .sheet(isPresented: $photos) {
      MediaPhotosPicker { providers in
        photos = false
        pickerError = false
        selection += providers.map { MediaSelection(source: .photo($0)) }
      }.ignoresSafeArea()
    }
    .fileImporter(isPresented: $files, allowedContentTypes: MediaKind.pickerTypes, allowsMultipleSelection: true) { result in
      switch result {
      case .success(let urls): append(urls)
      case .failure(let error): pickerError = (error as? CocoaError)?.code != .userCancelled
      }
    }
    .onChange(of: received, initial: true) { receiveFiles() }
    .onChange(of: phase) { receiveFiles() }
  }

  private var storageNotice: String {
    let notice = words("照片、音频和视频只在这台 iPhone 上加密保存，不同步、不备份，也不会自动过期。",
                       "Photos, audio and videos stay encrypted on this iPhone. They aren’t synced, backed up or automatically removed.")
    guard let target else { return notice }
    let scope = target.isPrivate ?
      words("仅关联私密资料。新导入的资料也会标为私密。", "Only private items can be linked. New imports will also be private.") :
      words("仅关联普通资料。", "Only non-private items can be linked here.")
    return scope + "\n" + notice
  }

  private var options: some View {
    let heading = words("标题（选填）", "Title (optional)")
    let caption = words("说明（选填）", "Description (optional)")
    return Section {
      PreferenceInput(heading, text: $title).accessibilityLabel(heading)
      TextField(caption, text: $note, prompt: SwiftUI.Text(caption).foregroundColor(Paper.muted), axis: .vertical)
        .lineLimit(2...6).accessibilityLabel(caption)
      DatePicker(words("时间", "Time"), selection: $occurredAt, in: ...Date())
      if target == nil { Toggle(isOn: $isPrivate) { PreferenceLabel(words("私密", "Private"), "lock") } }
    } footer: {
      if target != nil { PreferenceNote(words("标题、说明和时间只用于新导入的资料。", "Title, description and time apply only to new imports.")) }
    }
  }

  private func savedItems(_ target: MediaTarget) -> some View {
    List(target.items(in: phone.book, linked: false)) { item in
      let selected = selection.contains { $0.savedID == item.id }
      Button {
        if selected { selection.removeAll { $0.savedID == item.id } }
        else { selection.append(MediaSelection(source: .saved(item))) }
      } label: {
        HStack {
          VStack(alignment: .leading, spacing: 4) {
            PreferenceLabel(item.title, item.original.kind.symbol)
            if !item.batch.title.isEmpty { PreferenceNote(item.original.name) }
            PreferenceNote(item.start.sentenceClock(includingDate: true))
          }
          Spacer(minLength: 4)
          Image(systemName: selected ? "checkmark.circle.fill" : "circle").foregroundStyle(Paper.accent)
        }
        .frame(minHeight: 44).contentShape(Rectangle())
      }
      .accessibilityAddTraits(selected ? .isSelected : [])
    }
    .page(words("已导入的资料", "Imported media")) {
      Button(words("完成", "Done")) { choosingSaved = false }
        .font(.body.weight(.semibold)).frame(minWidth: 48, minHeight: 48).padding(.trailing, 8)
    }
  }

  // Files can send another URL to the open sheet, including while the
  // preceding batch is being saved. Never save it under an earlier consent.
  private func receiveFiles() {
    guard phase != .saving, received.count > receivedCount else { return }
    if phase == .finished {
      selection.removeAll()
      results.removeAll()
      title = ""
      note = ""
      occurredAt = Date()
      isPrivate = target?.isPrivate ?? false
      phase = .choosing
    }
    append(Array(received.dropFirst(receivedCount)))
    receivedCount = received.count
  }

  private func append(_ urls: [URL]) {
    pickerError = false
    selection += urls.map { MediaSelection(source: .file($0)) }
  }

  @ViewBuilder private func row(_ choice: MediaSelection, at index: Int) -> some View {
    let name = choice.displayName(index)
    let icon = choice.kind?.symbol ?? "doc"
    if results.indices.contains(index) {
      switch results[index] {
      case .success(.added(let id)): receipt(id, name: name)
      case .success(.linked(let id)): receipt(id, name: name, message: words("已关联", "Linked"))
      case .success(.duplicate(let id)):
        receipt(id, name: name, message: target == nil ? words("已导入过，查看原记录", "Already imported. View original.") :
                  words("已关联过，查看原记录", "Already linked. View original."))
      case .success(.removed):
        itemLabel(name, icon: icon, status: words("以前已删除，未再次导入", "Previously deleted. Skipped."))
      case .failure(let error):
        let prefix = target == nil ? words("未保存。", "Not saved. ") : words("未关联。", "Not linked. ")
        itemLabel(name, icon: icon, status: prefix + error.message, warning: true)
      }
    } else if phase == .saving {
      itemLabel(name, icon: icon, status: index == results.count ? words("正在保存…", "Saving…") : words("等待保存", "Waiting"))
    } else {
      HStack(spacing: 8) {
        PreferenceLabel(name, icon)
        Spacer(minLength: 0)
        Button { selection.removeAll { $0.id == choice.id } } label: {
          Image(systemName: "xmark.circle.fill").foregroundStyle(Paper.muted).frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(words("移除 \(name)", "Remove \(name)"))
      }
    }
  }

  @ViewBuilder private func receipt(_ id: UUID, name: String, message: String? = nil) -> some View {
    if let item = phone.book.media.first(where: { $0.id == id }) {
      NavigationLink { MediaDetailPage(id: id) } label: {
        itemLabel(name, icon: item.original.kind.symbol, status: message ?? item.status,
                  warning: message == nil && item.state.canRetry)
      }
    } else { PreferenceNote(words("这条记录已不可用", "This record is unavailable.")) }
  }

  private func itemLabel(_ name: String, icon: String, status: String, warning: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      PreferenceLabel(name, icon)
      SwiftUI.Text(status).font(.footnote).foregroundStyle(warning ? Paper.warning : Paper.muted)
    }
  }

  private func save() {
    guard let library = phone.library, phase == .choosing, !selection.isEmpty else { return }
    phase = .saving
    let batch = MediaBatch(title: title, body: note, isPrivate: isPrivate, start: occurredAt)
    Task {
      for (index, item) in selection.enumerated() {
        let result = await item.save(in: library, batch: batch, position: index, to: target)
        switch result {
        case .success(.added):
          await phone.refresh()
          phone.scheduleMedia()
        case .success(.linked): await phone.refresh()
        default: break
        }
        results.append(result)
      }
      phase = .finished
    }
  }
}
