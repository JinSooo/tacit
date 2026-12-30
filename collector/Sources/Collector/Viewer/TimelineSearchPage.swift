import SwiftUI
import CollectorCore

struct TimelineSearchPage: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @FocusState private var focused: Bool
  @State private var request = UUID()
  @State private var retry = 0
  @State private var lastInput = ""
  @State private var sources: [String] = []
  @State private var choosingDays = false
  private struct SourceBounds: Equatable {
    let from: String
    let to: String
    let revision: Int
    let binding: HubBinding.Route?
  }
  /// 没限日期时列最近 90 天出现过的来源。
  private func sourceBounds(binding: HubBinding.Route?) -> SourceBounds {
    let today = Calendar.current.startOfDay(for: .now)
    let days = reading.filter.days ?? (Calendar.current.date(byAdding: .day, value: -90, to: today) ?? today)...today
    return .init(from: ViewerTime.dayQuery(days.lowerBound).from, to: ViewerTime.dayQuery(days.upperBound).to,
                 revision: store.revision, binding: binding)
  }
  @State private var loading = false
  @State private var loadError: String?
  @State private var openingRecord: String?
  @State private var openError: String?
  @State private var resultAction: Task<Void, Never>?
  /// 结果先出来，没把握的那几天读完整天的段再补上项目名。
  @State private var labeling: Task<Void, Never>?
  /// 键盘选中的那一行。光标一直留在搜索框里，接着打字就是改搜索词。
  @State private var picked: String?
  /// 问问的回答只留在这次打开的搜索页里，离开就清空。
  @State private var asking = AskSession()

  private typealias Results = TimelineSearchReading.Results
  private enum ScrollAnchor: Hashable { case results, disclosure(String) }
  private struct QueryKey: Hashable {
    let text: String
    let filter: TimelineSearchReading.Filter
    let revision: Int
    let refresh: Int
    let binding: HubBinding.Route?
    let retry: Int
    let markedOnly: Bool
  }

  private var reading: TimelineSearchReading { store.reading.state { TimelineSearchReading() } }
  private var result: Results? { reading.visibleResult(revision: store.revision, binding: store.api.currentBinding) }
  private var askScope: AskScope {
    AskScope(search: query, filter: reading.filter, markedOnly: reading.markedOnly, revision: store.revision, binding: store.api.currentBinding)
  }

  private var query: String { store.timelineSearch.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    let reading = self.reading
    let scope = askScope
    let key = QueryKey(text: query, filter: reading.filter, revision: store.revision, refresh: store.contentRefresh,
                       binding: scope.binding, retry: retry, markedOnly: reading.markedOnly)
    let result = reading.visibleResult(revision: key.revision, binding: key.binding)
    let bounds = sourceBounds(binding: key.binding)
    let idle = key.text.isEmpty && !key.filter.isActive
    let hasAnswer = asking.scope == scope && !asking.turns.isEmpty
    ScrollViewReader { scroll in
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          if hasAnswer { AskAnswerView(session: asking, scope: scope) { openCitation($0) }.id(scope) }
          if key.markedOnly, let binding = scope.binding {
            QuoteMarkSearchResults(query: key.text, filter: key.filter, binding: binding, showEmpty: !hasAnswer)
              .id(key)
          } else if key.markedOnly {
            ReadingNote(readingScale: readingScale, text: L10n.text(zh: "暂时读不到重点原话。", en: "Marked quotes are unavailable."), tone: .problem) { retry += 1 }
              .padding(.horizontal, TimelineReadingLayout.edge)
          } else {
            if idle { recentSearches } else { content(result) }
          }
        }
        .modifier(TimelineReadingWidth())
        .rememberReadingPosition(reading.position, ready: key.markedOnly || idle || result != nil)
        .id(ScrollAnchor.results)
      }
      // 打字时旧结果仍在原位。新词的结果到达后从头读，翻页、刷新和从原文返回都留在原处。
      .onChange(of: result?.query) { previous, current in
        guard previous != nil, current != nil else { return }
        scroll.scrollTo(ScrollAnchor.results, anchor: .top)
      }
      .onChange(of: picked) { _, id in reveal(id, in: scroll) }
      .onChange(of: reading.revealedMatches) { previous, current in
        // 收起长组时选中项没变，但按钮可能已移到搜索栏上方。
        guard let picked, case .more(let key, _)? = result?.rows.first(where: { $0.id == picked }),
              previous.contains(key), !current.contains(key) else { return }
        scroll.scrollTo(ScrollAnchor.disclosure(picked))
      }
    }
    // 搜索框和筛选留在上面，翻到后面的结果也能接着改。
    .safeAreaInset(edge: .top, spacing: 0) {
      VStack(alignment: .leading, spacing: 12) {
        VStack(alignment: .leading, spacing: 4) {
          searchField
          if showsAsk(scope) {
            SearchAskRow(query: query, armed: askArmed(result, scope: scope), busy: asking.busy, allowsAsk: scope.allowsAsk) { askQuestion() }
              .transition(.opacity)
          }
        }
        .animation(Motion.quick, value: showsAsk(scope))
        filterBar(result)
      }
      .padding(.horizontal, TimelineReadingLayout.edge)
      .frame(maxWidth: TimelineReadingLayout.width, alignment: .leading)
      .padding(.horizontal, 32).padding(.top, 20).padding(.bottom, 8)
      .frame(maxWidth: .infinity)
      .background(Palette.paper)
      // 结果滚上来时在搜索框下面淡出，不画线。
      .overlay(alignment: .bottom) {
        LinearGradient(colors: [Palette.paper, Palette.paper.opacity(0)], startPoint: .top, endPoint: .bottom)
          .frame(height: 16).offset(y: 16).allowsHitTesting(false).accessibilityHidden(true)
      }
    }
    .background(Palette.paper)
    .navigationTitle("")
    .modifier(QuietPageTitle())
    .onAppear {
      defer { reading.returnToHit = nil }
      if result == nil { focused = true }
      else if let id = reading.returnToHit, choices.contains(id) {
        picked = id
        focused = true
      }
    }
    .onChange(of: store.wantsSearchFocus, initial: true) { _, wanted in
      guard wanted else { return }
      store.wantsSearchFocus = false
      focused = true
    }
    .onChange(of: scope) { _, current in asking.clearIfChanged(current) }
    .task(id: key) { await reset(key) }
    .task(id: MarkProbe(revision: store.revision, binding: scope.binding)) { await probeMarks() }
    .task(id: bounds) {
      sources = []
      guard bounds.binding != nil,
            let found = try? await store.dataSource.recordSources(from: bounds.from, to: bounds.to),
            !Task.isCancelled, bounds.binding == store.api.currentBinding else { return }
      sources = found
    }
    .onDisappear {
      resultAction?.cancel()
      request = UUID()
      asking.clear()
    }
  }

  private struct MarkProbe: Equatable {
    let revision: Int
    let binding: HubBinding.Route?
  }

  /// 只问有没有：读第一页，不留内容。读不到时保持原样。
  private func probeMarks() async {
    guard let binding = store.api.currentBinding,
          let page = try? await store.api.quoteMarks(query: "", bounds: .init(), cursor: nil, binding: binding),
          !Task.isCancelled, binding == store.api.currentBinding else { return }
    reading.hasMarks = !page.marks.isEmpty
  }

  private var searchField: some View {
    @Bindable var store = store
    return HStack(spacing: 8) {
      PhIcon("magnifying-glass", size: 16).foregroundStyle(focused ? accent : Palette.muted).accessibilityHidden(true)
      TextField(L10n.searchTimelineAndRecords, text: $store.timelineSearch)
        .textFieldStyle(.plain).font(.system(size: TextSize.reading)).foregroundStyle(Palette.ink).focused($focused)
        .onKeyPress(keys: [.downArrow, .upArrow, .return, .escape], action: pick)
      // Leave one stable trailing slot. A slow result must not nudge a long query
      // while it is being typed or move the clear button away from the pointer.
      ZStack(alignment: .trailing) {
        if loading { DelayedProgress(size: .mini, label: L10n.searching) }
      }
      .frame(width: 16)
      if !store.timelineSearch.isEmpty {
        Button {
          store.timelineSearch = ""
          focused = true
        } label: {
          PhIcon("x", size: 12).foregroundStyle(Palette.muted)
            .frame(width: 24, height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain).help(L10n.clearSearch).accessibilityLabel(L10n.clearSearch)
        .padding(.vertical, -3).padding(.trailing, -6)
      }
    }
    .padding(.horizontal, 12).padding(.vertical, 12)
    .readingField(focused: focused)
  }

  /// 每一项平时写能筛什么，选了就写选中的值。
  private func filterBar(_ result: Results?) -> some View {
    @Bindable var reading = self.reading
    let filter = reading.filter
    let found = result?.filter == filter ? result?.records.map(\.source) ?? [] : []
    let options = SourceInfo.searchSources(sources + found + [filter.source].compactMap { $0 }, catalog: store.capture.sources)
    return FlowLayout(spacing: 8) {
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
      SearchProjectChip(projects: store.projects, project: $reading.filter.project)
      // 有了重点才出现；开着时一直在，否则删掉最后一个重点后筛选还在、开关却没了，结果一直是空的。
      if reading.hasMarks || reading.markedOnly {
        Button { reading.markedOnly.toggle() } label: {
          FilterChipLabel(title: L10n.text(zh: "只看重点", en: "Marked quotes only"), active: reading.markedOnly, menu: false)
        }
        .accessibilityAddTraits(reading.markedOnly ? .isSelected : [])
      }
      if filter.isActive || reading.markedOnly {
        Button(L10n.text(zh: "清除筛选", en: "Clear filters"), action: reading.clearFilters)
        .foregroundStyle(Palette.muted).font(.system(size: TextSize.meta)).padding(.leading, 4)
      }
    }
    .menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain)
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

  @ViewBuilder private func content(_ result: Results?) -> some View {
    if let openError {
      Text(openError).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.attention)
        .padding(.horizontal, TimelineReadingLayout.edge)
        .transition(.notice)
    }
    if let result, result.query == query, result.filter == reading.filter {
      if result.showsLocalScope {
        FlowLayout(spacing: 12, lineSpacing: 4) {
          Text(L10n.text(zh: "这次只查了这台 Mac 上的原文。", en: "Only records on this Mac were searched."))
            .foregroundStyle(Palette.muted)
          Button(L10n.text(zh: "联网后再查", en: "Search again when connected"), action: searchAgain)
            .buttonStyle(.accentLink).disabled(loading)
        }
        .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        .padding(.horizontal, TimelineReadingLayout.edge)
      }
      if result.incomplete != nil, result.missingFirstPage { retryMissing(result) }
      results(result)
      if result.incomplete != nil {
        if !result.missingFirstPage { retryMissing(result) }
      } else if result.hasMore {
        Button(L10n.loadMoreResults) {
          resultAction = Task { await load(query, filter: result.filter, previous: result, request: request) }
        }
          .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).disabled(loading)
          .padding(.horizontal, TimelineReadingLayout.edge)
      }
    } else if let loadError {
      ReadingNote(readingScale: readingScale, text: loadError, tone: .problem) { retry += 1 }
        .padding(.horizontal, TimelineReadingLayout.edge)
    } else if let result, result.filter == reading.filter {
      // 打字时上一次的结果只占位，不能点。新命中一到就显示。
      results(result).opacity(0.45).disabled(true).allowsHitTesting(false).accessibilityHidden(true)
    }
  }

  private func searchAgain() {
    guard !loading, reading.restartLocalSearch(query: query, revision: store.revision, binding: store.api.currentBinding) else { return }
    retry += 1
    focused = true
  }

  @ViewBuilder private func retryMissing(_ result: Results) -> some View {
    if let missing = result.incomplete {
      ReadingNote(readingScale: readingScale, text: missing.message, tone: .problem) {
        if result.offline, result.rows.isEmpty { searchAgain(); return }
        resultAction = Task { await load(result.query, filter: result.filter, previous: result, request: request) }
      }
      .disabled(loading)
      .padding(.horizontal, TimelineReadingLayout.edge)
    }
  }

  private func results(_ result: Results) -> some View {
    VStack(alignment: .leading, spacing: 20) {
      // 整句提问时关键词常常一条都对不上，回答已经说了找没找到，不再多写一句。
      if let message = result.emptyMessage, asking.turns.isEmpty {
        VStack(alignment: .leading, spacing: 8) {
          ReadingNote(readingScale: readingScale, text: message, retry: result.offline ? searchAgain : nil)
          let retryTerms = result.retryTerms
          if loadError == nil, !retryTerms.isEmpty {
            FlowLayout(spacing: 12, lineSpacing: 4) {
              Text(L10n.text(zh: "只搜", en: "Search only for")).foregroundStyle(.secondary).accessibilityHidden(true)
              ForEach(retryTerms, id: \.self) { term in
                Button(term) { search(term) }
                  .buttonStyle(.accentLink)
                  .accessibilityLabel(L10n.text(zh: "只搜「\(term)」", en: "Search only for “\(term)”"))
              }
            }
            .font(.system(size: TextSize.scaled(TextSize.body, readingScale)))
          }
        }
        .disabled(loading)
        .padding(.horizontal, TimelineReadingLayout.edge)
      }
      LazyVStack(alignment: .leading, spacing: 0) {
        ForEach(result.rows) { row in
          resultRow(row, result: result)
        }
      }
      .id(result.query)
      .transition(.opacity)
    }
  }

  @ViewBuilder private func resultRow(_ row: SearchResultRow, result: Results) -> some View {
    let selected = picked == row.id
    switch row {
    case .day(let day):
      TimelineDayHeading(day: day)
        .padding(.horizontal, TimelineReadingLayout.edge).padding(.top, row.id == result.rows.first?.id ? 0 : 32).padding(.bottom, 4)
    case .segment(let item, let day):
      let key = item.timelineRowKey
      TimelineSegmentRow(day: day, item: item,
                         projectName: result.labeledProjectDays.contains(TimelineDay.key(day)) ? store.project(item.projectId)?.name : nil,
                         highlight: result.query, selected: selected, expanded: reading.expanded == key) { toggle(item) }
    case .excerpt:
      excerpt(row, query: result.query)
    case .more(let key, let matches):
      let expanded = reading.revealedMatches.contains(key)
      let short = matches.count <= 4
      if expanded {
        let quotes = ForEach(matches) { match in
          excerpt(match, query: result.query).id(match.id)
        }
        if short {
          // 一组只裁一次，这样两行的摘录也能跟着按钮展开。
          VStack(alignment: .leading, spacing: 0) { quotes }
            .transition(.modifier(active: SearchExcerptReveal(progress: 0), identity: SearchExcerptReveal(progress: 1)))
        } else {
          quotes
        }
      }
      SearchDisclosure(count: matches.count, expanded: expanded, selected: selected) {
        // 只让短组的按钮跟着原话下移。较长的组和键盘浏览直接定位。
        let animate = short && !Motion.keyboardInput && !LiveScroll.active
        Motion.animate(animate ? Motion.standard : nil) { toggleMatches(row) }
      }
      // ForEach 的行标识也涵盖前面的摘录。窄窗里要单独把收起按钮滚进视野。
      .id(ScrollAnchor.disclosure(row.id))
    case .record(let record):
      RecordRow(record: record, run: nil, selected: selected, expanded: false,
                search: true, snippet: SearchResultRow.snippet(record, query: result.query), highlight: result.query) {
        open(record, query: result.query)
      }
        .accessibilityHint(L10n.goToTimeline)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .disabled(openingRecord != nil)
    }
  }

  @ViewBuilder private func excerpt(_ row: SearchResultRow, query: String) -> some View {
    if case .excerpt(let record, let snippet, _) = row {
      SearchExcerptRow(snippet: snippet, selected: picked == row.id) { open(record, query: query) }
        .disabled(openingRecord != nil)
    }
  }

  private func toggle(_ item: DayDiary.Item) {
    let key = item.timelineRowKey
    reading.expanded = reading.expanded == key ? nil : key
  }

  private func visibleRows(_ result: Results) -> [SearchResultRow] {
    SearchResultRow.showingMatches(in: result.rows, expanded: reading.revealedMatches)
  }

  private func toggleMatches(_ row: SearchResultRow) {
    guard case .more(let key, let matches) = row else { return }
    let reading = self.reading
    if reading.revealedMatches.remove(key) != nil {
      if matches.contains(where: { $0.id == picked }) { picked = nil }
    } else {
      reading.revealedMatches.insert(key)
      // 按钮移到了组尾。键盘留在预览末行，下一次按 ↓ 就是第一条新匹配。
      if picked == row.id {
        picked = result?.rows.last { row in
          if case .excerpt(_, _, let segment) = row { return segment == key }
          return false
        }?.id
      }
    }
  }

  /// 空着的搜索框下面：点一下再搜一次。
  @ViewBuilder private var recentSearches: some View {
    if !store.recentSearches.isEmpty {
      VStack(alignment: .leading, spacing: 0) {
        ForEach(store.recentSearches, id: \.self) { text in
          RecentSearchRow(text: text, selected: picked == text) { search(text) }
        }
        Button(L10n.text(zh: "清除", en: "Clear")) { store.recentSearches = [] }
          .buttonStyle(.plain).foregroundStyle(Palette.muted).font(.system(size: TextSize.meta))
          .padding(.leading, TimelineReadingLayout.edge + 36).padding(.top, 8)
          .accessibilityLabel(L10n.text(zh: "清除最近搜过的词", en: "Clear recent searches"))
      }
    }
  }

  private func search(_ text: String) {
    lastInput = text
    store.timelineSearch = text
    focused = true
  }

  // MARK: 键盘

  /// 能用键盘选的行，从上到下。
  private var choices: [String] {
    if reading.markedOnly { return [] }
    if query.isEmpty && !reading.filter.isActive { return store.recentSearches }
    guard let result, result.query == query, result.filter == reading.filter else { return [] }
    return visibleRows(result).compactMap { if case .day = $0 { nil } else { $0.id } }
  }

  private func pick(_ press: KeyPress) -> KeyPress.Result {
    // 拼音还没上屏时，方向键、回车和 Esc 归输入法。
    if NSApp.windows.contains(where: { ($0.firstResponder as? NSTextView)?.hasMarkedText() == true }) { return .ignored }
    if press.key == .return, press.modifiers.contains(.command) {
      askQuestion()
      return .handled
    }
    let choices = self.choices, at = picked.flatMap(choices.firstIndex)
    switch press.key {
    case .downArrow:
      guard !choices.isEmpty else { return .ignored }
      picked = choices[min((at ?? -1) + 1, choices.count - 1)]
    case .upArrow:
      guard let at else { return .ignored }
      picked = at == 0 ? nil : choices[at - 1]
    case .return:
      // 一条都没搜到时“问一问”那一行是选中的，回车就问。
      guard let at else {
        guard askArmed(result, scope: askScope) else { return .ignored }
        askQuestion()
        return .handled
      }
      activate(choices[at])
    default:
      if at != nil { picked = nil }
      else if !store.timelineSearch.isEmpty { store.timelineSearch = "" }
      else { return .ignored }
    }
    return .handled
  }

  private func activate(_ id: String) {
    guard let row = result.map(visibleRows)?.first(where: { $0.id == id }) else { return search(id) }
    switch row {
    case .day: break
    case .segment(let item, _): Motion.animate { toggle(item) }
    case .more: toggleMatches(row)
    case .excerpt(let record, _, _), .record(let record):
      if openingRecord == nil { open(record, query: query, returnToHit: id) }
    }
  }

  private func reveal(_ id: String?, in scroll: ScrollViewProxy) {
    guard let id else { return }
    guard let rows = result.map(visibleRows), let at = rows.firstIndex(where: { $0.id == id }) else {
      return AccessibilityNotification.Announcement(id).post()
    }
    // 一天的第一行连同日期一起露出来。
    if at > 0, case .day = rows[at - 1] { scroll.scrollTo(rows[at - 1].id) }
    if case .more = rows[at] { scroll.scrollTo(ScrollAnchor.disclosure(id)) }
    else { scroll.scrollTo(id) }
    AccessibilityNotification.Announcement(rows[at].spoken(expanded: reading.revealedMatches)).post()
  }

  private func open(_ record: HistoryRecord, query: String, returnToHit: String? = nil) {
    guard let result, result.query == query, self.query == query, result.filter == reading.filter else { return }
    resultAction?.cancel()
    if !query.isEmpty { store.rememberSearch(query) }
    let focus = query.isEmpty && result.filter.project == nil ? nil : RecordSearchFocus(
      version: record.participantMatch?.revisionId ?? record.id, query: query, project: result.filter.project,
      participantLine: record.participantMatch?.lineIndex)
    resultAction = Task {
      guard !Task.isCancelled, result.revision == store.revision, result.binding == store.api.currentBinding else { return }
      await showRecord(record, search: focus, returnToHit: returnToHit)
    }
  }

  private func reset(_ key: QueryKey) async {
    resultAction?.cancel()
    let id = UUID()
    request = id
    let reading = self.reading
    if let page = reading.result, page.binding != key.binding || page.revision != key.revision { reading.result = nil }
    let result = reading.result
    if key.markedOnly {
      picked = nil
      reading.returnToHit = nil
      loading = false
      openingRecord = nil
      return
    }
    if let result, result.query == key.text, result.filter == key.filter, result.refresh == key.refresh {
      loading = false
      loadError = nil
      openingRecord = nil
      lastInput = key.text
      return
    }
    // 结果原样留着时还在补的项目名接着补；要重搜了才停。
    labeling?.cancel()
    // 数据变了重读时（结果已清空）留着展开的那段；换了关键词或筛选才收起。
    if result.map({ $0.query != key.text || $0.filter != key.filter }) ?? (key.text.isEmpty && !key.filter.isActive) { reading.expanded = nil }
    if result?.filter != key.filter || key.text.isEmpty && !key.filter.isActive { reading.result = nil }
    loadError = nil
    openError = nil
    openingRecord = nil
    loading = false
    picked = nil
    reading.returnToHit = nil
    reading.revealedMatches.removeAll()
    guard !key.text.isEmpty || key.filter.isActive else { lastInput = ""; return }
    guard key.binding != nil else { loadError = L10n.Settings.settingsRequestFailed; return }
    // 只合并连续输入。选最近的搜索、改筛选或重试已经确定了要查什么。
    if lastInput != key.text {
      lastInput = key.text
      do { try await Task.sleep(for: .milliseconds(240)) }
      catch { return }
    }
    await load(key.text, filter: key.filter, previous: nil, request: id, expected: key.binding)
    // 停下来看结果了才算搜过，边打边出的半截词不记。
    guard !key.text.isEmpty, let shown = self.result, shown.query == key.text, !shown.rows.isEmpty,
          (try? await Task.sleep(for: .seconds(2))) != nil else { return }
    store.rememberSearch(key.text)
  }

  private func load(_ text: String, filter: TimelineSearchReading.Filter, previous: Results?, request id: UUID,
                    expected: HubBinding.Route? = nil) async {
    let reading = self.reading
    let revision = store.revision, refresh = store.contentRefresh
    guard let binding = previous?.binding ?? expected else { return }
    func current() -> Bool {
      !Task.isCancelled && id == request && query == text && self.reading === reading && reading.filter == filter &&
        !reading.markedOnly && store.section == .search && revision == store.revision && refresh == store.contentRefresh &&
        binding == store.api.currentBinding
    }
    guard current(), !loading else { return }
    if let previous {
      guard previous.query == text, previous.filter == filter, previous.revision == revision,
            previous.refresh == refresh, previous.binding == binding else { return }
    }
    loading = true
    loadError = nil
    defer { if id == request { loading = false } }
    let dataSource = store.dataSource
    let local = previous == nil ? try? await TimelineSearchBatch.localSyncPage(text, filter: filter, using: dataSource) : nil
    guard current() else { return }
    if let local {
      reading.result = TimelineSearchBatch(timeline: nil, records: local, incomplete: nil)
        .appending(to: nil, query: text, filter: filter, revision: revision, refresh: refresh,
                   binding: binding, labeledDays: [])
    }
    do {
      let batch = try await TimelineSearchBatch.read(previous: previous, hasText: !text.isEmpty,
        timeline: { try await TimelineSearchBatch.segmentPage(text, filter: filter, cursor: $0, using: dataSource) },
        records: { try await TimelineSearchBatch.recordPage(text, filter: filter, cursor: $0, using: dataSource) })
        .includingLocal(local)
      guard current() else { return }
      // 每天要不要标项目名，要看那一整天的段，得把那几天的时间线都读一遍；后台一次只处理一个请求，结果跨十几天时要多等好几秒
      // （2026-12-07 实测 4 秒）。所以先用搜到的段判断、马上给结果，没把握的那几天读完再补上项目名。
      let days = localTimelineGroups(batch.timeline?.days ?? [])
      var labeledDays = previous?.labeledProjectDays ?? []
      for day in days where TimelineProjectLabels.showsNames(in: day.items) { labeledDays.insert(day.date) }
      let unsure = days.filter { !labeledDays.contains($0.date) }
      // 加载更多期间上一页补上的项目名也带上，不被这一页覆盖掉。
      if previous != nil, let shown = reading.result, shown.query == text, shown.filter == filter {
        labeledDays.formUnion(shown.labeledProjectDays)
      }
      let next = batch.appending(to: previous, query: text, filter: filter, revision: revision, refresh: refresh,
                                 binding: binding, labeledDays: labeledDays)
      // 新命中到达时直接读，追加结果仍在原位淡入。
      withAnimation(previous == nil ? nil : Motion.standard) { reading.result = next }
      guard !unsure.isEmpty else { return }
      labeling = Task {
        var more = Set<String>()
        // 只认结果本身：切到“只看重点”再切回来，结果原样留着，项目名接着补。
        for day in unsure {
          guard !Task.isCancelled, let date = TimelineDay.date(day.date) else { return }
          guard let items = try? await dataSource.diary(date)?.detail?.items else { continue }
          if TimelineProjectLabels.showsNames(in: items) { more.insert(day.date) }
        }
        guard !Task.isCancelled, !more.isEmpty, revision == store.revision, binding == store.api.currentBinding,
              let shown = reading.result, shown.query == text, shown.filter == filter else { return }
        Motion.animate { reading.result?.labeledProjectDays.formUnion(more) }
      }
    } catch is CancellationError {
    } catch {
      guard current() else { return }
      reading.result = nil
      loadError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }

  /// 搜索框下面的“问一问”：有词就出现；这一句已经问过、回答就在下面时不再重复。
  private func showsAsk(_ scope: AskScope) -> Bool {
    !query.isEmpty && (asking.scope != scope || asking.turns.first?.question != query)
  }

  /// 这一句搜完一条都没有：“问一问”选中，回车就问（2026-12-11 用户确认）。有结果时它不抢回车。
  private func askArmed(_ result: Results?, scope: AskScope) -> Bool {
    guard showsAsk(scope), !loading, loadError == nil, picked == nil,
          let result, result.query == query, result.filter == reading.filter else { return false }
    return scope.armsAsk(hasNoMatches: result.noMatches)
  }

  private func askQuestion() {
    let scope = askScope
    guard scope.allowsAsk, !query.isEmpty, !asking.busy else { return }
    picked = nil
    asking.ask(query, followUp: false, scope: scope, api: store.api)
  }

  /// 和点搜索结果一样：切到那天的详细档，展开并定位那条记录的那一版。
  private func openCitation(_ item: AskEvidence) {
    guard openingRecord == nil, asking.scope == askScope else { return }
    if reading.markedOnly {
      guard let id = item.markId, let binding = store.api.currentBinding else { return }
      store.path.append(.markedQuote(record: item.recordId, link: .init(id: id, binding: binding)))
      return
    }
    let scope = askScope
    resultAction?.cancel()
    resultAction = Task {
      do {
        let detail = try await store.dataSource.record(item.recordId)
        try Task.checkCancellation()
        guard scope == askScope, asking.scope == scope else { return }
        guard let focus = item.focus(in: detail) else {
          openError = L10n.recordNotFound
          return
        }
        await showRecord(detail.record, search: focus)
      } catch is CancellationError {
      } catch {
        openError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      }
    }
  }

  private func showRecord(_ record: HistoryRecord, search: RecordSearchFocus?, returnToHit: String? = nil) async {
    if record.syncPreview {
      reading.returnToHit = returnToHit
      store.path.append(.reviewRecord(record.id))
      return
    }
    guard openingRecord == nil, let binding = store.api.currentBinding else { return }
    let revision = store.revision
    let id = request
    let text = query
    let filter = reading.filter
    openingRecord = record.id
    openError = nil
    defer { if id == request { openingRecord = nil } }
    do {
      let day = try await store.dataSource.timelineDay(for: record)
      try Task.checkCancellation()
      guard id == request, query == text, self.reading.filter == filter, store.section == .search,
            revision == store.revision, binding == store.api.currentBinding else { return }
      reading.returnToHit = returnToHit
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

/// 搜索框下面的一整行：把整句交给 AI 查原话作答。
/// 选中（一条都没搜到，回车就是问）时和其他选中行一样铺主题色浅底、提示回车；平时提示 ⌘↩。
struct SearchAskRow: View {
  let query: String
  let armed: Bool
  let busy: Bool
  let allowsAsk: Bool
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: 8) {
        PhIcon("sparkle", size: 16).foregroundStyle(Palette.muted)
        (Text(AskText.askPrefix).foregroundStyle(Palette.muted) + Text(query).foregroundStyle(Palette.ink))
          .font(.system(size: TextSize.reading)).lineLimit(1).truncationMode(.tail)
        Spacer(minLength: 12)
        if allowsAsk {
          Text(armed ? "↩" : "⌘↩").font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
            .accessibilityHidden(true)
        }
      }
      .padding(.horizontal, 12).frame(minHeight: 32)
      .background { ReadingRowBackground(selected: armed, hovering: hovering && allowsAsk) }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .keyboardShortcut(.return, modifiers: .command)
    .disabled(busy || !allowsAsk)
    .hoverState($hovering)
    .help(allowsAsk ? L10n.text(zh: "整句提问，回答附原话出处", en: "Ask in a full sentence; answers cite original records") : AskText.scopeProject)
    .accessibilityLabel(AskText.askPrefix + query)
    .accessibilityAddTraits(armed ? .isSelected : [])
    .animation(Motion.quick, value: armed)
  }
}

struct SearchProjectChip: View {
  let projects: [Project]
  @Binding var project: String?

  var body: some View {
    if !projects.isEmpty {
      let (recent, older) = Project.byRecency(projects, now: .now)
      Menu {
        Picker(L10n.project, selection: $project) {
          Text(L10n.text(zh: "全部项目", en: "All projects")).tag(String?.none)
          ForEach(recent + older) { Text($0.name).tag(String?.some($0.id)) }
        }
        .pickerStyle(.inline).labelsHidden()
      } label: {
        FilterChipLabel(title: projects.first { $0.id == project }?.name ?? L10n.project, active: project != nil)
      }
    }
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
      Text(title).fixedSize(horizontal: false, vertical: true)
      if menu { PhIcon("caret-down", size: 12) }
    }
    .font(.system(size: TextSize.meta, weight: active ? .semibold : .medium))
    .foregroundStyle(active ? accent : Palette.muted)
    .padding(.horizontal, 12).padding(.vertical, 4).frame(minHeight: 24)
    .background { ReadingRowBackground(selected: active, hovering: hovering) }
    .contentShape(Rectangle())
    .hoverState($hovering)
  }
}

/// 搜索结果从上到下的每一行，画面和键盘用同一份。
enum SearchResultRow: Identifiable {
  case day(Date)
  /// 一段活动和它在哪天。
  case segment(DayDiary.Item, Date)
  /// 命中的原话收在它所属的那段下面，同一件事不列两遍。
  case excerpt(HistoryRecord, [SearchSnippet.Fragment], segment: String)
  case more(segment: String, matches: [SearchResultRow])
  case record(HistoryRecord)

  var id: String {
    switch self {
    case .day(let day): "day/" + TimelineDay.key(day)
    case .segment(let item, _): "segment/" + item.timelineRowKey
    case .excerpt(let record, _, let segment): "excerpt/\(segment)/\(record.id)"
    case .more(let segment, _): "more/" + segment
    case .record(let record): "record/" + record.id
    }
  }

  /// 键盘选中时由旁白念出来。
  @MainActor func spoken(expanded: Set<String>) -> String {
    switch self {
    case .day(let day): Fmt.date(day)
    case .segment(let item, _): item.title
    case .excerpt(_, let snippet, _): snippet.map(\.text).joined()
    case .more(let segment, let matches): SearchDisclosure.label(matches.count, expanded: expanded.contains(segment))
    case .record(let record): RecordText.title(record, appShown: true)
    }
  }

  static func showingMatches(in rows: [SearchResultRow], expanded: Set<String>) -> [SearchResultRow] {
    guard !expanded.isEmpty else { return rows }
    return rows.flatMap { row -> [SearchResultRow] in
      if case .more(let key, let matches) = row, expanded.contains(key) { return matches + [row] }
      return [row]
    }
  }

  static func rows(segments: [HubAPI.TimelineResult.Day], records: [HistoryRecord], query: String) -> [SearchResultRow] {
    let segments = Dictionary(uniqueKeysWithValues: localTimelineGroups(segments).map { ($0.date, $0.items) })
    let records = Dictionary(grouping: records) { TimelineDay.key($0.start) }
    return Set(segments.keys).union(records.keys).sorted(by: >).flatMap { date -> [SearchResultRow] in
      guard let day = TimelineDay.date(date) else { return [] }
      let items = segments[date] ?? [], found = records[date] ?? []
      // A title-only hit still needs its own row. Assign a shared quote to the
      // first visible activity, so keyboard navigation visits it only once.
      var owner: [String: String] = [:]
      for item in items {
        for id in item.recordIds ?? [] where owner[id] == nil { owner[id] = item.timelineRowKey }
      }
      var excerpts: [String: [SearchResultRow]] = [:], standalone: [SearchResultRow] = []
      for record in found {
        if let key = owner[record.id], let snippet = snippet(record, query: query) {
          excerpts[key, default: []].append(.excerpt(record, snippet, segment: key))
        } else { standalone.append(.record(record)) }
      }
      var rows: [SearchResultRow] = [.day(day)]
      for item in items {
        rows.append(.segment(item, day))
        guard let matches = excerpts[item.timelineRowKey] else { continue }
        let preview = matches.prefix(3)
        rows += preview
        let rest = matches.dropFirst(preview.count)
        if !rest.isEmpty { rows.append(.more(segment: item.timelineRowKey, matches: Array(rest))) }
      }
      return rows + standalone
    }
  }

  static func snippet(_ record: HistoryRecord, query: String) -> [SearchSnippet.Fragment]? {
    if let match = record.participantMatch {
      return SearchSnippet.forSearchResult(match.text, query: query) ?? SearchSnippet.browsingPreview(match.text)
    }
    let raw = record.body ?? record.searchSnippet.map { $0.before + $0.match + $0.after } ?? ""
    // OCR lines often come from unrelated columns. Select the hit before flattening whitespace.
    if !query.isEmpty, ["mac.screen", "windows.screen"].contains(record.source), record.corrects == nil {
      if record.body == nil {
        // A truncated remote excerpt has already lost the line breaks.
        return SearchSnippet.forSearchResult(record.title, query: query)
          ?? record.searchSnippet.flatMap { SearchSnippet.forSearchResult($0.match, query: query) }
      }
      guard let hit = SearchSnippet.hitRange(in: raw, query: query) else { return nil }
      let line = raw[raw.lineRange(for: hit.lowerBound..<hit.lowerBound)]
      return SearchSnippet.forSearchResult(String(line), query: query)
    }
    let source = excerptSource(record)
    if query.isEmpty, record.body != nil, AgentTools.session(source: source) != nil {
      // A short question is often the best way to recognize the task. Never run the answer into it.
      let turns = SessionDialogue.turns(raw, record: record)
      let first = turns.first { $0.speaker == "我" && $0.range.length > 0 } ?? turns.first { $0.range.length > 0 }
      return SearchSnippet.browsingPreview(first.map { (raw as NSString).substring(with: $0.range) } ?? raw)
    }
    let body = spokenExcerptText(record, raw: raw)
    // 只摘命中的那一次发言：去掉标记后把两个人的话接成一句，读起来像同一个人说的。
    let turns = record.body == nil ? [] : SpokenExcerpt.turns(raw, source: source, record: record)
    if !query.isEmpty, !turns.isEmpty {
      let phrase = query.split(whereSeparator: \.isWhitespace).joined(separator: " ")
      let whole = turns.first { $0.range(of: phrase, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
      if let hit = whole.flatMap({ SearchSnippet.forSearchResult($0, query: query) })
        ?? turns.lazy.compactMap({ SearchSnippet.forSearchResult($0, query: query) }).first { return hit }
    }
    if !query.isEmpty, let hit = SearchSnippet.forSearchResult(body, query: query) { return hit }
    // 命中的是群名、对方名字，或录音里已经去掉的说话人名字时，仍写出这条记录说了什么。
    let hitInMarker = !query.isEmpty && raw != body && SearchSnippet.forSearchResult(raw, query: query) != nil
    return query.isEmpty || ChatMessage.chat(record) != nil || hitInMarker ? SearchSnippet.browsingPreview(turns.first { $0.count >= 10 } ?? body) : nil
  }

  /// 正文按哪种来源的格式读。手写的修正保持原样；改一句只换了一行，正文仍是录音转写。
  private static func excerptSource(_ record: HistoryRecord) -> String {
    if case .object(let extra)? = record.context?["extra"] {
      for key in ["conversation_line_correction", ConversationSpeaker.metadataKey] {
        if case .object? = extra[key] { return "mac.audio" }
      }
    }
    return record.corrects == nil ? record.source : "manual.correction"
  }

  private static func spokenExcerptText(_ record: HistoryRecord, raw: String) -> String {
    let source = excerptSource(record)
    guard record.body == nil, let remote = record.searchSnippet else {
      return SpokenExcerpt.removingMarkers(raw, source: source)
    }
    // Remote excerpts have already lost their line breaks. Only the uncropped start
    // and well-defined remnants at the clipping edges can identify a speaker marker.
    let clippedStart = remote.before.hasPrefix("…")
    let clippedEnd = remote.after.hasSuffix("…")
    var text = SpokenExcerpt.removingMarkers(raw, source: source, startsAtBody: !clippedStart)
    if AgentTools.session(source: source) != nil {
      if clippedStart {
        text = text.replacingOccurrences(of: #"^…(?:AI|I|我)?\][ \t]+"#, with: "…", options: .regularExpression)
      }
      if clippedEnd {
        text = text.replacingOccurrences(of: #"(?<!\S)\[(?:A|AI|我)…$"#, with: "…", options: .regularExpression)
      }
    } else if AudioSource.isAudio(source) {
      if clippedStart {
        text = text.replacingOccurrences(of: #"^…[0-9]{2}:[0-9]{2}\][ \t]*(?:我|对方(?: *[0-9]+)?|其他人|说话人未确认)[：:][ \t]*"#,
                                         with: "…", options: .regularExpression)
      }
      if clippedEnd {
        text = text.replacingOccurrences(of: #"(?<!\S)\[[0-9]{2}:[0-9]{2}:[0-9]{0,2}…$"#,
                                         with: "…", options: .regularExpression)
      }
    }
    return text
  }
}

enum SpokenExcerpt {
  /// 一次次发言，不带标记；同一个人接连说的算一次。没有标记时为空。
  static func turns(_ text: String, source: String, record: HistoryRecord? = nil) -> [String] {
    var turns: [(speaker: String?, text: String)] = []
    func add(_ speaker: String?, _ words: String) {
      let words = words.split(whereSeparator: \.isWhitespace).joined(separator: " ")
      if words.isEmpty { return }
      if let last = turns.last, last.speaker == speaker { turns[turns.count - 1].text = last.text + " " + words }
      else { turns.append((speaker, words)) }
    }
    if AgentTools.session(source: source) != nil {
      for turn in SessionDialogue.turns(text, record: record) { add(turn.speaker, (text as NSString).substring(with: turn.range)) }
    } else if AudioSource.isAudio(source) {
      var marked = false
      for line in text.split(whereSeparator: \.isNewline).map(String.init) {
        if let mark = line.prefixMatch(of: #/\s*(?:\[\d\d:\d\d(?::\d\d)?\][ \t]*([^\[\]…：:]{1,24})|(我|对方(?: *\d+)?|其他人|说话人未确认))[：:]/#) {
          marked = true
          add(String(mark.1 ?? mark.2 ?? ""), String(line[mark.range.upperBound...]))
        } else { add(turns.last?.speaker, line) }
      }
      if !marked { return [] }
    }
    return turns.map(\.text)
  }

  static func removingMarkers(_ text: String, source: String, startsAtBody: Bool = true) -> String {
    let pattern: String
    if AgentTools.session(source: source) != nil {
      // Match the turn boundaries used by SessionDialogue.
      let start = startsAtBody ? #"(?:\A|(?<=\n\n))"# : #"(?<=\n\n)"#
      pattern = start + #"\[(?:我|AI)\] "#
    } else if AudioSource.isAudio(source) {
      let start = startsAtBody ? #"(?m)^"# : #"(?<=\n)"#
      pattern = start + #"\[[0-9]{2}:[0-9]{2}:[0-9]{2}\][ \t]*[^\[\]…：:\r\n]+[：:][ \t]*"#
    } else {
      return text
    }
    return text.replacingOccurrences(of: pattern, with: "", options: .regularExpression)
  }
}

private struct RecentSearchRow: View {
  let text: String
  let selected: Bool
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      // 图标和文字跟搜索框里的对齐。
      HStack(spacing: 8) {
        PhIcon("clock-counter-clockwise", size: 16).foregroundStyle(Palette.muted)
        Text(text).font(.system(size: TextSize.reading)).foregroundStyle(Palette.ink).lineLimit(1)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, TimelineReadingLayout.edge + 12).frame(minHeight: 36)
      .background { ReadingRowBackground(selected: selected, hovering: hovering) }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

private struct SearchDisclosure: View {
  @Environment(\.readingScale) private var readingScale
  let count: Int
  let expanded: Bool
  let selected: Bool
  let action: () -> Void
  @State private var hovering = false

  static func label(_ count: Int, expanded: Bool) -> String {
    if expanded { return L10n.text(zh: "收起", en: "Show fewer") }
    return L10n.text(zh: "另有 \(count) 条匹配", en: count == 1 ? "1 more match" : "\(count) more matches")
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 6) {
        DisclosureChevron(expanded: expanded, size: 12, sideways: true)
        StackedPages(count: count, expanded: expanded)
        Text(Self.label(count, expanded: expanded))
          .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
          .contentTransition(.identity)
      }
      // The row owns this move. When a long group or keyboard action jumps
      // directly to its new position, the icons must not glide over the text.
      .transaction { $0.disablesAnimations = true }
      .foregroundStyle(hovering || selected ? Palette.ink : Palette.muted)
      .frame(minHeight: 32).padding(.horizontal, 8)
      .background { ReadingRowBackground(selected: selected, hovering: hovering) }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .padding(.leading, TimelineReadingLayout.contentInset(readingScale) - 8)
  }
}

/// 原话保持原来的行高，沿组底逐行显露或收起。连点反向时沿原路返回。
private struct SearchExcerptReveal: ViewModifier, Animatable {
  var progress: CGFloat
  var animatableData: CGFloat {
    get { progress }
    set { progress = newValue }
  }

  func body(content: Content) -> some View {
    content.mask { Rectangle().scaleEffect(x: 1, y: min(1, max(0, progress)), anchor: .top) }
  }
}

/// 命中的原话沿用上面一段的正文左缘。
private struct SearchExcerptRow: View {
  @Environment(\.readingScale) private var readingScale
  let snippet: [SearchSnippet.Fragment]
  let selected: Bool
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    let inset = TimelineReadingLayout.contentInset(readingScale)
    Button(action: action) {
      Text(SearchText.attributed(snippet))
        .readingText(Palette.readingBody)
        .lineLimit(2).multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topLeading) {
          Text("“").font(.system(size: TextSize.scaled(24, readingScale), design: .serif))
            .foregroundStyle(Palette.muted)
            .offset(x: -TextSize.scaled(20, readingScale), y: -TextSize.scaled(4, readingScale))
            .accessibilityHidden(true).allowsHitTesting(false)
        }
        .padding(.vertical, 8).padding(.leading, inset).padding(.trailing, TimelineReadingLayout.edge)
        .background { ReadingRowBackground(selected: selected, hovering: hovering) }
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .accessibilityHint(L10n.goToTimeline)
    .padding(.bottom, 8)
  }
}

enum SearchText {
  // Apply matches to the displayed text. Rebuilding it from the raw reply
  // would expose Markdown syntax or discard the link and code attributes.
  static func excerpt(_ text: AttributedString, query: String) -> AttributedString {
    guard !query.isEmpty else { return text }
    let parts = SearchSnippet.highlight(String(text.characters), query: query)
    var result = text
    var cursor = result.startIndex
    for part in parts {
      let next = result.characters.index(cursor, offsetBy: part.text.count)
      if part.isMatch {
        result[cursor..<next].backgroundColor = Palette.searchMark
        result[cursor..<next].foregroundColor = Palette.ink
      }
      cursor = next
    }
    return result
  }

  static func mark(_ value: String) -> AttributedString {
    var text = AttributedString(value)
    text.foregroundColor = Palette.ink
    text.backgroundColor = Palette.searchMark
    return text
  }

  static func attributed(_ fragments: [SearchSnippet.Fragment]) -> AttributedString {
    var result = AttributedString()
    for fragment in fragments {
      result.append(fragment.isMatch ? mark(fragment.text) : AttributedString(fragment.text))
    }
    return result
  }
}
