import Foundation
import CollectorCore

/// No transcript, account name or path is retained in settings.
struct SessionImportReceipt: Equatable, Sendable {
  let accepted: Int
  let duplicates: Int
  let failed: Bool
  let skippedLines: Bool
  let scan: String?
}

struct SessionImportJob: Equatable {
  let source: String
  var finished: Date?
  var receipt: SessionImportReceipt?
  var running: Bool { finished == nil }
}

protocol SessionHistoryImporting: AnyObject {
  @MainActor func importRecentSession(_ source: String) async -> SessionImportReceipt?
}

extension AppDelegate: SessionHistoryImporting {
  func importRecentSession(_ source: String) async -> SessionImportReceipt? {
    await plugins.importRecentSession(source)
  }
}

/// Each pair is an interval [off, on) in Unix milliseconds. An unmatched off time
/// stops the reader. Keep completed intervals so a later history import respects them.
struct SessionCapture: Equatable {
  private static let key = "sessionRecordingPauses"
  private(set) var pauses: [String: [Int64]] = [:]
  private(set) var scan: [String: String] = [:]
  /// A checked tool can legitimately have no local sessions. A one-tool import says nothing about other readers.
  private var checked = Set<String>()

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

  func scanned(_ source: String) -> Bool { checked.contains(source) }

  mutating func recordScan(_ results: [String: String], only source: String? = nil) {
    if let source {
      checked.insert(source)
      scan[source] = results[source]
    } else {
      checked = Set(AgentTools.sessionSources.filter(enabled))
      scan = results
    }
  }

  /// A one-run view of the existing switches. Do not persist it or drop the selected tool's off periods.
  func importPauses(for source: String) -> [String: [Int64]]? {
    guard AgentTools.session(source: source) != nil, enabled(source) else { return nil }
    var scoped = pauses
    for key in AgentTools.sessionSources where key != source { scoped[key] = [0] }
    return scoped
  }

  mutating func set(_ source: String, enabled on: Bool, preferences: SettingsStore, now: Date = Date()) {
    guard AgentTools.session(source: source) != nil, enabled(source) != on else { return }
    let ms = Int64(now.timeIntervalSince1970 * 1000)
    let at = max(ms, pauses[source]?.last ?? 0)
    pauses[source, default: []].append(at)
    preferences.set(pauses, forKey: Self.key)
    checked.remove(source)
    scan[source] = nil
  }
}
