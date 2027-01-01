import SwiftUI
import CollectorCore

struct ReviewPage: View {
  @Environment(ViewerStore.self) private var store

  private var reading: ReviewDayReading { store.reading.state { ReviewDayReading(day: store.reviewDay ?? Calendar.current.startOfDay(for: .now)) } }

  static func allowsDayRecords(backendSetup: AppSetup.ChecklistStep?) -> Bool { backendSetup == nil }

  static func showsDayRecordsLink(hasOriginalRecords: Bool?, selection: TimelineDaySelection) -> Bool {
    hasOriginalRecords ?? selection.hasActivity
  }

  var body: some View {
    TimelineView(.everyMinute) { clock in
      let today = Calendar.current.startOfDay(for: clock.date)
      ReviewDayContent(reading: reading, today: today, now: clock.date,
                       refresh: reading.refresh &+ store.contentRefresh)
    }
    .background(Palette.paper)
    .navigationTitle("")
    .toolbar(removing: defaultTitle)
    // 页面每 30 秒、窗口重新露出和数据变化时都会自己刷新，不放刷新按钮；⌘R 留给想立刻重读的人。
    .background {
      Button(L10n.refresh) { reading.refresh += 1 }.keyboardShortcut("r", modifiers: .command)
        .opacity(0).allowsHitTesting(false).accessibilityHidden(true)
    }
  }

  // 日期占用居中的标题位，不再为系统的空标题另外留出一栏。
  private var defaultTitle: ToolbarDefaultItemKind? {
    if #available(macOS 15.0, *) { return .title }
    return nil
  }
}

struct ReviewWidth: ViewModifier {
  @Environment(\.shortReadingWindow) private var shortWindow
  var maxWidth: CGFloat = 680

  func body(content: Content) -> some View {
    content.frame(maxWidth: maxWidth, alignment: .leading)
      .padding(.horizontal, 32).padding(.vertical, shortWindow ? 16 : 24)
      .frame(maxWidth: .infinity, alignment: .top)
  }
}

extension EnvironmentValues {
  @Entry var shortReadingWindow = false
}

struct TimelineReadingWidth: ViewModifier {
  @State private var shortWindow = false

  func body(content: Content) -> some View {
    content.modifier(ReviewWidth(maxWidth: TimelineReadingLayout.width))
      .environment(\.shortReadingWindow, shortWindow)
      // 只在窗口高度跨过界限时重排。滚动、展开内容或改变字号时都沿用原来的留白。
      .onGeometryChange(for: Bool.self) { ($0.bounds(of: .scrollView)?.height ?? .infinity) < 720 } action: {
        shortWindow = $0
      }
  }
}

/// Observe the header threshold in the title itself. Crossing it must not
/// rebuild the day's groups, records and toolbars on the scrolling frame.
private struct ScrolledDayTitle<Title: View>: View {
  let position: ReadingPosition
  @ViewBuilder let title: () -> Title

  var body: some View {
    if position.isPastTitle {
      title()
    } else {
      // An invisible full-size date would still displace the day controls.
      Color.clear.frame(width: 1, height: 1).accessibilityHidden(true)
    }
  }
}

struct ReviewDayContent: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  let reading: ReviewDayReading
  private var securityEvents: TimelineSecurityEventState { reading.securityEvents }
  /// 日期栏上选中的那天；读取完成后才替换正在显示的内容。
  /// 直接读 store，不收 `@Binding`：闭包做的 Binding 无法比较，滚动时整页会被反复判成“变了”、
  /// 连带详细档每一行重算，一天几十段时掉帧明显（2026-12-14 实测，用例 ScrollPerformanceTests）。
  var selectedDay: Date {
    get { store.reviewDay ?? today }
    nonmutating set { store.shownDay(today: today).wrappedValue = newValue }
  }
  private var selectedDayBinding: Binding<Date> { store.shownDay(today: today) }
  @State private var dateEdge: HorizontalEdge = .trailing
  @State private var stale = false
  @State private var staleTimer: Task<Void, Never>?
  @State private var distillStatus: TimelineDistillStatus?
  @State private var organizingEmptyDay: Date?
  @State private var requestingOrganization = false
  @State private var organizeNotice: OrganizeNotice?
  @State private var wideToolbar = false
  private enum OrganizeNotice {
    case info(String)
    case failure(String)
    /// 做完时还有草稿没整理成；点击前开始的草稿都整理好后自己收起。
    case unfinished(String, before: Date)
  }
  @State private var recoverySelection: RecordingRecoverySelection?
  @State private var showingWeek = false
  /// 键盘选中的那一段（简约档）。↑↓ 换段，回车或空格展开收起，Esc 收起；和搜索结果同一种选中样子。
  @State private var picked: String?
  @State private var setupPlaying = false
  @FocusState private var listFocused: Bool
  let today: Date
  let now: Date
  let refresh: Int

  init(reading: ReviewDayReading, today: Date, now: Date, refresh: Int) {
    self.reading = reading
    self.today = today
    self.now = now
    self.refresh = refresh
  }

  private var day: Date { reading.day }
  private var diary: Loader<DayDiary?> { reading.diary }
  private var records: Loader<[HistoryRecord]> { reading.records }

  private struct RecoveryKey: Equatable {
    let day: Date
    let refresh: Int
    let ready: Bool
  }

  private struct LoadKey: Equatable {
    let day: Date
    let refresh: Int
    let revision: Int
    let density: TimelineDensity
    let backendReady: Bool
  }

  private var localSetup: AppSetup.ChecklistStep? { store.isRemoteBackend ? nil : store.backendSetup }

  private func showsLocalRecovery(device: String?) -> Bool {
    guard localSetup == nil, selectedDay == day, !stale, let route = reading.recovery.found?.route else { return false }
    return store.canShowRecovery(on: route, device: current ? device : reading.detailed.device)
  }

  private var showsExpiry: Bool { isToday && !store.isRemoteBackend && store.canManageBackend }

  private func openRecovery(_ target: RecordingRecoveryTarget? = nil, device: String?) {
    let recovery = reading.recovery
    guard showsLocalRecovery(device: device), let route = recovery.found?.route else { return }
    if let target, !showsExpiry || target.deadline <= Date() || route.remote != nil { return }
    let ids = target?.ids ?? Set(recovery.recordings.filter { $0.reason == .failed }.map(\.id))
    reading.viewedFailures.note(ids, today: today, route: route)
    recoverySelection = .init(day: day, route: route, target: target)
  }

  private var allowsDayRecords: Bool { ReviewPage.allowsDayRecords(backendSetup: localSetup) }
  private var density: TimelineDensity { allowsDayRecords ? store.timelineDensity : .compact }
  private var position: ReadingPosition { density == .compact ? reading.compactPosition : reading.detailed.position }
  private var current: Bool { reading.loadedRevision == store.revision }
  /// 重新读取时继续显示上一版，新内容到了再原位换上，不先清空闪一下。
  private var review: DayDiary? { diary.value ?? nil }
  private var failed: Bool { review?.failed?.value == true }
  private var isToday: Bool { day == today }
  private var selection: TimelineDaySelection { TimelineDaySelection(diary: review, isToday: isToday, now: now) }
  /// 只有一台设备的日子没有筛选图标，之前选的也不生效。
  private func selectedDevice(in devices: [String]) -> String? {
    guard let device = reading.detailed.device else { return nil }
    return devices.count > 1 && devices.contains(device) ? device : nil
  }
  fileprivate struct CompactRow {
    let key: String
    let item: DayDiary.Item
    let isDraft: Bool
  }
  /// 列表里实际铺的一行：零碎内容折叠时是一条折叠行，点开后它的几段淡显地接在下面。
  fileprivate enum Entry: Identifiable {
    case segment(CompactRow, dim: Bool, member: Bool = false)
    case activity(key: String, group: TimelineReadingGroup<CompactRow>, open: Bool)
    case fold(key: String, rows: [CompactRow], open: Bool)
    var id: String {
      switch self {
      case .segment(let row, _, _): row.key
      case .fold(let key, _, _), .activity(let key, _, _): key
      }
    }
  }
  private func readingGroups(for selection: TimelineDaySelection) -> [TimelineReadingGroup<CompactRow>] {
    let date = TimelineDay.key(day)
    let live = review?.adjacentDrafts?.filter { ($0.expiresAt ?? .distantFuture) > now } ?? []
    let drafts = (selection.drafts + live.map(\.item).filter { !$0.isMediaGroup }).map {
      CompactRow(key: $0.occurrenceKey(on: date), item: $0, isDraft: true)
    }
    let polished = ((selection.reviewedItems ?? []) + selection.imports + (review?.adjacentItems ?? [])).map {
      CompactRow(key: $0.occurrenceKey(on: date), item: $0, isDraft: false)
    }
    let visible = (drafts + polished).filter { !store.isDeletingSegment($0.item, on: day) }
    return TimelineReadingGroup.groups(visible, in: LocalTimelineDay(day).interval, item: \.item)
  }
  private func filteredGroups(_ groups: [TimelineReadingGroup<CompactRow>], device: String?) -> [TimelineReadingGroup<CompactRow>] {
    guard let device else { return groups }
    let rows = groups.flatMap(\.members).filter { TimelineDeviceFilter.matches($0.item, selection: device) }
    return TimelineReadingGroup.groups(rows, in: LocalTimelineDay(day).interval, item: \.item)
  }
  private func entries(for groups: [TimelineReadingGroup<CompactRow>]) -> [Entry] {
    let date = TimelineDay.key(day)
    return TimelineFold.rows(groups, ordered: true, item: \.latest.item).flatMap { row -> [Entry] in
      switch row {
      case .segment(let group, let dim):
        if group.members.count == 1 && group.start >= day { return [.segment(group.latest, dim: dim)] }
        let key = "fold:activity:\(date):\(group.members[0].key)"
        let open = reading.openFolds.contains(key)
        return [.activity(key: key, group: group, open: open)] +
          (open ? group.members.map { .segment($0, dim: false, member: true) } : [])
      case .focus(let group): return [.segment(group.latest, dim: false)]
      case .folded(let groups):
        let rows = groups.map(\.latest)
        let key = "fold:\(rows.last!.key)"
        let open = reading.openFolds.contains(key)
        return [.fold(key: key, rows: rows, open: open)] + (open ? rows.map { .segment($0, dim: true, member: true) } : [])
      }
    }
  }
  private func toggleFold(_ key: String) {
    if reading.openFolds.remove(key) == nil { reading.openFolds.insert(key) }
  }
  private var hasSegments: Bool { review?.detail?.reviewedItems != nil }
  private var cutoff: Date? { review?.detail?.cutoff.flatMap(ViewerTime.parse) }

  var body: some View {
    // Derive the list, header and toolbar from one reading of the current day.
    // Never keep groups past this render: drafts can expire and records can be withdrawn.
    let daySelection = selection
    let groups = density == .compact ? readingGroups(for: daySelection) : []
    let devices = density == .compact ? TimelineDeviceFilter.devices(in: groups.flatMap(\.members).map(\.item))
                                      : Set(dayRecords.map(\.device)).sorted()
    let compactDevice = density == .compact ? selectedDevice(in: devices) : nil
    let filtered = density == .compact ? compactDevice != nil : reading.detailed.hasFilter
    Group {
      if density == .compact {
        compactList(groups: filteredGroups(groups, device: compactDevice), device: compactDevice,
                    newestDraft: daySelection.drafts.last?.occurrenceKey(on: TimelineDay.key(day)))
      } else {
        HistoryPage(reading: reading.detailed, day: day, diary: current ? review : nil, dayRecords: current ? records.value : nil,
                    dayError: current ? records.error : nil, refresh: refresh, retryDay: { reading.refresh += 1 }) { stats in
          dayHeader(stats: stats, filteredDevice: reading.detailed.device)
        }
        .id(day)
      }
    }
    .onGeometryChange(for: Bool.self) { $0.size.width >= 980 } action: { wideToolbar = $0 }
    .toolbar {
      PrincipalSlot {
        ScrolledDayTitle(position: position) { toolbarDate }
      }
      // 后台还没装好时没有可翻的天，也没有可筛的内容。
      if localSetup == nil {
        let placement = TimelineOrganizePlacement(selectedDay: selectedDay, loadedDay: day, today: today,
                                                   canManage: store.canManageBackend, hasDrafts: !daySelection.drafts.isEmpty)
        TimelineToolbar(day: selectedDayBinding, today: today) {
          filterMenus(devices: devices)
        } organize: {
          if placement == .toolbar { organizeButton(inToolbar: true, filtered: filtered) }
        } more: { moreItems(showOrganize: placement == .menu, filtered: filtered) }
      }
    }
    // 只有一台设备时没有筛选，用不着名字。
    .task(id: devices) { if devices.count > 1 { await store.nameDevices(devices) } }
    // 页首的提示行进出时，下面的时间线一起顺滑让位，不整块跳（挂在整页上，下面的列表也在同一次动画里）。
    .animation(Motion.standard, value: securityEvents.events.first?.id)
    .animation(Motion.standard, value: securityEvents.error)
    .animation(Motion.standard, value: store.pending.isEmpty)
    .animation(Motion.standard, value: localSetup)
    .animation(Motion.standard, value: store.deletedRecords)
    .onChange(of: selectedDay) { old, new in
      picked = nil
      dateEdge = new < old ? .leading : .trailing
      store.deletedRecords = nil
      organizeNotice = nil
    }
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
    // 沿用当天列表的刷新。只有今天同时检查临期的失败录音。
    .task(id: RecoveryKey(day: day, refresh: refresh, ready: localSetup == nil)) {
      guard localSetup == nil, let service = store.recordingRecovery else { return }
      let recovery = reading.recovery
      while !Task.isCancelled {
        await recovery.reload(service, day: day)
        await WindowVisibility.pause(.seconds(120))
      }
    }
    .task(id: reading.recovery.expiring.first?.deadline) {
      let recovery = reading.recovery
      guard let deadline = recovery.expiring.first?.deadline else { return }
      try? await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow)))
      if !Task.isCancelled { recovery.expire(at: Date()) }
    }
    .sheet(isPresented: $showingWeek) { WeekReviewSheet(day: selectedDay, today: today) }
    .sheet(item: $recoverySelection) { selection in
      let device = density == .compact ? compactDevice : reading.detailed.device
      if let service = store.recordingRecovery, showsLocalRecovery(device: device), selection.day == day,
         selection.route == reading.recovery.found?.route, selection.target == nil || showsExpiry {
        RecordingRecoverySheet(audio: service, selection: selection, state: reading.recovery) { reading.refresh += 1 }
      } else {
        Color.clear.task { recoverySelection = nil }
      }
    }
    .task(id: store.isRemoteBackend) {
      guard !store.isRemoteBackend else { reading.setupTools = nil; return }
      while !Task.isCancelled {
        let tools = try? await store.api.agentTools()
        guard !Task.isCancelled else { return }
        reading.setupTools = tools
        await WindowVisibility.pause(.seconds(30))
      }
    }
    .task(id: store.isRemoteBackend) {
      guard !store.isRemoteBackend else { return }
      let dataDir = Config.load().dataDir
      while !Task.isCancelled {
        let reachable = await AppSetup.isReachable(store.api.base)
        guard !Task.isCancelled else { return }
        store.noteBackend(AppSetup.checklistStep(in: dataDir, reachable: reachable))
        await WindowVisibility.pause(.seconds(store.backendSetup == nil && !store.backendInDoubt ? 5 : 1))
      }
    }
  }

  private func compactList(groups: [TimelineReadingGroup<CompactRow>], device: String?, newestDraft: String?) -> some View {
    let rows = groups.flatMap(\.members)
    let items = rows.map(\.item)
    let entries = entries(for: groups)
    return ScrollViewReader { scroll in
      ScrollView {
        VStack(alignment: .leading, spacing: 0) {
          // 页首和列表之间不画线，靠一段留白分开。
          dayHeader(filteredDevice: device, compactItems: items).padding(.horizontal, TimelineReadingLayout.edge).padding(.bottom, 20)
          // 展开一段可跨多个屏幕。保持行身份和真实高度稳定，避免滚动时反复估算可见范围。
          VStack(spacing: 0) {
            let showsProjects = TimelineProjectLabels.showsNames(in: items)
            let hasEditableActivity = store.segmentActionBinding.map { binding in
              rows.contains { SegmentActionTarget($0.item, on: TimelineDay.key(day), binding: binding) != nil }
            } ?? false
            // 合并只影响简约列表，展开后每段仍按原来的编号读取和修正。
            let hintKey = entries.compactMap { entry -> String? in
              if case .segment(let row, _, _) = entry, !row.item.isFocus, !row.item.isMediaGroup { return row.key } else { return nil }
            }.first
            ForEach(entries) { entry in
              switch entry {
              case .fold(let key, let folded, let open):
                TimelineFoldedRow(count: folded.count, open: open, selected: picked == key) { toggleFold(key) }
                  .transition(.opacity)
              case .activity(let key, let group, let open):
                TimelineFoldedRow(count: group.members.count, open: open, selected: picked == key,
                                  activity: group.latest.item, draft: group.latest.isDraft,
                                  times: ReviewTime.recent(group.lastActivity, on: day),
                                  continued: group.start < day) { toggleFold(key) }
                  .transition(.opacity)
              case .segment(let row, let dim, let member):
                let item = row.item
                TimelineSegmentRow(day: item.start.map { Calendar.current.startOfDay(for: $0) } ?? day, item: item,
                                   records: item.start.map { Calendar.current.isDate($0, inSameDayAs: day) } == false ? nil : records.value,
                                   compactPreview: !member, groupMember: member,
                                   projectName: showsProjects ? store.project(item.projectId)?.name : nil,
                                   offersThreadStory: true, isDraft: row.isDraft,
                                   isOrganizing: row.isDraft && catchUpIsOrganizing && TimelineCatchUp.covers(
                                     store.catchUpRequest, draftStart: item.start,
                                     isNewest: row.key == newestDraft),
                                   dim: dim,
                                   selected: picked == row.key,
                                   showsEditHint: row.key == hintKey &&
                                     store.editHints.shouldShow(.timeline, hasContent: hasEditableActivity),
                                   expanded: reading.expanded == row.key) {
                  reading.expanded = reading.expanded == row.key ? nil : row.key
                }
                .transition(.opacity)
              }
            }
          }
          .id(day)
          .transition(.dayChange)
          .opacity(stale ? 0.45 : 1)
          footer.padding(.horizontal, TimelineReadingLayout.edge).padding(.top, 20)
            .id(day)
            .transition(.dayChange)
        }
        .modifier(TimelineReadingWidth())
        .rememberReadingPosition(reading.compactPosition, ready: current)
      }
      // 整页接键盘：不画系统焦点框，选中的那段自己有底色。
      .focusable()
      .focused($listFocused)
      .focusEffectDisabled()
      .onKeyPress(keys: [.upArrow, .downArrow, .return, .space, .escape]) { navigate($0, entries: entries) }
      .onChange(of: picked) { _, key in
        guard let key else { return }
        Motion.animate(Motion.quick) { scroll.scrollTo(key) }
      }
      .onAppear { listFocused = true }
    }
  }

  private func navigate(_ press: KeyPress, entries: [Entry]) -> KeyPress.Result {
    guard press.modifiers.isDisjoint(with: [.command, .option, .control]) else { return .ignored }
    let keys = entries.map(\.id)
    let at = picked.flatMap(keys.firstIndex)
    switch press.key {
    case .downArrow:
      guard !keys.isEmpty else { return .ignored }
      // 第一次按从展开着的那段开始，没有就从第一段开始。
      if let at { picked = keys[min(at + 1, keys.count - 1)] }
      else { picked = reading.expanded.flatMap { keys.contains($0) ? $0 : nil } ?? keys[0] }
    case .upArrow:
      guard let at else { return .ignored }
      picked = keys[max(at - 1, 0)]
    case .return, .space:
      guard let picked, keys.contains(picked) else { return .ignored }
      if picked.hasPrefix("fold:") { Motion.animate { toggleFold(picked) } }
      else { reading.expanded = reading.expanded == picked ? nil : picked }
    case .escape:
      if let picked, reading.openFolds.contains(picked) { Motion.animate { toggleFold(picked) } }
      else if let picked, reading.expanded == picked { reading.expanded = nil }
      else if picked != nil { picked = nil }
      else if reading.expanded != nil { reading.expanded = nil }
      else { return .ignored }
    default:
      return .ignored
    }
    return .handled
  }

  private func dayHeader(stats: HistoryDayStats? = nil, filteredDevice activeDevice: String? = nil,
                         compactItems: [DayDiary.Item]? = nil) -> some View {
    let slot = setupSlot
    return VStack(alignment: .leading, spacing: 16) {
      FirstAgentReadLine(day: day, showingToday: isToday && selectedDay == day, yields: slot != .none || setupPlaying) {
        dateLine(stats)
        if localSetup == nil || hasSegments {
          headline(filteredDevice: activeDevice, hasGroups: compactItems?.isEmpty == false)
            .id(day)
            .transition(.dayChange)
            .opacity(stale ? 0.45 : 1)
          if let items = compactItems {
            // 零碎内容和专注块在活动条上画成淡色，不和整理出结果的时段抢眼。
            let intervals = TimelineActivity.confirmedIntervals(for: items.filter { !$0.isQuiet && !$0.isFocus }, on: day)
            let lightIntervals = TimelineActivity.confirmedIntervals(for: items.filter { $0.isQuiet || $0.isFocus }, on: day)
            if !intervals.isEmpty || !lightIntervals.isEmpty {
              DayActivityStrip(intervals: intervals, lightIntervals: lightIntervals, day: day)
                .id(day)
                .transition(.dayChange)
                .opacity(stale ? 0.45 : 1)
            }
          }
        }
      }
      if localSetup == nil, activeDevice == nil || activeDevice == store.device,
         density == .compact || (reading.detailed.brush == nil &&
           (reading.detailed.lane == nil || reading.detailed.lane == .voice)) {
        MeetingProgressLines(reading: reading)
      }
      if isToday, let organizeNotice {
        switch organizeNotice {
        case .info(let message), .unfinished(let message, _):
          SettingsMessage(text: message, warning: false).transition(.notice)
        case .failure(let message):
          TimelineFailureLine(text: message, request: { .init(.summary) }).transition(.notice)
        }
      }
      if let deleted = store.deletedRecords {
        HStack(spacing: 8) {
          PhIcon("check", size: 14)
          Text(L10n.deletedRecords(deleted))
        }
        .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted).padding(.vertical, 4)
        .transition(.notice)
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
      }
      SetupChecklist(backend: localSetup, backendChecked: store.backendChecked || store.isRemoteBackend,
                     readiness: localSetup == nil ? reading.setup.map {
                       SetupReadiness(health: $0.health, tools: store.isRemoteBackend ? nil : reading.setupTools)
                     } : nil,
                     minuteModel: reading.setup?.minuteModel, slot: slot, playing: $setupPlaying)
        .transition(.notice)
      BackupReminderLine()
      if localSetup == nil {
        if let update = store.update.available {
          TimelineUpdateLine(notice: store.update, update: update).id(update.version).transition(.notice)
        }
        if slot == .pending { TimelinePendingLine().transition(.notice) }
        if showsLocalRecovery(device: activeDevice) {
          if showsExpiry, let target = reading.recovery.notice(today: today, now: Date(), viewed: reading.viewedFailures,
                                                              meetings: store.displayedMeetings) {
            RecordingRecoveryNotice(report: { dayIssue(.recordingRecovery, on: target.day) }, failed: target.ids.count, target: target) {
              openRecovery(target, device: activeDevice)
            }.transition(.notice)
          }
          if reading.recovery.failedCount > 0 {
            RecordingRecoveryNotice(report: { dayIssue(.recordingRecovery) }, failed: reading.recovery.failedCount) {
              openRecovery(device: activeDevice)
            }.transition(.notice)
          }
        }
      }
    }
  }

  /// 页首只留一个提示位：后台、必要权限或整理失败 > 待确认 > 配置模型 > 等第一次整理 > AI 第一次来查（2026-12-12 Claude 决定）。
  private var setupSlot: SetupChecklist.Slot {
    let health = localSetup == nil ? reading.setup?.health : nil
    let tools = store.isRemoteBackend ? nil : reading.setupTools
    return SetupChecklist.slot(
      backend: localSetup, backendChecked: store.backendChecked || store.isRemoteBackend,
      missingPermissions: !store.displayedPermissions.required.isEmpty,
      health: health,
      modelMissing: SetupChecklist.modelMissing(health: health, remote: store.isRemoteBackend,
                                                minuteModel: reading.setup?.minuteModel, tools: tools),
      hasPending: !store.pending.isEmpty)
  }

  /// 当天能筛的来源和设备。简约档只按设备筛，详细档两样都有。
  private var dayRecords: [HistoryRecord] { (records.value ?? []) + (reading.detailed.activity.value?.missing ?? []) }
  private var lanes: [Lane] {
    guard density == .detailed else { return [] }
    let present = Set(dayRecords.map { Lane.of($0.source) })
    return Lane.allCases.filter(present.contains)
  }

  // At the minimum width only two active filters compete with the scrolling date.
  private var compactToolbarDate: Bool {
    !wideToolbar && density == .detailed && reading.detailed.lane != nil && reading.detailed.device != nil
  }

  @ViewBuilder private func filterMenus(devices: [String]) -> some View {
    @Bindable var filter = reading.detailed
    let lanes = self.lanes
    if density == .detailed && (lanes.count > 1 || filter.lane != nil) {
      TimelineFilterMenu(icon: "funnel-simple", title: L10n.source, all: L10n.allSources, options: lanes,
                         selection: $filter.lane, name: \.name) { filter.clearToolbarFilter(.source) }
    }
    if devices.count > 1 || (density == .detailed && filter.device != nil) {
      let names = store.deviceFilterNames(devices)
      // 简约档只应用当天有的设备，保留从其他日期记住的选择。
      let selection = Binding(get: { density == .compact ? selectedDevice(in: devices) : filter.device }, set: { filter.device = $0 })
      TimelineFilterMenu(icon: "devices", title: L10n.device, all: L10n.allDevices, options: devices,
                         labelWidth: wideToolbar ? 240 : (compactToolbarDate && position.isPastTitle ? 100 : 144),
                         selection: selection, name: { names[$0] ?? store.deviceName($0) }) { filter.clearToolbarFilter(.device) }
    }
  }

  private func organizeButton(inToolbar: Bool, filtered: Bool) -> some View {
    // 整理请求覆盖今天全部草稿，设备、来源和框选时段只改变当前视图。
    // 打开时间线自动排的补整理只碰安静满 30 分钟的段，不能挡住“现在整理”；只有点过的那次还在做时才停用并照实写。
    let busy = requestingOrganization || TimelineCatchUp.isOrganizingNow(store.catchUpRequest)
    let title = busy ? L10n.text(zh: "正在整理…", en: "Organizing…")
      : filtered ? L10n.text(zh: "整理全部草稿", en: "Organize all drafts")
      : L10n.text(zh: "现在整理", en: "Organize now")
    return Button {
      store.noteDiagnosticButton(.organizeNow)
      Task { await organizeNow() }
    } label: {
      // 玻璃胶囊贴着字，自己多留边；旧系统的工具栏块自带边距。
      Text(title).fixedSize().padding(.horizontal, inToolbar && SystemLook.hasGlass ? 10 : 0)
    }
    .disabled(busy)
  }

  @ViewBuilder private func moreItems(showOrganize: Bool, filtered: Bool) -> some View {
    let device = filtered ? reading.detailed.device : nil
    let hasRecordings = !reading.recovery.recordings.isEmpty && showsLocalRecovery(device: device)
    Section {
      Button(L10n.addTimelineNote) { store.addingNote = true }.keyboardShortcut("n")
      if store.canBeginMediaImport { Button(MediaWords.menu) { store.beginMediaImport() } }
      if showOrganize { organizeButton(inToolbar: false, filtered: filtered) }
    }
    if density == .compact || hasRecordings {
      Section {
        if density == .compact { Button(L10n.allRecordsForThisDay) { store.showDayRecords(day) } }
        if density == .compact, reading.detailed.device == nil {
          Button(L10n.text(zh: "这一周…", en: "Week in review…")) { showingWeek = true }
        }
        // 没认出声音的录音由系统自己消化（到保留期自动删除），想找回时才从这里打开。
        if hasRecordings {
          Button(L10n.text(zh: "没转写的录音…", en: "Recordings not transcribed…")) { openRecovery(device: device) }
        }
      }
    }
  }

  private func dateLine(_ stats: HistoryDayStats?) -> some View {
    ViewThatFits(in: .horizontal) {
      HStack(alignment: .firstTextBaseline, spacing: 16) {
        dateTitle.fixedSize()
        Spacer(minLength: 0)
        stats.fixedSize()
      }
      VStack(alignment: .leading, spacing: 4) {
        dateTitle
        stats
      }
    }
  }

  private var dateTitle: some View {
    TimelineDateButton(day: selectedDayBinding, today: today) {
      // 换天时只有日期数字朝翻页方向滚过去。
      dateStamp.foregroundStyle(Palette.ink)
        .contentTransition(Motion.reduced ? .opacity : .numericText(countsDown: dateEdge == .leading))
      Text(ViewerFormat.weekday(selectedDay))
        .font(.system(size: TextSize.scaled(TextSize.body, readingScale), weight: .medium)).foregroundStyle(Palette.muted)
        .contentTransition(.opacity)
    }
    .padding(.leading, -8)
    .animation(Motion.standard, value: selectedDay)
  }

  /// 页首的日期滚走以后，由标题栏接着说明在看哪一天。
  private var toolbarDate: some View {
    TimelineDateButton(day: selectedDayBinding, today: today, chevronSize: 10) {
      Text(compactToolbarDate ? ViewerFormat.date(selectedDay, now: today)
                              : ReviewDateStamp.short(selectedDay, today: today)).monospacedDigit()
        .font(.system(size: TextSize.body, weight: .semibold)).foregroundStyle(Palette.ink)
        .contentTransition(Motion.reduced ? .opacity : .numericText(countsDown: dateEdge == .leading))
    }
    .animation(Motion.standard, value: selectedDay)
  }

  private var dateStamp: SwiftUI.Text {
    let size = TextSize.scaled(TextSize.display, readingScale)
    let numerals = Font.system(size: size, weight: .semibold).monospacedDigit()
    if AppLanguage.current == .zh {
      let parts = Calendar.current.dateComponents([.year, .month, .day], from: selectedDay)
      let units = Font.system(size: TextSize.scaled(25, readingScale), weight: .medium)
      let month = Text(String(parts.month ?? 0)).font(numerals)
      let day = Text(String(parts.day ?? 0)).font(numerals)
      let monthUnit = Text("月").font(units), dayUnit = Text("日").font(units)
      let monthAndDay = Text("\(month)\(monthUnit) \(day)\(dayUnit)")
      if let year = parts.year, ReviewDateStamp.showsYear(selectedDay, today: today) {
        let yearLabel = Text(verbatim: "\(year) 年").font(.system(size: TextSize.scaled(TextSize.overview, readingScale), weight: .medium).monospacedDigit())
        return Text("\(yearLabel) \(monthAndDay)")
      }
      return monthAndDay
    }
    return Text(ReviewDateStamp.englishDate(selectedDay, today: today))
      .font(numerals)
  }

  @ViewBuilder private func headline(filteredDevice: String?, hasGroups: Bool) -> some View {
    let overview = InkOverviewSnapshot(day: day, text: review?.summary, unfiltered: filteredDevice == nil,
                                       loaded: diary.value != nil && day == selectedDay)
    // 详细档的页面更宽，概述也限在阅读栏的宽度里，一行不超过约 40 个字。
    InkOverview(snapshot: overview, maxWidth: TimelineReadingLayout.headlineWidth) {
      if density == .compact { compactStatus(hasGroups: hasGroups) }
    }
  }

  @ViewBuilder private func compactStatus(hasGroups: Bool) -> some View {
    let selection = self.selection
    let hasContent = selection.hasContent
    if current, localSetup == nil, let error = diary.error ?? (hasContent ? nil : records.error) {
      TimelineFailureLine(text: error, request: { .init(.timelineLoad) }, retry: { Task { await load() } })
    } else if failed && selection.reviewedItems == nil {
      // Shown above the drafts too: they are on screen precisely because organizing did not finish.
      TimelineFailureLine(text: L10n.lastSummaryFailed, request: { dayIssue(.summary) })
    } else if selection.hasActivity || hasGroups {
      EmptyView()
    } else if diary.value == nil || (!hasContent && records.value == nil) {
      DelayedProgress(label: L10n.loadingTimeline)
    } else if records.value?.isEmpty == true && review?.detail == nil {
      VStack(alignment: .leading, spacing: 12) {
        status(L10n.noRecordsForThisDay)
        EmptyDayNextSteps(day: day, today: today) { selectedDay = $0 }
      }
    } else if organizingEmptyDay == day, distillStatus?.distill.canOrganize(at: Date()) == true {
      status(L10n.summarizing)
    } else {
      status(L10n.noTimelineActivitiesForThisDay)
    }
  }

  private var footer: some View {
    let selection = self.selection
    // 左边没有截止时间时，“这一天的全部记录”靠左跟在页首下面，不孤零零挂在右端。
    let emptyDay = selection.reviewedItems?.isEmpty == true && cutoff != nil && !selection.hasActivity
    // 过去的一天已经整理到 24:00、没有草稿也没出错时，“内容截至 24:00”没有信息量，不写（2026-12-11）。
    let wholeDay = cutoff.map { $0 >= ViewerTime.dayBounds(day).end } == true && selection.drafts.isEmpty && !failed
    let hasNote = emptyDay ? failed : (selection.reviewedItems != nil && cutoff != nil && !wholeDay)
    return VStack(alignment: .leading, spacing: 4) {
      HStack(alignment: .firstTextBaseline, spacing: 16) {
        if emptyDay {
          // 空白的一天只在整理失败时显示这一行。
          if failed { TimelineFailureLine(text: L10n.lastSummaryFailed, request: { dayIssue(.summary) }) }
        } else if selection.reviewedItems != nil, let at = cutoff, !wholeDay {
          // 有草稿时截止时间只代表润色到哪，草稿本身已经更新到最新。
          Text(ReviewTime.cutoff(at, on: day, selection: selection, failed: failed))
            .foregroundStyle(failed ? Palette.attention : Palette.muted)
            .rollingNumber(at)
          if failed { IssueReportButton { dayIssue(.summary) } }
        }
        if hasNote { Spacer(minLength: 0) }
        if allowsDayRecords, ReviewPage.showsDayRecordsLink(
          hasOriginalRecords: records.value.map { !$0.isEmpty }, selection: selection
        ) {
          Button(L10n.allRecordsForThisDay) { store.showDayRecords(day) }.buttonStyle(.accentLink)
        }
      }
      .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
    }
  }

  private func dayIssue(_ category: DiagnosticShare.Category, on date: Date? = nil) -> IssueReportRequest {
    let bounds = ViewerTime.dayBounds(date ?? day)
    let end = min(bounds.end, Date())
    let range = end >= bounds.start ? bounds.start...end : nil
    return .init(category, range: range)
  }

  private func status(_ text: String, color: Color = Palette.muted) -> some View {
    // 和当天概述同一个位置、同一种宋体，只是淡一些：这一天还没有可读的内容时，页面自己说一句。
    let size = TextSize.scaled(TextSize.title, readingScale)
    return Text(text).font(.serif(size)).lineSpacing(TextSize.serifLineSpacing(size)).foregroundStyle(color)
      .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
  }

  private func loadSetup() async -> TimelineDistillStatus? {
    let remote = store.isRemoteBackend
    do {
      let status = try await store.api.get(TimelineDistillStatus.self, "/v1/status", device: .init("status.get"))
      let health = status.distill.health
      let config = health.state == .working ? nil : try? await store.api.modelSettings().tiers["minute"]
      try Task.checkCancellation()
      guard remote == store.isRemoteBackend else { return nil }
      reading.setup = (health, config)
      return status
    } catch is CancellationError {
    } catch {
      if remote == store.isRemoteBackend { reading.setup = nil }
    }
    return nil
  }

  private var catchUpIsOrganizing: Bool {
    guard let date = review?.catchUpDate, let request = store.catchUpRequest else { return false }
    return distillStatus?.distill.canOrganize(at: Date()) == true
      && TimelineDistillStatus.covers(request, range: DistillDateRange(from: date, to: date))
  }

  private func organizeNow() async {
    guard !requestingOrganization, selectedDay == today else { return }
    let binding = store.revision
    requestingOrganization = true
    organizeNotice = nil
    defer { requestingOrganization = false }
    do {
      let result = try await store.api.organizeNow()
      guard binding == store.revision, selectedDay == today else { return }
      if let request = result.request, TimelineCatchUp.isRunning(request) {
        store.catchUpRequest = request
      }
      if let cooldown = result.cooldown {
        organizeNotice = .info(cooldown.message)
      } else if result.alreadyOrganizing {
        organizeNotice = .info(L10n.text(zh: "已在整理", en: "Already organizing"))
      }
      reading.refresh += 1
    } catch {
      guard binding == store.revision, selectedDay == today else { return }
      organizeNotice = .failure(UserFacingError.message(for: error, fallback: L10n.Settings.summaryFailure))
    }
  }

  /// 打开今天的时间线时按需补整理（规则见 TimelineCatchUp）。返回 true 表示补整理刚结束，需要马上重新读取。
  private func catchUp() async -> Bool {
    guard !Task.isCancelled, !store.settingsPresented, current, diary.error == nil else { return false }
    if let request = store.catchUpRequest {
      guard let list = try? await store.api.distillRequests(), !Task.isCancelled,
            // 等回复时用户点了“现在整理”，跟踪的请求已换成那一次，不能用旧的补整理盖回去。
            store.catchUpRequest?.id == request.id else { return false }
      let latest = list.first { $0.id == request.id }
      store.catchUpRequest = latest
      if request.kind == "organize_now" {
        if let cooldown = distillStatus?.distill.activeCooldown(at: Date()) {
          organizeNotice = .info(cooldown.message)
        } else if latest?.status == "running" {
          // 暂停结束、开始整理了：草稿行上的“正在整理”接手，撤下“几点接着整理”。
          organizeNotice = nil
        } else if latest?.status == "failed" {
          organizeNotice = .failure(latest?.error.map(ModelErrorText.plain) ?? L10n.Settings.summaryFailure)
        } else if latest?.status == "done" {
          organizeNotice = OrganizeNowNotice.unfinished(latest?.unfinishedDrafts).flatMap { text in
            ViewerTime.parse(request.createdAt).map { .unfinished(text, before: $0) }
          }
        }
      }
      if TimelineCatchUp.isRunning(latest) { return false }
      store.catchUpRequest = nil
      return true
    }
    if !selection.drafts.isEmpty, let date = review?.catchUpDate, store.canManageBackend,
       let list = try? await store.api.distillRequests(), !Task.isCancelled,
       let request = list.first(where: { $0.kind == "organize_now" && $0.from == date && TimelineCatchUp.isRunning($0) }) {
      store.catchUpRequest = request
      return false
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

  // 跳到原文时，等当天概述通过访问检查，再让分组和多页原文同时读取。
  // 已显示的日期沿用原有刷新路径，不额外读取分组。
  private func groupsForJump(_ target: Date, revision: Int) async -> HistoryPageReading.GroupRead? {
    guard density == .detailed, store.historyFocus != nil, reading.loadedRevision == nil,
          reading.detailed.loadedKey == nil, !Task.isCancelled, store.revision == revision else { return nil }
    let content = store.contentRefresh
    let result: Result<HistoryPageReading.Groups, Error>
    do { result = .success(try await store.dataSource.segments(target)) }
    catch { result = .failure(error) }
    return .init(day: target, revision: revision, refresh: refresh, content: content, result: result)
  }

  private func load() async {
    PageReloads.note(.timelineLoad)
    let target = selectedDay
    let revision = store.revision
    let switching = target != day
    // 折回正在显示的那天（或同一天刷新）时，之前换天留下的压淡和计时一并撤掉。
    if switching { markStaleLater() } else { clearStale() }
    async let readiness = loadSetup()
    var nextDiary: DayDiary?
    var diaryError: String?
    var blockingError: String?
    do {
      nextDiary = try await store.dataSource.readingDiary(target)
      try Task.checkCancellation()
    } catch is CancellationError {
      _ = await readiness
      return
    } catch {
      diaryError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      if density == .detailed, (error as? HubError)?.allowsIndependentResults != true { blockingError = diaryError }
    }
    let selection = TimelineDaySelection(diary: nextDiary, isToday: target == today, now: now)
    // 简约档已有整理段或草稿时不拉整天原文，展开单段再按需读取；详细档或空天再拉当天原始记录。
    let needsRecords = density == .detailed || !selection.hasActivity
    var nextRecords: [HistoryRecord]?
    var recordsError = blockingError
    var incoming: HistoryPageReading.GroupRead?
    if needsRecords, blockingError == nil {
      do {
        async let groups = groupsForJump(target, revision: revision)
        nextRecords = try await store.dataSource.day(target)
        incoming = await groups
        try Task.checkCancellation()
      } catch is CancellationError {
        _ = await readiness
        return
      } catch {
        recordsError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      }
    }
    // 只有简约档的空白日需要等整理状态。能读到的活动先显示，不能卡在配置查询上。
    let status = density == .compact && !selection.hasActivity ? await readiness : nil
    var activeRequest = false
    if density == .compact, !selection.hasActivity, let status, status.distill.canOrganize(at: Date()),
       TimelineDistillStatus.hasSourceMaterial(nextRecords), !Task.isCancelled, target == selectedDay {
      let requests = try? await store.api.distillRequests()
      let range = status.canonicalRange(for: target)
      activeRequest = requests?.contains { TimelineDistillStatus.covers($0, range: range) } == true
    }
    guard !Task.isCancelled, target == selectedDay else { return }
    let settled = revision == store.revision
    if settled {
      organizingEmptyDay = activeRequest ? target : nil
      if case .unfinished(_, let before)? = organizeNotice,
         !selection.drafts.contains(where: { ViewerTime.parse($0.tStart).map { $0 < before } ?? false }) {
        organizeNotice = nil
      }
    }
    let intervals = TimelineActivity.confirmedIntervals(for: (selection.reviewedItems ?? []) + selection.drafts, on: target)
    if switching {
      // 新的一天整块淡换进来（翻页方向由日期栏数字的滚动交代）；详细档带工具栏和右侧详情栏，叠着过渡会闪，直接换。
      withAnimation(density == .compact ? Motion.page : nil) {
        reading.changeDay(to: target)
        reading.activityIntervals = intervals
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
        // 概述暂时不可用时仍能读本轮成功取回的原文。绝不沿用上一版的记录。
        records.value = density == .detailed && settled ? nextRecords : nil
        records.error = recordsError
        if settled { reading.loadedRevision = revision }
      }
    } else {
      // 手记已确认写入。让它和原来可见的行一起就位，避免两组文字淡换重叠。
      let addedNote = selection.drafts.contains { draft in
        draft.sources.contains("manual.note") && review?.drafts?.contains(where: { $0.id == draft.id }) != true
      }
      if diaryError == nil, diary.value != .some(nextDiary) { PageReloads.note(.timelineChanged) }
      diary.apply(animated: addedNote ? false : nil) {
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

    if settled, let incoming { reading.detailed.incoming = incoming }
    if switching { clearStale() }
    // 复用同一次状态查询，留给接下来的整理判断。换日后到达的回复不能覆盖新一天。
    let latest = await readiness
    guard !Task.isCancelled, target == selectedDay, revision == store.revision else { return }
    distillStatus = latest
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

/// Reads the existing status and dated request list. A dirty day can sit idle indefinitely.
struct TimelineDistillStatus: Decodable {
  struct Distill: Decodable {
    private typealias Cooldown = HubAPI.OrganizeNowResult.Cooldown
    private enum CodingKeys: String, CodingKey { case configError, cooldown }
    let health: DistillHealth
    private let configError: String?
    private let cooldown: Cooldown?

    init(from decoder: Decoder) throws {
      let values = try decoder.container(keyedBy: CodingKeys.self)
      health = try DistillHealth(from: decoder)
      configError = try values.decodeIfPresent(String.self, forKey: .configError)
      cooldown = try values.decodeIfPresent(Cooldown.self, forKey: .cooldown)
    }

    func activeCooldown(at now: Date) -> HubAPI.OrganizeNowResult.Cooldown? {
      guard let cooldown, let until = ViewerTime.parse(cooldown.until), now < until else { return nil }
      return cooldown
    }

    func canOrganize(at now: Date) -> Bool {
      guard configError == nil, health.isResponding(at: now) else { return false }
      if case .failing = health.state(at: now) { return false }
      return activeCooldown(at: now) == nil
    }
  }

  let distill: Distill
  private let timezone: RemoteBackendStatus.Timezone?

  func canonicalRange(for day: Date) -> DistillDateRange {
    DistillDateRange(start: day, end: day, hubTimeZone: timezone.flatMap { TimeZone(identifier: $0.current) })
  }

  static func covers(_ request: DistillRequestInfo, range: DistillDateRange) -> Bool {
    guard TimelineCatchUp.isRunning(request), let from = request.from, let to = request.to else { return false }
    return from <= range.to && to >= range.from
  }

  static func hasSourceMaterial(_ records: [HistoryRecord]?) -> Bool {
    records?.contains { record in
      let lane = Lane.of(record.source)
      return !record.isImportedMedia && record.sensitivity != "private" && lane != .screen && lane != .browser
    } == true
  }
}

private extension HubAPI.OrganizeNowResult.Cooldown {
  var message: String {
    if kind == "budget" { return L10n.Settings.dailyUsageLimitNote }
    if let end = ViewerTime.parse(until), let waiting = OrganizeNowNotice.waiting(kind: kind, until: end) { return waiting }
    return kind.map(ModelErrorText.plain) ?? L10n.Settings.summaryFailure
  }
}

struct ReviewHeadline: View {
  @Environment(\.readingScale) private var readingScale
  let text: String
  let size: CGFloat

  var body: some View {
    let scaledSize = TextSize.scaled(size, readingScale)
    let spacing = TextSize.serifLineSpacing(scaledSize)
    BalancedLead(spacing: spacing) {
      Text(text).font(.serif(scaledSize)).lineSpacing(spacing)
    }
  }
}

/// Balance short leads using the original selectable Text. A long word can
/// force an extra wrap, so only accept a width that preserves the line count.
private struct BalancedLead: Layout {
  let spacing: CGFloat

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    guard let text = subviews.first else { return .zero }
    let size = text.sizeThatFits(proposal)
    guard let width = proposal.width, width.isFinite, width > 0 else { return size }
    let ideal = text.sizeThatFits(.unspecified)
    guard ideal.width > width, ideal.height > 0 else { return size }
    // Use the measured height. Two lines of unbroken width can take three
    // lines at word boundaries, leaving the last word by itself.
    let lines = ((size.height + spacing) / (ideal.height + spacing)).rounded()
    guard (2...4).contains(lines), ideal.width < (lines - 0.35) * width else { return size }
    let target = ceil(ideal.width / lines * 1.12)
    for candidate in [target, ceil((target + width) / 2)] where candidate < width {
      let fit = text.sizeThatFits(.init(width: candidate, height: nil))
      if fit.height <= size.height { return CGSize(width: candidate, height: fit.height) }
    }
    return size
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    subviews.first?.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(bounds.size))
  }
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

  /// 标题栏里的小日期。
  static func short(_ date: Date, today: Date) -> String {
    [ViewerFormat.date(date, now: today), ViewerFormat.weekday(date)].joined(separator: " ")
  }

  static func accessibilityLabel(_ date: Date, today: Date, calendar: Calendar = .current,
                                 lang: AppLanguage = .current) -> String {
    let weekday = ViewerFormat.weekday(date, calendar: calendar, lang: lang)
    if lang == .en { return "\(weekday), \(englishDate(date, today: today, calendar: calendar))" }
    return "\(ViewerFormat.date(date, now: today, calendar: calendar, lang: lang)) \(weekday)"
  }
}

enum ReviewTime {
  /// Backfilled drafts can be visible even when there is no active catch-up request.
  static func cutoff(_ date: Date, on day: Date, selection: TimelineDaySelection, failed: Bool) -> String {
    L10n.timelineCutoff(clock(date, on: day), hasDrafts: !selection.drafts.isEmpty, failed: failed)
  }

  static func clock(_ date: Date, on day: Date, calendar: Calendar = .current, lang: AppLanguage = .current) -> String {
    if lang == .zh && date == ViewerTime.dayBounds(day, calendar: calendar).end { return "24:00" }
    return ViewerFormat.clock(date, calendar: calendar, lang: lang)
  }

  struct Times: Equatable { var start: String; var end: String? }

  static func recent(_ last: Date, on day: Date, calendar: Calendar = .current, lang: AppLanguage = .current) -> Times {
    let time = clock(last, on: day, calendar: calendar, lang: lang)
    let next = last > ViewerTime.dayBounds(day, calendar: calendar).end
    return Times(start: next ? L10n.nextDayTime + "\n" + time : time)
  }

  static func range(_ start: Date, _ end: Date) -> Times {
    let from = clock(start, on: start)
    let to = clock(end, on: start)
    let next = end > ViewerTime.dayBounds(start).end
    return Times(start: from, end: next ? L10n.nextDayTime + "\n" + to : (to == from ? nil : to))
  }

  /// 一段的起止时刻，没有在场时长或在同一分钟里结束时只有开始（共用样例 schema/fixtures/segment-times.json）。
  static func times(_ item: DayDiary.Item, on day: Date, calendar: Calendar = .current, lang: AppLanguage = .current) -> Times {
    guard let a = item.start else { return Times(start: "") }
    let start = clock(a, on: day, calendar: calendar, lang: lang)
    guard let b = item.end, TimelinePresence.hasDuration(activeSeconds: item.activeSeconds, start: a, end: b) else { return Times(start: start) }
    let end = clock(b, on: day, calendar: calendar, lang: lang)
    return Times(start: start, end: end == start ? nil : end)
  }
}
