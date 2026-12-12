import CollectorCore
import CryptoKit
import Foundation

/// Local to this Mac. The browser importer reads the same file before grouping visits.
/// Closed intervals keep backfills from restoring visits made while a rule was active.
struct ScreenExclusions: Codable, Equatable {
  enum Kind: String, Codable { case app, site }
  struct Rule: Codable, Hashable, Identifiable {
    let kind: Kind
    let value: String
    let since: Int64
    var id: String { kind.rawValue + ":" + value }
  }
  struct Closed: Codable, Equatable {
    let digest: String
    let since: Int64
    let until: Int64
  }
  private(set) var active: [Rule] = []
  private(set) var closed: [Closed] = []

  static func host(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let candidate = trimmed.contains("://") ? trimmed : "https://" + trimmed
    guard let url = URL(string: candidate), let scheme = url.scheme?.lowercased(),
          ["https", "http"].contains(scheme), url.user == nil, url.password == nil,
          var host = url.host?.lowercased() else { return nil }
    while host.last == "." { host.removeLast() }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    guard host.utf8.count <= 253, !host.isEmpty,
          labels.allSatisfy({ label in
            (1...63).contains(label.utf8.count) && label.first != "-" && label.last != "-"
              && label.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
          }) else { return nil }
    return host
  }

  private static let browsers: Set<String> = [
    "com.apple.safari", "com.apple.safaritechnologypreview", "com.google.chrome", "com.google.chrome.canary",
    "org.chromium.chromium", "com.microsoft.edgemac", "com.brave.browser", "org.mozilla.firefox",
    "company.thebrowser.browser", "com.citrolabs.ego.lite", "app.zen-browser.zen", "com.vivaldi.vivaldi",
  ]

  func restrictToWebContent(app: String) -> Bool {
    hidesSites && Self.browsers.contains(app.lowercased())
  }

  func blocks(app: String) -> Bool {
    active.contains { $0.kind == .app && $0.value == app.lowercased() }
  }

  var hidesSites: Bool { active.contains { $0.kind == .site } }

  func blocksSite(app: String, url: String?, sawWebArea: Bool) -> Bool {
    guard hidesSites else { return false }
    guard let url, let host = Self.host(url) else {
      // Don't guess from a browser window's title when the URL is unavailable.
      return sawWebArea || Self.browsers.contains(app.lowercased())
    }
    return active.contains { $0.kind == .site && (host == $0.value || host.hasSuffix("." + $0.value)) }
  }

  mutating func add(_ kind: Kind, value: String, now: Date = .now) throws {
    guard let key = kind == .site ? Self.host(value) : value.lowercased(), !key.isEmpty else {
      throw CocoaError(.fileReadCorruptFile)
    }
    let rule = Rule(kind: kind, value: key, since: Int64(now.timeIntervalSince1970 * 1000))
    guard !active.contains(where: { $0.id == rule.id }) else { return }
    active.append(rule)
  }

  mutating func remove(_ rule: Rule, now: Date = .now) {
    guard let index = active.firstIndex(of: rule) else { return }
    active.remove(at: index)
    let digest = SHA256.hash(data: Data(rule.id.utf8)).map { String(format: "%02x", $0) }.joined()
    closed.append(Closed(digest: digest, since: rule.since, until: max(rule.since, Int64(now.timeIntervalSince1970 * 1000))))
  }
}

/// An unreadable configuration must not silently turn off exclusions. The old rules
/// remain in force until the replacement is durably written.
final class ScreenExclusionStore {
  private let file: URL
  private let lock = NSLock()
  private var current: ScreenExclusions?
  var snapshot: ScreenExclusions? { lock.withLock { current } }

  init(directory: URL) {
    file = directory.appendingPathComponent("screen-exclusions.json")
    do {
      let loaded = try JSONDecoder().decode(ScreenExclusions.self, from: Data(contentsOf: file))
      guard loaded.active.allSatisfy({
        !$0.value.isEmpty && ($0.kind == .site ? ScreenExclusions.host($0.value) == $0.value : $0.value.lowercased() == $0.value)
      }) else { return }
      current = loaded
    } catch CocoaError.fileReadNoSuchFile {
      current = ScreenExclusions()
    } catch {
      current = nil
    }
  }

  func update(_ change: (inout ScreenExclusions) throws -> Void) throws -> ScreenExclusions {
    try lock.withLock {
      guard var updated = current else { throw CocoaError(.fileReadCorruptFile) }
      try change(&updated)
      guard updated != current else { return updated }
      try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true,
                                              attributes: [.posixPermissions: 0o700])
      try DurableFile.write(JSONEncoder().encode(updated), to: file)
      current = updated
      return updated
    }
  }
}
