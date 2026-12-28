import SwiftUI
import CollectorCore

struct ProjectPage: View {
  @Environment(\.readingScale) private var readingScale
  let id: String
  var location = ReadingSession.Location()
  @Environment(ViewerStore.self) private var store
  @AppStorage("viewer.sidebarVisible") private var sidebarVisible = true
  @State private var pendingEvidence: (revision: Int, records: [ProjectEvidence])?
  @State private var loadingMore = false
  @State private var moreError: String?
  @State private var closedTasks: [ClosedTask] = []

  private struct ClosedTask {
    let thread: HubThread
    let index: Int
    let status: HubAPI.TaskStatus
  }

  private func withUndoRows(_ threads: [HubThread]) -> [HubThread] {
    var rows = threads
    for task in closedTasks.sorted(by: { $0.index < $1.index }) {
      rows.removeAll { $0.id == task.thread.id }
      rows.insert(task.thread, at: min(task.index, rows.count))
    }
    return rows
  }

  private var reading: ProjectReading { store.session(in: location.stack).state(location) { ProjectReading() } }
  private var context: Loader<[HubThread]> { reading.context }
  private var timeline: Loader<HubAPI.TimelineResult> { reading.timeline }
  private var current: Bool { reading.loadedRevision == store.revision }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 32) {
        projectOverview
        evidenceLinks
        if nothingYet {
          // 两块都空着时合成一句，不叠两个小标题和两句空话（2026-12-11 用户确认）。
          ReadingNote(readingScale: readingScale, text: L10n.nothingInProjectLately)
            .padding(.horizontal, TimelineReadingLayout.edge)
            .transition(.opacity)
        } else {
          VStack(alignment: .leading, spacing: 12) {
            sectionTitle(L10n.inProgress).padding(.horizontal, TimelineReadingLayout.edge)
            ongoingWork
          }
          VStack(alignment: .leading, spacing: 12) {
            sectionTitle(L10n.recentProgress).padding(.horizontal, TimelineReadingLayout.edge)
            results
          }
        }
      }
      // “正在推进”就是 AI 查项目进展时看到的事项，随整理变化，和下面两块一样自己重读。
      // 挂在外层：两块合成一句时也要接着读，有了新事项才换回来。
      .task(id: store.contentKey) {
        while !Task.isCancelled { await loadContext(); await WindowVisibility.pause(.seconds(30)) }
      }
      .modifier(TimelineReadingWidth())
      .rememberReadingPosition(reading.position, ready: current && reading.contextRevision == store.revision)
    }
    .background(Palette.paper)
    .navigationTitle("")
    .modifier(QuietPageTitle())
    .toolbar {
      BackButton()
      if let project = store.project(id) {
        ToolbarItem(placement: .primaryAction) {
          Menu {
            ProjectMenuActions(project: project)
          } label: { PhIcon("dots-three", size: PhIcon.toolbar, label: L10n.more) }
            .menuIndicator(.hidden).help(L10n.more)
        }
      }
    }
    // 概况、事项和原话入口一起跟上刚完成的整理。近期进展仍按原来的间隔读取。
    .task(id: store.contentKey) {
      while !Task.isCancelled { await loadOverview(); await WindowVisibility.pause(.seconds(30)) }
    }
    .task(id: store.canReadLiveProjectEvidence ? store.revision : nil) {
      pendingEvidence = nil
      guard store.canReadLiveProjectEvidence else { return }
      let revision = store.revision
      while !Task.isCancelled {
        let records = try? await store.dataSource.projectEvidence(id)
        guard !Task.isCancelled, revision == store.revision, store.canReadLiveProjectEvidence else { return }
        pendingEvidence = records.map { (revision, $0) }
        await WindowVisibility.pause(.seconds(30))
      }
    }
    .task(id: store.contentKey) {
      // 数据变化时列表回到第一页；只是整理有了新结果时原地重读。
      if !current {
        reading.loadedMore = false
        await load()
      } else if reading.loadedRefresh != store.contentRefresh {
        await load()
      }
      // 加载过更早的日期也定时重读：只换第一页那几天，下面已经加载的更早日期留着。
      while !Task.isCancelled {
        await WindowVisibility.pause(.seconds(180))
        if !Task.isCancelled { await load() }
      }
    }
  }

  @ViewBuilder private var projectOverview: some View {
    // 侧栏里选中的项目已经写着名字；侧栏收起时页面自己写出来。
    let showsName = store.section != .project(id) || !sidebarVisible
    let brief = reading.overview?.revision == store.revision ? reading.overview?.brief : nil
    if showsName || brief != nil {
      VStack(alignment: .leading, spacing: 12) {
        if showsName {
          Text(store.project(id)?.name ?? L10n.project)
            .font(.system(size: TextSize.scaled(TextSize.heading, readingScale), weight: .semibold)).foregroundStyle(Palette.ink)
            .accessibilityAddTraits(.isHeader)
        }
        if let brief {
          // 与时间线当天概述同一样式：页首一句话是这一页的视觉锚点。
          ReviewHeadline(text: brief, size: TextSize.overview)
            .foregroundStyle(Palette.ink)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            .frame(maxWidth: TimelineReadingLayout.headlineWidth, alignment: .leading)
        }
      }
      .padding(.horizontal, TimelineReadingLayout.edge)
    }
  }

  private func sectionTitle(_ title: String) -> some View {
    Text(title).sectionTitle(readingScale: readingScale)
      .accessibilityAddTraits(.isHeader)
  }

  @ViewBuilder private var evidenceLinks: some View {
    if store.canReadLiveProjectEvidence, let pendingEvidence,
       pendingEvidence.revision == store.revision, !pendingEvidence.records.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        sectionTitle(L10n.pendingProjectEvidence)
        ForEach(pendingEvidence.records) { record in
          let source = SourceInfo.name(record.source, catalog: store.capture.sources)
          let time = ViewerTime.parse(record.tStart).map { "\(Fmt.date($0)) \(ViewerFormat.clock($0))" }
          Button {
            store.path.append(.projectEvidenceRecord(project: id, record: record.id))
          } label: {
            Text([time, source].compactMap { $0 }.joined(separator: L10n.comma))
              .multilineTextAlignment(.leading)
          }
          .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        }
      }
      .padding(.horizontal, TimelineReadingLayout.edge)
    }
  }

  @ViewBuilder private var ongoingWork: some View {
    if reading.contextRevision == store.revision, let error = context.error {
      ReadingNote(readingScale: readingScale, text: error, tone: .problem) { Task { await loadContext() } }
        .padding(.horizontal, TimelineReadingLayout.edge)
    } else if reading.contextRevision == store.revision, let list = context.value {
      let rows = withUndoRows(list)
      if rows.isEmpty {
        ReadingNote(readingScale: readingScale, text: L10n.noTasksInProgress, scale: .section)
          .padding(.horizontal, TimelineReadingLayout.edge)
      } else {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(rows) { thread in
            let closed = closedTasks.first { $0.thread.id == thread.id }
            ProjectContextRow(thread: thread, location: location, expanded: reading.expandedThread == thread.id,
                              closedStatus: closed?.status) {
              reading.expandedThread = reading.expandedThread == thread.id ? nil : thread.id
            } onStatus: { status in
              try await store.setTaskStatus(thread.id, to: status)
              if status == .active, let closed {
                var restored = context.value ?? []
                if !restored.contains(where: { $0.id == thread.id }) {
                  restored.insert(thread, at: min(closed.index, restored.count))
                  context.value = restored
                }
                closedTasks.removeAll { $0.thread.id == thread.id }
              } else if let index = rows.firstIndex(where: { $0.id == thread.id }) {
                closedTasks.append(.init(thread: thread, index: index, status: status))
              }
            }
          }
        }
        if list.contains(where: { thread in !closedTasks.contains { $0.thread.id == thread.id } }) {
          Text(L10n.newSessionsGetContextForTheseTasks)
            .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
            .padding(.horizontal, TimelineReadingLayout.edge)
        }
      }
    } else {
      DelayedProgress(label: L10n.loadingTasksInProgress)
        .padding(.horizontal, TimelineReadingLayout.edge)
    }
  }

  /// 正在推进和最近的进展都读到了、都是空的。
  private var nothingYet: Bool {
    guard contextSettled, current, context.error == nil, timeline.error == nil,
          let list = context.value, withUndoRows(list).isEmpty,
          let page = timeline.value, page.days.isEmpty else { return false }
    return true
  }

  /// 下面的“最近的进展”等上面“正在推进”就位再出，免得先出来又被整块推下去。
  private var contextSettled: Bool { reading.contextRevision == store.revision }

  @ViewBuilder private var results: some View {
    if !contextSettled {
      DelayedProgress(label: L10n.loadingProjectProgress)
        .padding(.horizontal, TimelineReadingLayout.edge)
    } else if current, let error = timeline.error {
      ReadingNote(readingScale: readingScale, text: error, tone: .problem) { Task { await load() } }
        .padding(.horizontal, TimelineReadingLayout.edge)
    } else if current, let page = timeline.value {
      if page.days.isEmpty {
        ReadingNote(readingScale: readingScale, text: L10n.noRecentProjectActivity, scale: .section)
          .padding(.horizontal, TimelineReadingLayout.edge)
      } else {
        LazyVStack(alignment: .leading, spacing: 28) {
          ForEach(localTimelineGroups(page.days)) { group in
            if let day = TimelineDay.date(group.date) {
              VStack(alignment: .leading, spacing: 4) {
                TimelineDayHeading(day: day).padding(.horizontal, TimelineReadingLayout.edge)
                VStack(spacing: 0) {
                  ForEach(group.items, id: \.timelineRowKey) { item in
                    let key = item.timelineRowKey
                    TimelineSegmentRow(day: day, item: item, offersThreadStory: true, location: location,
                                       expanded: reading.expandedSegment == key) {
                      reading.expandedSegment = reading.expandedSegment == key ? nil : key
                    }
                  }
                }
              }
              .transition(.opacity)
            }
          }
        }
        if let next = page.nextCursor {
          Button(L10n.loadEarlierDays) { Task { await loadMore(before: next) } }.buttonStyle(.accentLink)
            .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).disabled(loadingMore)
            .padding(.horizontal, TimelineReadingLayout.edge)
        }
        if let moreError {
          Text(moreError).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.attention)
            .padding(.horizontal, TimelineReadingLayout.edge)
            .transition(.notice)
        }
      }
    } else {
      DelayedProgress(label: L10n.loadingProjectProgress)
        .padding(.horizontal, TimelineReadingLayout.edge)
    }
  }

  private func loadOverview() async {
    let revision = store.revision
    // 只用项目的一句话概况：简略档就有，不必拉详细档（真实项目约 1 MB，简略档 26 KB）。
    let project = try? await store.dataSource.project(id, level: "brief")
    guard !Task.isCancelled, revision == store.revision else { return }
    let brief = project?.brief?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    reading.overview = brief.isEmpty ? nil : (revision, brief)
  }

  private func loadContext() async {
    let revision = store.revision
    await context.run {
      let threads = try await store.dataSource.projectContext(id)
      try Task.checkCancellation()
      guard revision == store.revision else { throw CancellationError() }
      return threads
    }
    if !Task.isCancelled, revision == store.revision, reading.contextRevision != revision {
      // 第一次出内容时直接就位：两块同时淡入撑开时，下面“最近的进展”会滑过上面的字（2026-12-07 走查看到）。
      reading.contextRevision = revision
    }
  }

  private func load() async {
    moreError = nil
    let revision = store.revision, refresh = store.contentRefresh, more = reading.loadedMore
    let reading = self.reading
    if !current { timeline.value = nil }
    await timeline.run {
      let page = try await store.whileCurrent { try await store.dataSource.timeline(projectId: id) }
      // 读的过程中又加载了更早的日期，就不拿第一页把它们收回去。
      guard reading.loadedMore == more else { throw CancellationError() }
      // 加载过更早的日期时，第一页换成新的，比第一页更早的日期照旧接在下面（2026-12-07 审查发现原来翻过页就不再更新）。
      guard more, let shown = timeline.value else { return page }
      let merged = Self.refreshed(page, keepingEarlierFrom: shown)
      if merged.nextCursor == page.nextCursor, merged.days == page.days { reading.loadedMore = false }
      return merged
    }
    if !Task.isCancelled, revision == store.revision, reading.loadedRevision != revision {
      reading.loadedRevision = revision
    }
    if !Task.isCancelled, revision == store.revision, refresh == store.contentRefresh { reading.loadedRefresh = refresh }
  }

  /// 新读到的第一页换掉旧的第一页，比它更早、之前加载过的日期接在后面，接着从那里往前翻。
  /// 新的第一页已经读到比之前更早的日期，就整个用新的，从它的位置往前翻（2026-12-08 审查发现会沿用旧位置重复取）。
  /// 第一页没有下一页游标不当作“全部就这些”：断网时数据源只给本机缓存的几天、也不带游标，
  /// 这样当真会把已经读到的更早日期收掉（2026-12-08 审查发现）。数据真被删时页面会整页重读，不走这里。
  static func refreshed(_ page: HubAPI.TimelineResult, keepingEarlierFrom shown: HubAPI.TimelineResult) -> HubAPI.TimelineResult {
    guard let oldest = page.days.last?.date else { return shown }
    let earlier = shown.days.filter { $0.date < oldest }
    guard !earlier.isEmpty else { return page }
    return .init(days: page.days + earlier, nextCursor: shown.nextCursor)
  }

  private func loadMore(before: String) async {
    let reading = self.reading
    let timeline = reading.timeline
    guard !loadingMore, let previous = timeline.value else { return }
    loadingMore = true
    moreError = nil
    defer { loadingMore = false }
    let revision = store.revision
    do {
      let page = try await store.dataSource.timeline(projectId: id, before: before)
      guard !Task.isCancelled, !store.settingsPresented, revision == store.revision, timeline.value?.nextCursor == before else { return }
      // 更早的日期接在下面淡入，已读到的部分不动。
      let current = timeline.value ?? previous
      Motion.animate { timeline.value = HubAPI.TimelineResult(days: current.days + page.days, nextCursor: page.nextCursor) }
      reading.loadedMore = true
    } catch is CancellationError {
    } catch {
      guard revision == store.revision else { return }
      moreError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }
}

private struct ProjectContextRow: View {
  @Environment(\.readingScale) private var readingScale
  @Environment(\.viewerAccent) private var accent
  let thread: HubThread
  let location: ReadingSession.Location
  let expanded: Bool
  let closedStatus: HubAPI.TaskStatus?
  let onToggle: () -> Void
  let onStatus: (HubAPI.TaskStatus) async throws -> Void
  @Environment(ViewerStore.self) private var store
  @State private var hovering = false
  @State private var changingStatus = false
  @State private var statusError: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let closedStatus {
        let title = Text(thread.title)
          .font(.system(size: TextSize.scaled(TextSize.title, readingScale), weight: .medium))
          .foregroundStyle(Palette.ink)
        let actions = HStack(alignment: .firstTextBaseline, spacing: 12) {
          Text(closedStatus == .done ? L10n.done : L10n.abandonedTask).foregroundStyle(Palette.muted)
          Button(L10n.undoTaskChange) { updateStatus(.active) }
            .buttonStyle(.accentLink).disabled(changingStatus)
        }
        .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        ViewThatFits(in: .horizontal) {
          HStack(alignment: .firstTextBaseline, spacing: 0) {
            title.fixedSize()
            Spacer(minLength: 16)
            actions.fixedSize()
          }
          VStack(alignment: .leading, spacing: 8) {
            title.fixedSize(horizontal: false, vertical: true)
            actions
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, TimelineReadingLayout.edge).padding(.vertical, 16)
      } else {
        openRow
      }
      if let statusError {
        ReadingNote(readingScale: readingScale, text: statusError, tone: .problem)
          .padding(.horizontal, TimelineReadingLayout.edge)
      }
    }
  }

  private var openRow: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button { Motion.animate { onToggle() } } label: {
        // 和时间线的段同一种行：不画分隔线，指着时整行浅底，箭头只在指着或展开时出现（不出现时仍占位）。
        HStack(alignment: .firstTextBaseline, spacing: 0) {
          VStack(alignment: .leading, spacing: 8) {
            let title = Text(thread.title)
              .font(.system(size: TextSize.scaled(TextSize.title, readingScale), weight: .medium)).foregroundStyle(Palette.ink)
            if let last = thread.last {
              let date = Text(thread.needsRegen?.value == true
                ? L10n.text(zh: "最近有更新，摘要待整理", en: "Recent activity is not yet summarized")
                : L10n.text(zh: "最近活动 · \(ViewerFormat.dayTitle(last))", en: "Last activity · \(ViewerFormat.dayTitle(last))"))
                .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
              ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                  title.fixedSize()
                  Spacer(minLength: 16)
                  date.fixedSize()
                }
                VStack(alignment: .leading, spacing: 4) { title; date }
              }
            } else { title }
            if let brief = thread.cardSummary {
              Text(brief).readingText()
            }
            if let open = thread.open, !open.isEmpty {
              VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(open.prefix(2).enumerated()), id: \.offset) { _, fact in
                  Label {
                    Text(fact)
                  } icon: {
                    PhIcon("circle-dashed", size: TextSize.scaled(12, readingScale)).accessibilityHidden(true)
                  }
                }
              }
              .font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted).padding(.top, 4)
            }
          }
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
          DisclosureChevron(expanded: expanded)
            .foregroundStyle(expanded ? accent : Palette.muted)
            .opacity(hovering || expanded ? 1 : 0)
            .animation(Motion.quick, value: hovering)
            .padding(.leading, 12)
        }
        .multilineTextAlignment(.leading)
        .padding(.horizontal, TimelineReadingLayout.edge)
        .padding(.vertical, 16)
        .background { ReadingRowBackground(selected: false, hovering: hovering) }
        .contentShape(Rectangle())
      }
      .buttonStyle(TimelineRowStyle())
      .hoverState($hovering)
      .accessibilityValue(expanded ? L10n.expanded : L10n.collapsed)
      .accessibilityHint(expanded ? L10n.collapseTaskHistory : L10n.expandTaskHistory)
      .contextMenu {
        Button(L10n.done) { updateStatus(.done) }.disabled(changingStatus)
        Button(L10n.abandonTask) { updateStatus(.abandoned) }.disabled(changingStatus)
      }
      if expanded {
        VStack(alignment: .leading, spacing: 12) {
          StoryUpdates(threadId: thread.id, location: location)
          Button(L10n.whatAIRemembers) { store.path.append(.thread(thread.id)) }
            .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        }
        .padding(.leading, TimelineReadingLayout.edge + 16).padding(.bottom, 16)
        .transition(.reveal)
      }
    }
  }

  private func updateStatus(_ status: HubAPI.TaskStatus) {
    guard !changingStatus else { return }
    changingStatus = true
    statusError = nil
    Task {
      defer { changingStatus = false }
      do { try await onStatus(status) }
      catch is CancellationError {}
      catch { statusError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
    }
  }
}
