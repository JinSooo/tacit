import Foundation
import CollectorCore

/// Global history covers both built-in history readers.
struct GlobalCapturePause {
  private static let key = "capture.pauseHistory"
  private static let deadlineKey = "capture.pausedUntil"
  private static let ownerKey = "capture.pausedByCommand"
  private static let maxMilliseconds: Int64 = 9_007_199_254_740_991

  private(set) var until: Date?
  private(set) var byCommand = false
  private var startedAt: Int64?
  // nil means the saved history is unreadable. Both history readers must fail closed.
  private var completed: [Int64]? = []

  var intervals: [Int64]? {
    guard let completed else { return nil }
    guard let startedAt, let until else { return completed }
    return Self.inserting(startedAt, Self.milliseconds(until), into: completed)
  }

  init() {}

  init(preferences: SettingsStore, now: Date) {
    let legacyDeadline = preferences.object(forKey: Self.deadlineKey) as? Date
    let legacyOwner = preferences.object(forKey: Self.ownerKey) as? Bool == true
    if let stored = preferences.object(forKey: Self.key) {
      if let saved = stored as? [String: Any],
         let times = saved["completed"] as? [Int64],
         Self.valid(times),
         Self.restoreActive(saved, into: &self) {
        completed = times
      } else {
        completed = nil
        until = legacyDeadline
        byCommand = legacyOwner
      }
    } else if let legacyDeadline, legacyDeadline > now {
      // Older versions stored only the deadline. Track the portion we can date.
      update(until: legacyDeadline, observedAt: now, byCommand: legacyOwner)
      save(to: preferences)
    }
    if let until, until <= now {
      update(until: nil, observedAt: now)
      save(to: preferences)
    } else if until == nil, legacyDeadline != nil {
      save(to: preferences)
    }
  }

  private static func restoreActive(_ saved: [String: Any], into pause: inout Self) -> Bool {
    if saved["startedAt"] == nil, saved["until"] == nil { return true }
    guard let start = saved["startedAt"] as? Int64,
          let deadline = saved["until"] as? Date,
          let owner = saved["byCommand"] as? Bool,
          start >= 0, start <= milliseconds(deadline) else { return false }
    pause.startedAt = start
    pause.until = deadline
    pause.byCommand = owner
    return true
  }

  mutating func update(until deadline: Date?, observedAt now: Date, byCommand: Bool = false) {
    let next = deadline.flatMap { $0 > now ? $0 : nil }
    if let until, next == nil || until <= now {
      if let start = startedAt, let completed {
        let end = Self.milliseconds(min(now, until))
        self.completed = Self.inserting(start, end, into: completed)
      }
      startedAt = nil
    }
    if next != nil {
      let start = Self.milliseconds(now)
      startedAt = min(startedAt ?? start, start)
    }
    until = next
    self.byCommand = next != nil && byCommand
  }

  func save(to preferences: SettingsStore) {
    if let completed {
      var saved: [String: Any] = ["completed": completed]
      saved["startedAt"] = startedAt
      saved["until"] = until
      saved["byCommand"] = byCommand
      // Publish the history and active interval together. Keep the legacy keys readable.
      preferences.set(saved, forKey: Self.key)
    }
    preferences.set(until, forKey: Self.deadlineKey)
    preferences.set(byCommand ? true : nil, forKey: Self.ownerKey)
  }

  private static func milliseconds(_ date: Date) -> Int64 {
    Int64(max(0, min(Double(maxMilliseconds), date.timeIntervalSince1970 * 1000)))
  }

  private static func valid(_ times: [Int64]) -> Bool {
    guard times.count.isMultiple(of: 2), (times.first ?? 0) >= 0, (times.last ?? 0) <= maxMilliseconds else { return false }
    return times.indices.dropFirst().allSatisfy { i in
      i.isMultiple(of: 2) ? times[i - 1] <= times[i] : times[i - 1] < times[i]
    }
  }

  private static func inserting(_ start: Int64, _ end: Int64, into times: [Int64]) -> [Int64] {
    guard start < end else { return times }
    if start > (times.last ?? -1) { return times + [start, end] }
    // Merge overlapping or adjoining intervals, including after a clock adjustment.
    var lower = start, upper = end
    var merged: [Int64] = []
    var i = 0
    while i < times.count, times[i + 1] < lower {
      merged.append(contentsOf: times[i...i + 1])
      i += 2
    }
    while i < times.count, times[i] <= upper {
      lower = min(lower, times[i])
      upper = max(upper, times[i + 1])
      i += 2
    }
    merged.append(contentsOf: [lower, upper])
    merged.append(contentsOf: times[i...])
    return merged
  }
}
