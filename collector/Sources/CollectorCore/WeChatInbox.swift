import Foundation

/// Where Tacit's share extension leaves a forwarded WeChat chat for the running app. The extension's sandbox may
/// write only here, so it stays in the default data folder of the real home even when the app uses another one.
/// This file is also compiled into the share extension.
public enum WeChatInbox {
  public static let extensionBundleID = "top.jinso.tacit.share"

  public static var directory: URL? {
    guard let home = getpwuid(getuid())?.pointee.pw_dir else { return nil }
    return URL(fileURLWithPath: String(cString: home), isDirectory: true)
      .appendingPathComponent("Library/Application Support/tacit/wechat-inbox", isDirectory: true)
  }

  /// Copies an archive in under a name that [pending] skips until the copy is complete.
  @discardableResult
  public static func store(_ source: URL, in directory: URL) throws -> URL {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let name = UUID().uuidString
    let partial = directory.appendingPathComponent(name + ".partial")
    let archive = directory.appendingPathComponent(name + ".zip")
    do {
      try FileManager.default.copyItem(at: source, to: partial)
      try FileManager.default.moveItem(at: partial, to: archive)
    } catch {
      try? FileManager.default.removeItem(at: partial)
      throw error
    }
    return archive
  }

  /// Complete archives waiting in the inbox, oldest first. A copy that never finished is deleted after an hour.
  public static func pending(in directory: URL, now: Date = .now) -> [URL] {
    let files = (try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: [.creationDateKey], options: .skipsHiddenFiles)) ?? []
    func created(_ url: URL) -> Date {
      (try? url.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
    }
    for partial in files where partial.pathExtension == "partial" && now.timeIntervalSince(created(partial)) > 3600 {
      try? FileManager.default.removeItem(at: partial)
    }
    let archives: [(url: URL, created: Date)] = files.filter { $0.pathExtension == "zip" }.map { ($0, created($0)) }
    return archives.sorted { a, b in
      a.created != b.created ? a.created < b.created : a.url.lastPathComponent < b.url.lastPathComponent
    }.map(\.url)
  }
}

/// How `pluginkit -m -i` reports an extension: “+” switched on, “-” switched off by the user, blank never chosen.
public enum ExtensionElection: Equatable {
  case enabled, disabled, undecided, missing

  public init(pluginkitOutput: String, bundleID: String) {
    let line = pluginkitOutput.split(whereSeparator: \.isNewline)
      .first { $0.drop { $0 == "+" || $0 == "-" || $0 == "=" || $0 == "!" || $0.isWhitespace }.hasPrefix(bundleID + "(") }
    switch line?.first {
    case nil: self = .missing
    case "+": self = .enabled
    case "-": self = .disabled
    default: self = .undecided
    }
  }
}
