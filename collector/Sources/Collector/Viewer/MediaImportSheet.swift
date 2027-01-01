import SwiftUI
import CollectorCore

struct MediaImportPresentation: ViewModifier {
  @Bindable var store: ViewerStore

  func body(content: Content) -> some View {
    content
      .modifier(MediaDrop(enabled: store.canBeginMediaImport) { store.beginMediaImport($0) })
      .sheet(item: $store.mediaImport) { batch in
        MediaImportSheet(batch: batch)
          .task {
            while !Task.isCancelled, store.mediaImport === batch {
              if !batch.client.isCurrent { store.mediaImport = nil; return }
              do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
          }
      }
      .onChange(of: store.mediaBinding) { _, binding in
        if store.mediaImport?.binding != binding { store.mediaImport = nil }
      }
  }
}

private struct MediaDrop: ViewModifier {
  let enabled: Bool
  let add: ([URL]) -> Void
  @State private var targeted = false
  @Environment(\.viewerAccent) private var accent

  func body(content: Content) -> some View {
    content
      .dropDestination(for: URL.self) { urls, _ in
        let files = urls.filter(\.isFileURL)
        guard enabled, !files.isEmpty else { return false }
        add(files)
        return true
      } isTargeted: { targeted = $0 }
      .overlay {
        if targeted && enabled {
          RoundedRectangle(cornerRadius: Radius.group).strokeBorder(accent, lineWidth: 2)
            .padding(8).allowsHitTesting(false).accessibilityHidden(true)
        }
      }
  }
}

struct MediaImportSheet: View {
  @Bindable var batch: MediaImportBatch
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var choosingAttachment = false

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 12) {
        Text(MediaWords.action).font(.system(size: TextSize.title, weight: .semibold))
        if batch.entries.count > 1 {
          Text(MediaWords.count(batch.entries.count)).monospacedDigit().foregroundStyle(Palette.muted)
        }
        Spacer()
        if batch.phase == .editing {
          Button(MediaWords.add) { MediaImportBatch.selectFiles(batch.add) }.buttonStyle(.neutral)
        }
      }
      if batch.entries.isEmpty {
        Text(L10n.text(zh: "将图片、音频或视频拖到这里。", en: "Drop images, audio or videos here."))
          .frame(maxWidth: .infinity, minHeight: 72).foregroundStyle(Palette.muted)
      } else {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 12) {
            ForEach(batch.entries) { entry in fileRow(entry) }
          }
          .padding(.vertical, 4)
        }
        .frame(height: CGFloat(min(4, batch.entries.count) * 56 - 4))
      }
      if batch.phase == .editing {
        notes
        HStack(spacing: 12) {
          let time = L10n.text(zh: "时间", en: "Time")
          NoteDayButton(label: time, date: $batch.times.start.selection, range: .distantPast...Date())
          NoteClockField(label: time, time: $batch.times.start)
          Spacer()
          Toggle(L10n.privateRecordStatus, isOn: Binding(
            get: { batch.requiresPrivate || batch.options.isPrivate },
            set: { batch.options.isPrivate = $0 }
          )).disabled(batch.requiresPrivate).help(L10n.privateRecordHelp)
        }
        .monospacedDigit()
        .environment(\.locale, AppLanguage.current.locale())
        .environment(\.calendar, TimelineCalendar.protocolCalendar(from: ViewerCalendar.formatting))
        attachment
      }
      footer
    }
    .font(.system(size: TextSize.body))
    .foregroundStyle(Palette.ink)
    .padding(24).frame(width: 520)
    .interactiveDismissDisabled(batch.phase == .saving)
    .modifier(MediaDrop(enabled: batch.phase == .editing, add: batch.add))
    .task(id: batch.entries.map(\.id)) { await batch.prepare() }
    .onDisappear { batch.cancel() }
  }

  private var notes: some View {
    VStack(alignment: .leading, spacing: 0) {
      TextField(L10n.text(zh: "标题（可选）", en: "Title (optional)"), text: $batch.options.title)
        .fontWeight(.semibold).padding(12)
      Rectangle().fill(Palette.hairline).frame(height: 1).padding(.horizontal, 12)
      TextField(L10n.text(zh: "说明（可选）", en: "Description (optional)"), text: $batch.options.body, axis: .vertical)
        .lineLimit(2...4).padding(12)
    }
    .textFieldStyle(.plain).card(Radius.control)
  }

  private var attachment: some View {
    HStack(spacing: 8) {
      Button { choosingAttachment = true } label: {
        HStack(spacing: 8) {
          PhIcon("link", size: 14)
          if let record = batch.attachment {
            Text(RecordText.title(record)).lineLimit(1)
            Text(Fmt.dateTime(record.start)).monospacedDigit().fixedSize()
          } else { Text(MediaWords.attach) }
        }
        .frame(minHeight: 24)
      }
      .buttonStyle(.quiet)
      .popover(isPresented: $choosingAttachment) {
        MediaAttachmentPicker(client: batch.client) { record in
          batch.attachment = record
          choosingAttachment = false
        }
      }
      if batch.attachment != nil {
        Button { batch.attachment = nil } label: { PhIcon("x", size: 12).frame(width: 24, height: 24) }
          .buttonStyle(.quiet).accessibilityLabel(L10n.text(zh: "取消关联", en: "Remove link"))
      }
    }
  }

  private func fileRow(_ entry: MediaImportBatch.Entry) -> some View {
    HStack(spacing: 12) {
      MediaImportPreview(file: entry.state.file)
      VStack(alignment: .leading, spacing: 4) {
        Text(entry.url.lastPathComponent).lineLimit(1).truncationMode(.middle).help(entry.url.lastPathComponent)
        Group {
          switch entry.state {
          case .checking: DelayedProgress()
          case .invalid(let reason), .failed(_, let reason): Text(reason).foregroundStyle(Palette.attention)
          case .ready(let file):
            if batch.phase == .finished { Text(L10n.text(zh: "未导入", en: "Not imported")) }
            else { Text(MediaWords.kind(file.kind) + L10n.comma + ViewerFormat.bytes(file.size)) }
          case .saving(let file, let sent):
            ProgressView(value: Double(sent), total: Double(file.size))
              .accessibilityLabel(MediaWords.state(.saving))
          case .saved(_, let receipt):
            if receipt.duplicate { Text(L10n.text(zh: "已在 Tacit 中", en: "Already in Tacit")) }
            else { Text(MediaWords.state(receipt.state)).foregroundStyle(receipt.state.canRetry ? Palette.attention : Palette.muted) }
          }
        }
        .font(.system(size: TextSize.meta)).monospacedDigit().foregroundStyle(Palette.muted)
      }
      Spacer(minLength: 0)
      if batch.phase == .editing {
        Button { batch.remove(entry.id) } label: { PhIcon("x", size: 12).frame(width: 24, height: 24) }
          .buttonStyle(.quiet).accessibilityLabel(L10n.remove + " " + entry.url.lastPathComponent)
      } else if batch.phase == .finished, case .saved(_, let receipt) = entry.state {
        Button(MediaWords.original) {
          guard batch.client.isCurrent else { dismiss(); return }
          dismiss()
          store.openLinkedRecord(receipt.id, using: batch.client)
        }.buttonStyle(.accentLink)
      }
    }
    .frame(minHeight: 44)
  }

  private var problem: String? {
    if batch.options.title.utf16.count > 200 { return L10n.text(zh: "标题不能超过 200 字。", en: "Limit the title to 200 characters.") }
    if batch.options.body.utf16.count > 200_000 { return L10n.text(zh: "说明不能超过 20 万字。", en: "Limit the description to 200,000 characters.") }
    return batch.times.incomplete ? nil : batch.times.problem
  }

  private var footer: some View {
    HStack(spacing: 12) {
      if batch.phase == .editing, let problem { Text(problem).foregroundStyle(Palette.attention) }
      Spacer()
      switch batch.phase {
      case .editing:
        Button(L10n.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(MediaWords.action, action: submit).buttonStyle(.accent).keyboardShortcut(.defaultAction)
          .disabled(!batch.canSubmit).disabledWhileComposing()
      case .saving:
        Button(L10n.text(zh: "停止导入", en: "Stop import")) { batch.cancel() }.buttonStyle(.neutral)
      case .finished:
        if batch.canSubmit {
          Button(L10n.text(zh: "重试未完成的文件", en: "Retry unfinished files"), action: submit).buttonStyle(.neutral)
        }
        Button(L10n.text(zh: "完成", en: "Done")) { dismiss() }.buttonStyle(.accent).keyboardShortcut(.defaultAction)
      }
    }
  }

  private func submit() {
    batch.submit { [weak store] in store?.didAddNote() }
  }
}
