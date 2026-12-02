import AppKit
import SwiftUI
import CollectorCore

struct RecordQuote: Decodable {
  let recordId: String
  let versionId: String
  let text: String
  let source: String
  let tStart: String
  let versionSource: String
  let versionTime: String

  var clipboardText: String {
    let provenance = [
      "\(L10n.text(zh: "来源", en: "Source")): \(source)",
      "\(L10n.text(zh: "记录时间", en: "Recorded at")): \(tStart)",
      "Record ID: \(recordId)",
      "Version ID: \(versionId)"
    ]
    let version = versionId == recordId ? [] : [
      "\(L10n.text(zh: "版本来源", en: "Version source")): \(versionSource)",
      "\(L10n.text(zh: "版本时间", en: "Version time")): \(versionTime)"
    ]
    return text + "\n\n" + (provenance + version).joined(separator: "\n")
  }

  @MainActor static func copy(
    record: HistoryRecord, version: HistoryRecord, range: NSRange, project: String?, api: HubAPI,
    binding: HubBinding.Route, pasteboard: NSPasteboard = .general, active: () -> Bool
  ) async throws {
    let body = (version.body ?? "") as NSString
    guard range.location >= 0, range.length > 0, range.length <= 4096,
          range.location <= body.length - range.length, active() else { throw CancellationError() }
    let selection = body.substring(with: range)
    let quote = try await api.recordQuote(record.id, version: version.id, range: range, project: project, binding: binding)
    try Task.checkCancellation()
    guard active(), api.currentBinding == binding else { throw CancellationError() }
    guard quote.versionId == version.id, quote.text.utf8.elementsEqual(selection.utf8),
          record.source == "manual.correction" || quote.recordId == record.id else {
      throw HubError(status: 0, kind: .badResponse)
    }
    pasteboard.clearContents()
    guard pasteboard.setString(quote.clipboardText, forType: .string) else {
      throw HubError(status: 0, kind: .badResponse)
    }
  }
}

struct RecordAgentReadPage: Decodable {
  struct Read: Decodable {
    enum Kind: String, Decodable { case search, get }
    let at: String
    let tool: String
    let kind: Kind

    var label: String {
      switch kind {
      case .search: L10n.text(zh: "出现在搜索结果", en: "Appeared in search results")
      case .get: L10n.text(zh: "请求了原文", en: "Requested the original text")
      }
    }
  }
  let reads: [Read]
  let nextCursor: String?
}

struct RecordLiveActions: View {
  let detail: RecordDetail
  let preferredVersion: String
  let project: String?
  let binding: HubBinding.Route
  @Environment(ViewerStore.self) private var store
  @State private var quoteOpen = false
  @State private var pickedVersion: String?
  @State private var selection = NSRange()
  @State private var copied = false
  @State private var quoteError = false
  @State private var quoteTask: Task<Void, Never>?
  @State private var readsOpen = false
  @State private var page: RecordAgentReadPage?
  @State private var readsError = false
  @State private var readsTask: Task<Void, Never>?

  private var versions: [HistoryRecord] {
    ([detail.record] + detail.corrections).filter { $0.sensitivity != "private" && !($0.body ?? "").isEmpty }
  }

  private var version: HistoryRecord? {
    versions.first { $0.id == (pickedVersion ?? preferredVersion) } ?? versions.last
  }

  var body: some View {
    if detail.record.sensitivity != "private" && detail.current.sensitivity != "private" {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 16) {
          if version != nil {
            Button(quoteOpen ? L10n.text(zh: "关闭原话选择", en: "Close quote selection")
                    : L10n.text(zh: "选一句原话", en: "Select a quote")) {
              if quoteOpen { closeQuote() } else { quoteOpen = true }
            }
            .buttonStyle(.accentLink)
          }
          Button(readsOpen ? L10n.text(zh: "收起 AI 读取历史", en: "Hide AI read history")
                  : L10n.text(zh: "AI 读取历史", en: "AI read history")) {
            if readsOpen { closeReads() } else { readsOpen = true; loadReads(nil) }
          }
          .buttonStyle(.accentLink)
        }
        if quoteOpen, let version { quotePicker(version) }
        if readsOpen { readHistory }
      }
      .font(.system(size: TextSize.body))
      .onDisappear { closeQuote(); closeReads() }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
        closeQuote()
        closeReads()
      }
    }
  }

  private func quotePicker(_ version: HistoryRecord) -> some View {
    let choose = L10n.text(zh: "选择原话版本", en: "Quote version")
    let label = L10n.text(zh: "原话", en: "Exact text")
    return VStack(alignment: .leading, spacing: 8) {
      if versions.count > 1 {
        Picker(choose, selection: Binding(get: { version.id }, set: {
          resetSelection()
          pickedVersion = $0
        })) {
          ForEach(versions) { version in
            Text(version.id == detail.record.id && version.source != "manual.correction" ? L10n.original : L10n.correctedAt(version.start))
              .tag(version.id)
          }
        }
      }
      RecordQuoteField(text: version.body ?? "", label: label, selection: $selection) { copy($0, version: version) }
        .id(version.id)
        .frame(height: 170)
      HStack(spacing: 8) {
        Button(L10n.text(zh: "复制原话与出处", en: "Copy quote with source")) { copy(selection, version: version) }
          .disabled(selection.length == 0 || selection.length > 4096 || quoteTask != nil)
        if quoteTask != nil { ProgressView().controlSize(.small) }
        if copied { Text(L10n.copied).foregroundStyle(Palette.muted) }
      }
      if quoteError { Text(L10n.text(zh: "无法核对这句原话，请重新打开记录。", en: "Couldn’t verify the quote. Reopen the record."))
        .foregroundStyle(Palette.attention) }
    }
  }

  private var readHistory: some View {
    VStack(alignment: .leading, spacing: 6) {
      if readsError { Text(L10n.text(zh: "现在无法查看 AI 读取历史。", en: "AI read history is unavailable."))
        .foregroundStyle(Palette.attention) }
      if let page {
        if page.reads.isEmpty {
          Text(L10n.text(zh: "没有相关的 AI 读取记录", en: "No matching AI reads")).foregroundStyle(Palette.muted)
        }
        ForEach(Array(page.reads.enumerated()), id: \.offset) { _, read in
          let tool = AgentTools.auditTool(id: read.tool).label
          let time = ViewerTime.parse(read.at).map { "\(Fmt.date($0)) \(ViewerFormat.clock($0))" } ?? read.at
          Text("\(tool) · \(time) · \(read.label)").help(read.at)
        }
        if let cursor = page.nextCursor {
          Button(L10n.text(zh: "更早的读取", en: "Earlier reads")) { loadReads(cursor) }
            .buttonStyle(.accentLink).disabled(readsTask != nil)
        }
      }
      if readsTask != nil { ProgressView().controlSize(.small) }
    }
  }

  private func resetSelection() {
    quoteTask?.cancel()
    quoteTask = nil
    selection = NSRange()
    copied = false
    quoteError = false
  }

  private func closeQuote() {
    quoteOpen = false
    pickedVersion = nil
    resetSelection()
  }

  private func closeReads() {
    readsOpen = false
    readsTask?.cancel()
    readsTask = nil
    page = nil
    readsError = false
  }

  private func copy(_ range: NSRange, version: HistoryRecord) {
    guard quoteOpen, quoteTask == nil else { return }
    let revision = store.revision
    copied = false
    quoteError = false
    quoteTask = Task {
      defer { if !Task.isCancelled { quoteTask = nil } }
      do {
        try await RecordQuote.copy(record: detail.record, version: version, range: range, project: project,
          api: store.api, binding: binding) {
            quoteOpen && revision == store.revision && store.canReadLiveProjectEvidence
          }
        copied = true
      } catch {
        if !Task.isCancelled { quoteError = true }
      }
    }
  }

  private func loadReads(_ cursor: String?) {
    guard readsTask == nil else { return }
    let revision = store.revision
    readsError = false
    readsTask = Task {
      defer { if !Task.isCancelled { readsTask = nil } }
      do {
        let result = try await store.api.recordAgentReads(detail.record.id, cursor: cursor, binding: binding)
        try Task.checkCancellation()
        guard readsOpen, revision == store.revision, store.canReadLiveProjectEvidence, store.api.currentBinding == binding else { return }
        page = result
      } catch {
        guard !Task.isCancelled else { return }
        page = nil
        readsError = true
      }
    }
  }
}

/// The native selection is confined to one stored body, including its original line breaks.
struct RecordQuoteField: NSViewRepresentable {
  let text: String
  let label: String
  @Binding var selection: NSRange
  let copy: (NSRange) -> Void

  final class TextView: NSTextView {
    var onCopy: ((NSRange) -> Void)?
    override func copy(_ sender: Any?) { onCopy?(selectedRange()) }
  }

  final class Coordinator: NSObject, NSTextViewDelegate {
    var field: RecordQuoteField
    init(_ field: RecordQuoteField) { self.field = field }
    func textViewDidChangeSelection(_ notification: Notification) {
      if let view = notification.object as? TextView { field.selection = view.selectedRange() }
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeNSView(context: Context) -> NSScrollView {
    let scroll = NSScrollView()
    scroll.hasVerticalScroller = true
    scroll.borderType = .bezelBorder
    let editor = TextView(frame: scroll.bounds)
    editor.isEditable = false
    editor.isRichText = false
    editor.isHorizontallyResizable = false
    editor.isVerticallyResizable = true
    editor.autoresizingMask = [.width]
    editor.textContainer?.widthTracksTextView = true
    editor.textContainerInset = NSSize(width: 8, height: 8)
    editor.font = .systemFont(ofSize: TextSize.body)
    editor.delegate = context.coordinator
    scroll.documentView = editor
    return scroll
  }

  func updateNSView(_ scroll: NSScrollView, context: Context) {
    guard let editor = scroll.documentView as? TextView else { return }
    context.coordinator.field = self
    editor.onCopy = copy
    editor.setAccessibilityLabel(label)
    if !editor.string.utf8.elementsEqual(text.utf8) { editor.string = text }
  }
}
