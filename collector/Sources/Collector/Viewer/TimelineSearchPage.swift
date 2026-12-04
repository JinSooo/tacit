import SwiftUI
import CollectorCore

struct TimelineSearchPage: View {
  @Environment(ViewerStore.self) private var store
  @FocusState private var focused: Bool
  @State private var request = UUID()
  @State private var retry = 0
  @State private var sourceOptions: (bounds: SourceBounds, sources: [String])?
  private struct SourceBounds: Equatable {
    let from: String
    let to: String
    let revision: Int
  }
  private var sourceBounds: SourceBounds? {
    reading.filter.map { .init(from: ViewerTime.dayQuery($0.firstDay).from, to: ViewerTime.dayQuery($0.lastDay).to, revision: store.revision) }
  }
  @State private var loading = false
  @State private var loadError: String?
  @State private var openingRecord: String?
  @State private var openError: String?
  @State private var resultAction: Task<Void, Never>?

  private typealias Results = TimelineSearchReading.Results
  private struct QueryKey: Hashable {
    let text: String
    let filter: TimelineSearchReading.Filter?
    let revision: Int
    let retry: Int
    let markedOnly: Bool
  }

  private struct MarkedSearchKey: Equatable, Hashable {
    let query: QueryKey
    let binding: HubBinding.Route
  }

  private var reading: TimelineSearchReading { store.reading.state { TimelineSearchReading() } }
  private var result: Results? { reading.result }

  private var query: String { store.timelineSearch.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    @Bindable var store = store
    let reading = self.reading
    let key = QueryKey(text: query, filter: reading.filter, revision: store.revision, retry: retry, markedOnly: reading.markedOnly)
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        HStack(spacing: 10) {
          PhIcon("magnifying-glass", size: 16).foregroundStyle(Palette.muted).accessibilityHidden(true)
          TextField(L10n.searchTimelineAndRecords, text: $store.timelineSearch)
            .textFieldStyle(.plain).font(.system(size: TextSize.body)).focused($focused)
          if !store.timelineSearch.isEmpty {
            Button {
              store.timelineSearch = ""
              focused = true
            } label: {
              PhIcon("x", size: 13).foregroundStyle(Palette.muted)
            }
            .buttonStyle(.plain).help(L10n.clearSearch).accessibilityLabel(L10n.clearSearch)
            .transition(.opacity)
          }
          if loading { DelayedProgress(size: .mini, label: L10n.searching).transition(.opacity) }
        }
        .animation(Motion.quick, value: store.timelineSearch.isEmpty)
        .animation(Motion.quick, value: loading)
        .padding(10).card(Radius.control)
        .padding(.horizontal, TimelineReadingLayout.edge)
        searchFilters
          .padding(.horizontal, TimelineReadingLayout.edge)
        if key.markedOnly, let binding = store.api.currentBinding {
          QuoteMarkSearchResults(query: key.text, filter: key.filter, binding: binding)
            .id(MarkedSearchKey(query: key, binding: binding))
        } else if key.markedOnly {
          Placeholder(kind: .error(L10n.text(zh: "暂时读不到重点原话。", en: "Marked quotes are unavailable.")) { retry += 1 })
        } else if !key.text.isEmpty || key.filter != nil { content }
      }
      .modifier(TimelineReadingWidth())
      .rememberReadingPosition(reading.position, ready: key.markedOnly || key.text.isEmpty && key.filter == nil || result != nil)
    }
    .background(Palette.paper)
    .navigationTitle("")
    .modifier(QuietPageTitle())
    .onAppear { if result == nil { focused = true } }
    .task(id: key) { await reset(key) }
    .task(id: sourceBounds) {
      guard let bounds = sourceBounds else { sourceOptions = nil; return }
      do {
        let options = try await store.dataSource.recordSources(from: bounds.from, to: bounds.to)
        try Task.checkCancellation()
        if bounds == sourceBounds { sourceOptions = (bounds, options) }
      } catch { if !Task.isCancelled { sourceOptions = nil } }
    }
    .onDisappear {
      resultAction?.cancel()
      request = UUID()
    }
  }

  @ViewBuilder private var searchFilters: some View {
    @Bindable var reading = self.reading
    VStack(alignment: .leading, spacing: 8) {
      Toggle(L10n.text(zh: "只看重点", en: "Marked quotes only"), isOn: $reading.markedOnly)
        .toggleStyle(.checkbox)
      Button(reading.filter == nil ? L10n.text(zh: "按日期和来源查找", en: "Filter by date and source")
             : L10n.text(zh: "清除筛选", en: "Clear filters")) {
        reading.filter = reading.filter == nil ? .init() : nil
      }.buttonStyle(.accentLink)
      if let filter = reading.filter {
        ViewThatFits(in: .horizontal) {
          HStack { dateFilters(filter) }
          VStack(alignment: .leading) { dateFilters(filter) }
        }
        let listed = sourceOptions?.bounds == sourceBounds ? sourceOptions?.sources ?? [] : []
        let extras = result?.filter == filter && result?.revision == store.revision ? result?.records.map(\.source) ?? [] : []
        Picker(L10n.text(zh: "来源", en: "Source"), selection: Binding(get: { filter.source }, set: { reading.filter?.source = $0 })) {
          Text(L10n.text(zh: "全部来源", en: "All sources")).tag("")
          ForEach(SourceInfo.searchSources(including: listed + extras + [filter.source]), id: \.self) { source in
            Text(SourceInfo.filterName(source)).tag(source)
          }
        }.fixedSize()
      }
    }.font(.system(size: TextSize.caption))
  }

  @ViewBuilder private func dateFilters(_ filter: TimelineSearchReading.Filter) -> some View {
    DatePicker(L10n.text(zh: "从", en: "From"), selection: Binding(get: { filter.firstDay }, set: { day in
      var next = filter
      next.firstDay = day
      if filter.firstDay == filter.lastDay || day > filter.lastDay { next.lastDay = day }
      reading.filter = next
    }), displayedComponents: .date)
    DatePicker(L10n.text(zh: "到", en: "Through"), selection: Binding(get: { filter.lastDay }, set: { reading.filter?.lastDay = $0 }),
               in: filter.firstDay..., displayedComponents: .date)
  }

  @ViewBuilder private var content: some View {
    if let openError {
      Text(openError).font(.system(size: TextSize.caption)).foregroundStyle(Palette.attention)
        .transition(.notice)
    }
    if let result, result.query == query, result.filter == reading.filter {
      results(result)
      if result.hasMore {
        Button(L10n.loadMoreResults) {
          resultAction = Task { await load(query, filter: result.filter, previous: result, request: request) }
        }
          .buttonStyle(.accentLink).font(.system(size: TextSize.caption)).disabled(loading)
          .padding(.horizontal, TimelineReadingLayout.edge)
      }
      if let loadError {
        Text(loadError).font(.system(size: TextSize.caption)).foregroundStyle(Palette.attention)
      }
    } else if let loadError {
      Placeholder(kind: .error(loadError) { retry += 1 })
    } else if let result, result.filter == reading.filter {
      // 打字时先淡淡地留着上一次的结果占位，新结果到了再整体淡换，不每敲一个字就塌成空白；占位不能点。
      results(result).opacity(0.45).disabled(true).allowsHitTesting(false).accessibilityHidden(true)
    }
  }

  private func results(_ result: Results) -> some View {
    VStack(alignment: .leading, spacing: 20) {
      let segments = Dictionary(uniqueKeysWithValues: localTimelineGroups(result.segments).map { ($0.date, $0.items) })
      let records = Dictionary(grouping: result.records) { TimelineDay.key($0.start) }
      let dates = Set(segments.keys).union(records.keys).sorted(by: >)
      if dates.isEmpty {
        Text(L10n.noMatchingActivitiesOrRecords)
          .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
          .padding(.horizontal, TimelineReadingLayout.edge)
      }
      LazyVStack(alignment: .leading, spacing: 20) {
        ForEach(dates, id: \.self) { date in
          if let day = TimelineDay.date(date) {
            VStack(alignment: .leading, spacing: 0) {
              Text("\(Fmt.date(day)) \(ViewerFormat.weekday(day))")
                .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
                .padding(.horizontal, TimelineReadingLayout.edge).padding(.bottom, 8).accessibilityAddTraits(.isHeader)
              ForEach(segments[date] ?? [], id: \.timelineRowKey) { item in
                let key = item.timelineRowKey
                TimelineSegmentRow(day: day, item: item,
                                   projectName: result.labeledProjectDays.contains(date) ? store.project(item.projectId)?.name : nil,
                                   expanded: reading.expanded == key) {
                  reading.expanded = reading.expanded == key ? nil : key
                }
              }
              ForEach(records[date] ?? []) { record in
                let body = record.body ?? record.searchSnippet.map { $0.before + $0.match + $0.after } ?? ""
                RecordRow(record: record, run: nil, selected: false, expanded: false,
                          search: true, snippet: result.query.isEmpty ? SearchSnippet.browsingPreview(body) : SearchSnippet.forSearchResult(body, query: result.query)) {
                  resultAction?.cancel()
                  let focus = result.query.isEmpty ? nil : RecordSearchFocus(version: record.id, query: result.query)
                  resultAction = Task { await showRecord(record, search: focus) }
                }
                .accessibilityHint(L10n.goToTimeline)
                .disabled(openingRecord != nil)
              }
            }
          }
        }
      }
      .id(result.query)
      .transition(.opacity)
    }
  }

  private func reset(_ key: QueryKey) async {
    resultAction?.cancel()
    let id = UUID()
    request = id
    let reading = self.reading
    if key.markedOnly {
      loading = false
      openingRecord = nil
      return
    }
    if key.retry == 0, result?.query == key.text, result?.filter == key.filter, result?.revision == key.revision {
      loading = false
      openingRecord = nil
      return
    }
    // 数据变了重读时（结果已清空）留着展开的那段；换了关键词或筛选才收起。
    if result.map({ $0.query != key.text || $0.filter != key.filter }) ?? (key.text.isEmpty && key.filter == nil) { reading.expanded = nil }
    if result?.filter != key.filter || key.text.isEmpty && key.filter == nil || result?.revision != key.revision { reading.result = nil }
    loadError = nil
    openError = nil
    openingRecord = nil
    loading = false
    guard !key.text.isEmpty || key.filter != nil else { return }
    do { try await Task.sleep(for: .milliseconds(240)) }
    catch { return }
    await load(key.text, filter: key.filter, previous: nil, request: id)
  }

  private func load(_ text: String, filter: TimelineSearchReading.Filter?, previous: Results?, request id: UUID) async {
    guard id == request, query == text, self.reading.filter == filter, store.section == .search, !loading, previous.map({ $0.query == text && $0.revision == store.revision }) ?? true else { return }
    let revision = store.revision
    let reading = self.reading
    loading = true
    loadError = nil
    defer { if id == request { loading = false } }
    do {
      async let segments = segmentPage(text, filtered: filter != nil, more: previous != nil, cursor: previous?.segmentCursor)
      async let records = recordPage(text, filter: filter, more: previous != nil, cursor: previous?.recordCursor)
      let (foundSegments, foundRecords) = try await (segments, records)
      var labeledDays = previous?.labeledProjectDays ?? []
      for day in localTimelineGroups(foundSegments?.days ?? []) {
        try Task.checkCancellation()
        guard id == request, store.section == .search else { return }
        guard let date = TimelineDay.date(day.date) else { continue }
        let allItems = try await store.dataSource.diary(date)?.detail?.items ?? day.items
        if TimelineProjectLabels.showsNames(in: allItems) { labeledDays.insert(day.date) }
      }
      try Task.checkCancellation()
      guard id == request, query == text, self.reading.filter == filter, store.section == .search else { return }
      let priorSegments = previous?.segments ?? []
      let priorRecords = previous?.records ?? []
      let knownDays = Set(priorSegments.map(\.date)), knownRecords = Set(priorRecords.map(\.id))
      guard revision == store.revision else { return }
      let next = Results(filter: filter, query: text, revision: revision, segments: priorSegments + (foundSegments?.days ?? []).filter { !knownDays.contains($0.date) },
                         labeledProjectDays: labeledDays, records: priorRecords + (foundRecords?.records ?? []).filter { !knownRecords.contains($0.id) },
                         segmentCursor: foundSegments?.nextCursor,
                         recordCursor: foundRecords?.nextCursor)
      // 新的一次搜索整体淡换（列表行不挪位置）；“加载更多”接在下面淡入。
      withAnimation(previous == nil ? Motion.quick : Motion.standard) { reading.result = next }
    } catch is CancellationError {
    } catch {
      guard id == request, query == text, self.reading.filter == filter, store.section == .search else { return }
      Motion.animate { loadError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
    }
  }

  private func segmentPage(_ text: String, filtered: Bool, more: Bool, cursor: String?) async throws -> HubAPI.TimelineResult? {
    if filtered || more && cursor == nil { return nil }
    return try await store.dataSource.timeline(query: text, before: cursor)
  }

  private func recordPage(_ text: String, filter: TimelineSearchReading.Filter?, more: Bool, cursor: String?) async throws -> RecordPage? {
    if more && cursor == nil { return nil }
    var q = HubAPI.RecordQuery()
    filter?.apply(to: &q)
    q.q = text.isEmpty ? nil : text
    q.limit = 50
    q.body = true
    return try await store.dataSource.records(q, cursor: cursor)
  }

  private func showRecord(_ record: HistoryRecord, search: RecordSearchFocus?) async {
    guard openingRecord == nil else { return }
    let id = request
    let text = query
    let filter = reading.filter
    openingRecord = record.id
    openError = nil
    defer { if id == request { openingRecord = nil } }
    do {
      let day = try await store.dataSource.timelineDay(for: record)
      try Task.checkCancellation()
      guard id == request, query == text, self.reading.filter == filter, store.section == .search else { return }
      store.showDayRecords(day, record: record.corrects ?? record.id, search: search)
    } catch is CancellationError {
    } catch {
      guard id == request, query == text, self.reading.filter == filter, store.section == .search else { return }
      openError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }
}
