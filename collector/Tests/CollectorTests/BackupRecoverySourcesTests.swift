import Foundation
import Testing
@testable import Collector
@testable import CollectorCore

@Test func backupRecoveryKeepsUnverifiedWithdrawalsSeparateFromMatchedSegments() throws {
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let sample = #"{"key_verified":true,"database":{"records":9,"warning":"older library"},"warning":"check withdrawals","deletions":"matched","media_check":"none"}"#
  let check = try decoder.decode(IncrementalBackup.RecoveryCheck.self, from: Data(sample.utf8))
  #expect(check.withdrawalNotice == "check withdrawals")
  #expect(check.deletions == .matched)
  let response = try decoder.decode(IncrementalBackup.Restored.self,
    from: Data(#"{"database":{"records":12,"warning":"not checked"}}"#.utf8))
  #expect(response.database.records == 12)
  #expect(response.withdrawalNotice == "not checked")
  #expect(try decoder.decode(IncrementalBackup.Restored.self,
    from: Data(#"{"database":{"records":2}}"#.utf8)).withdrawalNotice == nil)
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(IncrementalBackup.Failure(code: "backup_revocation_unverified").localizedDescription.contains("最新备份"))
  }
}

@Test func backupRecoveryShowsOnlyCompleteTextSourcesAndExplainsWhereToFindAudio() throws {
  func result(_ records: Int, _ counts: [String: Int]? = nil) throws -> IncrementalBackup.RecoveryCheck {
    var response: [String: Any] = ["key_verified": true, "database": ["records": records],
                                   "deletions": "unknown", "media_check": "none"]
    response["records_by_platform"] = counts
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    return try decoder.decode(IncrementalBackup.RecoveryCheck.self, from: JSONSerialization.data(withJSONObject: response))
  }

  let counts = ["mac": 1200, "windows": 1, "android": 2, "watch": 0, "agent": 0, "other": 3]
  let mixed = try result(1206, counts)
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(mixed.sourceSummary == "Mac 1,200 条 · Windows 1 条 · Android 手机 2 条 · 其他 3 条")
    #expect(mixed.recordingNotice?.contains("原设备或其备份") == true)
  }
  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(mixed.sourceSummary == "Mac 1,200 · Windows 1 · Android 2 · Other 3")
    #expect(mixed.recordingNotice?.contains("that device or its backup") == true)
  }
  #expect(try result(1).sourceSummary == nil)
  #expect(try result(1207, counts).sourceSummary == nil)
  #expect(try result(0).recordingNotice == nil)
}

@Test func linkedRecordingFileHasItsOwnKeyAndNeverPromisesATextRestore() throws {
  let decoder = JSONDecoder()
  decoder.keyDecodingStrategy = .convertFromSnakeCase
  let check = try decoder.decode(IncrementalBackup.RecoveryCheck.self, from: Data("""
    {"key_verified":true,"recordings_only":true,"database":{"records":0},"deletions":"unknown",
     "media_check":"verified","media":{"recordings":1,"frames":0,"pending":1}}
    """.utf8))
  #expect(IncrementalBackup.Point(id: "recordings", createdAt: Date(), sealed: false).recordingsOnly)
  #expect(!IncrementalBackup.Point(id: "archive", createdAt: Date(), sealed: false).recordingsOnly)
  #expect(check.sourceSummary == nil)
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(check.textSummary.contains("不含文字"))
    #expect(!check.textSummary.contains("临时库"))
    #expect(check.pendingSummary != nil)
  }
}
