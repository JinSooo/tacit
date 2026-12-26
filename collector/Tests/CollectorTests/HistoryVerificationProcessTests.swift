@testable import CollectorCore
import Foundation
import Testing
@testable import Collector

// Creating a synthetic HubDB also creates its history access lock. Compare
// every file present before the check, including the lock and the database.
func historyVerificationSnapshot(_ directory: URL) throws -> [String: Data] {
  let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
  return try Dictionary(uniqueKeysWithValues: files.map { ($0.lastPathComponent, try Data(contentsOf: $0)) })
}

@Test func historyVerificationThroughMacProcessBridge() async throws {
  let env = ProcessInfo.processInfo.environment
  guard env["TACIT_TEST_HISTORY_VERIFICATION"] == "1" else { return }
  let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent()
  let folder = FileManager.default.temporaryDirectory.appendingPathComponent("tacit-backup-test-" + UUID().uuidString)
  try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: folder) }
  let bun = env["TACIT_TEST_BUN"] ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".bun/bin/bun").path
  let fixture = Process()
  fixture.executableURL = URL(fileURLWithPath: bun)
  fixture.arguments = [repository.appendingPathComponent("hub/test/fixtures/history-verification.ts").path, folder.path]
  try fixture.run()
  fixture.waitUntilExit()
  try #require(fixture.terminationStatus == 0)

  let active = folder.appendingPathComponent("active"), offline = folder.appendingPathComponent("offline")
  let config = Config(dataDir: active, repo: repository.path, bun: bun)
  let backup = offline.appendingPathComponent("history.db"), live = active.appendingPathComponent("history.db")
  let store = offline.appendingPathComponent("secrets.enc")
  let before = try [backup, store].map { try Data(contentsOf: $0) }
  let liveBefore = try historyVerificationSnapshot(active)
  let key = String(repeating: "2f", count: 32)
  func verify(_ file: URL, _ secret: String, _ format: HistoryVerification.Format = .database) async -> HistoryVerification.Result {
    await HistoryVerification.run(.init(file: file.path, format: format, secret: secret), config: config)
  }

  let ok = await verify(backup, key)
  #expect(ok.status == .ok && ok.count == 2)
  #expect(ok.first == "2026-10-03T03:00:00.000Z" && ok.last == "2026-10-05T03:00:00.000Z")
  #expect(await verify(backup, String(repeating: "88", count: 32)).status == .wrongKey)
  #expect(await verify(offline.appendingPathComponent("truncated.db"), key).status == .incomplete)
  #expect(await verify(live, key).status == .liveDatabase)
  #expect(await verify(backup, String(repeating: "34", count: 32), .sealed).status == .ok)
  #expect(try [backup, store].map { try Data(contentsOf: $0) } == before)
  #expect(try historyVerificationSnapshot(active) == liveBefore)
  #expect(try FileManager.default.contentsOfDirectory(atPath: offline.path).sorted() == ["history.db", "secrets.enc", "truncated.db"])
}

@Test func englishBackupVerificationCountsRecordsLikeTheRestOfTheApp() {
  AppLanguage.$scopedLanguage.withValue(.en) {
    let day = "2026-02-03T09:00:00.000Z"
    let one = HistoryVerification.Result(status: .ok, count: 1, first: day, last: day).message
    let many = HistoryVerification.Result(status: .ok, count: 12345, first: day, last: day).message
    #expect(one.contains("integrity check. 1 record, from"))
    #expect(many.contains("integrity check. 12,345 records, from"))
  }
}
