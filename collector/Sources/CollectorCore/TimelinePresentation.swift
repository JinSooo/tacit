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

  public var hasContent: Bool { reviewedItems != nil || !drafts.isEmpty }
  public var hasActivity: Bool { reviewedItems?.isEmpty == false || !drafts.isEmpty }

  public init(diary: DayDiary?, isToday: Bool, now: Date? = nil) {
    reviewedItems = diary?.detail?.reviewedItems
    let date = diary?.date ?? ""
    var visibleOccurrences = Set((reviewedItems ?? []).map { $0.occurrenceKey(on: date) })
    // Polishing keeps the segment ID, so an overlapping draft must yield to the review.
    drafts = (diary?.timelineDrafts(isToday: isToday) ?? [])
      .filter { draft in
        guard let now, let expiresAt = draft.expiresAt else { return true }
        return now < expiresAt
      }
      .map(\.item).filter { visibleOccurrences.insert($0.occurrenceKey(on: date)).inserted }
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
    Array(Set(items.compactMap(\.devices).flatMap { $0 }.map(HistoryDeviceFilter.group))).sorted()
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
