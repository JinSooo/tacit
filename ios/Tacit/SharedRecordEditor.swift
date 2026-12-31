import Combine
import SwiftUI
import UIKit

struct SharedRecordStatus: View {
  let vault: Vault?
  let grant: SharedRecordGrant?
  let show: (SharedRecordWrite) -> Void
  @State private var message: SharedRecords.Outcome?
  @State private var change = 0

  var body: some View {
    let _ = change
    Group {
      if let vault, let grant, let queue = try? SharedRecords.queue(vault: vault, grant: grant) {
        if queue.pending > 0 {
          SwiftUI.Text(words("待同步 \(queue.pending) 项更改", "\(queue.pending) changes waiting to sync"))
            .font(.footnote).foregroundStyle(Paper.muted)
        }
        if let draft = queue.conflicts.first {
          Button(words("核对待处理的修改", "Review a pending edit")) { show(draft) }
            .foregroundStyle(Paper.accent).frame(minHeight: 48)
        }
      }
      if let message {
        SwiftUI.Text(message.message).font(.footnote).foregroundStyle(Paper.muted)
      }
    }
    .onChange(of: grant) { message = nil }
    .onReceive(NotificationCenter.default.publisher(for: SharedRecords.didChange).receive(on: RunLoop.main)) { notice in
      guard let source = notice.object as? Vault, source === vault else { return }
      change &+= 1
      message = (notice.userInfo?["outcome"] as? String).flatMap(SharedRecords.Outcome.init(rawValue:))
    }
  }
}

struct SharedRecordEditor: View {
  let review: SharedRecordReview
  @Environment(Phone.self) private var phone
  @Environment(\.dismiss) private var dismiss
  @State private var preview: SharedRecordPreview?
  @State private var value = ""
  @State private var selection = NSRange()
  @State private var mark: MarkState?
  @State private var loading = true
  @State private var issue: String?
  @State private var confirmDiscard = false
  @State private var retries = 0
  @State private var changed = 0

  private struct MarkState {
    let range: NSRange
    let marked: Bool
  }

  var body: some View {
    let _ = changed
    let vault = phone.library?.vault
    let permitted = vault.map { (try? review.grant.check($0)) != nil } == true
    let visible = permitted && vault.map { source in
      guard let preview else { return false }
      return (try? preview.changedInCache(source)) == false
    } == true
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if permitted, visible, let preview {
            switch review.action {
            case .delete: deletion(preview)
            case .edit: edit(preview)
            case .mark: highlight(preview)
            }
          } else if !permitted {
            SwiftUI.Text(words("管理授权已失效。", "Management access expired.")).foregroundStyle(Paper.muted)
          } else if loading {
            ProgressView().accessibilityLabel(words("正在核对记录", "Checking records"))
          } else {
            SwiftUI.Text(issue ?? words("记录已更新，请重新查看。", "The record changed. Open it again to review."))
              .foregroundStyle(Paper.muted)
            if review.conflict != nil || preview == nil {
              Button(words("重试", "Retry")) { retries &+= 1 }.frame(minHeight: 48)
            }
          }
          if permitted, let draft = review.conflict {
            if !visible, !loading, let text = draft.text {
              labeledText(words("你的修改", "Your edit"), text)
            }
            Button(words("丢弃草稿…", "Discard draft…"), role: .destructive) { confirmDiscard = true }
              .foregroundStyle(Paper.warning).frame(minHeight: 48)
          }
          if visible, let issue { SwiftUI.Text(issue).foregroundStyle(Paper.warning) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
      }
      .background(Paper.canvas)
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(permitted ? words("取消", "Cancel") : words("关闭", "Close")) { dismiss() }
        }
      }
      .alert(words("丢弃这项修改？", "Discard this edit?"), isPresented: $confirmDiscard) {
        Button(words("取消", "Cancel"), role: .cancel) {}
        Button(words("丢弃", "Discard"), role: .destructive) {
          guard let vault, let draft = review.conflict else { return }
          do { try SharedRecords.discard(draft, vault: vault); dismiss() }
          catch { issue = message(error) }
        }
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: SharedRecords.didChange).receive(on: RunLoop.main)) { notice in
      if let source = notice.object as? Vault, source === vault { changed &+= 1 }
    }
    .onReceive(NotificationCenter.default.publisher(for: ComputerTimeline.didChange).receive(on: RunLoop.main)) { notice in
      if let source = notice.object as? Vault, source === vault { changed &+= 1 }
    }
    .onChange(of: permitted) {
      if !permitted { preview = nil; value = ""; mark = nil; dismiss() }
    }
    .task(id: retries) { await load() }
    .task(id: selection) {
      mark = nil
      guard review.action == .mark, let preview, let vault, let fields = preview.markFields(selection),
            let send = phone.connection.viewerRequest(phone) else { return }
      let range = selection
      do {
        try await Task.sleep(for: .milliseconds(280))
        try review.grant.check(vault, access: preview.access)
        let result = try await send("quote-marks.selection", JSONEncoder().encode(fields))
        try review.grant.check(vault, access: preview.access)
        guard !Task.isCancelled, range == selection else { return }
        if let selected = try JSONDecoder().decode(DeviceBody.self, from: result)["marked"]?.boolValue {
          mark = MarkState(range: range, marked: selected)
        }
      } catch { /* An offline selection can still be explicitly marked or unmarked. */ }
    }
  }

  private var title: String {
    if review.conflict != nil { return words("核对修改", "Review edit") }
    switch (review.action, review.target?.isSegment == true) {
    case (.edit, true): return words("改写这段", "Rewrite this activity")
    case (.edit, false): return words("纠错", "Correct record")
    case (.delete, true): return words("删除这段", "Delete this activity")
    case (.delete, false): return words("删除原始记录", "Delete record")
    case (.mark, _): return words("标为重点", "Highlight")
    }
  }

  private func deletion(_ preview: SharedRecordPreview) -> some View {
    let count = preview.originals.count
    let audio = preview.originals.filter { ["mac.audio", "windows.audio", "android.audio", "ios.audio", "watch.audio"].contains($0.source) }.count
    return Group {
      SwiftUI.Text(words(
        "同步后，电脑和已连接的设备会永久删除下列 \(count) 条原始记录及其修正。",
        "Syncing permanently deletes the \(count) source records below and their corrections from the computer and connected devices."
      ))
      if audio > 0 {
        SwiftUI.Text(words(
          "其中 \(audio) 条来自录音，仍存在的关联录音也会删除。",
          "\(audio) records are transcripts. Their linked audio will also be deleted wherever it is still stored."
        ))
      }
      ForEach(preview.originals) { record in
        VStack(alignment: .leading, spacing: 4) {
          SwiftUI.Text(record.start.calendarLabel + "  " + record.start.clock)
            .font(.footnote).foregroundStyle(Paper.muted)
          if !record.title.isEmpty { SwiftUI.Text(record.title).font(.headline) }
          if !record.readable.isEmpty { SwiftUI.Text(record.readable).lineLimit(3) }
          else if record.title.isEmpty { SwiftUI.Text(record.app ?? record.source) }
        }
      }
      Button(words("永久删除", "Delete permanently"), role: .destructive) { submit(preview) }
        .foregroundStyle(Paper.warning).fontWeight(.semibold).frame(minHeight: 48)
    }
  }

  private func edit(_ preview: SharedRecordPreview) -> some View {
    Group {
      if review.conflict != nil { labeledText(words("当前版本", "Latest version"), preview.target.text) }
      else if preview.target.isSegment {
        SwiftUI.Text(words("描述最多 160 字，写成一行。", "Keep the description to one line of at most 160 characters."))
          .font(.footnote).foregroundStyle(Paper.muted)
      }
      TextEditor(text: $value)
        .frame(minHeight: 140, maxHeight: 260)
        .padding(6)
        .background(.background, in: RoundedRectangle(cornerRadius: 8))
        .accessibilityLabel(words("你的修改", "Your edit"))
      Button(review.conflict == nil ? words("保存", "Save") : words("确认提交修改", "Confirm edit")) { submit(preview) }
        .disabled(preview.validatedText(value) == nil)
        .frame(minHeight: 48).tint(Paper.accent)
    }
  }

  private func highlight(_ preview: SharedRecordPreview) -> some View {
    Group {
      SwiftUI.Text(words("长按并选择要标记的原话。", "Touch and hold to select a quote."))
        .font(.footnote).foregroundStyle(Paper.muted)
      SharedRecordSelection(text: preview.target.text, selection: $selection)
        .frame(height: 220)
        .background(.background, in: RoundedRectangle(cornerRadius: 8))
      let selected = mark.flatMap { $0.range == selection ? $0.marked : nil }
      let valid = preview.markFields(selection) != nil
      HStack(spacing: 18) {
        if selected != true {
          Button(words("标为重点", "Highlight")) { submit(preview, marked: true) }.disabled(!valid)
        }
        if selected != false, valid {
          Button(words("取消重点", "Remove highlight")) { submit(preview, marked: false) }
        }
      }
      .frame(minHeight: 48).tint(Paper.accent)
    }
  }

  private func labeledText(_ label: String, _ contents: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      SwiftUI.Text(label).font(.headline).accessibilityAddTraits(.isHeader)
      SwiftUI.Text(contents).textSelection(.enabled)
    }
  }

  private func load() async {
    guard let library = phone.library else { return }
    let vault = library.vault
    loading = true
    issue = nil
    defer { if !Task.isCancelled { loading = false } }
    do {
      try review.grant.check(vault)
      let result: SharedRecordPreview
      let send = phone.connection.viewerRequest(phone)
      if let conflict = review.conflict {
        guard let send else { throw LocalError.unavailable }
        if conflict.action == .correctSegment {
          let before = phone.connection.lastSync
          await phone.connection.sync(phone, retry: true)
          try review.grant.check(vault)
          guard phone.connection.lastSync != before, let access = try ComputerTimeline.access(vault),
                let date = conflict.body["date"]?.stringValue, let id = conflict.body["id"]?.stringValue,
                let entry = try SharedRecordPreview.segment(vault: vault, date: date, id: id),
                Set(entry.segment.recordIds ?? []) == conflict.roots else { throw LocalError.unavailable }
          result = try await SharedRecordPreview.load(.segment(entry), grant: review.grant, access: access, vault: vault,
                                                       send: send, requireFresh: true)
        } else {
          guard let access = try ComputerTimeline.access(vault) else { throw LocalError.unavailable }
          let cached = try ComputerTimeline.cachedOriginals(vault: vault, ids: conflict.roots)
          let reply = try await ComputerTimeline.readOriginals(conflict.roots, localDevice: review.grant.device, send: send)
          try review.grant.check(vault, access: access)
          guard let record = reply.originals.first, reply.cacheable.contains(record.id),
                SharedRecordTarget.original(record).manageable else { throw LocalError.unavailable }
          result = SharedRecordPreview(target: .original(record), originals: [record], grant: review.grant, access: access,
                                       cachedVersions: Dictionary(uniqueKeysWithValues: cached.map { ($0.id, $0.version) }))
        }
      } else if let target = review.target {
        result = try await SharedRecordPreview.load(target, grant: review.grant, access: review.access, vault: vault,
                                                     send: send, library: library)
      } else { throw LocalError.unavailable }
      try Task.checkCancellation()
      try review.grant.check(vault, access: result.access)
      preview = result
      value = review.conflict?.text ?? result.target.text
    } catch is CancellationError {
      return
    } catch {
      issue = message(error)
    }
  }

  private func submit(_ preview: SharedRecordPreview, marked: Bool = true) {
    guard let vault = phone.library?.vault else { return }
    do {
      let write = try preview.write(review.action, input: value, selection: selection, marked: marked)
      try SharedRecords.enqueue(write, replacing: review.conflict?.id, vault: vault) {
        guard try !preview.changedInCache(vault) else { throw LocalError.changed }
      }
      dismiss()
      Task { await phone.connection.sync(phone, retry: true) }
    } catch { issue = message(error) }
  }

  private func message(_ error: Error) -> String {
    switch error {
    case LocalError.changed:
      words("记录已更新，请重新查看。", "The record changed. Open it again to review.")
    case LocalError.unavailable:
      words("暂时无法核对完整记录和版本。", "The complete records and versions could not be verified.")
    default: Connection.explanation(error)
    }
  }
}

private struct SharedRecordSelection: UIViewRepresentable {
  let text: String
  @Binding var selection: NSRange

  func makeUIView(context: Context) -> UITextView {
    let view = UITextView()
    view.delegate = context.coordinator
    view.isEditable = false
    view.isSelectable = true
    view.backgroundColor = .clear
    view.font = .preferredFont(forTextStyle: .callout)
    view.adjustsFontForContentSizeCategory = true
    view.text = text
    view.selectedRange = NSRange()
    return view
  }

  func updateUIView(_ view: UITextView, context: Context) {
    context.coordinator.selection = $selection
    if view.text != text { view.text = text }
  }

  func makeCoordinator() -> Coordinator { Coordinator(selection: $selection) }

  final class Coordinator: NSObject, UITextViewDelegate {
    var selection: Binding<NSRange>

    init(selection: Binding<NSRange>) { self.selection = selection }

    func textViewDidChangeSelection(_ textView: UITextView) {
      if selection.wrappedValue != textView.selectedRange { selection.wrappedValue = textView.selectedRange }
    }
  }
}
