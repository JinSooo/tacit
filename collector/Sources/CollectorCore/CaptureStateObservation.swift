/// Only these observed states can enter the diagnostic outbox. An extension ID is local input for
/// a keyed reference and is never encoded as part of an event.
public enum CaptureStateObservation: Sendable {
  public enum Source: Hashable, Sendable {
    case screen, ocr, audio, wechat, agentSessions, browser, extensionSource(String)

    public init?(id: String) {
      switch id {
      case "screen": self = .screen
      case "ocr": self = .ocr
      case "audio": self = .audio
      case "wechat": self = .wechat
      case "agent-sessions": self = .agentSessions
      case "browser": self = .browser
      case _ where id.hasPrefix("ext-"): self = .extensionSource(id)
      default: return nil
      }
    }

    var target: String {
      switch self {
      case .screen: return "screen"
      case .ocr: return "ocr"
      case .audio: return "audio"
      case .wechat: return "wechat"
      case .agentSessions: return "agent-sessions"
      case .browser: return "browser"
      case .extensionSource: return "extension"
      }
    }
  }

  public enum Permission: String, Sendable {
    case granted, denied, undetermined, notRequired = "not_required", unknown
  }

  case pause(Bool)
  case source(Source, enabled: Bool)
  case permission(Source, Permission)

  enum Control: String, Codable, Sendable { case pause, source, permission }

  struct Key: Hashable {
    let control: Control
    let source: Source?
  }

  var key: Key {
    switch self {
    case .pause: return Key(control: .pause, source: nil)
    case .source(let source, _): return Key(control: .source, source: source)
    case .permission(let source, _): return Key(control: .permission, source: source)
    }
  }

  var value: String {
    switch self {
    case .pause(let paused): return paused ? "paused" : "resumed"
    case .source(_, let enabled): return enabled ? "enabled" : "disabled"
    case .permission(_, let permission): return permission.rawValue
    }
  }
}
