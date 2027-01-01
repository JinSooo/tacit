import Foundation

extension DayDiary.Body {
  /// An empty review is still a completed review. Older lists without provenance
  /// are kept for compatibility but cannot supply segments to the timeline.
  public var reviewedItems: [DayDiary.Item]? {
    guard let items, items.allSatisfy({ $0.recordIds != nil }) else { return nil }
    return items
  }
}

extension DayDiary {
  public func timelineDrafts(isToday: Bool) -> [Draft]? {
    isToday || isLocalDay == true ? drafts : nil
  }
}

public struct TimelineDaySelection {
  public let reviewedItems: [DayDiary.Item]?
  public let drafts: [DayDiary.Item]
  // Permanent point events, never candidates for automatic catch-up or an "organizing" badge.
  package let imports: [DayDiary.Item]

  public var hasContent: Bool { reviewedItems != nil || !drafts.isEmpty || !imports.isEmpty }
  public var hasActivity: Bool { reviewedItems?.isEmpty == false || !drafts.isEmpty || !imports.isEmpty }

  public init(diary: DayDiary?, isToday: Bool, now: Date? = nil) {
    reviewedItems = diary?.detail?.reviewedItems
    let date = diary?.date ?? ""
    var visibleOccurrences = Set((reviewedItems ?? []).map { $0.occurrenceKey(on: date) })
    imports = (diary?.drafts ?? []).map(\.item).filter {
      $0.isMediaGroup && visibleOccurrences.insert($0.occurrenceKey(on: date)).inserted
    }
    // Polishing keeps the segment ID, so an overlapping draft must yield to the review.
    drafts = (diary?.timelineDrafts(isToday: isToday) ?? [])
      .filter { draft in
        guard let now, let expiresAt = draft.expiresAt else { return true }
        return now < expiresAt
      }
      .map(\.item).filter { visibleOccurrences.insert($0.occurrenceKey(on: date)).inserted }
  }
}

extension DayDiary.Item {
  /// 时间线、菜单栏和小组件上这一段写的标题和描述。还没有标题的对话草稿直接用那句原话当标题，
  /// 免得一天里排着好几行“一场对话”（共用样例 schema/fixtures/day-drafts.json 的 listed）。
  public func listed(isDraft: Bool, lang: AppLanguage = .current) -> (title: String, description: String) {
    guard isDraft else { return (title, description) }
    if L10n.isUntitledDraft(title), !description.isEmpty { return (description, "") }
    return (L10n.draftTitle(title, lang: lang), description)
  }
}

/// 菜单栏面板的“此刻”：今天时间线上开始得最晚的一段，标题和描述与主窗口那一行相同；
/// 草稿也和那一行一样写（docs/rules/settings-ui.md，2026-12-11）。
public struct LatestTimelineSegment: Equatable, Sendable {
  public let title: String
  public let description: String
  public let start: Date
  /// 没有在场时长的段只有开始时刻。
  public let end: Date?
  public let isDraft: Bool
  public let recordIds: Set<String>

  public init(title: String, description: String, start: Date, end: Date?, isDraft: Bool, recordIds: Set<String> = []) {
    self.title = title; self.description = description; self.start = start; self.end = end; self.isDraft = isDraft
    self.recordIds = recordIds
  }

  public init?(diary: DayDiary?, now: Date, calendar: Calendar = .current, lang: AppLanguage = .current) {
    let day = TimelineDay.key(now, calendar: calendar)
    guard let diary, diary.date == day else { return nil }
    let selection = TimelineDaySelection(diary: diary, isToday: true, now: now)
    let candidates = (selection.reviewedItems ?? []).map { ($0, false) } + selection.drafts.map { ($0, true) }
    let latest = candidates.compactMap { item, isDraft -> (item: DayDiary.Item, isDraft: Bool, start: Date)? in
      guard let start = item.start, TimelineDay.key(start, calendar: calendar) == day,
            !item.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
      return (item, isDraft, start)
    }.max { ($0.start, $0.item.occurrenceKey(on: day)) < ($1.start, $1.item.occurrenceKey(on: day)) }
    guard let latest else { return nil }
    let end = latest.item.end.flatMap { end in
      TimelinePresence.hasDuration(activeSeconds: latest.item.activeSeconds, start: latest.start, end: end) ? end : nil
    }
    let listed = latest.item.listed(isDraft: latest.isDraft, lang: lang)
    self.init(title: listed.title, description: listed.description, start: latest.start, end: end, isDraft: latest.isDraft,
              recordIds: Set(latest.item.recordIds ?? []))
  }
}

/// Count the whole day's distinct project identities, before brush/search filtering.
public enum TimelineProjectLabels {
  public static func showsNames(in items: [DayDiary.Item], projectFiltered: Bool = false) -> Bool {
    !projectFiltered && Set(items.compactMap(\.projectId).filter { !$0.isEmpty }).count > 1
  }
}

public enum TimelineDeviceFilter {
  public static func devices(in items: [DayDiary.Item]) -> [String] {
    Set(items.compactMap(\.devices).flatMap { $0 }).sorted()
  }

  public static func matches(_ item: DayDiary.Item, selection: String?) -> Bool {
    guard let selection else { return true }
    // Old projections do not carry provenance. Keep them visible until the hub sends a new day.
    guard let devices = item.devices else { return true }
    return devices.contains { HistoryDeviceFilter.matches($0, selection: selection) }
  }
}

/// Dedicated collectors may omit app; resolve only known application identities.
/// An explicit unknown app must not acquire another application's icon.
public enum SourceApplication {
  public static func bundle(app: String?, source: String) -> String? {
    if let app, !app.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      if source == WeChatSource.android && app == WeChatSource.androidApp { return WeChatSource.desktopBundle }
      if let tool = AgentTools.named(app) { return tool.bundle }
      return aliases[app.lowercased()] ?? app
    }
    if WeChatSource.contains(source) { return WeChatSource.desktopBundle }
    return AgentTools.session(source: source)?.bundle
  }

  /// 没装这个应用时，借用同一家已装应用的图标（Codex 没有独立应用时用 ChatGPT）。
  public static let substitutes = AgentTools.substitutes

  private static let aliases = [
    "wechat": WeChatSource.desktopBundle, "微信": WeChatSource.desktopBundle,
    "zoom": "us.zoom.xos", "腾讯会议": "com.tencent.meeting", "voov meeting": "com.tencent.meeting",
    "microsoft teams": "com.microsoft.teams2", "钉钉": "com.alibaba.DingTalkMac",
    "slack": "com.tinyspeck.slackmacgap", "discord": "com.hnc.Discord",
  ]
}

/// A generated result can have a wall-clock range without any user presence.
public enum TimelinePresence {
  public static func hasDuration(activeSeconds: Double, start: Date, end: Date) -> Bool {
    activeSeconds > 0 && end > start
  }
  public static func repeatsTitle(recordCount: Int, recordTitle: String, segmentTitle: String) -> Bool {
    recordCount == 1 && recordTitle.trimmingCharacters(in: .whitespacesAndNewlines) == segmentTitle.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

/// Time occupied by visible timeline segments, clipped to the displayed day.
public enum TimelineActivity {
  public static func confirmedIntervals(for items: [DayDiary.Item], on day: Date,
                                        calendar: Calendar = .current) -> [DateInterval] {
    guard let day = calendar.dateInterval(of: .day, for: day) else { return [] }
    let intervals = items.flatMap { item -> [DateInterval] in
      guard item.activeSeconds > 0 else { return [] }
      if let exact = item.activeIntervals { return exact.values }
      // A matching total establishes continuous coverage. A shorter total has
      // no location in the legacy payload, even when it references originals.
      guard let start = item.start, let end = item.end,
            TimelinePresence.hasDuration(activeSeconds: item.activeSeconds, start: start, end: end),
            abs(end.timeIntervalSince(start) - item.activeSeconds) < 0.001 else { return [] }
      return [DateInterval(start: start, end: end)]
    }.compactMap { interval -> DateInterval? in
      let from = max(interval.start, day.start), to = min(interval.end, day.end)
      return to > from ? DateInterval(start: from, end: to) : nil
    }
    return union(intervals)
  }

  public static func union(_ intervals: [DateInterval]) -> [DateInterval] {
    var merged: [DateInterval] = []
    for interval in intervals.filter({ $0.duration > 0 }).sorted(by: { $0.start < $1.start }) {
      if let last = merged.last, interval.start <= last.end {
        merged[merged.count - 1] = DateInterval(start: last.start, end: max(last.end, interval.end))
      } else {
        merged.append(interval)
      }
    }
    return merged
  }
}

public enum TimelineSetup {
  public static func missingPermissions(in sources: [DataSourceStatus])
    -> (required: [DataSourceStatus], optionalSafari: DataSourceStatus?) {
    var names = Set<String>()
    let required = sources.filter {
      $0.id != "browser" && $0.needsPermission
        && names.insert($0.permissionName ?? $0.id).inserted
    }
    return (required, sources.first { $0.id == "browser" && $0.needsPermission })
  }

  public static func isExpanded(unfinished: Set<String>, collapsedWith: Set<String>) -> Bool {
    !unfinished.isSubset(of: collapsedWith)
  }

  public static func rememberedCollapse(unfinished: Set<String>, completed: Set<String>,
                                        collapsedWith: Set<String>) -> Set<String> {
    isExpanded(unfinished: unfinished, collapsedWith: collapsedWith) ? [] : collapsedWith.subtracting(completed)
  }
}

public enum CaptureFooterStatus {
  public enum State { case recording, paused(Date), noPermission }
  public static func title(state: State, enabledSources: Int) -> String {
    switch state {
    case .paused(let until): return L10n.text(zh: "已暂停到 \(ViewerFormat.clock(until))", en: "Paused until \(ViewerFormat.clock(until))")
    case .recording: return enabledSources == 0 ? L10n.text(zh: "未在记录", en: "Not recording") : L10n.text(zh: "正在记录", en: "Recording")
    case .noPermission: return enabledSources == 0 ? L10n.text(zh: "未在记录", en: "Not recording") : L10n.text(zh: "需要辅助功能权限", en: "Accessibility permission required")
    }
  }
}
