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
    // Index the last member, not the preview (a late reply can keep an older member on top).
    // Several groups may share a key. As in lastIndex, the last *created* match wins.
    var runs: [String: Set<Int>] = [:], sessions: [String: Set<Int>] = [:]
    var overnight = Set<Int>()
    var section = -1
    let ordered = values.map { ($0, item($0).start ?? day.start) }.sorted { $0.1 < $1.1 }
    for (value, start) in ordered {
      let current = item(value)
      let presence = current.presenceEnd(start)
      let last = max(presence, current.citedAnswer ?? start)
      let part = start < day.start ? -1 : start < day.end ? 0 : 1
      if part != section {
        section = part
        runs.removeAll()
        sessions.removeAll()
        overnight = Set(groups.indices.filter { start.timeIntervalSince(groups[$0].lastPresence) <= gap })
      }
      let thread = current.sessionThread
      var join = current.readingGroup.flatMap { runs[$0]?.max() } ?? -1
      if let thread, let candidates = sessions[thread] {
        for i in candidates where i > join && start.timeIntervalSince(groups[i].lastPresence) <= gap { join = i }
      }
      for i in overnight {
        if start.timeIntervalSince(groups[i].lastPresence) > gap { overnight.remove(i) }
        else if i > join && current.continuesOvernight(item(groups[i].members.last!)) { join = i }
      }
      if join >= 0 {
        let previous = item(groups[join].members.last!)
        if let key = previous.readingGroup { runs[key]?.remove(join) }
        if let key = previous.sessionThread { sessions[key]?.remove(join) }
        overnight.remove(join)
        groups[join].members.append(value)
        groups[join].lastStart = start
        groups[join].lastPresence = max(groups[join].lastPresence, presence)
        if last >= groups[join].lastActivity {
          groups[join].lastActivity = last
          groups[join].latest = value
        }
      } else {
        join = groups.count
        groups.append(Self(members: [value], latest: value, start: start, lastActivity: last, lastPresence: presence, lastStart: start))
      }
      if let key = current.readingGroup, !key.isEmpty { runs[key, default: []].insert(join) }
      if let thread { sessions[thread, default: []].insert(join) }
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

  fileprivate var sessionThread: String? {
    guard !isQuiet, !isFocus, let threadId, !threadId.isEmpty,
          sources.contains(where: { AgentTools.session(source: $0) != nil }) else { return nil }
    return threadId
  }

  fileprivate func continuesOvernight(_ other: Self) -> Bool {
    guard !isQuiet, !other.isQuiet, !isFocus, !other.isFocus else { return false }
    let sameThread = threadId?.isEmpty == false && threadId == other.threadId
    if sameThread, sessionThread != nil, other.sessionThread != nil { return true }
    guard threadId == nil || other.threadId == nil || sameThread else { return false }
    if sameThread && sources.contains(where: { ($0.hasSuffix(".audio") || $0.hasSuffix(".wechat")) && other.sources.contains($0) }) {
      return true
    }
    return !Set(recordIds ?? []).isDisjoint(with: other.recordIds ?? [])
  }
}
