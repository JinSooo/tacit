import Foundation

/// 侧栏底部状态下面那行小字（正在记录、没有别的问题时）。
public enum CaptureFooterSubtitle {
  public static func recording(enabledSources: Int, agentReadsToday: Int?) -> String? {
    if enabledSources == 0 { return L10n.allSourcesAreOff }
    guard let n = agentReadsToday, n > 0 else { return nil }
    return L10n.Settings.agentReadsToday(n)
  }
}

/// 时间线顶部“N 条记录还没有备份”（docs/rules/settings-ui.md，2026-12-05）。
public enum BackupReminder {
  public static let minimumRecords = 1000
  public static let snoozeDays = 30
  public static let snoozeKey = "backupReminder.snoozedUntil"

  public static func shows(localBackend: Bool, autoBackupOn: Bool?, records: Int?, snoozedUntil: Date?, now: Date) -> Bool {
    guard localBackend, autoBackupOn == false, let records, records >= minimumRecords else { return false }
    if let snoozedUntil, snoozedUntil > now { return false }
    return true
  }

  public static func snoozed(from now: Date, calendar: Calendar = .current) -> Date {
    calendar.date(byAdding: .day, value: snoozeDays, to: now) ?? now.addingTimeInterval(Double(snoozeDays) * 86_400)
  }
}

/// Tailscale 和中转信箱只在用得上时出现：有别的设备、信箱改过或停用过、信箱出问题。
public enum RelaySectionVisibility {
  public static func shows(canManage: Bool, otherDevices: Int, relay: RelaySettings?, relayProblem: Bool) -> Bool {
    // 不能管理后台时读不到设备和信箱，只剩 Tailscale 的连接说明，正是要找路连上的时候。
    guard canManage else { return true }
    if otherDevices > 0 || relayProblem { return true }
    guard let relay else { return false }
    return relay.mode == .custom || !relay.retiring.isEmpty
  }
}
