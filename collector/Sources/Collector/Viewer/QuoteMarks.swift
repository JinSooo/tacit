import AppKit
import SwiftUI
import CollectorCore

struct QuoteMarkLink: Hashable {
  let id: String
  let binding: HubBinding.Route
}

struct QuoteMark: Decodable, Identifiable {
  let record: HistoryRecord
  let recordId: String
  let versionId: String
  let text: String
  let range: NSRange
  private let versionSource: String?
  var id: String { record.id }

  enum CodingKeys: String, CodingKey { case recordId, versionId, versionSource, text, start, end }

  init(from decoder: Decoder) throws {
    record = try HistoryRecord(from: decoder)
    let fields = try decoder.container(keyedBy: CodingKeys.self)
    recordId = try fields.decode(String.self, forKey: .recordId)
    versionId = try fields.decode(String.self, forKey: .versionId)
    versionSource = try fields.decodeIfPresent(String.self, forKey: .versionSource)
    text = try fields.decode(String.self, forKey: .text)
    let start = try fields.decode(Int.self, forKey: .start)
    let end = try fields.decode(Int.self, forKey: .end)
    guard start >= 0, end > start, end <= 400_000, end - start <= 4096 else {
      throw DecodingError.dataCorruptedError(forKey: .end, in: fields, debugDescription: "Invalid quote range")
    }
    range = NSRange(location: start, length: end - start)
  }

  func snippet(query: String) -> [SearchSnippet.Fragment]? {
    let source = versionSource ?? (versionId == recordId ? record.source : "")
    let display = SpokenExcerpt.removingMarkers(text, source: source, startsAtBody: range.location == 0)
    if query.isEmpty { return SearchSnippet.browsingPreview(display) }
    return SearchSnippet.forSearchResult(display, query: query)
      ?? (display != text ? SearchSnippet.browsingPreview(display) : nil)
  }

  func isIn(_ detail: RecordDetail) -> Bool {
    guard recordId == detail.record.id, detail.record.sensitivity != "private", detail.current.sensitivity != "private",
          let version = ([detail.record] + detail.corrections).first(where: { $0.id == versionId }),
          version.sensitivity != "private", let body = version.body as NSString?, NSMaxRange(range) <= body.length else { return false }
    return text.utf8.elementsEqual(body.substring(with: range).utf8)
  }
}

struct QuoteMarkPage: Decodable {
  let marks: [QuoteMark]
  let nextCursor: String?
}

struct QuoteMarkState: Decodable {
  let marked: Bool
  let canMark: Bool?
  let bodyExpired: Bool?
}

struct QuoteMarkAction: View {
  let record: String
  let version: String
  let range: NSRange
  let binding: HubBinding.Route
  let onExpired: () -> Void
  @Environment(ViewerStore.self) private var store
  @State private var marked: Bool?
  @State private var canMark = false
  @State private var failed = false
  @State private var busy = false
  @State private var retry = 0
  @State private var saveTask: Task<Void, Never>?

  var body: some View {
    FlowLayout(spacing: 8) {
      if canMark {
        Button(marked == true ? L10n.text(zh: "取消重点", en: "Unmark as important")
               : L10n.text(zh: "标为重点", en: "Mark as important")) { save() }
          .disabled(busy || marked == nil)
      }
      if failed {
        Text(L10n.text(zh: "暂时无法更新重点。", en: "Quote marks are unavailable.")).foregroundStyle(Palette.attention)
        Button(L10n.text(zh: "重试", en: "Retry")) { failed = false; retry += 1 }
          .buttonStyle(.accentLink)
      }
    }
    .task(id: retry) {
      marked = nil
      do {
        try await Task.sleep(for: .milliseconds(150))
        let state = try await store.api.quoteMarkSelection(record, version: version, range: range, binding: binding)
        try Task.checkCancellation()
        if state.bodyExpired == true { onExpired(); return }
        marked = state.marked
        canMark = state.canMark == true
      } catch is CancellationError {
      } catch {
        failed = true
      }
    }
    .onDisappear { saveTask?.cancel() }
  }

  private func save() {
    guard canMark, !busy, let marked else { return }
    busy = true
    failed = false
    saveTask = Task {
      defer { busy = false; saveTask = nil }
      do {
        let state = try await store.api.quoteMarkSelection(record, version: version, range: range, binding: binding, marked: !marked)
        try Task.checkCancellation()
        if state.bodyExpired == true { onExpired(); return }
        self.marked = state.marked
      } catch is CancellationError {
      } catch {
        failed = true
        retry += 1
      }
    }
  }
}

struct QuoteMarkSearchResults: View {
  @Environment(\.readingScale) private var readingScale
  let query: String
  let filter: TimelineSearchReading.Filter
  let binding: HubBinding.Route
  let showEmpty: Bool
  @Environment(ViewerStore.self) private var store
  @State private var result: QuoteMarkPage?
  @State private var failed = false
  @State private var pages = 1
  @State private var loadedPages = 0
  @State private var retry = 0
  @State private var active = NSApplication.shared.isActive

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if failed {
        Placeholder(kind: .error(L10n.text(zh: "暂时读不到重点原话。", en: "Marked quotes are unavailable.")) { retry += 1 }, readingScale: readingScale)
      } else if let result, active {
        if result.marks.isEmpty && showEmpty {
          Text(L10n.text(zh: "没有符合条件的重点原话", en: "No matching marked quotes"))
            .font(.system(size: TextSize.scaled(TextSize.body, readingScale))).foregroundStyle(Palette.muted)
            .padding(.horizontal, TimelineReadingLayout.edge)
        }
        let byDay = Dictionary(grouping: result.marks) { TimelineDay.key($0.record.start) }
        LazyVStack(alignment: .leading, spacing: 20) {
          ForEach(byDay.keys.sorted(by: >), id: \.self) { key in
            if let day = TimelineDay.date(key) {
              VStack(alignment: .leading, spacing: 0) {
                Text("\(Fmt.date(day)) \(ViewerFormat.weekday(day))")
                  .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
                  .padding(.horizontal, TimelineReadingLayout.edge).padding(.bottom, 8).accessibilityAddTraits(.isHeader)
                ForEach(byDay[key] ?? []) { mark in
                  RecordRow(record: mark.record, run: nil, selected: false, expanded: false, search: true,
                            snippet: mark.snippet(query: query)) {
                    store.path.append(.markedQuote(record: mark.recordId, link: .init(id: mark.id, binding: binding)))
                  }
                  .accessibilityHint(L10n.original)
                }
              }
            }
          }
        }
        if result.nextCursor != nil {
          Button(L10n.loadMoreResults) { pages += 1 }
            .disabled(loadedPages != pages)
            .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
            .padding(.horizontal, TimelineReadingLayout.edge)
        }
      } else if active {
        Placeholder(kind: .loading)
      }
    }
    .task(id: LoadKey(pages: pages, retry: retry, active: active)) {
      guard active else { return }
      while !Task.isCancelled {
        await load()
        await WindowVisibility.pause(.seconds(30))
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in active = true }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in active = false; result = nil }
    .onDisappear { result = nil }
  }

  private struct LoadKey: Equatable { let pages: Int; let retry: Int; let active: Bool }

  private func load() async {
    let count = pages
    var bounds = HubAPI.RecordQuery()
    filter.apply(to: &bounds)
    do {
      var page = try await filteredPage(bounds: bounds, cursor: nil)
      var marks = page.marks
      var seen = Set(marks.map(\.id))
      for _ in 1..<count {
        guard let cursor = page.nextCursor else { break }
        page = try await filteredPage(bounds: bounds, cursor: cursor)
        marks += page.marks.filter { seen.insert($0.id).inserted }
      }
      try Task.checkCancellation()
      guard active, binding == store.api.currentBinding else { return }
      loadedPages = count
      result = QuoteMarkPage(marks: marks, nextCursor: page.nextCursor)
      failed = false
    } catch is CancellationError {
    } catch {
      guard !Task.isCancelled else { return }
      result = nil
      failed = true
    }
  }

  private func filteredPage(bounds: HubAPI.RecordQuery, cursor: String?) async throws -> QuoteMarkPage {
    try await TimelineSearchBatch.quoteMarkPage(project: filter.project, cursor: cursor, using: store.dataSource) { cursor in
      try await store.api.quoteMarks(query: query, bounds: bounds, cursor: cursor, binding: binding)
    }
  }
}
