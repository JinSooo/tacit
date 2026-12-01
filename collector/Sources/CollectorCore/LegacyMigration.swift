import Foundation

/// 从旧标识 `record-anything` / `dev.record-anything.*` 迁移到 `tacit` / `top.jinso.tacit.*`。
/// 必须在打开数据库、加实例锁或读写偏好设置之前执行。
public enum LegacyMigration {
  public static let bundleID = "top.jinso.tacit"
  public static let legacyBundleID = "dev.record-anything.collector"
  public static let launchAgentPrefix = "top.jinso.tacit"
  public static let legacyLaunchAgentPrefix = "dev.record-anything"
  public static let dataDirName = "tacit"
  public static let legacyDataDirName = "record-anything"
  private static let defaultsMarker = "tacit.migratedLegacyDefaults"

  public enum DataMigrationError: Error {
    case legacyFolderMoveFailed(Error)
  }

  /// 默认数据目录升级迁移：旧目录 `record-anything` 存在且新目录 `tacit` 不存在时，
  /// 先停稳旧版 `dev.record-anything.*` 后台任务，再原子重命名为 `tacit`。
  /// 显式传了 `--data-dir` 时不触碰默认目录。
  @discardableResult
  public static func migrateDataDirectoryIfNeeded(
    home: URL = FileManager.default.homeDirectoryForCurrentUser,
    explicitDataDir: String? = nil,
    launchctl: (([String]) -> Int32)? = nil,
    sleep: ((TimeInterval) -> Void)? = nil
  ) throws -> Bool {
    guard explicitDataDir == nil else { return false }
    let fm = FileManager.default
    let appSupport = home.appendingPathComponent("Library/Application Support", isDirectory: true)
    let next = appSupport.appendingPathComponent(dataDirName, isDirectory: true)
    let legacy = appSupport.appendingPathComponent(legacyDataDirName, isDirectory: true)
    guard !fm.fileExists(atPath: next.path), fm.fileExists(atPath: legacy.path) else { return false }

    let runLaunchctl = launchctl ?? defaultLaunchctl
    let wait = sleep ?? { Thread.sleep(forTimeInterval: $0) }
    let domain = "gui/\(getuid())"
    for job in ["collector", "distill", "hub"] {
      let target = "\(domain)/\(legacyLaunchAgentPrefix).\(job)"
      if runLaunchctl(["print", target]) == 0 {
        _ = runLaunchctl(["bootout", target])
        for _ in 0..<40 where runLaunchctl(["print", target]) == 0 { wait(0.25) }
      }
    }
    do {
      try fm.createDirectory(at: appSupport, withIntermediateDirectories: true)
      try fm.moveItem(at: legacy, to: next)
      return true
    } catch {
      throw DataMigrationError.legacyFolderMoveFailed(error)
    }
  }

  /// Bundle ID 从 `dev.record-anything.collector` 切到 `top.jinso.tacit` 后，首次启动复制旧偏好设置，
  /// 保留数据源开关、语言、时间线视图档位与准备清单折叠状态。
  @discardableResult
  public static func migrateUserDefaultsIfNeeded(
    target: UserDefaults = .standard,
    legacyDomain: String = legacyBundleID,
    legacyValues: [String: Any]? = nil
  ) -> Bool {
    guard !target.bool(forKey: defaultsMarker) else { return false }
    let source = legacyValues ?? target.persistentDomain(forName: legacyDomain) ?? [:]
    var copied = false
    for (key, value) in source {
      if target.object(forKey: key) == nil {
        target.set(value, forKey: key)
        copied = true
      }
    }
    target.set(true, forKey: defaultsMarker)
    return copied
  }

  private static func defaultLaunchctl(_ args: [String]) -> Int32 {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    p.arguments = args
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    do { try p.run(); p.waitUntilExit(); return p.terminationStatus } catch { return -1 }
  }
}
