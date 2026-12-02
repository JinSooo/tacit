import AppKit
import CollectorCore

/// Presentation for both aggregated activity and individual records.
struct TimelineSourceIdentity {
  enum Kind: String {
    case browser, editor, terminal, ai, chat, audio, phoneAudio, app

    var symbol: String {
      switch self {
      case .browser: "globe"
      case .editor: "code"
      case .terminal: "terminal-window"
      case .ai: "sparkle"
      case .chat: "chats-circle"
      case .audio: "microphone"
      case .phoneAudio: "device-mobile-speaker"
      case .app: "app-window"
      }
    }
  }

  let source: String
  private let app: String?
  private let hasExplicitApp: Bool
  private let name: String?
  private let known: TimelineKnownApp?

  init(source: String, app: String?, name: String? = nil) {
    self.source = source
    self.app = Self.usable(app)
    self.hasExplicitApp = app?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    self.name = Self.usable(name)
    self.known = TimelineAppCatalog.entry(for: self.app)
  }

  init(record: HistoryRecord) {
    self.init(source: record.source, app: record.contextText("app"), name: Self.recordedAppName(record))
  }

  var kind: Kind? {
    switch source {
    case "mac.audio", "windows.audio": return .audio
    case "android.audio": return .phoneAudio
    default: break
    }
    if let known, let kind = Kind(rawValue: known.kind) { return kind }
    if AgentTools.session(source: source) != nil { return .ai }
    switch source {
    case "mac.screen", "windows.screen", "mac.app", "android.usage": return .app
    case "mac.browser", "windows.browser": return .browser
    case "mac.shell": return .terminal
    case "mac.wechat", "windows.wechat", "android.notification": return .chat
    default: return nil
    }
  }

  var nativeBundles: [String] {
    guard kind != .audio, kind != .phoneAudio else { return [] }
    if let known { return known.mac }
    if hasExplicitApp && app == nil { return [] }
    if let app, app.lowercased().hasSuffix(".exe") { return [] }
    return [SourceApplication.bundle(app: app, source: source)].compactMap { $0 }
  }

  var symbol: String {
    if let tool = AgentTools.session(source: source) { return tool.symbol }
    if known != nil, let kind { return kind.symbol }
    return SourceInfo.symbol(source)
  }

  var groupKey: String {
    switch kind {
    case .audio, .phoneAudio: return source
    default: return (nativeBundles.first ?? app)?.lowercased() ?? "\(source):\(name ?? "")"
    }
  }

  var isDesktopWindow: Bool { Self.desktopWindows.contains(source) }
  private static let desktopWindows: Set<String> = ["mac.screen", "windows.screen", "mac.app"]

  /// Window titles have an application prefix in old records, even when the bundle ID is unknown.
  static func recordedAppName(_ record: HistoryRecord) -> String? {
    if let name = usable(record.contextText("name")) { return name }
    guard desktopWindows.contains(record.source), let separator = record.title.range(of: " · ") else { return nil }
    return usable(String(record.title[..<separator.lowerBound]))
  }

  @MainActor var appLabel: String? {
    if let name, !isIdentifier(name) { return name }
    if let known { return known.label }
    if let installedName = nativeBundles.lazy.compactMap(AppIcons.name).first { return installedName }
    if let app, !isIdentifier(app) { return app }
    return nil
  }

  @MainActor var label: String {
    switch kind {
    case .audio: return L10n.text(zh: "录音", en: "Recording")
    case .phoneAudio: return SourceInfo.name("android.audio")
    default: break
    }
    if let name = appLabel { return name }
    return isDesktopWindow ? L10n.text(zh: "应用活动", en: "App activity") : SourceInfo.name(source)
  }

  func isIdentifier(_ name: String) -> Bool {
    // A bundle/executable carried through as a title is still an identifier.
    name.contains(".") && (name.caseInsensitiveCompare(app ?? "") == .orderedSame ||
      TimelineAppCatalog.entry(for: name) != nil || name.lowercased().hasSuffix(".exe"))
  }

  private static let placeholders: Set<String> = ["", "unknown", "unknown app", "null", "n/a", "未知", "未知应用"]

  static func usable(_ value: String?) -> String? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
          !placeholders.contains(value.lowercased()) else { return nil }
    return value
  }
}
