import SwiftUI
import CollectorCore

struct ThreadStoryPage: View {
  let id: String
  @Environment(ViewerStore.self) private var store
  let location: ReadingSession.Location
  private var reading: StoryReading { store.session(in: location.stack).state(location) { StoryReading() } }
  private var title: Loader<String> { reading.title }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        if reading.loadedRevision == store.revision, let error = title.error {
          Placeholder(kind: .error(error) { Task { await load() } })
        } else if reading.loadedRevision == store.revision, let name = title.value {
          Text(name)
            .font(.system(size: TextSize.heading, weight: .semibold)).foregroundStyle(Palette.ink)
            .padding(.horizontal, TimelineReadingLayout.edge)
            .accessibilityAddTraits(.isHeader)
          StoryUpdates(threadId: id, location: location)
        } else {
          DelayedProgress(label: L10n.loadingTaskHistory)
        }
      }
      .modifier(TimelineReadingWidth())
      .rememberReadingPosition(reading.position, ready: reading.loadedRevision == store.revision)
    }
    .background(Palette.paper)
    .navigationTitle("")
    .modifier(QuietPageTitle())
    .toolbar { BackButton() }
    .task(id: store.revision) { if reading.loadedRevision != store.revision { await load() } }
  }

  private func load() async {
    let revision = store.revision
    await title.run {
      let thread = try await store.dataSource.thread(id, level: "brief")
      try Task.checkCancellation()
      guard revision == store.revision else { throw CancellationError() }
      return thread.title ?? L10n.taskHistory
    }
    if !Task.isCancelled, revision == store.revision, reading.loadedRevision != revision {
      Motion.animate { reading.loadedRevision = revision }
    }
  }
}

struct TimelineDayHeading: View {
  let day: Date

  var body: some View {
    let title = AppLanguage.current == .zh ? "\(Fmt.date(day)) \(ViewerFormat.weekday(day))" : Fmt.date(day)
    Text(title)
      .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
      .accessibilityAddTraits(.isHeader)
  }
}

/// 按时间正序读经过，同一天只标一次日期。
struct StoryUpdates: View {
  let threadId: String
  @Environment(ViewerStore.self) private var store
  var location = ReadingSession.Location()
  private var reading: StoryUpdatesReading {
    store.session(in: location.stack).state(location.child("story/\(threadId)")) { StoryUpdatesReading() }
  }
  private var story: Loader<[HubAPI.TimelineResult.Day]> { reading.story }

  var body: some View {
    Group {
      if reading.loadedRevision == store.revision, let error = story.error {
        Placeholder(kind: .error(error) { Task { await load() } })
      } else if reading.loadedRevision == store.revision, let days = story.value {
        if days.isEmpty {
          Text(L10n.noHistoryToShowForThisTask)
            .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
        } else {
          updates(days)
        }
      } else {
        DelayedProgress(label: L10n.loadingTaskHistory)
      }
    }
    .task(id: store.revision) { if reading.loadedRevision != store.revision { await load() } }
  }

  private func updates(_ days: [HubAPI.TimelineResult.Day]) -> some View {
    // 一件事可能跨几百天，按天惰性排版。
    LazyVStack(alignment: .leading, spacing: 12) {
      ForEach(localTimelineGroups(days).reversed()) { group in
        if let day = TimelineDay.date(group.date) {
          VStack(alignment: .leading, spacing: 6) {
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
    let revision = store.revision
    await story.run {
      var days: [HubAPI.TimelineResult.Day] = []
      var before: String?
      repeat {
        let page = try await store.dataSource.timeline(threadId: threadId, before: before)
        try Task.checkCancellation()
        guard revision == store.revision else { throw CancellationError() }
        days += page.days
        before = page.nextCursor
      } while before != nil
      return days
    }
    if !Task.isCancelled, revision == store.revision, reading.loadedRevision != revision {
      Motion.animate { reading.loadedRevision = revision }
    }
  }
}
