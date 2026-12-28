import Darwin
import Foundation

/// 启动时要不要把主窗口拿出来。
/// macOS 开机“重新打开窗口”恢复 Tacit 时，和用户在访达里双击走同一条 LaunchServices 路径，启动事件也一样
/// （2026-11-25 在 SIP 开着的虚拟机里实测）。准备完的 Mac 用登录时间区分；从未准备或刚准备完的 Mac 允许在静默期内打开窗口。
public enum LaunchWindowPolicy {
  public static let loginQuietPeriod: TimeInterval = 90

  private static let firstPreparationGrace: TimeInterval = 5 * 60

  /// Gatekeeper can leave Privacy & Security in front after the user approves Tacit.
  /// Only the blank welcome screen may be raised, and only over the installer handoff.
  public static func canRaiseWelcome(source: DiagnosticLog.LaunchSource, firstPreparedAt: Date?,
                                     awaitingHistoryChoice: Bool, frontmostID: String?) -> Bool {
    source == .finder && firstPreparedAt == nil && awaitingHistoryChoice &&
      (frontmostID == "com.apple.systempreferences" || frontmostID == "com.apple.finder")
  }

  public static func opensWindow(source: DiagnosticLog.LaunchSource, loginAt: Date?,
                                 firstPreparedAt: Date?, now: Date = Date()) -> Bool {
    guard source == .finder else { return false }
    guard let firstPreparedAt else { return true }
    if now.timeIntervalSince(firstPreparedAt) < firstPreparationGrace { return true }
    guard let loginAt else { return true }
    return now.timeIntervalSince(loginAt) >= loginQuietPeriod
  }
}

/// 当前用户这次控制台登录的时间，取自 utmpx（`who` 显示的同一份记录）。读不到时返回 nil。
public enum LoginSession {
  public static func consoleLoginDate(user: String = NSUserName()) -> Date? {
    setutxent()
    defer { endutxent() }
    var latest: Date?
    while let entry = getutxent() {
      guard entry.pointee.ut_type == USER_PROCESS else { continue }
      let line = withUnsafeBytes(of: entry.pointee.ut_line) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
      let name = withUnsafeBytes(of: entry.pointee.ut_user) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
      guard line == "console", name == user else { continue }
      let tv = entry.pointee.ut_tv
      let date = Date(timeIntervalSince1970: TimeInterval(tv.tv_sec) + TimeInterval(tv.tv_usec) / 1_000_000)
      if latest.map({ date > $0 }) ?? true { latest = date }
    }
    return latest
  }
}
