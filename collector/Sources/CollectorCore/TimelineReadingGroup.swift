import Foundation

/// Only for the compact reader. The individual segments still own their records and edits.
public struct TimelineReadingGroup<Element> {
  public private(set) var members: [Element]
  public private(set) var latest: Element
  public let start: Date
  public private(set) var lastActivity: Date
  private var lastPresence: Date
  private var lastStart: Date

  public static func groups(_ values: [Element], in day: DateInterval,
                            item: (Element) -> DayDiary.Item) -> [Self] {
    var groups: [Self] = []
    let gap: TimeInterval = 30 * 60
    let ordered = values.map { ($0, item($0).start ?? day.start) }.sorted { $0.1 < $1.1 }
    for (value, start) in ordered {
      let current = item(value)
      let presence = current.presenceEnd(start)
      let last = max(presence, current.citedAnswer ?? start)
      let join = groups.lastIndex { group in
        let previous = item(group.members.last!)
        let crossDay = (group.lastStart < day.start && start >= day.start) || (group.lastStart < day.end && start >= day.end)
        if !crossDay, let key = current.readingGroup, !key.isEmpty, key == previous.readingGroup { return true }
        guard start.timeIntervalSince(group.lastPresence) <= gap else { return false }
        return current.continues(previous, acrossMidnight: crossDay)
      }
      if let join {
        groups[join].members.append(value)
        groups[join].lastStart = start
        groups[join].lastPresence = max(groups[join].lastPresence, presence)
        if last >= groups[join].lastActivity {
          groups[join].lastActivity = last
          groups[join].latest = value
        }
      } else {
        groups.append(Self(members: [value], latest: value, start: start, lastActivity: last, lastPresence: presence, lastStart: start))
      }
    }
    return groups.filter { group in
      group.start < day.end && (group.start >= day.start || group.lastActivity > day.start ||
        group.lastStart == day.start)
    }.sorted { ($0.lastActivity, $0.start) > ($1.lastActivity, $1.start) }
  }
}

extension DayDiary.Item {
  /// A late cited answer can move a session up without counting the wait as presence.
  public var lastActivity: Date? {
    guard let start else { return nil }
    return max(presenceEnd(start), citedAnswer ?? start)
  }

  fileprivate func presenceEnd(_ start: Date) -> Date {
    if let activeIntervals { return max(start, activeIntervals.values.map(\.end).max() ?? start) }
    return activeSeconds > 0 ? max(start, end ?? start) : start
  }

  fileprivate var citedAnswer: Date? {
    evidence.compactMap { $0.source.hasSuffix(".session") ? ViewerTime.parse($0.at) : nil }.max()
  }

  fileprivate func continues(_ other: Self, acrossMidnight: Bool) -> Bool {
    guard !isQuiet, !other.isQuiet, !isFocus, !other.isFocus else { return false }
    let sameThread = threadId?.isEmpty == false && threadId == other.threadId
    if sameThread && sources.contains(where: { AgentTools.session(source: $0) != nil }) &&
        other.sources.contains(where: { AgentTools.session(source: $0) != nil }) { return true }
    guard acrossMidnight, threadId == nil || other.threadId == nil || sameThread else { return false }
    if sameThread && sources.contains(where: { ($0.hasSuffix(".audio") || $0.hasSuffix(".wechat")) && other.sources.contains($0) }) {
      return true
    }
    return !Set(recordIds ?? []).isDisjoint(with: other.recordIds ?? [])
  }
}
