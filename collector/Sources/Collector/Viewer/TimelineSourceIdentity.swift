import AppKit
import CollectorCore

/// Presentation for both aggregated activity and individual records.
struct TimelineSourceIdentity {
  enum Kind: String {
    case browser, editor, terminal, ai, chat, audio, phoneAudio, watchAudio, app

    var symbol: String {
      switch self {
      case .browser: "globe"
      case .editor: "code"
      case .terminal: "terminal-window"
      case .ai: "sparkle"
      case .chat: "chats-circle"
      case .audio, .watchAudio: "microphone"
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
    self.app = RecordedApplication.usable(app)
    self.hasExplicitApp = app?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    self.name = RecordedApplication.usable(name)
    self.known = TimelineAppCatalog.entry(for: self.app)
  }

  init(record: HistoryRecord) {
    self.init(source: record.source, app: record.contextText("app"), name: RecordedApplication.name(record))
  }

  var kind: Kind? {
    switch source {
    case "mac.audio", "windows.audio": return .audio
    case "android.audio": return .phoneAudio
    case "watch.audio": return .watchAudio
    default: break
    }
    if let known, let kind = Kind(rawValue: known.kind) { return kind }
    if AgentTools.session(source: source) != nil { return .ai }
    if WeChatSource.contains(source) { return .chat }
    switch source {
    case "mac.screen", "windows.screen", "mac.app", "android.usage": return .app
    case "mac.browser", "windows.browser": return .browser
    case "mac.shell": return .terminal
    case "android.notification": return .chat
    default: return nil
    }
  }

  var nativeBundles: [String] {
    guard !AudioSource.isAudio(source) else { return [] }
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
    case .audio, .phoneAudio, .watchAudio: return source
    default: return (nativeBundles.first ?? app)?.lowercased() ?? "\(source):\(name ?? "")"
    }
  }

  var isDesktopWindow: Bool { Self.desktopWindows.contains(source) }
  private static let desktopWindows: Set<String> = ["mac.screen", "windows.screen", "mac.app"]

  @MainActor var appLabel: String? {
    // A session identifies the tool, even when macOS gives its host a different display name.
    if let tool = AgentTools.session(source: source) { return tool.label }
    if source == WeChatSource.android { return SourceInfo.name(source) }
    if let name, !isIdentifier(name) { return name }
    // The catalog keeps one name per app; this one has a Chinese name of its own.
    if WeChatSource.contains(source) || known?.label == "WeChat" { return SourceInfo.name(WeChatSource.android) }
    if let known { return known.label }
    if let installedName = nativeBundles.lazy.compactMap(AppIcons.name).first { return installedName }
    if let app, !isIdentifier(app) { return app }
    return nil
  }

  @MainActor var label: String {
    switch kind {
    case .audio: return L10n.text(zh: "录音", en: "Recording")
    case .phoneAudio, .watchAudio: return SourceInfo.name(source)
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
}
