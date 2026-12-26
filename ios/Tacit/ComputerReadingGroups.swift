import Foundation

struct ComputerReadingGroup: Identifiable, Sendable {
  var members: [ComputerEntry]
  var latest: ComputerEntry
  var lastActivity: Date
  var lastPresence: Date

  var start: Date { members[0].segment.tStart.date }
  var id: String { members[0].id }

  static func arrange(_ entries: [ComputerEntry], on date: Date, calendar: Calendar) -> [Self] {
    guard let day = calendar.dateInterval(of: .day, for: date) else { return [] }
    var groups: [Self] = []
    // Only a group's tail participates in a join. A later cited answer affects the preview alone.
    var runs: [String: Set<Int>] = [:], sessions: [String: Set<Int>] = [:]
    var overnight = Set<Int>()
    var section = -1
    let gap: TimeInterval = 30 * 60
    for entry in entries.sorted(by: { ($0.segment.tStart.date, $0.id) < ($1.segment.tStart.date, $1.id) }) {
      let current = entry.segment
      let start = current.tStart.date
      let part = start < day.start ? -1 : start < day.end ? 0 : 1
      if part != section {
        section = part
        runs.removeAll()
        sessions.removeAll()
        overnight = Set(groups.indices.filter { start.timeIntervalSince(groups[$0].lastPresence) <= gap })
      }
      let thread = current.sessionThread
      var index = current.readingGroup.flatMap { runs[$0]?.max() } ?? -1
      if let thread, let candidates = sessions[thread] {
        for i in candidates where i > index && start.timeIntervalSince(groups[i].lastPresence) <= gap { index = i }
      }
      for i in overnight {
        if start.timeIntervalSince(groups[i].lastPresence) > gap { overnight.remove(i) }
        else if i > index && continuesOvernight(current, groups[i].members.last!.segment) { index = i }
      }
      let activity = current.lastActivity
      if index >= 0 {
        let previous = groups[index].members.last!.segment
        if let key = previous.readingGroup { runs[key]?.remove(index) }
        if let key = previous.threadID { sessions[key]?.remove(index) }
        overnight.remove(index)
        groups[index].members.append(entry)
        if activity >= groups[index].lastActivity { groups[index].latest = entry; groups[index].lastActivity = activity }
        groups[index].lastPresence = max(current.lastPresence, groups[index].lastPresence)
      } else {
        index = groups.count
        groups.append(Self(members: [entry], latest: entry, lastActivity: activity, lastPresence: current.lastPresence))
      }
      if let key = current.readingGroup, !key.isEmpty { runs[key, default: []].insert(index) }
      if let thread { sessions[thread, default: []].insert(index) }
    }
    return groups.filter { $0.start < day.end && ($0.start >= day.start || $0.lastActivity > day.start ||
      $0.members.contains { $0.segment.tStart.date == day.start })
    }.sorted { ($0.lastActivity, $0.start) > ($1.lastActivity, $1.start) }
  }

  private static func continuesOvernight(_ current: ComputerSegment, _ previous: ComputerSegment) -> Bool {
    guard current.quiet != true, previous.quiet != true, !current.focus, !previous.focus else { return false }
    let sources = current.sources ?? []
    let otherSources = previous.sources ?? []
    let sameThread = current.threadID != nil && current.threadID == previous.threadID
    if sameThread, current.sessionThread != nil, previous.sessionThread != nil { return true }
    guard sameThread || current.threadID == nil || previous.threadID == nil else { return false }
    if sameThread && sources.contains(where: { ($0.hasSuffix(".audio") || $0.hasSuffix(".wechat")) && otherSources.contains($0) }) { return true }
    return !Set(current.recordIds ?? []).isDisjoint(with: previous.recordIds ?? [])
  }

}

struct ComputerReadingLine: Identifiable, Sendable {
  let groups: [ComputerReadingGroup]
  var id: String { groups.first!.id }
  var folded: Bool { groups.count > 1 }
  var focus: Bool { groups.first?.latest.segment.focus == true }
  var dim: Bool { groups.first?.latest.segment.quiet == true && !focus }

  static func arrange(_ groups: [ComputerReadingGroup]) -> [Self] {
    var lines: [Self] = []
    var quiet: [ComputerReadingGroup] = []
    func flush() {
      if !quiet.isEmpty { lines.append(Self(groups: quiet)); quiet.removeAll() }
    }
    for group in groups {
      if group.latest.segment.quiet == true, !group.latest.segment.focus { quiet.append(group) }
      else { flush(); lines.append(Self(groups: [group])) }
    }
    flush()
    return lines
  }
}
