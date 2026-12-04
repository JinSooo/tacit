import SwiftUI
import CollectorCore

struct ReviewPage: View {
  @Environment(ViewerStore.self) private var store

  private var reading: ReviewDayReading { store.reading.state { ReviewDayReading(day: store.reviewDay ?? Calendar.current.startOfDay(for: .now)) } }

  static func allowsDayRecords(backendSetup: AppSetup.ChecklistStep?) -> Bool { backendSetup == nil }

  var body: some View {
    TimelineView(.everyMinute) { clock in
      let today = Calendar.current.startOfDay(for: clock.date)
      let day = Binding(get: { store.reviewDay ?? today }, set: {
        store.reviewDay = $0 == today ? nil : $0
        store.historyFocus = nil
      })
      ReviewDayContent(reading: reading, selectedDay: day, today: today, now: clock.date, refresh: reading.refresh)
    }
    .background(Palette.paper)
    .navigationTitle("")
    .modifier(QuietPageTitle())
    // 页面每 30 秒、窗口重新露出和数据变化时都会自己刷新，不放刷新按钮；⌘R 留给想立刻重读的人。
    .background {
      Button(L10n.refresh) { reading.refresh += 1 }.keyboardShortcut("r", modifiers: .command)
        .opacity(0).allowsHitTesting(false).accessibilityHidden(true)
    }
  }
}

struct ReviewWidth: ViewModifier {
  var maxWidth: CGFloat = 680

  func body(content: Content) -> some View {
    content.frame(maxWidth: maxWidth, alignment: .leading)
      .padding(.horizontal, 32).padding(.vertical, 28).frame(maxWidth: .infinity, alignment: .top)
  }
}

struct TimelineReadingWidth: ViewModifier {
  func body(content: Content) -> some View {
    content.modifier(ReviewWidth(maxWidth: TimelineReadingLayout.width))
  }
}

private struct ReviewDayContent: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  let reading: ReviewDayReading
  @State private var picking = false
  @State private var hoveringDateTitle = false
  @State private var hoveringDeviceFilter = false
  @State private var hoveringMoreMenu = false
  @State private var deletionRequest: RecentDeletionSheet.Request?
  @Namespace private var densityPill
  private var securityEvents: TimelineSecurityEventState { reading.securityEvents }
  /// 日期栏上选中的那天；读取完成后才替换正在显示的内容。
  @Binding var selectedDay: Date
  @State private var dateEdge: HorizontalEdge = .trailing
  @State private var stale = false
  @State private var staleTimer: Task<Void, Never>?
  @State private var timelineDevice: String?
  let today: Date
  let now: Date
  let refresh: Int

  private var day: Date { reading.day }
  private var diary: Loader<DayDiary?> { reading.diary }
  private var records: Loader<[HistoryRecord]> { reading.records }

  private struct LoadKey: Equatable {
    let day: Date
    let refresh: Int
    let revision: Int
    let density: TimelineDensity
    let backendReady: Bool
  }

  private var localSetup: AppSetup.ChecklistStep? { store.isRemoteBackend ? nil : reading.backendSetup }

  private var recentDeletionBinding: HubBinding.Route? {
    guard selectedDay == today, store.remoteBackend?.frozen != true,
          store.remoteBackend?.recovering != true, let binding = store.api.currentBinding,
          securityEvents.adminBinding == binding else { return nil }
    return binding
  }

  private var allowsDayRecords: Bool { ReviewPage.allowsDayRecords(backendSetup: localSetup) }
  private var density: TimelineDensity { store.timelineDensity }
  private var current: Bool { reading.loadedRevision == store.revision }
  /// 重新读取时继续显示上一版，新内容到了再原位换上，不先清空闪一下。
  private var review: DayDiary? { diary.value ?? nil }
  private var failed: Bool { review?.failed?.value == true }
  private var isToday: Bool { day == today }
  private var selection: TimelineDaySelection { TimelineDaySelection(diary: review, isToday: isToday, now: now) }
  private var compactItems: [DayDiary.Item] { selection.reviewedItems ?? [] }
  private var compactDevice: String? { ReviewHeaderControls.activeDevice(selected: timelineDevice, in: compactDevices) }
  private var compactRows: [(key: String, item: DayDiary.Item, isDraft: Bool)] {
    let drafts = selection.drafts.map { (key: segmentKey($0), item: $0, isDraft: true) }
    let polished = compactItems.map { (key: segmentKey($0), item: $0, isDraft: false) }
    return (drafts + polished)
      .filter { TimelineDeviceFilter.matches($0.item, selection: compactDevice) }
      .sorted { ($0.item.start ?? day, $0.key) > ($1.item.start ?? day, $1.key) }
  }
  private var compactDevices: [String] { TimelineDeviceFilter.devices(in: selection.drafts + compactItems) }
  private func segmentKey(_ item: DayDiary.Item) -> String { item.occurrenceKey(on: TimelineDay.key(day)) }
  private var hasSegments: Bool { review?.detail?.reviewedItems != nil }
  private var cutoff: Date? { review?.detail?.cutoff.flatMap(ViewerTime.parse) }

  var body: some View {
    Group {
      if density == .compact || !allowsDayRecords {
        compactList
      } else {
        HistoryPage(reading: reading.detailed, day: day, diary: current ? review : nil, dayRecords: current ? records.value : nil,
                    dayError: current ? records.error : nil, refresh: refresh) { stats in
          dayHeader(stats: stats, filteredDevice: reading.detailed.device)
        }
        .id(day)
      }
    }
    // 页首的提示行进出时，下面的时间线一起顺滑让位，不整块跳（挂在整页上，下面的列表也在同一次动画里）。
    .animation(Motion.standard, value: securityEvents.events.first?.id)
    .animation(Motion.standard, value: securityEvents.error)
    .animation(Motion.standard, value: store.pending.isEmpty)
    .animation(Motion.standard, value: localSetup)
    .onChange(of: selectedDay) { old, new in dateEdge = new < old ? .leading : .trailing }
    .onChange(of: recentDeletionBinding) { _, binding in
      if deletionRequest?.binding != binding { deletionRequest = nil }
    }
    .sheet(item: $deletionRequest) { request in RecentDeletionSheet(binding: request.binding) }
    .onDisappear { staleTimer?.cancel() }
    .task(id: LoadKey(day: selectedDay, refresh: refresh, revision: store.revision, density: density, backendReady: localSetup == nil)) {
      repeat {
        await load()
        if selectedDay != today || day != today {
          // 往日也会被补整理或每小时整理改写；没有刷新按钮，隔几分钟自己重读。
          await WindowVisibility.pause(.seconds(selection.drafts.isEmpty ? 180 : 30)); continue
        }
        if await catchUp() { continue }
        await WindowVisibility.pause(.seconds(TimelineCatchUp.isRunning(store.catchUpRequest) ? 10 : 30))
      } while !Task.isCancelled
    }
    .task(id: refresh) {
      while !Task.isCancelled {
        await securityEvents.refresh(using: store.api)
        await WindowVisibility.pause(.seconds(15))
      }
    }
    .task(id: store.isRemoteBackend) {
      guard !store.isRemoteBackend else { return }
      let dataDir = Config.load().dataDir
      while !Task.isCancelled {
        let reachable = await AppSetup.isReachable(store.api.base)
        guard !Task.isCancelled else { return }
        reading.backendSetup = AppSetup.checklistStep(in: dataDir, reachable: reachable)
        reading.backendChecked = true
        await WindowVisibility.pause(.seconds(reading.backendSetup == nil ? 5 : 1))
      }
    }
  }

  private var compactList: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        dayHeader().padding(.horizontal, TimelineReadingLayout.edge)
        // 惰性排版：展开动画时只有看得见的几段逐帧挪位置；全量 VStack 实测每帧都超出 120Hz 的预算。
        LazyVStack(spacing: 0) {
          let rows = compactRows
          let showsProjects = TimelineProjectLabels.showsNames(in: rows.map(\.item))
          // 草稿和整理好的段放在同一个列表里、按开始时刻统一倒序：草稿整理好后编号不变，这一行原位换成正式的样子。
          ForEach(rows, id: \.key) { row in
            let item = row.item
            TimelineSegmentRow(day: day, item: item, records: records.value,
                               projectName: showsProjects ? store.project(item.projectId)?.name : nil,
                               offersThreadStory: true, isDraft: row.isDraft,
                               isOrganizing: row.isDraft && row.key == self.selection.drafts.last.map(segmentKey) && TimelineCatchUp.isRunning(store.catchUpRequest),
                               expanded: reading.expanded == row.key) {
              reading.expanded = reading.expanded == row.key ? nil : row.key
            }
            .transition(.opacity)
          }
        }
        .id(day)
        .transition(.dayChange)
        .opacity(stale ? 0.45 : 1)
        footer.padding(.horizontal, TimelineReadingLayout.edge)
          .id(day)
          .transition(.dayChange)
      }
      .modifier(TimelineReadingWidth())
      .rememberReadingPosition(reading.compactPosition, ready: current)
    }
  }

  private func dayHeader(stats: HistoryDayStats? = nil, filteredDevice: String? = nil) -> some View {
    let activeDevice = density == .compact ? compactDevice : filteredDevice
    return VStack(alignment: .leading, spacing: 12) {
      dateLine
      if let stats {
        stats.frame(maxWidth: .infinity, alignment: .trailing)
      }
      if localSetup == nil || hasSegments {
        headline(filteredDevice: activeDevice)
          .id(day)
          .transition(.dayChange)
          .opacity(stale ? 0.45 : 1)
        if density == .compact {
          let intervals = TimelineActivity.confirmedIntervals(for: compactRows.map(\.item), on: day)
          if !intervals.isEmpty {
            DayActivityStrip(intervals: intervals, day: day)
              .id(day)
              .transition(.dayChange)
              .opacity(stale ? 0.45 : 1)
          }
        }
      }
      if localSetup == nil {
        if let event = securityEvents.events.first {
          TimelineSecurityEventLine(event: event, openDevices: store.showDeviceSettings) {
            Task { await securityEvents.acknowledge(event, using: store.api) }
          }
          .disabled(securityEvents.acknowledging)
          .id(event.id)
          .transition(.notice)
          if let error = securityEvents.error { SettingsMessage(text: error).transition(.notice) }
        }
        if let update = store.update.available {
          TimelineUpdateLine(notice: store.update, update: update).id(update.version).transition(.notice)
        }
        if !store.pending.isEmpty { TimelinePendingLine().transition(.notice) }
      }
      SetupChecklist(backend: localSetup, backendChecked: reading.backendChecked || store.isRemoteBackend,
                     health: localSetup == nil ? reading.setup?.readiness.health : nil,
                     tools: localSetup == nil && !store.isRemoteBackend ? reading.setup?.readiness.tools : nil,
                     minuteModel: reading.setup?.minuteModel)
        .transition(.notice)
    }
  }

  private var deviceFilterMenu: some View {
    let selected = compactDevice
    let selection = Binding<String?>(get: { compactDevice }, set: { timelineDevice = $0 })
    return Menu {
      Picker(L10n.device, selection: selection) {
        Text(L10n.allDevices).tag(String?.none)
        ForEach(compactDevices, id: \.self) { device in
          Text(device).tag(String?.some(device))
        }
      }
      .pickerStyle(.inline)
      .labelsHidden()
    } label: {
      HStack(spacing: 4) {
        PhIcon("funnel-simple", fill: selected != nil, size: 14)
        if let selected {
          Text(selected).font(.system(size: TextSize.body)).lineLimit(1)
        }
      }
      .foregroundStyle(selected != nil ? accent : Palette.muted)
      .padding(.horizontal, selected != nil ? 8 : 0)
      .frame(minWidth: 28, minHeight: 28)
      .background(hoveringDeviceFilter ? Palette.fill : Color.clear,
                  in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
      .contentShape(Rectangle())
    }
    .menuStyle(.button)
    .buttonStyle(.plain)
    .menuIndicator(.hidden)
    .foregroundStyle(selected != nil ? accent : Palette.muted)
    .hoverState($hoveringDeviceFilter)
    .help(L10n.device)
    .accessibilityLabel(L10n.device)
    .accessibilityValue(selected ?? L10n.allDevices)
  }

  @ViewBuilder private var moreMenu: some View {
    if ReviewHeaderControls.showsMoreMenu(localSetup: localSetup, recentDeletionBinding: recentDeletionBinding),
       let binding = recentDeletionBinding {
      Menu {
        Button(ReviewHeaderControls.recentDeletionMenuTitle, role: .destructive) {
          deletionRequest = .init(binding: binding)
        }
      } label: {
        PhIcon("dots-three", size: PhIcon.toolbar)
          .foregroundStyle(Palette.muted)
          .frame(width: 28, height: 28)
          .background(hoveringMoreMenu ? Palette.fill : Color.clear,
                      in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
          .contentShape(Rectangle())
      }
      .menuStyle(.button)
      .buttonStyle(.plain)
      .menuIndicator(.hidden)
      .fixedSize()
      .foregroundStyle(Palette.muted)
      .hoverState($hoveringMoreMenu)
      .help(L10n.more)
      .accessibilityLabel(L10n.more)
    }
  }

  private var dateLine: some View {
    ViewThatFits(in: .horizontal) {
      HStack(alignment: .firstTextBaseline, spacing: 16) {
        dateTitle.fixedSize()
        Spacer(minLength: 0)
        dateControls.fixedSize()
      }
      VStack(alignment: .leading, spacing: 4) {
        dateTitle
        dateControls.frame(maxWidth: .infinity, alignment: .trailing)
      }
    }
  }

  private var dateTitle: some View {
    Button { picking = true } label: {
      HStack(alignment: .firstTextBaseline, spacing: 10) {
        // 日期栏不动，只有日期数字朝翻页方向滚过去。
        dateStamp.foregroundStyle(Palette.ink)
          .contentTransition(Motion.reduced ? .opacity : .numericText(countsDown: dateEdge == .leading))
        Text(ViewerFormat.weekday(selectedDay)).font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
          .contentTransition(.opacity)
        DisclosureChevron(expanded: picking, size: 11)
          .foregroundStyle(hoveringDateTitle || picking ? Palette.muted : Palette.faint)
      }
      .animation(Motion.standard, value: selectedDay)
      .padding(.horizontal, 8).padding(.vertical, 4)
      .background(hoveringDateTitle || picking ? Palette.fill : Color.clear,
                  in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
      .padding(.leading, -8)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hoveringDateTitle)
    .help(L10n.jumpToDate)
    .accessibilityLabel(ReviewDateStamp.accessibilityLabel(selectedDay, today: today))
    .accessibilityHint(L10n.jumpToDate)
    .popover(isPresented: $picking, arrowEdge: .bottom) {
      TimelineCalendarPopover(
        selectedDay: $selectedDay,
        today: today,
        isPresented: $picking,
        dataSource: store.dataSource,
        cache: store.activeDaysCache,
        revision: store.revision
      )
    }
  }

  private var dateStamp: SwiftUI.Text {
    guard density == .compact else {
      return Text(ViewerFormat.date(selectedDay, now: today)).font(.serif(TextSize.display))
    }
    let numerals = Font.system(size: 46, design: .serif)
    if AppLanguage.current == .zh {
      let parts = Calendar.current.dateComponents([.year, .month, .day], from: selectedDay)
      let units = Font.serif(20)
      let month = Text(String(parts.month ?? 0)).font(numerals)
      let day = Text(String(parts.day ?? 0)).font(numerals)
      let monthUnit = Text("月").font(units), dayUnit = Text("日").font(units)
      let monthAndDay = Text("\(month) \(monthUnit) \(day) \(dayUnit)")
      if let year = parts.year, ReviewDateStamp.showsYear(selectedDay, today: today) {
        let yearLabel = Text(verbatim: "\(year) 年").font(units)
        return Text("\(yearLabel) \(monthAndDay)")
      }
      return monthAndDay
    }
    return Text(ReviewDateStamp.englishDate(selectedDay, today: today))
      .font(.system(size: 38, design: .serif))
  }

  private var dateControls: some View {
    HStack(spacing: 12) {
      if ReviewHeaderControls.showsDeviceFilter(density: density, devices: compactDevices) {
        deviceFilterMenu
      }
      HStack(spacing: 0) {
        Button { $selectedDay.shiftDay(by: -1, through: today) } label: { PhIcon("caret-left", size: 14) }
          .help(L10n.previousDay).accessibilityLabel(L10n.previousDay).keyboardShortcut("[", modifiers: .command)
        Button(L10n.today) { selectedDay = today }.disabled(selectedDay >= today).keyboardShortcut("t", modifiers: .command)
        Button { $selectedDay.shiftDay(by: 1, through: today) } label: { PhIcon("caret-right", size: 14) }
          .help(L10n.nextDay).accessibilityLabel(L10n.nextDay).keyboardShortcut("]", modifiers: .command).disabled(selectedDay >= today)
      }
      .buttonStyle(ReviewDateButtonStyle())
      .font(.system(size: TextSize.body)).fixedSize()
      HStack(spacing: 2) {
        densityButton(.compact, title: L10n.simple)
        densityButton(.detailed, title: L10n.detailed)
      }
      .padding(2)
      .background(Palette.fill, in: RoundedRectangle(cornerRadius: Radius.control))
      .fixedSize()
      moreMenu
    }
    // 右侧控件统一按“今天”的文字基线对齐日期，不随设备筛选显隐或文字出现而上下跳动。
    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4.5 }
  }

  /// 两个图标都表达不准“简约 / 详细”，直接用字。
  private func densityButton(_ mode: TimelineDensity, title: String) -> some View {
    let selected = density == mode
    return Button {
      guard density != mode else { return }
      store.historyFocus = nil
      Motion.animate { store.timelineDensity = mode }
    } label: {
      Text(title).font(.system(size: TextSize.caption))
        .padding(.horizontal, 8).frame(height: 24)
        .foregroundStyle(selected ? accent : Palette.muted)
        .background {
          // 选中底块在两档之间滑过去，而不是这边消失那边出现。
          if selected {
            RoundedRectangle(cornerRadius: Radius.control - 2).fill(accent.opacity(0.13))
              .matchedGeometryEffect(id: "density", in: densityPill)
          }
        }
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  @ViewBuilder private func headline(filteredDevice: String? = nil) -> some View {
    if filteredDevice == nil, let summary = review?.summary {
      ReviewHeadline(text: summary, size: TextSize.title)
        .foregroundStyle(Palette.ink).lineSpacing(TextSize.serifLineSpacing(TextSize.title))
        .fixedSize(horizontal: false, vertical: true).textSelection(.enabled).accessibilityAddTraits(.isHeader)
    } else if density == .compact {
      compactStatus
    }
  }

  @ViewBuilder private var compactStatus: some View {
    let selection = self.selection
    let hasSegments = selection.reviewedItems != nil
    let hasContent = selection.hasContent
    if current, localSetup == nil, let error = diary.error ?? (hasContent ? nil : records.error) {
      Placeholder(kind: .error(error) { Task { await load() } })
    } else if failed && !hasSegments {
      status(L10n.lastSummaryFailed, color: Palette.attention)
    } else if diary.value == nil || (!hasContent && records.value == nil) {
      DelayedProgress(label: L10n.loadingTimeline)
    } else if !selection.drafts.isEmpty {
      EmptyView()
    } else if records.value?.isEmpty == true && review?.detail == nil {
      status(L10n.noRecordsForThisDay)
    } else if let items = selection.reviewedItems, !items.isEmpty {
      status(L10n.activitiesForThisDay)
    } else if hasSegments {
      status(L10n.noDaySummary)
    } else if review?.detail != nil {
      status(L10n.dayHasOriginalRecords)
    } else if !isToday && review?.needsRegen?.value != true {
      status(L10n.noDayTimeline)
    } else {
      status(L10n.summarizing)
    }
  }

  private var footer: some View {
    let selection = self.selection
    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .firstTextBaseline, spacing: 16) {
        if let items = selection.reviewedItems, cutoff != nil, items.isEmpty, selection.drafts.isEmpty {
          // 一段都还没有时截止时间没有意义：新装好时显示“内容截至 00:00”像是出了错（2026-11-25 虚拟机实测）。
          if failed { Text(L10n.lastSummaryFailed).foregroundStyle(Palette.attention) }
        } else if selection.reviewedItems != nil, let at = cutoff {
          // 有草稿时截止时间只代表润色到哪，草稿本身已经更新到最新。
          Text(L10n.timelineCutoff(ReviewTime.clock(at, on: day), hasDrafts: !selection.drafts.isEmpty, failed: failed))
            .foregroundStyle(failed ? Palette.attention : Palette.muted)
            .rollingNumber(at)
        }
        Spacer(minLength: 0)
        if allowsDayRecords {
          Button(L10n.allRecordsForThisDay) { store.showDayRecords(day) }.buttonStyle(.accentLink)
        }
      }
      .font(.system(size: TextSize.caption))
      if localSetup == nil, let delegate = store.controls as? AppDelegate {
        RecordingRecoveryLine(audio: delegate.audio, day: day, refresh: refresh) { reading.refresh += 1 }
          .id(day)
      }
    }
  }

  private func status(_ text: String, color: Color = Palette.muted) -> some View {
    Text(text).font(.serif(TextSize.title)).foregroundStyle(color).accessibilityAddTraits(.isHeader)
  }

  private func loadSetup() async {
    let remote = store.isRemoteBackend
    do {
      let readiness = try await store.api.setupReadiness(includeLocalTools: !remote)
      let config = readiness.health.state == .working ? nil : try? await store.api.modelSettings().tiers["minute"]
      try Task.checkCancellation()
      guard remote == store.isRemoteBackend else { return }
      reading.setup = (readiness, config)
    } catch is CancellationError {
    } catch {
      if remote == store.isRemoteBackend { reading.setup = nil }
    }
  }

  /// 打开今天的时间线时按需补整理（规则见 TimelineCatchUp）。返回 true 表示补整理刚结束，需要马上重新读取。
  private func catchUp() async -> Bool {
    guard !Task.isCancelled, !store.settingsPresented, current, diary.error == nil else { return false }
    if let request = store.catchUpRequest {
      guard let list = try? await store.api.distillRequests(), !Task.isCancelled else { return false }
      let latest = list.first { $0.id == request.id }
      store.catchUpRequest = latest
      if TimelineCatchUp.isRunning(latest) { return false }
      store.catchUpRequest = nil
      return true
    }
    let now = Date()
    guard let date = review?.catchUpDate,
          TimelineCatchUp.shouldRequest(selection: selection, cutoff: review?.catchUpCutoff.flatMap(ViewerTime.parse),
                                        lastRequest: store.catchUpRequestedAt, now: now) else { return false }
    store.catchUpRequestedAt = now
    if let info = try? await store.api.requestDistill(kind: "regen_days", range: DistillDateRange(from: date, to: date)),
       TimelineCatchUp.isRunning(info) {
      store.catchUpRequest = info
    }
    return false
  }

  private func load() async {
    let target = selectedDay
    let revision = store.revision
    let switching = target != day
    // 折回正在显示的那天（或同一天刷新）时，之前换天留下的压淡和计时一并撤掉。
    if switching { markStaleLater() } else { clearStale() }
    // 被下一次换天取消时不收尾，压淡交给接手的那次读取处理。
    defer { if switching, !Task.isCancelled { clearStale() } }
    async let readiness: Void = loadSetup()
    var nextDiary: DayDiary?
    var diaryError: String?
    do {
      nextDiary = try await store.dataSource.diary(target)
      try Task.checkCancellation()
    } catch is CancellationError {
      _ = await readiness
      return
    } catch {
      diaryError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
    let selection = TimelineDaySelection(diary: nextDiary, isToday: target == today, now: now)
    // 简约档已有整理段或草稿时不拉整天原文，展开单段再按需读取；详细档或空天再拉当天原始记录。
    let needsRecords = density == .detailed || !selection.hasContent
    var nextRecords: [HistoryRecord]?
    var recordsError: String?
    if needsRecords {
      do {
        nextRecords = try await store.dataSource.day(target)
        try Task.checkCancellation()
      } catch is CancellationError {
        _ = await readiness
        return
      } catch {
        recordsError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      }
    }
    _ = await readiness
    guard !Task.isCancelled, target == selectedDay else { return }
    let settled = revision == store.revision
    let intervals = TimelineActivity.confirmedIntervals(for: (selection.reviewedItems ?? []) + selection.drafts, on: target)
    if switching {
      // 新的一天整块淡换进来（翻页方向由日期栏数字的滚动交代）；详细档带工具栏和右侧详情栏，叠着过渡会闪，直接换。
      withAnimation(density == .compact ? Motion.page : nil) {
        reading.day = target
        reading.activityIntervals = intervals
        reading.expanded = nil
        reading.compactPosition = ReadingPosition()
        reading.detailed = HistoryPageReading()
        diary.value = diaryError == nil ? .some(nextDiary) : nil
        diary.error = diaryError
        records.value = nextRecords
        records.error = recordsError
        if settled { reading.loadedRevision = revision }
      }
    } else if reading.loadedRevision != revision, diaryError != nil || recordsError != nil {
      // 删除、修正之后重读失败：不能继续摆着删除前的内容，撤下并显示错误和重试。
      Motion.animate {
        reading.expanded = nil
        reading.activityIntervals = []
        diary.value = nil
        diary.error = diaryError ?? recordsError
        records.value = nil
        records.error = recordsError
        if settled { reading.loadedRevision = revision }
      }
    } else {
      diary.apply {
        if diaryError == nil, diary.value != .some(nextDiary) { diary.value = .some(nextDiary) }
        if diary.error != diaryError { diary.error = diaryError }
      }
      if needsRecords {
        records.apply {
          if recordsError == nil, records.value != nextRecords { records.value = nextRecords }
          if records.error != recordsError { records.error = recordsError }
        }
      }
      if diaryError == nil, reading.activityIntervals != intervals { reading.activityIntervals = intervals }
      if settled { reading.loadedRevision = revision }
    }
  }

  private func markStaleLater() {
    staleTimer?.cancel()
    staleTimer = Task {
      try? await Task.sleep(for: Motion.loadingDelay)
      guard !Task.isCancelled else { return }
      withAnimation(Motion.quick) { stale = true }
    }
  }

  private func clearStale() {
    staleTimer?.cancel()
    staleTimer = nil
    if stale { withAnimation(Motion.quick) { stale = false } }
  }
}

struct ReviewHeadline: View {
  let text: String
  let size: CGFloat

  var body: some View {
    Text(text).font(.serif(size))
  }
}

private struct ReviewDateButtonStyle: ButtonStyle {
  @Environment(\.isEnabled) private var enabled
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .frame(minWidth: 40, minHeight: 40)
      .foregroundStyle(Palette.muted).opacity(enabled ? 1 : 0.45)
      .background(configuration.isPressed ? Palette.fill : Color.clear, in: RoundedRectangle(cornerRadius: Radius.control))
      .pressFeedback(configuration.isPressed)
      .animation(Motion.quick, value: enabled)
  }
}

enum ReviewHeaderControls {
  static func showsDeviceFilter(density: TimelineDensity, devices: [String]) -> Bool {
    density == .compact && devices.count > 1
  }

  static func activeDevice(selected: String?, in devices: [String]) -> String? {
    selected.flatMap { devices.contains($0) ? $0 : nil }
  }

  static func showsMoreMenu(localSetup: AppSetup.ChecklistStep?, recentDeletionBinding: HubBinding.Route?) -> Bool {
    localSetup == nil && recentDeletionBinding != nil
  }

  static var recentDeletionMenuTitle: String { RecentDeletionSheet.title + "…" }
}

enum ReviewDateStamp {
  static func showsYear(_ date: Date, today: Date, calendar: Calendar = .current) -> Bool {
    !calendar.isDate(date, equalTo: today, toGranularity: .year)
  }

  static func englishDate(_ date: Date, today: Date, calendar: Calendar = .current) -> String {
    let format = DateFormatter()
    format.locale = AppLanguage.en.locale()
    format.calendar = calendar
    format.timeZone = calendar.timeZone
    format.dateFormat = showsYear(date, today: today, calendar: calendar) ? "MMMM d, yyyy" : "MMMM d"
    return format.string(from: date)
  }

  static func accessibilityLabel(_ date: Date, today: Date, calendar: Calendar = .current,
                                 lang: AppLanguage = .current) -> String {
    let weekday = ViewerFormat.weekday(date, calendar: calendar, lang: lang)
    if lang == .en { return "\(weekday), \(englishDate(date, today: today, calendar: calendar))" }
    return "\(ViewerFormat.date(date, now: today, calendar: calendar, lang: lang)) \(weekday)"
  }
}

enum ReviewTime {
  static func clock(_ date: Date, on day: Date, calendar: Calendar = .current, lang: AppLanguage = .current) -> String {
    if lang == .zh && date == ViewerTime.dayBounds(day, calendar: calendar).end { return "24:00" }
    return ViewerFormat.clock(date, calendar: calendar, lang: lang)
  }
  static func range(_ item: DayDiary.Item, on day: Date) -> String {
    guard let a = ViewerTime.parse(item.tStart), let b = ViewerTime.parse(item.tEnd) else { return "" }
    guard TimelinePresence.hasDuration(activeSeconds: item.activeSeconds, start: a, end: b) else { return clock(a, on: day) }
    let start = clock(a, on: day), end = clock(b, on: day)
    return start == end ? start : "\(start)–\(end)"
  }
}

private struct ReviewMetadata: View {
  let item: DayDiary.Item
  var body: some View {
    Text(([Fmt.duration(item.activeSeconds)] + item.sources.map(SourceInfo.name)).joined(separator: L10n.comma))
      .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
  }
}

private struct ReviewRowStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.background(configuration.isPressed ? Palette.fill : Color.clear)
      .pressFeedback(configuration.isPressed)
  }
}

struct ReviewItemPage: View {
  let store: ViewerStore
  let day: Date
  let id: String
  let canonicalDate: String?
  let location: ReadingSession.Location

  init(store: ViewerStore, day: Date, id: String, canonicalDate: String? = nil, location: ReadingSession.Location) {
    self.store = store
    self.day = day
    self.id = id
    self.canonicalDate = canonicalDate
    self.location = location
  }

  private var reading: ReviewItemReading { store.session(in: location.stack).state(location) { ReviewItemReading() } }
  private var item: Loader<DayDiary.Item?> { reading.item }

  var body: some View {
    ScrollView {
      Group {
        if let current = item.value ?? nil {
          VStack(alignment: .leading, spacing: 16) {
            Text([Fmt.date(day), ReviewTime.range(current, on: day)].joined(separator: L10n.comma))
              .font(.system(size: TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted)
            Text(current.title).font(.system(size: TextSize.title, weight: .semibold)).foregroundStyle(Palette.ink)
              .accessibilityAddTraits(.isHeader)
            Text(current.description).font(.system(size: TextSize.body)).foregroundStyle(Palette.ink).textSelection(.enabled)
            ReviewMetadata(item: current)
            Text(L10n.taskHistoryAndEvidence).font(.system(size: TextSize.body, weight: .semibold)).foregroundStyle(Palette.ink)
              .padding(.top, 8).accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 0) {
              ForEach(current.evidence) { ref in
                Rectangle().fill(Palette.hairline).frame(height: 1).accessibilityHidden(true)
                Button { store.path.append(.reviewRecord(ref.id)) } label: {
                  HStack(alignment: .firstTextBaseline, spacing: 12) {
                    if let at = ViewerTime.parse(ref.at) {
                      let label = Calendar.current.isDate(at, inSameDayAs: day) ? ViewerFormat.clock(at) : Fmt.stamp(ref.at) ?? ""
                      Text(label).font(.system(size: TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                      Text(ref.title).font(.system(size: TextSize.body)).foregroundStyle(Palette.ink)
                      Text(SourceInfo.name(ref.source)).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    PhIcon("caret-right", size: 12).foregroundStyle(Palette.muted).accessibilityHidden(true)
                  }
                  .padding(.vertical, 12).contentShape(Rectangle())
                }
                .buttonStyle(ReviewRowStyle())
              }
            }
          }
        } else if let error = item.error {
          Placeholder(kind: .error(error) { Task { await load() } })
        } else if item.value == nil {
          Placeholder(kind: .loading)
        } else {
          Placeholder(kind: .empty("clock-counter-clockwise", L10n.timelineItemUpdated))
        }
      }
      .modifier(ReviewWidth())
      .rememberReadingPosition(reading.position, ready: item.value != nil || item.error != nil)
    }
    .background(Palette.paper)
    .navigationTitle(L10n.timeline)
    .toolbar { BackButton() }
    .task(id: store.revision) { if reading.loadedRevision != store.revision { await load() } }
  }

  func load() async {
    let revision = store.revision
    let reading = self.reading
    await reading.item.run {
      let matches = try await store.dataSource.diary(day)?.detail?.items?.filter {
        $0.id == id && (canonicalDate == nil || canonicalDate == $0.canonicalDate)
      } ?? []
      let value = matches.count == 1 ? matches.first : nil
      try Task.checkCancellation()
      guard revision == store.revision else { throw CancellationError() }
      reading.loadedRevision = revision
      return value
    }
  }
}
