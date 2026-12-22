import Foundation
import Testing
@testable import Collector

private let token = String(repeating: "a1", count: 32)

private func space(keep: Int = 3, removable: Int = 2, plan: String? = token) -> IncrementalBackup.Space {
  .init(points: 5, keep: keep, usedBytes: 5_000, estimatedBytes: 1_000, removablePoints: removable,
        reclaimableBytes: 1_200, plan: plan, limitBytes: nil, monthlyUploadBytes: nil, warning: nil)
}

@Test func backupSpaceRequiresFreshPreviewAndSeparateConfirmation() throws {
  #expect(space(keep: 8, removable: 0).cleanupPlan == token)
  #expect(space(keep: 8, removable: 0, plan: nil).cleanupPlan == nil)
  var model = BackupSpaceInspection()
  #expect(model.keep == 3)
  let unrelated = BackupSpaceInspection.Preview(id: UUID(), space: space())
  #expect(model.startCleanup(unrelated) == nil)
  let pendingCheck = model.startCheck()
  let check = try #require(pendingCheck)
  #expect(model.startCheck() == nil)
  let acceptedCheck = model.finishCheck(check, result: space())
  #expect(acceptedCheck)
  let preview = try #require(model.preview)
  #expect(model.canDelete)
  #expect(model.startCleanup(preview) == nil)
  model.askToDelete()
  model.confirmation = nil
  #expect(model.startCleanup(preview) == nil)
  model.askToDelete()
  let confirmed = try #require(model.confirmation)
  let pendingRequest = model.startCleanup(confirmed)
  let request = try #require(pendingRequest)
  #expect(request.keep == 3 && request.plan == token)
  #expect(model.startCleanup(confirmed) == nil)
  #expect(model.startCheck() == nil)
  model.finishCleanup()
  #expect(model.preview == nil && model.confirmation == nil)
}

@Test func backupSpaceInvalidatesOnRetentionAndDestinationChanges() throws {
  var model = BackupSpaceInspection()
  let pendingInitial = model.startCheck()
  let initial = try #require(pendingInitial)
  model.keepText = "4"
  model.keepText = "3"
  let acceptedInitial = model.finishCheck(initial, result: space())
  #expect(!acceptedInitial)
  #expect(model.preview == nil)
  let pendingNext = model.startCheck()
  let next = try #require(pendingNext)
  let acceptedNext = model.finishCheck(next, result: space())
  #expect(acceptedNext)
  model.askToDelete()
  let confirmation = try #require(model.confirmation)
  model.keepText = "1"
  #expect(model.preview == nil && model.confirmation == nil)
  #expect(model.startCleanup(confirmation) == nil)
  let pendingOldTarget = model.startCheck()
  let oldTarget = try #require(pendingOldTarget)
  model.invalidate()
  let acceptedOldTarget = model.finishCheck(oldTarget, result: space(keep: 1))
  #expect(!acceptedOldTarget)
  let pendingNewTarget = model.startCheck()
  let newTarget = try #require(pendingNewTarget)
  let acceptedNewTarget = model.finishCheck(newTarget, result: space(keep: 1, removable: 4))
  #expect(acceptedNewTarget)
  model.askToDelete()
  let current = try #require(model.confirmation)
  model.invalidate()
  #expect(model.startCleanup(current) == nil)
}

@Test func backupSpaceRejectsInvalidRetentionAndUnavailableCleanup() throws {
  var model = BackupSpaceInspection()
  for value in ["", "0", "100001", "999999999999999999999", "-1", "3.5", "3e1", " 3"] {
    model.keepText = value
    #expect(model.keep == nil)
    #expect(model.startCheck() == nil)
  }
  model.keepText = "100000"
  #expect(model.keep == 100_000)
  model.keepText = "3"
  for entry in [space(removable: 0), space(removable: 3), space(plan: nil), space(plan: String(repeating: "A", count: 64)),
                space(plan: String(token.dropLast()))] {
    let pendingCheck = model.startCheck()
    let check = try #require(pendingCheck)
    let acceptedCheck = model.finishCheck(check, result: entry)
    #expect(acceptedCheck)
    #expect(!model.canDelete)
    model.askToDelete()
    #expect(model.confirmation == nil)
  }
  let pendingMismatched = model.startCheck()
  let mismatched = try #require(pendingMismatched)
  let acceptedMismatched = model.finishCheck(mismatched, result: space(keep: 4))
  #expect(acceptedMismatched)
  #expect(model.preview == nil)
}

@Test func backupSpaceUsesExactCLIArgumentsAndDecodesResponses() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("tacit-backup-cli-" + UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: root) }
  let mock = root.appendingPathComponent("mock-bun")
  let script = """
  #!/bin/sh
  [ "$1" = --no-install ] && [ "$2" = "$RA_DATA_DIR/hub/src/cli.ts" ] && [ "$3" = backup ] || exit 81
  [ "$5" = --data-dir ] && [ "$6" = "$RA_DATA_DIR" ] || exit 82
  case "$4" in
    estimate)
      [ "$#" -eq 6 ] || exit 83
      echo '{"estimated_bytes":18400000000}'
      ;;
    space)
      [ "$#" -eq 8 ] && [ "$7" = --keep ] && [ "$8" = 3 ] || exit 84
      echo '{"points":5,"keep":3,"used_bytes":2900000000,"estimated_bytes":950000000,"removable_points":2,"reclaimable_bytes":800,"plan":"\(token)","limit_bytes":null,"monthly_upload_bytes":1000000000,"warning":"upload"}'
      ;;
    prune)
      [ "$#" -eq 10 ] && [ "$7" = --keep ] && [ "$8" = 3 ] && [ "$9" = --plan ] || exit 85
      case "${10}" in
        "\(token)") echo '{"removed_points":1,"removed_bytes":400,"incomplete":true}' ;;
        *) echo "backup_plan_changed" >&2; exit 1 ;;
      esac
      ;;
    *) exit 86 ;;
  esac
  """
  try script.write(to: mock, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: mock.path)
  let config = Config(dataDir: root, repo: root.path, bun: mock.path)
  #expect(try await IncrementalBackup.estimate(config: config).estimatedBytes == 18_400_000_000)
  let result = try await IncrementalBackup.space(config: config, keep: 3)
  #expect(result.points == 5 && result.keep == 3 && result.removablePoints == 2)
  #expect(result.usedBytes == 2_900_000_000 && result.estimatedBytes == 950_000_000 && result.reclaimableBytes == 800)
  #expect(result.limitBytes == nil && result.monthlyUploadBytes == 1_000_000_000 && result.warning == .upload)
  let plan = try #require(result.cleanupPlan)
  let pruned = try await IncrementalBackup.prune(config: config, keep: 3, plan: plan)
  #expect(pruned.removedPoints == 1 && pruned.removedBytes == 400 && pruned.incomplete)
  do {
    _ = try await IncrementalBackup.prune(config: config, keep: 3, plan: String(repeating: "b", count: 64))
    Issue.record("The fixture should reject a changed plan.")
  } catch let error as IncrementalBackup.Failure {
    #expect(error.code == "backup_plan_changed")
  }
}
