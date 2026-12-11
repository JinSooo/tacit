import AppKit
import SwiftUI
import CollectorCore

struct RecordQuote: Decodable {
  enum Unavailable: Error, Equatable { case bodyExpired }
  let recordId: String
  let versionId: String
  let text: String
  let source: String
  let tStart: String
  let versionSource: String
  let versionTime: String
  let bodyExpired: Bool?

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

  private func matches(record: HistoryRecord, version: HistoryRecord, selection: String) -> Bool {
    versionId == version.id && text.utf8.elementsEqual(selection.utf8)
      && (record.source == "manual.correction" || recordId == record.id)
  }

  @MainActor static func canSelect(record: HistoryRecord, version: HistoryRecord, project: String?,
                                   api: HubAPI, binding: HubBinding.Route) async throws -> Bool {
    if version.bodyExpired { throw Unavailable.bodyExpired }
    guard let body = version.body else { return false }
    let scalars = body.unicodeScalars
    // JavaScript trim treats a BOM as whitespace and U+0085 as text. A single scalar also keeps the probe bounded.
    guard let first = scalars.firstIndex(where: { scalar in
      scalar.value != 0xFEFF && (!scalar.properties.isWhitespace || scalar.value == 0x0085)
    }) else { return false }
    let range = NSRange(first..<scalars.index(after: first), in: body)
    let quote = try await api.recordQuote(record.id, version: version.id, range: range, project: project, binding: binding)
    if quote.bodyExpired == true { throw Unavailable.bodyExpired }
    return quote.matches(record: record, version: version, selection: String(scalars[first]))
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
    if quote.bodyExpired == true { throw Unavailable.bodyExpired }
    guard quote.matches(record: record, version: version, selection: selection) else {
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

/// 记录的操作行。公开的记录在“…”里多两项：选一句原话、AI 读过没有，选了就在这一行下面展开。
struct RecordLiveActions<Actions: View, Leading: View, Trailing: View>: View {
  let detail: RecordDetail
  let preferredVersion: String
  let project: String?
  let binding: HubBinding.Route
  var initialRange: NSRange? = nil
  /// “…”里还有修正、删除；没有时只剩这两项，私密记录连“…”都不用放。
  var hasOwnItems = true
  @ViewBuilder let actions: Actions
  @ViewBuilder let leading: Leading
  @ViewBuilder let trailing: Trailing
  @Environment(ViewerStore.self) private var store
  @State private var quoteOpen = false
  @State private var pickedVersion: String?
  @State private var verifiedVersion: String?
  @State private var versionUnavailable = false
  @State private var expiredVersions = Set<String>()
  @State private var selection = NSRange()
  @State private var copied = false
  @State private var quoteError = false
  @State private var quoteTask: Task<Void, Never>?
  @State private var readsOpen = false
  @State private var page: RecordAgentReadPage?
  @State private var readsError = false
  @State private var readsTask: Task<Void, Never>?
  @State private var readsCursor: String?

  private var versions: [HistoryRecord] {
    ([detail.record] + detail.corrections).filter { !$0.bodyExpired && $0.sensitivity != "private" && !($0.body ?? "").isEmpty }
  }

  private var version: HistoryRecord? {
    versions.first { $0.id == (pickedVersion ?? preferredVersion) } ?? versions.last
  }

  private var isPublic: Bool { detail.record.sensitivity != "private" && detail.current.sensitivity != "private" }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      RecordActionRow(showsMenu: hasOwnItems || isPublic) { actions } menu: {
        leading
        if isPublic {
          if let version, !expiredVersions.contains(version.id) {
            Button(L10n.selectAQuote + "…") {
              guard !quoteOpen else { return }
              if version.id == preferredVersion, let initialRange { selection = initialRange }
              Motion.animate { quoteOpen = true }
            }
          }
          Button(L10n.didAIReadThis) {
            guard !readsOpen else { return }
            Motion.animate { readsOpen = true }
            loadReads(nil)
          }
        }
        trailing
      }
      if isPublic, quoteOpen, let version {
        RecordActionPanel(title: L10n.selectAQuote) { Motion.animate { closeQuote() } } content: { quotePicker(version) }
          .task(id: version.id) { await verifyVersion(version) }
      }
      if isPublic, readsOpen {
        RecordActionPanel(title: L10n.didAIReadThis) { Motion.animate { closeReads() } } content: { readHistory }
          .task {
          while !Task.isCancelled {
            await WindowVisibility.pause(.seconds(30))
            guard !Task.isCancelled, readsOpen else { return }
            loadReads(readsCursor)
          }
        }
      }
    }
    .font(.system(size: TextSize.body))
    .onDisappear { closeQuote(); closeReads() }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
      closeQuote()
      closeReads()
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
      if expiredVersions.contains(version.id) {
        Text(L10n.screenTextExpired).foregroundStyle(Palette.muted)
      } else if verifiedVersion == version.id {
        RecordQuoteField(text: version.body ?? "", label: label, selection: $selection) { copy($0, version: version) }
          .id(version.id)
          .frame(height: 170)
          .card(Radius.control)
        FlowLayout(spacing: 8) {
          if markable(selection, in: version) {
            QuoteMarkAction(record: detail.record.id, version: version.id, range: selection, binding: binding) {
              verifiedVersion = nil
              expiredVersions.insert(version.id)
            }
              .id([version.id, String(selection.location), String(selection.length)])
          }
          Button(L10n.text(zh: "复制原话与出处", en: "Copy quote with source")) { copy(selection, version: version) }
            .disabled(selection.length == 0 || selection.length > 4096 || quoteTask != nil)
          if quoteTask != nil { ProgressView().controlSize(.small) }
          if copied { Text(L10n.copied).foregroundStyle(Palette.muted) }
        }
      } else if !versionUnavailable {
        ProgressView().controlSize(.small)
      }
      if !expiredVersions.contains(version.id), quoteError || versionUnavailable { Text(L10n.text(zh: "无法核对这句原话，请重新打开记录。", en: "Couldn’t verify the quote. Reopen the record."))
        .foregroundStyle(Palette.attention) }
    }
  }

  private func markable(_ range: NSRange, in version: HistoryRecord) -> Bool {
    let body = (version.body ?? "") as NSString
    guard range.location >= 0, range.length > 0, range.length <= 4096, range.location <= body.length - range.length else { return false }
    return body.substring(with: range).unicodeScalars.contains { $0.value != 0xFEFF && (!$0.properties.isWhitespace || $0.value == 0x0085) }
  }

  private var readHistory: some View {
    VStack(alignment: .leading, spacing: 8) {
      if readsError { Text(L10n.text(zh: "现在查不到 AI 读过没有。", en: "Can't check AI reads right now."))
        .foregroundStyle(Palette.attention) }
      if let page {
        if page.reads.isEmpty {
          Text(L10n.text(zh: "还没有 AI 读过这条记录。", en: "No AI tool has read this record yet.")).foregroundStyle(Palette.muted)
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
    verifiedVersion = nil
    versionUnavailable = false
  }

  private func verifyVersion(_ version: HistoryRecord) async {
    let revision = store.revision
    while !Task.isCancelled {
      let available: Bool
      do {
        available = try await RecordQuote.canSelect(record: detail.record, version: version, project: project,
          api: store.api, binding: binding)
      } catch RecordQuote.Unavailable.bodyExpired {
        guard !Task.isCancelled, quoteOpen, self.version?.id == version.id, revision == store.revision,
              store.api.currentBinding == binding else { return }
        resetSelection()
        expiredVersions.insert(version.id)
        return
      } catch { available = false }
      guard !Task.isCancelled, quoteOpen, !versionUnavailable, self.version?.id == version.id, revision == store.revision,
            store.api.currentBinding == binding else { return }
      guard available == true else {
        resetSelection()
        versionUnavailable = true
        return
      }
      verifiedVersion = version.id
      await WindowVisibility.pause(.seconds(30))
    }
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
    readsCursor = nil
    readsError = false
  }

  private func copy(_ range: NSRange, version: HistoryRecord) {
    guard quoteOpen, verifiedVersion == version.id, quoteTask == nil else { return }
    let revision = store.revision
    copied = false
    quoteError = false
    quoteTask = Task {
      defer { if !Task.isCancelled { quoteTask = nil } }
      do {
        try await RecordQuote.copy(record: detail.record, version: version, range: range, project: project,
          api: store.api, binding: binding) {
            quoteOpen && verifiedVersion == version.id && revision == store.revision && store.canReadLiveProjectEvidence
          }
        copied = true
      } catch RecordQuote.Unavailable.bodyExpired {
        guard !Task.isCancelled else { return }
        verifiedVersion = nil
        expiredVersions.insert(version.id)
      } catch {
        guard !Task.isCancelled else { return }
        if let error = error as? HubError, [401, 403, 404].contains(error.status) {
          verifiedVersion = nil
          versionUnavailable = true
          closeReads()
        } else { quoteError = true }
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
        readsCursor = cursor
      } catch {
        guard !Task.isCancelled else { return }
        page = nil
        readsError = true
        if quoteOpen, let error = error as? HubError, [401, 404].contains(error.status) {
          resetSelection()
          versionUnavailable = true
        }
      }
    }
  }
}

/// “…”里打开的一块：标题写它是什么，右边“收起”。
private struct RecordActionPanel<Content: View>: View {
  @Environment(\.readingScale) private var readingScale
  let title: String
  let close: () -> Void
  @ViewBuilder let content: Content

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .firstTextBaseline) {
        Text(title).sectionTitle(readingScale: readingScale)
        Spacer(minLength: 12)
        Button(L10n.collapse, action: close).buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
      }
      content.font(.system(size: TextSize.scaled(TextSize.body, readingScale)))
    }
    .transition(.reveal)
  }
}

/// The native selection is confined to one stored body, including its original line breaks.
struct RecordQuoteField: NSViewRepresentable {
  @Environment(\.readingScale) private var readingScale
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
    scroll.drawsBackground = false
    let editor = TextView(frame: scroll.bounds)
    editor.drawsBackground = false
    editor.textColor = .labelColor
    editor.isEditable = false
    editor.isRichText = false
    editor.isHorizontallyResizable = false
    editor.isVerticallyResizable = true
    editor.autoresizingMask = [.width]
    editor.textContainer?.widthTracksTextView = true
    editor.textContainerInset = NSSize(width: 8, height: 8)
    editor.font = .systemFont(ofSize: TextSize.scaled(TextSize.body, readingScale))
    editor.delegate = context.coordinator
    scroll.documentView = editor
    return scroll
  }

  func updateNSView(_ scroll: NSScrollView, context: Context) {
    guard let editor = scroll.documentView as? TextView else { return }
    context.coordinator.field = self
    editor.onCopy = copy
    editor.setAccessibilityLabel(label)
    let size = TextSize.scaled(TextSize.body, readingScale)
    if editor.font?.pointSize != size { editor.font = .systemFont(ofSize: size) }
    if !editor.string.utf8.elementsEqual(text.utf8) {
      let initial = selection
      editor.string = text
      if initial.length > 0, NSMaxRange(initial) <= (text as NSString).length {
        editor.setSelectedRange(initial)
        editor.scrollRangeToVisible(initial)
      }
    }
  }
}
