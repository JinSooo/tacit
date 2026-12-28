import SwiftUI
import CollectorCore

struct ThreadStoryPage: View {
  @Environment(\.readingScale) private var readingScale
  let id: String
  @Environment(ViewerStore.self) private var store
  let location: ReadingSession.Location
  private var reading: StoryReading { store.session(in: location.stack).state(location) { StoryReading() } }
  private var title: Loader<String> { reading.title }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 28) {
        if reading.loadedRevision == store.revision, let error = title.error {
          ReadingNote(readingScale: readingScale, text: error, tone: .problem) { Task { await load() } }
            .padding(.horizontal, TimelineReadingLayout.edge)
        } else if reading.loadedRevision == store.revision, let name = title.value {
          Text(name)
            .font(.system(size: TextSize.scaled(TextSize.heading, readingScale), weight: .semibold)).foregroundStyle(Palette.ink)
            .lineSpacing(TextSize.scaled(4, readingScale)).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, TimelineReadingLayout.edge)
            .accessibilityAddTraits(.isHeader)
          StoryUpdates(threadId: id, location: location, standalone: true)
        } else {
          DelayedProgress(label: L10n.loadingTaskHistory)
            .padding(.horizontal, TimelineReadingLayout.edge)
        }
      }
      .modifier(TimelineReadingWidth())
      .rememberReadingPosition(reading.position, ready: reading.loadedRevision == store.revision)
    }
    .background(Palette.paper)
    .navigationTitle("")
    .modifier(QuietPageTitle())
    .toolbar { BackButton() }
    // 整理或移除项目后原地重读，旧内容留在屏幕上直到新内容到。
    .task(id: store.contentKey) {
      if reading.loadedRevision != store.revision || reading.loadedRefresh != store.contentRefresh { await load() }
    }
  }

  private func load() async {
    let revision = store.revision, refresh = store.contentRefresh
    await title.run {
      try await store.whileCurrent { try await store.dataSource.thread(id, level: "brief").title ?? L10n.taskHistory }
    }
    if !Task.isCancelled, revision == store.revision, reading.loadedRevision != revision {
      Motion.animate { reading.loadedRevision = revision }
    }
    if !Task.isCancelled, revision == store.revision, refresh == store.contentRefresh { reading.loadedRefresh = refresh }
  }
}

/// 按天分组的页面里每一天的小标题：和时间线的大日期同一种宋体，星期用淡色小字。
/// 天和天之间靠这一行和上面的留白分开，不画线。
struct TimelineDayHeading: View {
  @Environment(\.readingScale) private var readingScale
  let day: Date

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(Fmt.date(day)).font(.system(size: TextSize.scaled(TextSize.heading, readingScale), weight: .semibold)).foregroundStyle(Palette.ink)
      Text(ViewerFormat.weekday(day)).font(.system(size: TextSize.scaled(TextSize.meta, readingScale))).foregroundStyle(Palette.muted)
    }
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
  }
}

/// 按时间正序读经过，同一天只标一次日期。
struct StoryUpdates: View {
  @Environment(\.readingScale) private var readingScale
  let threadId: String
  @Environment(ViewerStore.self) private var store
  var location = ReadingSession.Location()
  /// 单独成页时没有经过就是整页没内容，用宋体那一句；嵌在项目页里只是这一件事没有经过，用正文小字。
  var standalone = false
  private var reading: StoryUpdatesReading {
    store.session(in: location.stack).state(location.child("story/\(threadId)")) { StoryUpdatesReading() }
  }
  private var story: Loader<[HubAPI.TimelineResult.Day]> { reading.story }

  var body: some View {
    Group {
      if reading.loadedRevision == store.revision, let error = story.error {
        ReadingNote(readingScale: readingScale, text: error, tone: .problem) { Task { await load() } }
          .padding(.horizontal, TimelineReadingLayout.edge)
      } else if reading.loadedRevision == store.revision, let days = story.value {
        if days.isEmpty {
          ReadingNote(readingScale: readingScale, text: L10n.noTaskActivity, scale: standalone ? .page : .section)
            .padding(.horizontal, TimelineReadingLayout.edge)
        } else {
          updates(days)
        }
      } else {
        DelayedProgress(label: L10n.loadingTaskHistory)
          .padding(.horizontal, TimelineReadingLayout.edge)
      }
    }
    // 整理或移除项目后原地重读，旧内容留在屏幕上直到新内容到。
    .task(id: store.contentKey) {
      if reading.loadedRevision != store.revision || reading.loadedRefresh != store.contentRefresh { await load() }
    }
  }

  private func updates(_ days: [HubAPI.TimelineResult.Day]) -> some View {
    // 一件事可能跨几百天，按天惰性排版。
    LazyVStack(alignment: .leading, spacing: 28) {
      ForEach(localTimelineGroups(days).reversed()) { group in
        if let day = TimelineDay.date(group.date) {
          VStack(alignment: .leading, spacing: 4) {
            TimelineDayHeading(day: day).padding(.horizontal, TimelineReadingLayout.edge)
            VStack(spacing: 0) {
              ForEach(group.items.reversed(), id: \.timelineRowKey) { item in
                let key = item.timelineRowKey
                TimelineSegmentRow(day: day, item: item,
                                   location: location.child("story/\(threadId)"),
                                   expanded: reading.expandedRecord == key) {
                  reading.expandedRecord = reading.expandedRecord == key ? nil : key
                }
              }
            }
          }
        }
      }
    }
  }

  private func load() async {
    let revision = store.revision, refresh = store.contentRefresh
    await story.run {
      try await store.whileCurrent {
        var days: [HubAPI.TimelineResult.Day] = []
        var before: String?
        repeat {
          let page = try await store.dataSource.timeline(threadId: threadId, before: before)
          try Task.checkCancellation()
          guard revision == store.revision, refresh == store.contentRefresh else { throw CancellationError() }
          days += page.days
          before = page.nextCursor
        } while before != nil
        return days
      }
    }
    if !Task.isCancelled, revision == store.revision, reading.loadedRevision != revision {
      Motion.animate { reading.loadedRevision = revision }
    }
    if !Task.isCancelled, revision == store.revision, refresh == store.contentRefresh { reading.loadedRefresh = refresh }
  }
}
