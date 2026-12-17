import Foundation

/// A tacit:// link. The widget and the tacit command make them, and so can any web page, so a link only shows something.
public enum TacitLink: Equatable, Sendable {
  case day(Date, record: String? = nil)
  case task(String), project(String), record(String)

  public init?(_ url: URL, calendar: Calendar = .current) {
    guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
          parts.scheme == "tacit", let host = parts.host, parts.path.isEmpty,
          parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil,
          let query = parts.queryItems else { return nil }
    var values: [String: String] = [:]
    for item in query {
      guard let value = item.value, values.updateValue(value, forKey: item.name) == nil else { return nil }
    }
    func id(_ name: String) -> String? {
      values.removeValue(forKey: name).flatMap {
        $0.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) == nil ? nil : $0
      }
    }
    switch host {
    case "timeline":
      guard let key = values.removeValue(forKey: "date"), let date = TimelineDay.date(key, calendar: calendar),
            TimelineDay.key(date, calendar: calendar) == key else { return nil }
      if values["record"] == nil { self = .day(date) }
      else if let record = id("record") { self = .day(date, record: record) }
      else { return nil }
    case "task": guard let id = id("id") else { return nil }; self = .task(id)
    case "project": guard let id = id("id") else { return nil }; self = .project(id)
    case "record": guard let id = id("id") else { return nil }; self = .record(id)
    default: return nil
    }
    guard values.isEmpty else { return nil }
  }
}
