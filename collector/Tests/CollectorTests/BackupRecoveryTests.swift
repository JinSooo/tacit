import Foundation
import Testing
@testable import Collector
@testable import CollectorCore

private let recoveryFixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
  .appendingPathComponent("../../../schema/fixtures/backup-recovery.json").standardizedFileURL

@Test func backupSummaryDistinguishesAnUnavailableStatusFromDisabledBackups() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: root) }
  let mock = root.appendingPathComponent("status")
  let config = Config(dataDir: root, repo: root.path, bun: mock.path)
  #expect(await IncrementalBackup.state(config: config) == nil)
  try "#!/bin/sh\ncat status.json\n".write(to: mock, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: mock.path)
  let response = root.appendingPathComponent("status.json")
  try Data("null".utf8).write(to: response)
  #expect(await IncrementalBackup.state(config: config) == .off)
  try Data("incomplete".utf8).write(to: response)
  #expect(await IncrementalBackup.state(config: config) == nil)
}

@Test func backupRecoveryReportsTheCheckedScopeInBothLanguages() throws {
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  decoder.dateDecodingStrategy = .custom { decoder in
    let raw = try decoder.singleValueContainer().decode(String.self)
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return try #require(iso.date(from: raw))
  }
  let cases = try decoder.decode([String: IncrementalBackup.RecoveryCheck].self, from: Data(contentsOf: recoveryFixture))
  let local = try #require(cases["local"])
  let cloud = try #require(cases["cloud"])
  let legacy = try #require(cases["legacy"])
  let damaged = try #require(cases["damaged_media"])
  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(local.textSummary.contains("1,234 records"))
    #expect(local.deletionSummary.contains("deletion log"))
    #expect(local.mediaSummary.contains("Verified every listed file (1 recording, 1 screenshot)"))
    #expect(local.pendingSummary == "1 recording wasn’t fully backed up.")
    #expect(cloud.textSummary.contains("1 record in a temporary library"))
    #expect(cloud.mediaSummary.contains("not downloaded or verified"))
    #expect(cloud.recoveryScope?.contains("Cloud index") == true)
    #expect(local.recoveryScope?.contains("independently verified backups") == true)
    #expect(cloud.pendingSummary == nil)
    #expect(legacy.textSummary.contains("0 records"))
    #expect(legacy.deletionSummary.contains("Can’t confirm"))
    #expect(damaged.mediaSummary.contains("failed"))
  }
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(local.textSummary.contains("1,234 条文字记录"))
    #expect(local.deletionSummary.contains("已核对"))
    #expect(cloud.deletionSummary.contains("没有已同步"))
    #expect(cloud.mediaSummary.contains("未下载或验证"))
    #expect(cloud.recoveryScope?.contains("云端清单") == true)
    #expect(local.recoveryScope?.contains("所选文件夹") == true)
    #expect(local.recoveryScope?.contains("两处独立备份") == true)
    #expect(legacy.recoveryScope == nil && damaged.recoveryScope == nil)
    #expect(cloud.mediaSummary.contains("1 段录音、0 张截图"))
    #expect(legacy.mediaSummary.contains("不含录音或截图"))
    #expect(damaged.mediaSummary.contains("未通过验证"))
  }
}

@Test func backupRecoverySendsOnlyTheSelectedPointAndUsesStdinForTheKeyAndCloudAccount() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("tacit-check-" + UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: root) }
  let mock = root.appendingPathComponent("mock-bun")
  let cases = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: recoveryFixture)) as? [String: Any])
  for (name, result) in cases {
    try JSONSerialization.data(withJSONObject: result).write(to: root.appendingPathComponent(name))
  }
  let script = """
  #!/bin/sh
  [ "$3" = backup ] && [ "$4" = verify-recovery ] && [ "$5" = --data-dir ] && [ "$6" = "$RA_DATA_DIR" ] || exit 80
  input=$(cat)
  shift 6
  case "$*" in
    "--bundle /fixture --format database --key-stdin --point chosen")
      [ "$input" = fixture-key ] || { echo backup_key_invalid >&2; exit 81; }
      cat local ;;
    "--bundle /fixture --format database --key-stdin")
      [ "$input" = fixture-key ] || exit 82
      cat legacy ;;
    "--cloud-stdin --format sealed --point chosen")
      case "$input" in *'"secret":"fixture-key"'*) ;; *) exit 83 ;; esac
      case "$input" in *'"password":"fixture-pass"'*) ;; *) exit 84 ;; esac
      cat cloud ;;
    *) exit 85 ;;
  esac
  """
  try script.write(to: mock, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: mock.path)
  let config = Config(dataDir: root, repo: root.path, bun: mock.path)
  let local = IncrementalBackup.Source.folder(URL(fileURLWithPath: "/fixture"))
  let cloud = IncrementalBackup.Source.cloud(.init(provider: .webdav, endpoint: "https://example.invalid",
                                                  username: "fixture", password: "fixture-pass"))
  let point = IncrementalBackup.Point(id: "chosen", createdAt: .now, sealed: true)
  let legacy = IncrementalBackup.Point(id: nil, createdAt: .now, sealed: false)
  AppLanguage.$scopedLanguage.withValue(.zh) {
    let verify = local.verificationNotice(for: point, verifyOnly: true)
    #expect(verify?.contains("网盘同步") == true && verify?.contains("选择一段录音") == false)
    let restore = local.verificationNotice(for: point, verifyOnly: false)
    #expect(restore?.contains("直接选择一段录音") == true && restore?.contains("下载完整文字库来核对删除记录") == true)
    let file = IncrementalBackup.Source.folder(URL(fileURLWithPath: "/fixture.tacit-backup", isDirectory: false))
    #expect(file.verificationNotice(for: point, verifyOnly: false)?.contains("下载整个文件") == true)
    #expect(file.verificationNotice(for: point, verifyOnly: true)?.contains("选择一段录音") == false)
    let audio = IncrementalBackup.Point(id: "recordings", createdAt: .now, sealed: false)
    let sound = file.verificationNotice(for: audio, verifyOnly: false)
    #expect(sound?.contains("全部录音") == true && sound?.contains("截图") == false && sound?.contains("文字库") == false)
    #expect(sound?.contains("下载整个文件") == true)
    #expect(local.verificationNotice(for: legacy, verifyOnly: true) == nil)
    #expect(cloud.verificationNotice(for: point, verifyOnly: true)?.contains("不会下载录音和截图") == true)
  }
  let result = try await IncrementalBackup.verifyRecovery(config: config, source: local, point: point, format: .database, key: "fixture-key")
  #expect(result.mediaCheck == .verified && result.deletions == .matched)
  let old = try await IncrementalBackup.verifyRecovery(config: config, source: local, point: legacy, format: .database, key: "fixture-key")
  #expect(old.mediaCheck == .none && old.deletions == .unknown)
  let remote = try await IncrementalBackup.verifyRecovery(config: config, source: cloud, point: point, format: .sealed, key: "fixture-key")
  #expect(remote.mediaCheck == .indexOnly && remote.deletions == .none)
  do {
    _ = try await IncrementalBackup.verifyRecovery(config: config, source: local, point: point, format: .database, key: "wrong-key")
    Issue.record("The fixture should reject the wrong recovery key.")
  } catch let error as IncrementalBackup.Failure {
    #expect(error.code == "backup_key_invalid")
  }
}

@Test func backupRecoveryThroughMacProcessBridge() async throws {
  let env = ProcessInfo.processInfo.environment
  guard env["TACIT_TEST_HISTORY_VERIFICATION"] == "1" else { return }
  let repository = recoveryFixture.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("tacit-recovery-" + UUID().uuidString)
  let folder = root.appendingPathComponent("backups")
  try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let bun = env["TACIT_TEST_BUN"] ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".bun/bin/bun").path
  let active = root.appendingPathComponent("active"), source = root.appendingPathComponent("offline")
  let master = String(repeating: "34", count: 32) // Synthetic sealed store created by history-verification.ts.
  for arguments in [["hub/test/fixtures/history-verification.ts", root.path],
                    ["hub/src/cli.ts", "backup", "save", "--data-dir", source.path, "--output", folder.path],
                    ["hub/src/cli.ts", "backup", "pack", "--data-dir", source.path, "--output", folder.path]] {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: bun)
    process.currentDirectoryURL = repository
    process.arguments = ["--no-env-file", "--no-install"] + arguments
    process.environment = ["HOME": root.path, "CFFIXED_USER_HOME": root.path, "RA_DATA_DIR": source.path,
                           "RA_MASTER_KEY": master, "RA_SECRET_BACKEND": "sealed-file", "RA_HUB_MODE": "mac"]
    process.standardOutput = FileHandle.nullDevice
    try process.run()
    process.waitUntilExit()
    try #require(process.terminationStatus == 0)
  }
  let config = Config(dataDir: active, repo: repository.path, bun: bun)
  let before = try historyVerificationSnapshot(active)
  #expect(before["history.db"] != nil)
  let points: [IncrementalBackup.Point] = try await IncrementalBackup.command(
    config: config, action: "points", arguments: ["--bundle", folder.path])
  let point = try #require(points.first)
  #expect(point.sealed && point.id != nil)
  let result = try await IncrementalBackup.verifyRecovery(config: config, source: .folder(folder), point: point, format: .sealed, key: master)
  #expect(result.keyVerified && result.database.records == 2)
  #expect(result.database.first == ISO8601DateFormatter().date(from: "2026-10-03T03:00:00Z"))
  #expect(result.database.last == ISO8601DateFormatter().date(from: "2026-10-05T03:00:00Z"))
  #expect(result.deletions == .unknown && result.mediaCheck == .none)
  let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
  let packed = try #require(files.first { $0.pathExtension == "tacit-backup" })
  let portable: [IncrementalBackup.Point] = try await IncrementalBackup.command(
    config: config, action: "points", arguments: ["--bundle", packed.path])
  let selected = try #require(portable.first)
  let checked = try await IncrementalBackup.verifyRecovery(
    config: config, source: .folder(packed), point: selected, format: .sealed, key: master)
  #expect(checked.keyVerified && checked.database.records == result.database.records)
  #expect(checked.mediaCheck == .none && checked.deletions == .unknown)
  // Unlike read-only history verification, media access consults a live
  // library's key. Exercise the first-launch case in an empty isolated home.
  let destination = root.appendingPathComponent("empty")
  try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: false)
  let firstLaunch = Config(dataDir: destination, repo: repository.path, bun: bun)
  let recordings: [IncrementalBackup.Recording] = try await IncrementalBackup.command(
    config: firstLaunch, action: "recordings",
    arguments: ["--bundle", packed.path, "--point", try #require(selected.id), "--format", "sealed", "--key-stdin"],
    secret: master)
  #expect(recordings.isEmpty)
  do {
    _ = try await IncrementalBackup.verifyRecovery(config: config, source: .folder(folder), point: point,
                                                   format: .sealed, key: String(repeating: "13", count: 32))
    Issue.record("The selected point cannot be opened with another root.")
  } catch let error as IncrementalBackup.Failure {
    #expect(error.code == "backup_key_invalid")
  }
  #expect(try historyVerificationSnapshot(active) == before)
}
