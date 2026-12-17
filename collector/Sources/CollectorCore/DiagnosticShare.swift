import Foundation

/// The public report takes only fixed categories, numeric versions, times, and registered buttons.
public struct DiagnosticShare: Sendable {
  public enum Category: String, Codable, Sendable {
    case timelineLoad = "timeline_load"
    case summary
    case recordingRecovery = "recording_recovery"

    fileprivate func title(_ zh: Bool) -> String {
      switch self {
      case .timelineLoad: zh ? "时间线加载失败" : "Timeline failed to load"
      case .summary: zh ? "整理失败" : "Summary failed"
      case .recordingRecovery: zh ? "录音没能转写" : "Recording couldn’t be transcribed"
      }
    }
  }

  public enum Recovery: String, Codable, Sendable {
    case recovered, unresolved, unknown

    fileprivate func text(_ zh: Bool) -> String {
      switch self {
      case .recovered: zh ? "已恢复" : "Recovered"
      case .unresolved: zh ? "尚未恢复" : "Unresolved"
      case .unknown: zh ? "未知" : "Unknown"
      }
    }
  }

  public static let urlLimit = 1_800
  public let title: String
  public let body: String
  public let url: URL?
  public var text: String { title + "\n\n" + body }

  public func openGitHub(using open: (URL) -> Void) {
    if let url { open(url) }
  }

  public static func make(category: Category, appVersion: String?, systemVersion: OperatingSystemVersion,
                          range: ClosedRange<Date>, recovery: Recovery, buttons: [DiagnosticButton],
                          incomplete: Bool, chinese zh: Bool, timeZone: TimeZone = .current) -> Self {
    // Bundle contents in a local or debug build can include arbitrary text; use numeric versions only.
    let version = appVersion.flatMap {
      $0.range(of: #"\A[0-9]{1,5}(\.[0-9]{1,5}){0,3}\z"#, options: .regularExpression) == nil ? nil : $0
    } ?? (zh ? "未知" : "Unknown")
    let system = "\(systemVersion.majorVersion).\(systemVersion.minorVersion).\(systemVersion.patchVersion)"
    // The reader checks this against the clock they were looking at, so it is their local time.
    let from = clock(range.lowerBound, in: timeZone), end = clock(range.upperBound, in: timeZone)
    let to = from.day == end.day ? end.time : end.day + " " + end.time
    let essential = zh
      ? ["Tacit \(version)，macOS \(system)", "恢复状态：\(recovery.text(zh))"]
      : ["Tacit \(version), macOS \(system)", "Recovery: \(recovery.text(zh))"]
    let details = zh
      ? ["时间范围：\(from.day) \(from.time) 至 \(to)", incomplete ? "证据缺口：本机仅有部分近期操作，原因待确认。" : "证据缺口：本机只确认了界面状态与近期操作，原因待确认。"]
      : ["Time range: \(from.day) \(from.time) to \(to)", incomplete ? "Evidence gap: Some recent local actions are unavailable. Cause unknown." : "Evidence gap: Local UI state and recent actions only. Cause unknown."]
    // Opening, copying or sharing this report says nothing about the failure being reported.
    let steps = buttons.filter { !$0.rawValue.hasPrefix("report.") }.prefix(8).map { "- \($0.rawValue)" }
    return fit(title: category.title(zh), essential: essential, details: details,
               stepHeading: zh ? "近期按钮操作" : "Recent button presses", steps: steps)
  }

  private static func clock(_ date: Date, in zone: TimeZone) -> (day: String, time: String) {
    let parts = date.formatted(Date.ISO8601FormatStyle(timeSeparator: .colon, timeZone: zone).year().month().day()
      .dateTimeSeparator(.space).time(includingFractionalSeconds: false)).split(separator: " ")
    return (String(parts[0]), String(parts[1].prefix(5)))
  }

  /// Test the percent-encoded size of each whole issue, dropping complete steps, then keeping the key points.
  static func fit(title: String, essential: [String], details: [String], stepHeading: String, steps: [String]) -> Self {
    let summary = essential + details
    for count in stride(from: steps.count, through: 0, by: -1) {
      let section = count == 0 ? [] : ["", stepHeading] + steps.prefix(count)
      let body = (summary + section).joined(separator: "\n")
      if let url = issueURL(title: title, body: body) { return Self(title: title, body: body, url: url) }
    }
    let body = essential.joined(separator: "\n")
    return Self(title: title, body: body, url: issueURL(title: title, body: body))
  }

  private static func issueURL(title: String, body: String) -> URL? {
    var components = URLComponents()
    components.scheme = "https"
    components.host = "github.com"
    components.path = "/JinSooo/tacit/issues/new"
    // Strictly escape query values, including "+" which GitHub's form decoder reads as a space.
    let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
    guard let title = title.addingPercentEncoding(withAllowedCharacters: unreserved),
          let body = body.addingPercentEncoding(withAllowedCharacters: unreserved) else { return nil }
    components.percentEncodedQuery = "title=\(title)&body=\(body)"
    guard let url = components.url, url.absoluteString.utf8.count <= urlLimit else { return nil }
    return url
  }
}
