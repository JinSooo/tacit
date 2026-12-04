import SwiftUI
import CollectorCore

struct TimelineSearchPage: View {
  @Environment(ViewerStore.self) private var store
  @FocusState private var focused: Bool
  @State private var request = UUID()
  @State private var retry = 0
  @State private var sources: [String] = []
  @State private var choosingDays = false
  private struct SourceBounds: Equatable {
    let from: String
    let to: String
    let revision: Int
  }
  /// 没限日期时列最近 90 天出现过的来源。
  private var sourceBounds: SourceBounds {
    let today = Calendar.current.startOfDay(for: .now)
    let days = reading.filter.days ?? (Calendar.current.date(byAdding: .day, value: -90, to: today) ?? today)...today
    return .init(from: ViewerTime.dayQuery(days.lowerBound).from, to: ViewerTime.dayQuery(days.upperBound).to, revision: store.revision)
  }
  @State private var loading = false
  @State private var loadError: String?
  @State private var openingRecord: String?
  @State private var openError: String?
  @State private var resultAction: Task<Void, Never>?

  private typealias Results = TimelineSearchReading.Results
  private struct QueryKey: Hashable {
    let text: String
    let filter: TimelineSearchReading.Filter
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
    let reading = self.reading
    let key = QueryKey(text: query, filter: reading.filter, revision: store.revision, retry: retry, markedOnly: reading.markedOnly)
    let idle = key.text.isEmpty && !key.filter.isActive
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        if key.markedOnly, let binding = store.api.currentBinding {
          QuoteMarkSearchResults(query: key.text, filter: key.filter, binding: binding)
            .id(MarkedSearchKey(query: key, binding: binding))
        } else if key.markedOnly {
          Placeholder(kind: .error(L10n.text(zh: "暂时读不到重点原话。", en: "Marked quotes are unavailable.")) { retry += 1 })
        } else if !idle { content }
      }
      .modifier(TimelineReadingWidth())
      .padding(.top, -16)
      .rememberReadingPosition(reading.position, ready: key.markedOnly || idle || result != nil)
    }
    // 搜索框和筛选留在上面，翻到后面的结果也能接着改。
    .safeAreaInset(edge: .top, spacing: 0) {
      VStack(alignment: .leading, spacing: 12) {
        searchField
        filterBar
      }
      .padding(.horizontal, TimelineReadingLayout.edge)
      .frame(maxWidth: TimelineReadingLayout.width, alignment: .leading)
      .padding(.horizontal, 32).padding(.top, 20).padding(.bottom, 12)
      .frame(maxWidth: .infinity)
      .background(Palette.paper)
      .overlay(alignment: .bottom) {
        Rectangle().fill(Palette.hairline).frame(height: 1).opacity(reading.position.isPastTitle ? 1 : 0)
          .animation(Motion.quick, value: reading.position.isPastTitle)
      }
    }
    .background(Palette.paper)
    .navigationTitle("")
    .modifier(QuietPageTitle())
    .onAppear { if result == nil { focused = true } }
    .onChange(of: store.wantsSearchFocus, initial: true) { _, wanted in
      guard wanted else { return }
      store.wantsSearchFocus = false
      focused = true
    }
    .task(id: key) { await reset(key) }
    .task(id: sourceBounds) {
      let bounds = sourceBounds
      guard let found = try? await store.dataSource.recordSources(from: bounds.from, to: bounds.to), !Task.isCancelled else { return }
      sources = found
    }
    .onDisappear {
      resultAction?.cancel()
      request = UUID()
    }
  }

  private var searchField: some View {
    @Bindable var store = store
    return HStack(spacing: 10) {
      PhIcon("magnifying-glass", size: 16).foregroundStyle(Palette.muted).accessibilityHidden(true)
      TextField(L10n.searchTimelineAndRecords, text: $store.timelineSearch)
        .textFieldStyle(.plain).font(.system(size: TextSize.body)).focused($focused)
      if loading { DelayedProgress(size: .mini, label: L10n.searching).transition(.opacity) }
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
    }
    .animation(Motion.quick, value: store.timelineSearch.isEmpty)
    .animation(Motion.quick, value: loading)
    .padding(10).card(Radius.control)
  }

  /// 每一项平时写能筛什么，选了就写选中的值。
  private var filterBar: some View {
    @Bindable var reading = self.reading
    let filter = reading.filter
    let found = result?.filter == filter && result?.revision == store.revision ? result?.records.map(\.source) ?? [] : []
    let options = SourceInfo.searchSources(sources + found + [filter.source].compactMap { $0 })
    return HStack(spacing: 8) {
      Menu {
        Picker(L10n.text(zh: "日期", en: "Date"), selection: Binding(get: { filter.days }, set: { reading.filter.days = $0 })) {
          Text(L10n.text(zh: "全部日期", en: "Any date")).tag(ClosedRange<Date>?.none)
          ForEach(SearchDays.presets(), id: \.days) { Text($0.title).tag(ClosedRange<Date>?.some($0.days)) }
        }
        .pickerStyle(.inline).labelsHidden()
        Button(L10n.text(zh: "选择日期…", en: "Choose dates…")) { choosingDays = true }
      } label: { FilterChipLabel(title: filter.days.map(SearchDays.title) ?? L10n.text(zh: "日期", en: "Date"), active: filter.days != nil) }
        .popover(isPresented: $choosingDays, arrowEdge: .bottom) { daysPicker }
      Menu {
        Picker(L10n.source, selection: Binding(get: { filter.source }, set: { reading.filter.source = $0 })) {
          Text(L10n.allSources).tag(String?.none)
          ForEach(options, id: \.source) { Text($0.name).tag(String?.some($0.source)) }
        }
        .pickerStyle(.inline).labelsHidden()
      } label: { FilterChipLabel(title: options.first { $0.source == filter.source }?.name ?? L10n.source, active: filter.source != nil) }
      Button { reading.markedOnly.toggle() } label: {
        FilterChipLabel(title: L10n.text(zh: "只看重点", en: "Marked quotes only"), active: reading.markedOnly, menu: false)
      }
      .accessibilityAddTraits(reading.markedOnly ? .isSelected : [])
      if filter.isActive || reading.markedOnly {
        Button(L10n.text(zh: "清除筛选", en: "Clear filters")) {
          reading.filter = .init()
          reading.markedOnly = false
        }
        .foregroundStyle(Palette.muted).font(.system(size: TextSize.caption)).padding(.leading, 4)
      }
    }
    .menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain).fixedSize()
  }

  private var daysPicker: some View {
    let today = Calendar.current.startOfDay(for: .now)
    let days = reading.filter.days ?? today...today
    return HStack(spacing: 12) {
      DatePicker(L10n.text(zh: "从", en: "From"), selection: Binding(get: { days.lowerBound }, set: { day in
        let first = Calendar.current.startOfDay(for: day)
        reading.filter.days = first...max(first, days.lowerBound == days.upperBound ? first : days.upperBound)
      }), in: ...today, displayedComponents: .date)
      DatePicker(L10n.text(zh: "到", en: "Through"), selection: Binding(get: { days.upperBound }, set: { day in
        reading.filter.days = days.lowerBound...max(days.lowerBound, Calendar.current.startOfDay(for: day))
      }), in: days.lowerBound...today, displayedComponents: .date)
    }
    .environment(\.calendar, ViewerCalendar.formatting)
    .fixedSize().padding(16)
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
              let items = segments[date] ?? []
              ForEach(items, id: \.timelineRowKey) { item in
                let key = item.timelineRowKey
                TimelineSegmentRow(day: day, item: item,
                                   projectName: result.labeledProjectDays.contains(date) ? store.project(item.projectId)?.name : nil,
                                   highlight: result.query, expanded: reading.expanded == key) {
                  reading.expanded = reading.expanded == key ? nil : key
                }
                // 原话收在它所属的那段下面，同一件事不列两遍。
                let members = Set(item.recordIds ?? [])
                ForEach((records[date] ?? []).filter { members.contains($0.id) }.prefix(3)) { record in
                  if let snippet = snippet(record, query: result.query) {
                    SearchExcerptRow(snippet: snippet, source: record.source) { open(record, query: result.query) }
                      .disabled(openingRecord != nil)
                  }
                }
              }
              let nested = Set(items.flatMap { $0.recordIds ?? [] })
              ForEach((records[date] ?? []).filter { !nested.contains($0.id) }) { record in
                RecordRow(record: record, run: nil, selected: false, expanded: false,
                          search: true, snippet: snippet(record, query: result.query)) { open(record, query: result.query) }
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

  private func snippet(_ record: HistoryRecord, query: String) -> [SearchSnippet.Fragment]? {
    let body = record.body ?? record.searchSnippet.map { $0.before + $0.match + $0.after } ?? ""
    return query.isEmpty ? SearchSnippet.browsingPreview(body) : SearchSnippet.forSearchResult(body, query: query)
  }

  private func open(_ record: HistoryRecord, query: String) {
    resultAction?.cancel()
    let focus = query.isEmpty ? nil : RecordSearchFocus(version: record.id, query: query)
    resultAction = Task { await showRecord(record, search: focus) }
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
    if result.map({ $0.query != key.text || $0.filter != key.filter }) ?? (key.text.isEmpty && !key.filter.isActive) { reading.expanded = nil }
    if result?.filter != key.filter || key.text.isEmpty && !key.filter.isActive || result?.revision != key.revision { reading.result = nil }
    loadError = nil
    openError = nil
    openingRecord = nil
    loading = false
    guard !key.text.isEmpty || key.filter.isActive else { return }
    do { try await Task.sleep(for: .milliseconds(240)) }
    catch { return }
    await load(key.text, filter: key.filter, previous: nil, request: id)
  }

  private func load(_ text: String, filter: TimelineSearchReading.Filter, previous: Results?, request id: UUID) async {
    guard id == request, query == text, self.reading.filter == filter, store.section == .search, !loading, previous.map({ $0.query == text && $0.revision == store.revision }) ?? true else { return }
    let revision = store.revision
    let reading = self.reading
    loading = true
    loadError = nil
    defer { if id == request { loading = false } }
    do {
      async let segments = segmentPage(text, filter: filter, more: previous != nil, cursor: previous?.segmentCursor)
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

  private func segmentPage(_ text: String, filter: TimelineSearchReading.Filter, more: Bool, cursor: String?) async throws -> HubAPI.TimelineResult? {
    if text.isEmpty || more && cursor == nil { return nil }
    let calendar = Calendar.current
    // 后台按使用日翻页，和本机日期最多差一天，所以两头各多取一天，再按本机日期筛。
    let newest = filter.days.flatMap { calendar.date(byAdding: .day, value: 2, to: $0.upperBound) }.map { TimelineDay.key($0) }
    let oldest = filter.days.flatMap { calendar.date(byAdding: .day, value: -1, to: $0.lowerBound) }.map { TimelineDay.key($0) }
    var page = try await store.dataSource.timeline(query: text, before: cursor ?? newest)
    guard filter.isActive else { return page }
    while true {
      let days = page.days.map { HubAPI.TimelineResult.Day(date: $0.date, items: $0.items.filter { filter.matches($0) }) }.filter { !$0.items.isEmpty }
      let next = oldest.flatMap { oldest in page.days.last.map { $0.date < oldest } } == true ? nil : page.nextCursor
      guard days.isEmpty, let next else { return .init(days: days, nextCursor: next) }
      try Task.checkCancellation()
      page = try await store.dataSource.timeline(query: text, before: next)
    }
  }

  private func recordPage(_ text: String, filter: TimelineSearchReading.Filter, more: Bool, cursor: String?) async throws -> RecordPage? {
    if more && cursor == nil { return nil }
    var q = HubAPI.RecordQuery()
    filter.apply(to: &q)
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

/// 日期筛选的几个常用范围，用这台电脑的日历算。
enum SearchDays {
  static func presets(now: Date = .now, calendar: Calendar = .current) -> [(title: String, days: ClosedRange<Date>)] {
    let today = calendar.startOfDay(for: now)
    func back(_ n: Int) -> Date { calendar.date(byAdding: .day, value: -n, to: today).map(calendar.startOfDay) ?? today }
    return [
      (L10n.today, today...today),
      (L10n.text(zh: "昨天", en: "Yesterday"), back(1)...back(1)),
      (L10n.text(zh: "最近 7 天", en: "Last 7 days"), back(6)...today),
      (L10n.text(zh: "最近 30 天", en: "Last 30 days"), back(29)...today),
    ]
  }

  static func title(_ days: ClosedRange<Date>) -> String {
    if let preset = presets().first(where: { $0.days == days }) { return preset.title }
    return days.lowerBound == days.upperBound ? Fmt.date(days.lowerBound) : "\(Fmt.date(days.lowerBound)) – \(Fmt.date(days.upperBound))"
  }
}

struct FilterChipLabel: View {
  @Environment(\.viewerAccent) private var accent
  let title: String
  let active: Bool
  var menu = true
  @State private var hovering = false

  var body: some View {
    HStack(spacing: 4) {
      Text(title).lineLimit(1)
      if menu { PhIcon("caret-down", size: 10) }
    }
    .font(.system(size: TextSize.caption, weight: .medium))
    .foregroundStyle(active ? accent : Palette.muted)
    .padding(.horizontal, 8).frame(height: 24)
    .background(active ? accent.opacity(0.12) : hovering ? Palette.hairline : Palette.fill,
                in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
    .contentShape(Rectangle())
    .hoverState($hovering)
  }
}

/// 命中的原话，和上面那段共用一条细轴。
private struct SearchExcerptRow: View {
  @Environment(\.viewerAccent) private var accent
  let snippet: [SearchSnippet.Fragment]
  let source: String
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    let inset = TimelineReadingLayout.contentInset(timeWidth: TimelineReadingLayout.timeWidth)
    Button(action: action) {
      Text(SearchText.attributed(snippet, source: source, accent: accent))
        .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
        .lineSpacing(3).lineLimit(2).multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 6).padding(.leading, inset).padding(.trailing, TimelineReadingLayout.edge)
        .background(hovering ? Palette.fill : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
    .accessibilityHint(L10n.goToTimeline)
    .padding(.bottom, 8)
    .background(alignment: .leading) {
      Rectangle().fill(Palette.hairline).frame(width: 1)
        .offset(x: TimelineReadingLayout.axis(timeWidth: TimelineReadingLayout.timeWidth))
        .accessibilityHidden(true).allowsHitTesting(false)
    }
  }
}

enum SearchText {
  static func attributed(_ fragments: [SearchSnippet.Fragment], source: String = "", accent: Color) -> AttributedString {
    let session = AgentTools.session(source: source) != nil
    var result = AttributedString()
    for fragment in fragments {
      var text = AttributedString(session ? L10n.inlineSpeakers(fragment.text) : fragment.text)
      if fragment.isMatch {
        text.foregroundColor = accent
        text.inlinePresentationIntent = .stronglyEmphasized
      }
      result.append(text)
    }
    return result
  }
}
