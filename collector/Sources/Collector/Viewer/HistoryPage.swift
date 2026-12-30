import AppKit
import SwiftUI
import CollectorCore

/// 时间线的详细视图：按事项或应用聚合活动，展开后显示原始记录。
struct HistoryPage<Header: View>: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  private typealias LoadKey = HistoryPageReading.LoadKey

  @Environment(ViewerStore.self) private var store
  @Bindable var reading: HistoryPageReading
  @FocusState private var listFocused: Bool
  @State private var picked: String?
  @State private var scrollTarget: String?
  @State private var isScrolling = false
  @State private var measuringRow: String?
  /// 要滚到的那句聊天。每句话读到正文才出现，出现后再滚过去。
  @State private var awaitedMessage: String?

  let day: Date
  let diary: DayDiary?
  let dayRecords: [HistoryRecord]?
  let dayError: String?
  let refresh: Int
  let retryDay: () -> Void
  @ViewBuilder let header: (HistoryDayStats?) -> Header

  private var activity: Loader<HistoryPageReading.Activity> { reading.activity }
  private var loadedKey: LoadKey? { get { reading.loadedKey } nonmutating set { reading.loadedKey = newValue } }
  private var selection: HistoryPageReading.Selection? { get { reading.selection } nonmutating set { reading.selection = newValue } }
  private var expanded: Set<String> { get { reading.expanded } nonmutating set { reading.expanded = newValue } }
  private var brush: ClosedRange<Date>? { get { reading.brush } nonmutating set { reading.brush = newValue } }
  private var lane: Lane? { get { reading.lane } nonmutating set { reading.lane = newValue } }
  private var device: String? { get { reading.device } nonmutating set { reading.device = newValue } }

  /// 列表要用的几份整理结果。滚动、悬停时外层会反复重算，记录和筛选没变就直接用上次的（2026-12-07 实测一天上千条记录时每次重算都会掉帧）。
  @State private var derived = HistoryDerivedCache()
  private var derivation: HistoryDerivedCache.Output {
    derived.output(for: .init(dayRecords: dayRecords, activity: activity.value, lane: lane, device: device, brush: brush))
  }
  private var records: [HistoryRecord] { derivation.records }
  private var segments: [HistorySegment] { activity.value?.segments ?? [] }
  private var conversations: [ConversationRef] { activity.value?.conversations ?? [] }
  private var loadKey: LoadKey {
    LoadKey(refresh: refresh, revision: store.revision, missing: omittedIds.subtracting(dayRecords?.map(\.id) ?? []).sorted())
  }
  private var visible: [HistoryRecord] { derivation.visible }

  /// 定位原文时可查全天的段。列表和详情根据当前筛选显示。
  private var allBlocks: [SegmentBlock] { derivation.allBlocks }
  private var blocks: [SegmentBlock] { derivation.blocks }
  private var omittedIds: Set<String> { Set(diary?.detail?.omittedRecordIds ?? []) }

  private var selectedRecord: String? { if case .record(let id, _)? = selection { return id }; return nil }
  /// 选中项在列表里那一行的 id：合并显示的几条记录用这一行第一条的 id。
  private func selectedRowID() -> String? {
    switch selection {
    case .segment(let id)?: return id
    case .record(let id, _)?:
      guard let block = blocks.first(where: { $0.segment.recordIds.contains(id) }) else { return nil }
      if block.records.count == 1 { return block.id }
      guard expanded.contains(block.id) else { return nil }
      if isChat(block) { return id }
      return RecordRuns.collapse(block.records, conversations: conversations)
        .first(where: { $0.records.contains { $0.id == id } })?.id
    case nil: return nil
    }
  }

  /// 选中一条记录：展开它所在的段并滚过去。
  private func reveal(_ id: String) {
    picked = nil
    // 右侧详情直接出现：它一动，上面的泳道图就要逐帧按新宽度重画整天的记录，实测会连续掉帧。
    selection = .record(id)
    revealRow(id)
  }

  private func revealRow(_ id: String) {
    if let block = allBlocks.first(where: { $0.segment.recordIds.contains(id) }) {
      if block.records.count > 1 { expanded.insert(block.id) }
      // 所在的段被折进"其他 N 段"时，先展开那一组，否则这一行不在列表里、滚不过去。
      for case .minor(let group) in derivation.items where group.contains(where: { $0.id == block.id }) {
        expanded.insert(SegmentListItem.minor(group).id)
      }
      let chat = isChat(block)
      awaitedMessage = chat ? id : nil
      scrollTarget = chat ? block.id : selectedRowID() ?? block.id
    }
  }

  private func isChat(_ block: SegmentBlock) -> Bool {
    block.records.count > 1 && block.records.allSatisfy { ChatMessage.chat($0) != nil }
  }

  var body: some View {
    let target = scrollTarget
    ScrollViewReader { proxy in
      ScrollView {
        dayList.rememberReadingPosition(reading.position, ready: loadedKey == loadKey || dayError != nil,
          onUserScrollChanged: { scrolling in
            isScrolling = scrolling
            if scrolling { cancelReveal() }
          }, onSettled: {
            // 列表换日、折叠行展开和右栏出现都会重排。等这次布局把目标行交给滚动视图再定位。
            guard let target, target == scrollTarget, selection != nil else { return }
            scrollTarget = nil
            // LazyVStack estimates offscreen heights. Check the actual row after the jump.
            measuringRow = target == selectedRowID() ? target : nil
            proxy.scrollTo(target, anchor: .center)
          })
      }
      .onPreferenceChange(HistoryJumpRow.self) { measured in
        // The first reported frame may still be centered before the surrounding
        // rows finish measuring. Only spend the correction on a clipped frame.
        guard let measured, measured.id == measuringRow, measured.clipped else { return }
        measuringRow = nil
        proxy.scrollTo(measured.id, anchor: .center)
      }
      .scrollContentBackground(.hidden)
      .background(Palette.paper)
      .focusable()
      .focused($listFocused)
      .focusEffectDisabled()
      .onAppear { listFocused = true }
      .onKeyPress(keys: [.upArrow, .downArrow, .return, .space], action: navigate)
      .onChange(of: selection) { _, _ in measuringRow = nil }
      .onChange(of: picked) { _, id in
        guard let id else { return }
        Motion.animate(Motion.quick) { proxy.scrollTo(id, anchor: reading.position.isPastTitle ? .center : nil) }
      }
      .onChange(of: listFocused) { _, focused in if !focused { picked = nil } }
      // A row click is not a jump from search or the chart. Let SwiftUI reveal only the
      // clipped part after the inspector takes its width, without centering a visible row.
      .onChange(of: selection == nil) { _, closed in
        if closed { picked = nil; cancelReveal(); return }
        guard store.historyFocus == nil, scrollTarget == nil, awaitedMessage == nil, let id = selectedRowID() else { return }
        proxy.scrollTo(id)
      }
    }
    .inspector(isPresented: Binding(get: { selection != nil }, set: { if !$0, !store.settingsPresented { selection = nil } })) {
      inspector
        .inspectorColumnWidth(min: 300, ideal: 360, max: 520)
        // 检查器打开后要有地方关掉它（以前只能按 Esc，2026-11-10 用户报告）。放在检查器自己的右上角：
        // 放标题栏时，它一出现就把换天和档位按钮往左挤。
        .overlay(alignment: .topTrailing) {
          Button { selection = nil } label: { PhIcon("x", size: 12).frame(width: 24, height: 24).contentShape(Rectangle()) }
            .buttonStyle(.plain).foregroundStyle(Palette.muted)
            .background(Palette.paper.opacity(0.9), in: Circle())
            .padding(12)
            .help(L10n.hideDetails).accessibilityLabel(L10n.hideDetails).keyboardShortcut("i", modifiers: [.command, .option])
        }
    }
    .task(id: dayRecords == nil ? nil : loadKey) {
      guard dayRecords != nil, loadKey != loadedKey else { return }
      await loadActivity(loadKey)
    }
    .onChange(of: store.historyFocus, initial: true) { consumeFocus() }
    .onChange(of: dayError) { consumeFocus() }
    .onChange(of: reading.device) { clearHiddenSelection() }
    .onChange(of: reading.lane) { clearHiddenSelection() }
    .onChange(of: reading.brush) { clearHiddenSelection() }
    .onKeyPress(.escape) {
      if selection != nil { selection = nil; picked = nil; return .handled }
      if picked != nil { picked = nil; return .handled }
      if brush != nil { Motion.animate { brush = nil }; return .handled }
      return .ignored
    }
  }

  private func clearHiddenSelection() {
    picked = nil
    guard device != nil || lane != nil || brush != nil else { return }
    switch selection {
    case .segment(let id) where !blocks.contains(where: { $0.id == id }): selection = nil
    case .record(let id, _) where !visible.contains(where: { $0.id == id }): selection = nil
    default: break
    }
  }

  @ViewBuilder private var inspector: some View {
    switch selection {
    case .segment(let id)?:
      if let block = blocks.first(where: { $0.id == id }) {
        let members = Set(block.records.map(\.id))
        SegmentInspector(block: block, items: (diary?.detail?.reviewedItems ?? []).filter { !members.isDisjoint(with: $0.recordIds ?? []) }).id(id)
      }
    case .record(let id, let search)?:
      // 从段里点进来的记录可以回到那一段。
      let parent = blocks.first { $0.segment.recordIds.contains(id) && $0.records.count > 1 }
      let state = reading.inspector.state(.init(subpage: search.map { id + "/" + $0.version + "/" + $0.query } ?? id)) { RecordReading() }
      RecordInspector(id: id, reading: state, docked: true, back: parent.map { b in .init(title: SegmentText.title(b)) { selection = .segment(b.id) } }, search: search) { _ in
        selection = nil
      }
      .id(selection)
    case nil:
      EmptyView()
    }
  }

  private func cancelReveal() {
    if Calendar.current.isDate(store.reviewDay ?? .now, inSameDayAs: day) { store.historyFocus = nil }
    scrollTarget = nil
    measuringRow = nil
    awaitedMessage = nil
  }

  private func consumeFocus() {
    guard let focus = store.historyFocus, loadedKey == loadKey, dayError == nil, activity.error == nil else { return }
    // 换天时新的一天读好之前，旧的一天还在屏幕上；定位目标留给要去的那一天。
    guard Calendar.current.isDate(store.reviewDay ?? .now, inSameDayAs: day) else { return }
    store.historyFocus = nil
    // 详情已单独打开。列表到得晚时，读者可能已经关掉详情或选了另一条。
    guard selection == .record(focus.record, search: focus.search), !reading.hasFilter else { return }
    picked = nil
    revealRow(focus.record)
  }

  private func loadActivity(_ key: LoadKey) async {
    // 主动跳到原文时，列表整体淡入会把滚动推迟到动画结束，先显示半秒无关的行。
    await activity.run(animated: store.historyFocus == nil) {
      async let missing = store.dataSource.missingRecords(key.missing, from: [])
      let groups: HistoryPageReading.Groups
      if let pending = reading.takeGroups(on: day, key: key, content: store.contentRefresh) {
        groups = try pending.get()
      } else {
        groups = try await store.dataSource.segments(day)
      }
      let extras = try await missing
      try Task.checkCancellation()
      let localExtras = extras.filter { Calendar.current.isDate($0.start, inSameDayAs: day) }
      return HistoryPageReading.Activity(segments: groups.segments, conversations: groups.conversations, missing: localExtras)
    }
    guard !Task.isCancelled else { return }
    loadedKey = key
    if !records.contains(where: { HistoryDeviceFilter.matches($0.device, selection: device) }) { device = nil }
    consumeFocus()
  }

  // MARK: 一天

  private var dayList: some View {
    let derivation = self.derivation
    let blocks = derivation.blocks, records = derivation.records
    return LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
      header(loadedKey != nil && !records.isEmpty
        ? HistoryDayStats(count: derivation.allBlocks.count, activeSeconds: derivation.activeSeconds,
                          start: derivation.firstStart, filtered: reading.hasFilter)
        : nil)
        // 详细档是通栏：页首与下方泳道、活动行共用左右边距，不再单独收窄居中。
        .padding(.horizontal, HistoryLayout.inset).padding(.top, 28).padding(.bottom, 12)
      Section {
        if let error = dayError ?? activity.error {
          TimelineFailureLine(text: error, request: { .init(.timelineLoad) }, retry: retryDay)
            .frame(maxWidth: .infinity).padding(.horizontal, HistoryLayout.inset).frame(height: 240)
        } else if loadedKey == nil || dayRecords == nil {
          Placeholder(kind: .loading).frame(height: 240)
        } else if records.isEmpty {
          Placeholder(kind: .empty("moon-stars", L10n.noRecordsForThisDay), readingScale: readingScale).frame(height: 240)
        } else if blocks.isEmpty {
          Placeholder(kind: .empty("funnel-simple", L10n.noRecordsMatchTheFilters), readingScale: readingScale).frame(height: 200)
        } else {
          // 修饰符加在 ForEach 上会分发给每一行，留白用独立的占位视图。
          Color.clear.frame(height: 8)
          segmentRows(derivation.items, largestRecordCount: derivation.largestRecordCount)
          Color.clear.frame(height: 40)
        }
      } header: {
        if !records.isEmpty { strataHeader }
      }
    }
  }

  private var strataHeader: some View {
    VStack(alignment: .leading, spacing: 8) {
      DayStrata(records: derivation.deviceRecords, chapters: DayStrata.chapters(from: diary, on: day), day: day, selected: selectedRecord,
                brush: $reading.brush, lane: $reading.lane, isScrolling: $isScrolling,
                conversationTitles: derivation.conversationTitles) { r in reveal(r.id) }
      if reading.hasFilter {
        HStack(spacing: 8) {
          if let b = brush { chip("\(ViewerFormat.clock(b.lowerBound))–\(ViewerFormat.clock(b.upperBound))", "clock") { Motion.animate { brush = nil } } }
          Text(L10n.text(zh: "筛选后 \(L10n.recordCount(visible.count))", en: "Filtered · \(L10n.recordCount(visible.count))"))
            .font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
            .rollingNumber(visible.count)
          if lane != nil && device != nil {
            Button(L10n.text(zh: "清除两项", en: "Clear both")) {
              Motion.animate { reading.clearToolbarFilter() }
            }
            .buttonStyle(.accentLink)
            .font(.system(size: TextSize.meta, weight: .medium))
            .padding(.leading, 8)
            .help(L10n.text(zh: "清除来源和设备筛选", en: "Clear source and device filters"))
          }
        }
        .transition(.notice)
      }
    }
    .padding(.horizontal, HistoryLayout.inset).padding(.vertical, 12)
    .background(Palette.paper)
    // 活动行滚上来时在泳道下面淡出，不画线。放在背景里：泳道的悬停卡伸出页首时要盖在淡出之上。
    .background(alignment: .bottom) {
      LinearGradient(colors: [Palette.paper, Palette.paper.opacity(0)], startPoint: .top, endPoint: .bottom)
        .frame(height: 16).offset(y: 16).allowsHitTesting(false).accessibilityHidden(true)
    }
    .zIndex(2)
    .animation(Motion.standard, value: reading.hasFilter)
  }

  func chip(_ text: String, _ symbol: String, clear: @escaping () -> Void) -> some View {
    Button(action: clear) {
      HStack(spacing: 4) {
        PhIcon(symbol, size: 12)
        Text(text).monospacedDigit()
        PhIcon("x", size: 12)
      }
      .font(.system(size: TextSize.meta, weight: .medium))
      .padding(.horizontal, 8).padding(.vertical, 4)
      .foregroundStyle(accent)
      .background(accent.opacity(0.12), in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
    }
    .buttonStyle(.plain)
    .help(L10n.clearThisFilter)
  }

  // MARK: 行

  // Keep the keyboard order in sync with folded groups and merged records. Only build
  // this list in response to a key, never while hovering or scrolling.
  private func navigate(_ press: KeyPress) -> KeyPress.Result {
    guard press.modifiers.isDisjoint(with: [.command, .option, .control]) else { return .ignored }
    var targets: [(id: String, selection: HistoryPageReading.Selection?)] = []
    func append(_ block: SegmentBlock) {
      if block.records.count == 1, let only = block.records.first {
        targets.append((block.id, .record(only.id)))
        return
      }
      targets.append((block.id, .segment(block.id)))
      guard expanded.contains(block.id) else { return }
      if isChat(block) {
        for record in block.records.sorted(by: { ($0.start, $0.id) < ($1.start, $1.id) }) {
          targets.append((record.id, .record(record.id)))
        }
      } else {
        for run in RecordRuns.collapse(block.records, conversations: conversations) {
          targets.append((run.id, .record(run.newest.id)))
        }
      }
    }
    for item in derivation.items {
      switch item {
      case .single(let block): append(block)
      case .minor(let group):
        targets.append((item.id, nil))
        if expanded.contains(item.id) { group.forEach(append) }
      }
    }
    guard !targets.isEmpty else { return .ignored }
    let current = picked ?? selectedRowID()
    let index = targets.firstIndex { $0.id == current }
    if press.key == .return || press.key == .space {
      guard let index else { return .ignored }
      let row = targets[index]
      switch row.selection {
      case nil: toggleGroup(row.id)
      case .segment: toggleGroup(row.id); selection = row.selection
      case .record: selection = row.selection
      }
    } else {
      let step = press.key == .upArrow ? -1 : 1
      let row = targets[min(max(0, (index ?? -1) + step), targets.count - 1)]
      picked = row.id
      if selection != nil, let next = row.selection { selection = next }
    }
    return .handled
  }

  private func toggleGroup(_ id: String) {
    Motion.animate { if expanded.contains(id) { expanded.remove(id) } else { expanded.insert(id) } }
  }

  private func selectRow(_ target: HistoryPageReading.Selection?) {
    listFocused = true
    picked = nil
    selection = target
  }

  /// 每段一张卡片；展开后列出原始记录（相邻同标题的合成一行）。连续的零碎段折成一行"其他 N 段"。
  @ViewBuilder func segmentRows(_ items: [SegmentListItem], largestRecordCount: Int) -> some View {
    let notes = timelineNotes
    let cal = Calendar.current
    let omitted = omittedIds
    ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
      let hour = cal.component(.hour, from: item.start)
      if i == 0 || cal.component(.hour, from: items[i - 1].start) != hour {
        HourMark(hour: hour, day: day).padding(.top, i == 0 ? 4 : 20).padding(.horizontal, HistoryLayout.inset)
      }
      switch item {
      case .single(let block):
        segmentRow(block, omitted: omitted, largestRecordCount: largestRecordCount, notes: notes)
      case .minor(let group):
        let includesOmissions = group.contains { block in block.records.contains { omitted.contains($0.id) } }
        MinorSegmentsRow(blocks: group, expanded: expanded.contains(item.id), selected: picked == item.id, includesOmissions: includesOmissions) {
          picked = nil
          listFocused = true
          toggleGroup(item.id)
        }
        .padding(.horizontal, HistoryLayout.inset)
        .id(item.id)
        if expanded.contains(item.id) {
          ForEach(group) { block in
            segmentRow(block, omitted: omitted, largestRecordCount: largestRecordCount, notes: notes).transition(.reveal)
          }
        }
      }
    }
  }

  @ViewBuilder func segmentRow(_ block: SegmentBlock, omitted: Set<String>, largestRecordCount: Int, notes: [TimelineNote]) -> some View {
    let hasOmission = block.records.contains { omitted.contains($0.id) }
    let only = block.records.count == 1 ? block.records.first?.id : nil
    let selected = only.map { $0 == selectedRecord } ?? (selection == .segment(block.id))
    SegmentRow(block: block, conversation: conversationNote(block) ?? TimelineNote.text(for: block, in: notes), selected: selected || picked == block.id,
               expanded: expanded.contains(block.id), includesOmissions: hasOmission, largestRecordCount: largestRecordCount) {
      if let only { selectRow(.record(only)); return }
      toggleGroup(block.id)
      selectRow(.segment(block.id))
    }
    .padding(.horizontal, HistoryLayout.inset)
    .background { measureJump(block.id) }
    .id(block.id)
    if expanded.contains(block.id), isChat(block) {
      SegmentChat(records: block.records, selected: selectedRecord ?? picked, awaited: $awaitedMessage, arrived: {
        scrollTarget = awaitedMessage
        awaitedMessage = nil
      }) { selectRow(.record($0.id)) }
        .padding(.horizontal, HistoryLayout.inset).padding(.bottom, 8)
        .transition(.reveal)
    } else if only == nil, expanded.contains(block.id) {
      ForEach(RecordRuns.collapse(block.records, conversations: conversations)) { run in
        let hasOmission = run.records.contains { omitted.contains($0.id) }
        RecordRow(record: run.newest, run: run, selected: picked == run.id || run.records.contains { $0.id == selectedRecord },
                  expanded: false, nested: true, includesOmissions: hasOmission) {
          selectRow(.record(run.newest.id))
        }
        .padding(.horizontal, HistoryLayout.inset)
        .background { measureJump(run.id) }
        .id(run.id)
        .transition(.reveal)
      }
      Color.clear.frame(height: 8).transition(.identity)
    }
  }

  @ViewBuilder private func measureJump(_ id: String) -> some View {
    if measuringRow == id {
      GeometryReader { geometry in
        if let viewport = geometry.bounds(of: .scrollView) {
          Color.clear.preference(key: HistoryJumpRow.self, value: .init(id: id,
            frame: geometry.frame(in: .scrollView), height: viewport.height))
        }
      }
    }
  }

  private var timelineNotes: [TimelineNote] {
    let selection = TimelineDaySelection(diary: diary, isToday: Calendar.current.isDateInToday(day))
    return (selection.reviewedItems ?? []).map { TimelineNote($0, isDraft: false) } + selection.drafts.map { TimelineNote($0, isDraft: true) }
  }

  /// 段里第一场有总结的对话的标题。
  func conversationNote(_ block: SegmentBlock) -> String? {
    // 段里有几场对话时取列表里排在最前的那一场，和原来一样。
    let order = derivation.conversationOrder
    return block.records.filter { AudioSource.isAudio($0.source) }.compactMap { order[$0.id] }.min { $0.index < $1.index }?.title
  }
}

/// 录音和聊天的记录标题说不出内容，详细档就写时间线上同一段的那句话；那一段还讲了别的记录时不借用。
@MainActor struct TimelineNote {
  let ids: Set<String>
  let title: String
  let description: String

  init(_ item: DayDiary.Item, isDraft: Bool) {
    let listed = item.listed(isDraft: isDraft)
    ids = Set(item.recordIds ?? [])
    title = listed.title; description = listed.description
  }

  static func text(for block: SegmentBlock, in notes: [TimelineNote]) -> String? {
    guard block.records.contains(where: { AudioSource.isAudio($0.source) || ChatMessage.chat($0) != nil }) else { return nil }
    let members = Set(block.records.map(\.id)), name = SegmentText.title(block)
    return notes.lazy.filter { !$0.ids.isEmpty && $0.ids.isSubset(of: members) }
      .compactMap { note in [note.description, note.title].first { !$0.isEmpty && $0 != name } }.first
  }
}

/// 详细档从当天记录推出来的几份列表。输入是同一份数组（没重新读取、没改筛选）时直接命中，数组相等先比存储是不是同一块。
@MainActor final class HistoryDerivedCache {
  struct Input: Equatable {
    let dayRecords: [HistoryRecord]?
    let activity: HistoryPageReading.Activity?
    let lane: Lane?
    let device: String?
    let brush: ClosedRange<Date>?
  }

  struct Output {
    let records: [HistoryRecord]
    let deviceRecords: [HistoryRecord]
    let visible: [HistoryRecord]
    let allBlocks: [SegmentBlock]
    let blocks: [SegmentBlock]
    let items: [SegmentListItem]
    let largestRecordCount: Int
    let activeSeconds: TimeInterval
    let firstStart: Date?
    let conversationTitles: [String: String]
    let conversationOrder: [String: (index: Int, title: String)]
  }

  private var input: Input?
  private var output: Output?

  func output(for next: Input) -> Output {
    if let output, input == next { return output }
    let records = (next.dayRecords ?? []) + (next.activity?.missing ?? [])
    let segments = next.activity?.segments ?? []
    let deviceRecords = records.filter { HistoryDeviceFilter.matches($0.device, selection: next.device) }
    let visible = deviceRecords.filter { r in
      (next.lane == nil || Lane.of(r.source) == next.lane) &&
        (next.brush.map { r.start <= $0.upperBound && (r.end ?? r.start) >= $0.lowerBound } ?? true)
    }
    let allBlocks = SegmentBlocks.join(segments, records: records)
    let filtered = next.lane != nil || next.device != nil || next.brush != nil
    let blocks = filtered ? SegmentBlocks.join(segments, records: records, visible: Set(visible.map(\.id))) : allBlocks
    var titles: [String: String] = [:]
    var order: [String: (index: Int, title: String)] = [:]
    for (index, c) in (next.activity?.conversations ?? []).enumerated() {
      guard let title = c.title else { continue }
      for id in c.recordIds where titles[id] == nil { titles[id] = title; order[id] = (index, title) }
    }
    let made = Output(records: records, deviceRecords: deviceRecords, visible: visible, allBlocks: allBlocks, blocks: blocks,
                      items: SegmentFold.fold(blocks), largestRecordCount: blocks.lazy.map { $0.records.count }.max() ?? 0,
                      activeSeconds: ActiveTime.seconds(records), firstStart: records.map(\.start).min(),
                      conversationTitles: titles, conversationOrder: order)
    input = next
    output = made
    return made
  }
}

struct HistoryDayStats: View {
  @Environment(\.readingScale) private var readingScale
  let count: Int
  let activeSeconds: TimeInterval
  let start: Date?
  var filtered = false

  var body: some View {
    let startLabel = start.map { L10n.startTime(ViewerFormat.clock($0)) }
    let total = L10n.activityCount(count)
    let countLabel = filtered ? L10n.text(zh: "全天 \(total)", en: "Full day · \(total)") : total
    let stats = [countLabel, L10n.activeTime(Fmt.duration(activeSeconds))] + (startLabel.map { [$0] } ?? [])
    Text(stats.joined(separator: L10n.comma))
      .font(.system(size: TextSize.scaled(TextSize.body, readingScale))).foregroundStyle(Palette.muted)
      .rollingNumber(stats)
      .multilineTextAlignment(.trailing)
      .help(L10n.activeTimeHelp)
  }
}

/// 整点：时间列里加粗的墨色时刻，上面多留一段空，不画横线。
struct HourMark: View {
  @Environment(\.readingScale) private var readingScale
  let hour: Int
  let day: Date
  var body: some View {
    Text(AppLanguage.current == .zh ? String(format: "%02d:00", hour) : L10n.hourLabel(hour, on: day))
      .font(.system(size: TextSize.scaled(TextSize.meta, readingScale), weight: .semibold)).monospacedDigit().foregroundStyle(Palette.ink)
      .frame(width: RecordRow.timeWidth(readingScale), alignment: .trailing)
      .padding(.horizontal, 8).padding(.vertical, 4)
      .accessibilityAddTraits(.isHeader)
  }
}

struct RecordRow: View {
  @Environment(\.readingScale) private var readingScale
  static func timeWidth(_ scale: CGFloat, lang: AppLanguage = .current,
                        region: String? = Locale.current.region?.identifier) -> CGFloat {
    // An English 24-hour clock has the same footprint as the Chinese one.
    let cycle = lang == .zh ? .zeroToTwentyThree : lang.locale(region: region).hourCycle
    let dayPeriod = cycle == .oneToTwelve || cycle == .zeroToEleven
    return TextSize.scaled(dayPeriod ? 128 : 86, scale)
  }
  let record: HistoryRecord
  let run: RecordRun?
  let selected: Bool
  let expanded: Bool
  var search = false
  var snippet: [SearchSnippet.Fragment]? = nil
  var highlight = ""
  var nested = false
  var titleOverride: String? = nil
  var alignsTimeLeading = false
  /// 上面那一段已经写了的起止时刻；和它一样时这一行不再写。
  var knownTimes: ReviewTime.Times? = nil
  var includesOmissions = false
  let action: () -> Void
  @State private var hovering = false

  private var compactTime: Bool { search || alignsTimeLeading }
  /// 时刻、时长、条数都是 12pt：中文 11pt 笔画挤在一起。
  private var metaSize: CGFloat { TextSize.scaled(TextSize.meta, readingScale) }
  private var timeWidth: CGFloat { compactTime ? TimelineReadingLayout.timeWidth(readingScale) : Self.timeWidth(readingScale) }
  private var gap: CGFloat { compactTime ? TimelineReadingLayout.gap : HistoryLayout.rowGap }
  private var markerWidth: CGFloat { compactTime ? TimelineReadingLayout.markerWidth(readingScale) : HistoryLayout.markerWidth(readingScale) }
  private var title: String {
    titleOverride ?? run?.conversation.map { ConversationText.title($0, source: record.source) }
      ?? RecordText.title(record, appShown: !nested && !search)
  }

  var body: some View {
    Button(action: action) {
      if search { searchResult }
      else { activityRecord }
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
  }

  private var activityRecord: some View {
    HStack(alignment: .center, spacing: gap) {
      timeColumn
      Group {
        if nested { Color.clear.frame(height: 1).accessibilityHidden(true) }
        else { SourceGlyph(record: record, readingScale: readingScale) }
      }
      .frame(width: markerWidth)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 8) {
          // 简约档展开的原始记录也是要读的话，和段的描述同一字号；详细档是密集的清单，仍用正文小字。
          Text(title)
            .font(.system(size: TextSize.scaled(alignsTimeLeading ? TextSize.reading : TextSize.body, readingScale), weight: nested ? .regular : .medium))
            .foregroundStyle(nested ? Palette.muted : Palette.ink)
            .lineLimit(1)
          badges
        }
        if !nested, let sub = subtitle {
          Text(sub).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted).lineLimit(1)
        }
      }
      Spacer(minLength: 8)
      // 相邻、同标题的几条记录合成了一行（记录本身没合并）。
      if let run, run.records.count > 1, run.conversation == nil {
        Text(L10n.shortRecordCount(run.records.count)).font(.system(size: metaSize)).monospacedDigit().foregroundStyle(Palette.muted)
          .help(L10n.groupedRecords(run.records.count))
      }
      if let d = durationText {
        Text(d).font(.system(size: metaSize)).monospacedDigit().foregroundStyle(Palette.muted).frame(minWidth: TextSize.scaled(52, readingScale), alignment: .trailing)
      }
    }
    .padding(.vertical, nested ? 4 : 8)
    .padding(.horizontal, 8)
    .background { ReadingRowBackground(selected: selected, hovering: hovering) }
    .animation(Motion.quick, value: selected)
    .contentShape(Rectangle())
  }

  @ViewBuilder private var timeColumn: some View {
    if compactTime {
      // 合成一行的几条（一场对话切成的几条录音）写这几条的起止。
      let start = ViewerFormat.clock(run?.start ?? record.start)
      let end = (run?.end ?? record.end).map { ViewerFormat.clock($0) }
      let times = ReviewTime.Times(start: start, end: end == start || (nested && !record.isSpan) ? nil : end)
      if times == knownTimes { Color.clear.frame(width: timeWidth, height: 1) }
      else { TimelineTimeColumn(times: times, nested: nested) }
    } else {
      Text(timeText).font(.clock(TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
        .lineLimit(1).fixedSize(horizontal: true, vertical: false)
        .frame(width: timeWidth, alignment: .trailing)
    }
  }

  private var searchResult: some View {
    HStack(alignment: .top, spacing: gap) {
      timeColumn.padding(.top, 4)
      SourceGlyph(record: record, readingScale: readingScale)
        .frame(width: markerWidth)
        .accessibilityLabel(TimelineSourceIdentity(record: record).label)
      VStack(alignment: .leading, spacing: 4) {
        // 搜索结果先给原话：和时间线的描述同一字号、同一行距，标题和出处退到下面一行小字。
        if let snippet {
          Text(SearchText.attributed(snippet))
            .readingText(Palette.ink)
            .lineLimit(2).fixedSize(horizontal: false, vertical: true)
        }
        HStack(spacing: 8) {
          let heading = RecordText.searchHeading(record, title: title, snippet: snippet)
          Text(SearchText.attributed(SearchSnippet.highlight(heading, query: highlight))).lineLimit(1)
            .font(.system(size: TextSize.scaled(snippet == nil ? TextSize.reading : TextSize.meta, readingScale), weight: .medium))
            .foregroundStyle(snippet == nil ? Palette.ink : Palette.muted)
          Spacer(minLength: 0)
          badges
          if let durationText {
            Text(durationText).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)).monospacedDigit())
              .foregroundStyle(Palette.muted).fixedSize()
          }
        }
        if snippet == nil, let subtitle {
          Text(subtitle).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted).lineLimit(1)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .multilineTextAlignment(.leading)
    .padding(.horizontal, TimelineReadingLayout.edge)
    .padding(.vertical, 12)
    // 和上面的段一样不画分隔线，靠留白分开；指着、键盘选中时整行圆角底色。
    .background { ReadingRowBackground(selected: selected, hovering: hovering) }
    .contentShape(Rectangle())
  }

  @ViewBuilder var badges: some View {
    if includesOmissions { TimelineOmissionLabel() }
    if record.capture?.method == "ocr" { badge(L10n.screenText) }
    if record.sensitivity == "redacted" || (record.redactions ?? 0) > 0 { badge(L10n.secretsHidden) }
    if record.sensitivity == "private" { PrivateRecordIcon() }
  }
  func badge(_ text: String) -> some View {
    Text(text).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted).fixedSize()
  }

  var timeText: String {
    // 一场对话按整场的起止，和右侧详情一致（有几段可能落在别的活动段里）。
    if let c = run?.conversation {
      let a = Date(timeIntervalSince1970: c.startMs / 1000), b = Date(timeIntervalSince1970: c.endMs / 1000)
      let first = ViewerFormat.clock(a), last = ViewerFormat.clock(b)
      return first == last ? first : first + "–" + last
    }
    let start = run?.start ?? record.start
    let end = run?.end ?? record.end
    if let end, !nested || record.isSpan {
      let first = ViewerFormat.clock(start), last = ViewerFormat.clock(end)
      if first != last { return first + "–" + last }
      if start == record.start { return first }
    }
    return ViewerFormat.clock(record.start)
  }

  var durationText: String? {
    if let c = run?.conversation { let s = (c.endMs - c.startMs) / 1000; return s >= 60 ? Fmt.duration(s) : nil }
    let s = run?.seconds ?? record.seconds
    return s >= 60 ? Fmt.duration(s) : nil
  }

  var subtitle: String? {
    if let url = record.contextText("url").flatMap(URL.init(string:)), ["http", "https"].contains(url.scheme ?? ""), let host = url.host() { return host }
    if let repo = record.contextText("repo") ?? record.contextText("cwd") { return (repo as NSString).abbreviatingWithTildeInPath }
    return nil
  }
}

/// 日期选择器按界面语言显示月份和星期，一周从哪天开始仍按系统设置。
enum ViewerCalendar {
  static var formatting: Calendar {
    var c = Calendar.current
    let first = c.firstWeekday
    c.locale = AppLanguage.current.locale()
    c.firstWeekday = first
    return c
  }
}

/// 详细档通栏的左右边距：页首、泳道和活动行共用，留出与窗口边缘的呼吸空间。
enum HistoryLayout {
  static let rowGap: CGFloat = 12
  static func markerWidth(_ scale: CGFloat) -> CGFloat { TextSize.scaled(28, scale) }
  static func rowGutter(_ scale: CGFloat) -> CGFloat { rowGap + markerWidth(scale) + rowGap }

  static let inset: CGFloat = 44
}

enum HistoryJumpRow: PreferenceKey {
  struct Measurement: Equatable {
    let id: String
    let frame: CGRect
    let height: CGFloat
    var clipped: Bool { frame.minY < 0 || frame.maxY > height - 8 }
  }
  static let defaultValue: Measurement? = nil
  static func reduce(value: inout Measurement?, nextValue: () -> Measurement?) {
    value = value ?? nextValue()
  }
}
