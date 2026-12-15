import Foundation
import CollectorCore

/// Each pair is an interval [off, on) in Unix milliseconds. An unmatched off time
/// stops the reader. Keep completed intervals so a later history import respects them.
struct SessionCapture: Equatable {
  private static let key = "sessionRecordingPauses"
  private(set) var pauses: [String: [Int64]] = [:]
  var scan: [String: String]?

  init() {}

  init(preferences: SettingsStore) {
    guard let data = preferences.object(forKey: Self.key) else { return }
    if let saved = data as? [String: [Int64]] {
      pauses = saved.filter { AgentTools.session(source: $0.key) != nil }
    } else {
      // An unreadable opt-out must never silently turn on every reader.
      for source in AgentTools.sessionSources { pauses[source] = [0] }
    }
  }

  func enabled(_ source: String) -> Bool { (pauses[source]?.count ?? 0).isMultiple(of: 2) }

  mutating func set(_ source: String, enabled on: Bool, preferences: SettingsStore, now: Date = Date()) {
    guard AgentTools.session(source: source) != nil, enabled(source) != on else { return }
    let ms = Int64(now.timeIntervalSince1970 * 1000)
    let at = max(ms, pauses[source]?.last ?? 0)
    pauses[source, default: []].append(at)
    preferences.set(pauses, forKey: Self.key)
    scan?[source] = nil
  }
}
