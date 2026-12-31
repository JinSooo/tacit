import CryptoKit
import XCTest
@testable import Tacit

final class PhoneHubTests: XCTestCase {
  private var folder: URL!
  private var vault: Vault!
  private var library: Library!

  override func setUpWithError() throws {
    folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    vault = try Vault(file: folder.appending(path: "isolated.sqlite"), key: SymmetricKey(size: .bits256))
    library = try Library(vault: vault)
  }

  override func tearDownWithError() throws {
    library = nil
    vault = nil
    try FileManager.default.removeItem(at: folder)
  }

  private func fixture(_ name: String) throws -> DeviceBody {
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: "json"))
    return try JSONDecoder().decode(DeviceBody.self, from: Data(contentsOf: url))
  }

  private func makeTalk(_ text: String = "明早九点到样本花园。") -> Conversation {
    var talk = Conversation(id: UUID(), session: UUID())
    talk.lines = [SpokenLine(id: UUID(), start: Date().addingTimeInterval(-90), duration: 3,
                             cluster: "a", me: true)]
    talk.lines[0].text = text
    talk.admitted = true
    return talk
  }

  private func localBinding() throws -> PhoneBinding {
    let link = PhoneBinding(device: "android-aaaaaaaa", hub: "fixture", name: "Example", hubKey: "",
                            identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    return link
  }

  private func publish(_ talk: Conversation, to binding: PhoneBinding) async throws -> PhoneUpload {
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    let rows = try await library.uploadBatch(for: binding)
    let item = try XCTUnwrap(rows.first)
    try await library.receive(["accepted": .int(1), "duplicates": .int(0), "rejected": .array([])],
                              batch: rows, binding: binding)
    return item
  }

  private func changes(_ rows: [DeviceBody], from cursor: Int64 = 0, more: Bool = false) throws -> PhoneChanges {
    let numbered = rows.enumerated().map { i, row in
      DeviceJSON.object(row.merging(["seq": .int(cursor + Int64(i) + 1)]) { _, seq in seq })
    }
    return try PhoneChanges(["cursor": .int(cursor + Int64(rows.count)), "more": .bool(more),
                             "changes": .array(numbered)], cursor: cursor)
  }

  private func correction(_ id: String, parent: String, at date: Date, body: String) -> DeviceBody {
    ["kind": .string("correction"), "record": .object([
      "id": .string(id), "source": .string("manual.correction"), "corrects": .string(parent),
      "t_start": .string(LocalTime.iso(date)), "body": .string(body)
    ])]
  }

  private func deletion(_ id: String) -> DeviceBody {
    ["kind": .string("delete"), "id": .string(id), "source": .string("manual.correction"), "source_ref": .null]
  }

  func testLateCorrectionStillTargetsOldPhoneLineAfterAudioOnlyPurgeButNotDeletion() async throws {
    let binding = try localBinding()
    var old = makeTalk("。")
    old.activityDescription = "窗台纸盒的数量"
    let line = old.lines[0]
    try vault.put(PCM([0.125]), line.audioKey)
    _ = try await publish(old, to: binding)
    XCTAssertNil(try vault.load(StorageLedger.self, StorageLedger.key))
    let cleanup = try PhoneCleanup(["purge_before": .string(LocalTime.iso(Date())), "delete_conversations": .array([])])
    try await library.apply(cleanup, binding: binding)
    XCTAssertNil(try vault.load(PCM.self, line.audioKey))
    library = try Library(vault: vault)
    try await library.maintain(at: .now, opening: true)
    let revision = ULID.make()
    let edit = correction(revision, parent: line.recordID, at: line.end, body: "一共三只纸盒。")
    try await library.apply(changes([edit]), binding: binding)
    let edited = try await library.snapshot()
    XCTAssertEqual(edited.search("三只纸盒").first?.line.id, line.id)
    XCTAssertEqual(edited.talks.first?.activityDescription, old.activityDescription)
    library = try Library(vault: vault)
    try await library.apply(changes([deletion(revision)], from: 1), binding: binding)
    let original = try await library.snapshot()
    XCTAssertEqual(original.talks.first?.transcript.first?.text, "。")
    XCTAssertNil(original.talks.first?.transcript.first?.textCorrection)
    let remove: DeviceBody = ["kind": .string("delete"), "id": .string(line.recordID)]
    try await library.apply(changes([remove], from: 2), binding: binding)
    library = try Library(vault: vault)
    try await library.apply(changes([edit], from: 3), binding: binding)
    let removed = try await library.snapshot()
    XCTAssertTrue(removed.talks.isEmpty)
    XCTAssertTrue(try vault.require(StorageLedger.self, StorageLedger.key).removed.contains(line.id))
  }

  func testCorrectionChainSurvivesPagingAndWithdrawsOnlyDeletedVersions() async throws {
    let binding = try localBinding(), talk = makeTalk()
    let line = talk.lines[0], first = ULID.make(), second = ULID.make()
    try vault.put(PCM([0.125]), line.audioKey)
    _ = try await publish(talk, to: binding)
    let one = correction(first, parent: line.recordID, at: line.end, body: "[09:00:00] 对方：十点开门。")
    let two = correction(second, parent: first, at: line.end.addingTimeInterval(2), body: "[09:00:00] 我：午后开门。")
    try await library.apply(changes([one], more: true), binding: binding)
    library = try Library(vault: vault)
    try await library.apply(changes([two], from: 1), binding: binding)
    let received = try await library.snapshot()
    XCTAssertEqual(received.search("午后开门").count, 1)
    XCTAssertEqual(try PhoneLedger.load(vault, binding.hub).deliveries[line.id]?.revision, second)
    let withdrawal = try changes([deletion(second)], from: 2)
    library = try Library(vault: vault)
    try await library.apply(withdrawal, binding: binding)
    try await library.apply(withdrawal, binding: binding) // lost sync.ack
    let after = try await library.snapshot()
    XCTAssertEqual(after.search("十点开门").count, 1)
    XCTAssertTrue(after.search("午后开门").isEmpty)
    XCTAssertEqual(after.talks.first?.lines.first?.syncSpeaker, "对方")
    XCTAssertEqual(try PhoneLedger.load(vault, binding.hub).deliveries[line.id]?.revision, first)
    try await library.apply(changes([deletion(first)], from: 3), binding: binding)
    let restored = try vault.require(Conversation.self, talk.key).lines[0]
    XCTAssertEqual(restored.text, line.originalText)
    XCTAssertNil(restored.speakerCorrection)
    XCTAssertNotNil(try vault.load(PCM.self, line.audioKey))
    XCTAssertEqual(try PhoneLedger.load(vault, binding.hub).deliveries[line.id]?.revision, line.recordID)
    let resend = try await library.uploadBatch(for: binding)
    XCTAssertTrue(resend.isEmpty)
  }

  func testBackupAfterWithdrawalKeepsOriginalAndLiveEditWithoutSyncHistory() async throws {
    let binding = try localBinding(), talk = makeTalk()
    let line = talk.lines[0], first = ULID.make(), second = ULID.make()
    _ = try await publish(talk, to: binding)
    let one = correction(first, parent: line.recordID, at: line.end, body: "[09:00:00] 对方：九点开门。")
    let two = correction(second, parent: first, at: line.end.addingTimeInterval(2), body: "[09:00:00] 我：十点关门。")
    try await library.apply(changes([one, two]), binding: binding)
    let stale = try await library.storageSnapshot(includePrivate: true, includeAudio: false)
    try await library.apply(changes([deletion(second)], from: 2), binding: binding)
    do {
      try await library.storageVerify(stale)
      XCTFail("The previous backup would have published a withdrawn edit")
    } catch StorageError.changed {}
    let current = try await library.storageSnapshot(includePrivate: true, includeAudio: false)
    try await library.storageVerify(current)
    let key = StorageRecoveryKey()
    let opened = try StorageArchive.open(StorageArchive.seal(current, key: key), key: key)
    let target = try Vault(file: folder.appending(path: "restored.sqlite"), key: SymmetricKey(size: .bits256))
    let restored = try Library(vault: target)
    let result = try await restored.storageRestore(opened)
    XCTAssertEqual(result.imported, 1)
    let book = try await restored.snapshot()
    XCTAssertEqual(book.talks.first?.lines.first?.originalText, line.originalText)
    XCTAssertEqual(book.talks.first?.lines.first?.text, "九点开门。")
    XCTAssertTrue(book.search("十点关门").isEmpty)
    XCTAssertFalse(try vault.keys("phone-versions/").isEmpty)
    XCTAssertTrue(try target.keys("phone-versions/").isEmpty)
    XCTAssertTrue(try target.keys("outbox/").isEmpty)
    XCTAssertNil(try target.load(PhoneBinding.self, PhoneBinding.key))
  }

  func testWithdrawalRestoresTheNumberedParticipantOfTheSurvivingEdit() async throws {
    let binding = try localBinding()
    var talk = makeTalk()
    talk.lines[0].me = false
    talk.lines[0].number = 1
    talk.lines[0].speakerGroup = "garden-a"
    let line = talk.lines[0]
    var other = SpokenLine(id: UUID(), start: line.end, duration: 3, cluster: "b", number: 2)
    other.speakerGroup = "garden-b"
    other.text = "样本花园东门。"
    talk.lines.append(other)
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    let first = ULID.make(), second = ULID.make()
    let one = correction(first, parent: line.recordID, at: line.end, body: "[09:00:00] 对方 2：早上开门。")
    let two = correction(second, parent: first, at: other.end, body: "[09:00:00] 我：下午开门。")
    try await library.apply(changes([one, two]), binding: binding)
    try await library.apply(changes([deletion(second)], from: 2), binding: binding)
    let after = try vault.require(Conversation.self, talk.key)
    XCTAssertEqual(after.lines[0].text, "早上开门。")
    XCTAssertEqual(after.effectiveSpeaker(for: after.lines[0]), talk.originalSpeaker(for: other))
  }

  func testOfflineEditSurvivesComputerChangeButRootDeleteAlwaysWins() async throws {
    let binding = try localBinding(), talk = makeTalk()
    let line = talk.lines[0], remote = ULID.make()
    _ = try await publish(talk, to: binding)
    try await library.editTranscript(talk: talk.id, version: .init(line: line), change: .text("本机改到周五。"))
    let update = correction(remote, parent: line.recordID, at: line.end, body: "[09:00:00] 我：电脑改到周三。")
    try await library.apply(changes([update]), binding: binding)
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines[0].text, "本机改到周五。")
    let pending = try await library.uploadBatch(for: binding)
    let edit = try XCTUnwrap(pending.first)
    XCTAssertEqual(edit.wire["corrects"], .string(line.recordID))
    XCTAssertTrue(edit.wire["body"]?.stringValue?.contains("周五") == true)
    let next = correction(ULID.make(), parent: remote, at: line.end.addingTimeInterval(1), body: "[09:00:00] 我：周四。")
    try await library.apply(changes([next], from: 1), binding: binding)
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines[0].text, "本机改到周五。")
    try await library.apply(changes([["kind": .string("delete"), "id": .string(line.recordID),
                                      "source": .string("android.audio"), "source_ref": .string(line.syncReference)]], from: 2),
                            binding: binding)
    try await library.receive(["accepted": .int(1), "duplicates": .int(0), "rejected": .array([])],
                              batch: pending, binding: binding)
    XCTAssertNil(try vault.load(Conversation.self, talk.key))
    XCTAssertNil(try PhoneLedger.load(vault, binding.hub).deliveries[line.id])
    XCTAssertTrue(try vault.keys("phone-versions/").isEmpty)
    let after = try await library.uploadBatch(for: binding)
    XCTAssertTrue(after.isEmpty)
  }

  func testDeletingOnlyCorrectionDoesNotReuploadItWithAnOfflineSpeakerChange() async throws {
    let binding = try localBinding(), talk = makeTalk()
    let line = talk.lines[0], revision = ULID.make()
    _ = try await publish(talk, to: binding)
    let page = try changes([correction(revision, parent: line.recordID, at: line.end, body: "[09:00:00] 对方：撤回的句子。")])
    try await library.apply(page, binding: binding)
    let edited = try vault.require(Conversation.self, talk.key).lines[0]
    XCTAssertEqual(edited.text, "撤回的句子。")
    try await library.editTranscript(talk: talk.id, version: .init(line: edited), change: .speaker(nil))
    try await library.apply(changes([deletion(revision)], from: 1), binding: binding)
    try await library.apply(page, binding: binding) // stale replay cannot restore a deleted version
    let after = try vault.require(Conversation.self, talk.key).lines[0]
    XCTAssertEqual(after.text, line.originalText)
    XCTAssertNil(after.speakerCorrection)
    XCTAssertEqual(try PhoneLedger.load(vault, binding.hub).deliveries[line.id]?.revision, line.recordID)
    let resend = try await library.uploadBatch(for: binding)
    XCTAssertTrue(resend.isEmpty)
  }

  func testWithdrawParentAlsoPurgesDependentAndKeepsIndependentSibling() async throws {
    let binding = try localBinding(), talk = makeTalk()
    let line = talk.lines[0], first = ULID.make(), nested = ULID.make(), sibling = ULID.make(), last = ULID.make()
    _ = try await publish(talk, to: binding)
    let parent = correction(first, parent: line.recordID, at: line.end, body: "[09:00:00] 我：第一稿。")
    let child = correction(nested, parent: first, at: line.end.addingTimeInterval(2), body: "[09:00:00] 我：第二稿。")
    var record = try XCTUnwrap(correction(last, parent: line.recordID, at: line.end.addingTimeInterval(3),
                                          body: "[09:00:00] 对方：第二稿。")["record"]?.objectValue)
    record["context"] = .object(["extra": .object(["conversation_speaker_correction": .object([
      "expected_revision_id": .string(nested), "line_index": .int(0), "original_speaker": .string("我"),
      "original_text": .string("第二稿。")
    ])])])
    let dependent: DeviceBody = ["kind": .string("correction"), "record": .object(record)]
    let separate = correction(sibling, parent: line.recordID, at: line.end.addingTimeInterval(1), body: "[09:00:00] 我：另外一稿。")
    try await library.apply(changes([parent, child, dependent, separate]), binding: binding)
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines[0].text, "第二稿。")
    let key = PhoneVersions.key(PhoneLedger.key(binding.hub), line.id)
    XCTAssertEqual(try vault.require(PhoneVersions.self, key).edits.count, 4)
    // Only the parent's withdrawal is on this page. Dependent text must
    // already be gone before the next page, including after a restart.
    try await library.apply(changes([deletion(first)], from: 4, more: true), binding: binding)
    library = try Library(vault: vault)
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines[0].text, "另外一稿。")
    XCTAssertEqual(Set(try vault.require(PhoneVersions.self, key).edits.keys), [sibling])
    try await library.apply(changes([deletion(nested), deletion(last)], from: 5), binding: binding)
    let receipt = try XCTUnwrap(PhoneLedger.load(vault, binding.hub).deliveries[line.id])
    XCTAssertEqual(receipt.revision, sibling)
    try await library.erase(.conversation(talk.id))
    XCTAssertNil(try vault.load(PhoneVersions.self, key))
    XCTAssertEqual(try PhoneLedger.load(vault, binding.hub).deleted, [line.recordID])
  }

  func testOfflineTextAndNewSpeakerMergeThenWithdrawOnlyTheUploadedCorrection() async throws {
    let binding = try localBinding(), talk = makeTalk()
    let line = talk.lines[0], remote = ULID.make()
    _ = try await publish(talk, to: binding)
    try await library.editTranscript(talk: talk.id, version: .init(line: line), change: .text("改到周五。"))
    let update = correction(remote, parent: line.recordID, at: line.end, body: "[09:00:00] 对方：改到周三。")
    try await library.apply(changes([update]), binding: binding)
    let edits = try await library.uploadBatch(for: binding)
    let local = try XCTUnwrap(edits.first)
    XCTAssertTrue(local.wire["body"]?.stringValue?.hasSuffix("对方：改到周五。") == true)
    try await library.receive(["accepted": .int(1), "duplicates": .int(0), "rejected": .array([])], batch: edits, binding: binding)
    // Hub deleted our own edit before its echo was read.
    try await library.apply(changes([deletion(local.delivery.revision)], from: 1), binding: binding)
    let restored = try vault.require(Conversation.self, talk.key).lines[0]
    XCTAssertEqual(restored.text, "改到周三。")
    XCTAssertEqual(restored.syncSpeaker, "对方")
    XCTAssertEqual(try PhoneLedger.load(vault, binding.hub).deliveries[line.id]?.revision, remote)
    let pending = try await library.uploadBatch(for: binding)
    XCTAssertTrue(pending.isEmpty)
  }

  func testDeleteOfInFlightRevisionOnFollowingPageOverridesLocalRetry() async throws {
    let binding = try localBinding(), talk = makeTalk()
    let line = talk.lines[0], other = ULID.make()
    _ = try await publish(talk, to: binding)
    try await library.editTranscript(talk: talk.id, version: .init(line: line), change: .text("待确认的校对。"))
    let upload = try await library.uploadBatch(for: binding)
    let inFlight = try XCTUnwrap(upload.first?.delivery.revision)
    let update = correction(other, parent: line.recordID, at: line.end, body: "[09:00:00] 我：另一份校对。")
    try await library.apply(changes([update], more: true), binding: binding)
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines[0].text, "待确认的校对。")
    library = try Library(vault: vault)
    try await library.apply(changes([deletion(inFlight)], from: 1), binding: binding)
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines[0].text, "另一份校对。")
    let remaining = try await library.uploadBatch(for: binding)
    XCTAssertTrue(remaining.isEmpty)
  }

  func testOlderReceiptWithdrawsTextEvenIfOnlySpeakerWasEditedOffline() async throws {
    try await checkLegacyWithdrawal(confirmed: true)
  }

  func testOlderLostReceiptWithdrawsTextEvenIfOnlySpeakerWasEditedOffline() async throws {
    try await checkLegacyWithdrawal(confirmed: false)
  }

  private func checkLegacyWithdrawal(confirmed: Bool) async throws {
    let binding = try localBinding(), revision = ULID.make()
    var talk = makeTalk()
    talk.lines[0].textCorrection = "旧版同步的修正。"
    let line = talk.lines[0]
    var ledger = PhoneLedger()
    ledger.deliveries[line.id] = PhoneDelivery(root: line.recordID, revision: revision,
      fingerprint: line.syncFingerprint, date: line.end, confirmed: confirmed)
    try vault.put(ledger, PhoneLedger.key(binding.hub))
    talk.lines[0].speakerCorrection = .other
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    try await library.apply(changes([deletion(revision)]), binding: binding)
    let restored = try vault.require(Conversation.self, talk.key).lines[0]
    XCTAssertEqual(restored.text, line.originalText)
    XCTAssertEqual(restored.speakerCorrection, .other)
    let batch = try await library.uploadBatch(for: binding)
    XCTAssertTrue(batch.first?.wire["body"]?.stringValue?.hasSuffix("对方：明早九点到样本花园。") == true)
  }

  func testRetryOfLegacyRejectedCorrectionProtectsRootOnlyOnce() async throws {
    let binding = try localBinding(), revision = ULID.make()
    var talk = makeTalk()
    talk.lines[0].textCorrection = "先前未确认的修改。"
    talk.excludedFromSummary = true
    let line = talk.lines[0]
    var ledger = PhoneLedger()
    ledger.deliveries[line.id] = PhoneDelivery(root: line.recordID, revision: revision, fingerprint: line.syncFingerprint,
                                               date: line.end, excluded: true, rejected: true)
    try vault.put(ledger, PhoneLedger.key(binding.hub))
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    try await library.retryDelivery(for: binding)
    let root = try await library.uploadBatch(for: binding)
    XCTAssertEqual(root.first?.wire["id"], .string(line.recordID))
    let reply: DeviceBody = ["accepted": .int(0), "duplicates": .int(1), "rejected": .array([]), "summary_exclusions": .bool(true)]
    let verifying = try await library.receive(reply, batch: root, binding: binding)
    try await library.apply(changes([["kind": .string("summary_exclusion"), "id": .string(line.recordID)]]), binding: binding)
    try await library.finishExclusions(verifying, binding: binding)
    let retry = try await library.uploadBatch(for: binding)
    XCTAssertEqual(retry.first?.wire["id"], .string(revision))
    XCTAssertEqual(retry.first?.wire["distill_excluded"], .bool(true))
    try await library.receive(reply, batch: retry, binding: binding)
    let done = try await library.uploadBatch(for: binding)
    XCTAssertTrue(done.isEmpty)
  }

  func testRevisedRootAfterExplicitRefusalStaysImmutableOnRetryAndExclusion() async throws {
    let binding = try localBinding()
    var talk = makeTalk()
    talk.lines[0].textCorrection = "拒收的版本。"
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    let first = try await library.uploadBatch(for: binding)
    let denied: DeviceBody = ["accepted": .int(0), "duplicates": .int(0), "rejected": .array([
      .object(["index": .int(0), "errors": .array([.string("fixture")])])
    ])]
    try await library.receive(denied, batch: first, binding: binding)
    try await library.editTranscript(talk: talk.id, version: .init(line: talk.lines[0]), change: .text("重新提交。"))
    let revised = try await library.uploadBatch(for: binding)
    XCTAssertTrue(revised.first?.wire["body"]?.stringValue?.hasSuffix("重新提交。") == true)
    library = try Library(vault: vault)
    let retry = try await library.uploadBatch(for: binding)
    XCTAssertEqual(retry.first?.wire, revised.first?.wire)
    try await library.receive(["accepted": .int(1), "duplicates": .int(0), "rejected": .array([])],
                              batch: retry, binding: binding)
    try await library.excludeFromSummary(talk.id)
    let replay = try await library.uploadBatch(for: binding)
    XCTAssertEqual(replay.first?.wire["body"], revised.first?.wire["body"])
  }

  func testOfflineCaptureKeepsOriginalWallClockAcrossRetriesCorrectionsAndWithdrawal() async throws {
    let binding = try localBinding()
    let instant = Date(timeIntervalSince1970: 1_800_000_000.5)
    let offset = TimeZone.current.secondsFromGMT(for: instant) == 28800 ? -28800 : 28800
    let zone = try XCTUnwrap(TimeZone(secondsFromGMT: offset))
    let audio = PCM(Array(repeating: Float(0.25), count: 16_001))
    let micros = SegmentCapture.microseconds(instant)
    var talk = Conversation(id: UUID(), session: UUID(), admitted: true)
    var line = SpokenLine(id: UUID(), start: instant, duration: audio.seconds, cluster: "voice")
    line.text = "灯塔亮了。"
    talk.lines = [line]
    let capture = SegmentCapture(scene: talk.id, epoch: micros, start: micros, frames: audio.count,
                                 zoneOffset: offset, audioDigest: SegmentCapture.digest(audio))
    try vault.put(capture, SegmentCapture.key(line.id))
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    let first = try await library.uploadBatch(for: binding)
    let root = try XCTUnwrap(first.first)
    let clock = "[" + String(capture.startISO.dropFirst(11).prefix(8)) + "]"
    XCTAssertEqual(root.wire["t_start"], .string(capture.startISO))
    XCTAssertEqual(root.wire["t_end"], .string(capture.endISO))
    XCTAssertEqual(root.delivery.original?.zone, zone.identifier)
    XCTAssertTrue(root.wire["body"]?.stringValue?.hasPrefix(clock) == true)
    library = try Library(vault: vault)
    let retry = try await library.uploadBatch(for: binding)
    XCTAssertEqual(retry.first?.wire, root.wire)
    let ok: DeviceBody = ["accepted": .int(1), "duplicates": .int(0), "rejected": .array([])]
    try await library.receive(ok, batch: retry, binding: binding)
    try await library.editTranscript(talk: talk.id, version: .init(line: line), change: .text("灯塔还没亮。"))
    let revised = try await library.uploadBatch(for: binding)
    XCTAssertTrue(revised.first?.wire["body"]?.stringValue?.hasPrefix(clock) == true)
    try await library.receive(ok, batch: revised, binding: binding)
    try await library.excludeFromSummary(talk.id)
    let replay = try await library.uploadBatch(for: binding, limit: 1)
    var expected = root.wire
    expected["distill_excluded"] = .bool(true)
    XCTAssertEqual(replay.first?.wire, expected)
  }

  func testOptOutWhileCorrectionIsInFlightAndRetryRefusedRoot() async throws {
    let binding = try localBinding(), talk = makeTalk()
    let line = talk.lines[0]
    let audio = PCM(Array(repeating: Float(0.25), count: 16_001))
    let capture = SegmentCapture.capture(scene: talk.id, epoch: nil, start: SegmentCapture.microseconds(line.start), audio: audio)
    try vault.put(capture, SegmentCapture.key(line.id))
    let source = try await publish(talk, to: binding)
    try await library.editTranscript(talk: talk.id, version: .init(line: line), change: .text("改到下周。"))
    let pending = try await library.uploadBatch(for: binding)
    let edit = try XCTUnwrap(pending.first)
    try await library.excludeFromSummary(talk.id)
    let root = try await library.uploadBatch(for: binding)
    XCTAssertEqual(root.first?.wire["body"], source.wire["body"])
    XCTAssertEqual(root.first?.wire["t_start"], .string(capture.startISO))
    XCTAssertEqual(root.first?.wire["t_end"], .string(capture.endISO))
    let denied: DeviceBody = ["accepted": .int(0), "duplicates": .int(0), "summary_exclusions": .bool(true),
                              "rejected": .array([.object(["index": .int(0), "errors": .array([.string("fixture")])])])]
    try await library.receive(denied, batch: root, binding: binding)
    let blocked = try await library.uploadBatch(for: binding)
    XCTAssertTrue(blocked.isEmpty)
    XCTAssertEqual(try PhoneLedger.load(vault, binding.hub).failureCount, 1)
    try await library.retryDelivery(for: binding)
    let retry = try await library.uploadBatch(for: binding)
    XCTAssertEqual(retry.first?.wire, root.first?.wire)
    let replay: DeviceBody = ["accepted": .int(0), "duplicates": .int(1), "summary_exclusions": .bool(true), "rejected": .array([])]
    let verifying = try await library.receive(replay, batch: retry, binding: binding)
    try await library.apply(changes([["kind": .string("summary_exclusion"), "id": .string(line.recordID)]]), binding: binding)
    try await library.finishExclusions(verifying, binding: binding)
    let correction = try await library.uploadBatch(for: binding)
    XCTAssertEqual(correction.first?.wire["id"], edit.wire["id"])
    XCTAssertEqual(correction.first?.wire["distill_excluded"], .bool(true))
    try await library.receive(replay, batch: correction, binding: binding)
    let done = try await library.uploadBatch(for: binding)
    XCTAssertTrue(done.isEmpty)
  }

  func testDuplicateAloneDoesNotProveTheHubAppliedTheExclusion() async throws {
    let binding = try localBinding(), talk = makeTalk()
    _ = try await publish(talk, to: binding)
    try await library.excludeFromSummary(talk.id)
    let batch = try await library.uploadBatch(for: binding)
    let reply: DeviceBody = ["accepted": .int(0), "duplicates": .int(1), "rejected": .array([]), "summary_exclusions": .bool(true)]
    let verifying = try await library.receive(reply, batch: batch, binding: binding)
    let ledger = try PhoneLedger.load(vault, binding.hub)
    XCTAssertEqual(ledger.pendingCount, 1)
    XCTAssertFalse(try XCTUnwrap(ledger.deliveries[talk.lines[0].id]).excluded)
    try await library.finishExclusions(verifying, binding: binding)
    XCTAssertEqual(try PhoneLedger.load(vault, binding.hub).failureCount, 1)
    let blocked = try await library.uploadBatch(for: binding)
    XCTAssertTrue(blocked.isEmpty)
    try await library.retryDelivery(for: binding)
    let retry = try await library.uploadBatch(for: binding)
    XCTAssertEqual(retry.first?.wire, batch.first?.wire)
  }

  func testLegacyHubKeepsGuardedRootPendingButAcknowledgesOrdinaryRows() async throws {
    let binding = try localBinding(), guarded = makeTalk(), ordinary = makeTalk("普通转写。")
    _ = try await publish(guarded, to: binding)
    try await library.excludeFromSummary(guarded.id)
    try vault.put(ordinary, ordinary.key)
    library = try Library(vault: vault)
    let batch = try await library.uploadBatch(for: binding)
    XCTAssertEqual(batch.count, 2)
    let index = try XCTUnwrap(batch.firstIndex { $0.delivery.excluded })
    let old: DeviceBody = ["accepted": .int(1), "duplicates": .int(0), "rejected": .array([
      .object(["index": .int(Int64(index)), "errors": .array([.string("fixture")])])
    ])]
    do {
      try await library.receive(old, batch: batch, binding: binding)
      XCTFail("Unsupported opt-out was marked delivered")
    } catch PhoneLinkError.unsupported {}
    let outstanding = try await library.uploadBatch(for: binding)
    XCTAssertEqual(outstanding.map(\.id), [guarded.lines[0].id])
    XCTAssertEqual(outstanding.first?.wire["distill_excluded"], .bool(true))
  }

  func testExcludeAfterAcknowledgedCorrectionReplaysExactRootAcrossRetries() async throws {
    let binding = try localBinding()
    var talk = makeTalk()
    talk.lines[0].textCorrection = "首次上传前已改字。"
    let line = talk.lines[0]
    let root = try await publish(talk, to: binding)
    try await library.editTranscript(talk: talk.id, version: .init(line: line), change: .text("第二次校对。"))
    let edits = try await library.uploadBatch(for: binding)
    let correction = try XCTUnwrap(edits.first)
    XCTAssertEqual(correction.wire["corrects"], root.wire["id"])
    try await library.receive(["accepted": .int(1), "duplicates": .int(0), "rejected": .array([])],
                              batch: edits, binding: binding)
    try await library.excludeFromSummary(talk.id)
    let protected = try await library.uploadBatch(for: binding, limit: 1)
    var expected = root.wire
    expected["distill_excluded"] = .bool(true)
    XCTAssertEqual(protected.first?.wire, expected)
    library = try Library(vault: vault)
    let retry = try await library.uploadBatch(for: binding, limit: 1)
    XCTAssertEqual(retry.first?.wire, expected)
    let duplicate: DeviceBody = ["accepted": .int(0), "duplicates": .int(1), "rejected": .array([])]
    do {
      try await library.receive(duplicate, batch: retry, binding: binding)
      XCTFail("A legacy receipt cannot acknowledge the exclusion")
    } catch PhoneLinkError.unsupported {}
    let guarded = try await library.uploadBatch(for: binding)
    XCTAssertEqual(guarded.first?.wire, expected)
    let verifying = try await library.receive(duplicate.merging(["summary_exclusions": .bool(true)]) { _, value in value },
                                              batch: guarded, binding: binding)
    try await library.apply(changes([["kind": .string("summary_exclusion"), "id": .string(line.recordID)]]), binding: binding)
    try await library.finishExclusions(verifying, binding: binding)
    let receipt = try XCTUnwrap(PhoneLedger.load(vault, binding.hub).deliveries[line.id])
    XCTAssertEqual(receipt.revision, correction.delivery.revision)
    XCTAssertTrue(receipt.confirmed && receipt.excluded)
    let synced = try await library.uploadBatch(for: binding)
    XCTAssertTrue(synced.isEmpty)
  }

  func testPhoneWireAndSeed() async throws {
    let versions = try fixture("phone-sync-version")
    for op in ["ingest", "pair", "sync"] {
      XCTAssertEqual(DeviceClient.wireOperation(op, phone: true), versions[op]?.stringValue)
    }
    let audio = try fixture("device-local-audio")
    let sample = audio["wire"]?["pairSeed"]?["initial_voiceprint"]
    let seed = try XCTUnwrap(PhoneVoiceSeed.validated(sample))
    XCTAssertEqual(seed.vector.count, 512)
    XCTAssertNil(PhoneVoiceSeed.validated(.object(["vector": .array([.int(1)]), "threshold": .double(0.5)])))
    try vault.put(seed, PhoneHandshake.voiceKey)
    try await library.consumeSeed()
    let owner = await library.owner
    XCTAssertEqual(owner, seed.vector)
    try await library.forgetVoice()
    try await library.consumeSeed()
    let after = await library.owner
    XCTAssertNil(after)
    XCTAssertNil(try vault.load(PhoneVoiceSeed.self, PhoneHandshake.voiceKey))
  }

  func testLongSummaryWaitsForCapacityAndKeepsEveryRevision() async throws {
    let link = try localBinding()
    let sample = try fixture("DeviceLocalConversationFixture")
    let long = try XCTUnwrap(sample["longConversation"]?.objectValue)
    let count = Int(try XCTUnwrap(long["roots"]?.intValue))
    let interval = Double(try XCTUnwrap(long["intervalMs"]?.intValue)) / 1000
    let wire = try XCTUnwrap(sample["wire"]?.objectValue)
    let old = try XCTUnwrap(wire["legacyPull"]?.objectValue?["reply"]?.objectValue)
    let current = try XCTUnwrap(wire["newPull"]?.objectValue?["reply"]?.objectValue)
    let config = IntelligenceConfiguration(service: .init(address: "https://example.invalid/v1", model: "fixture", key: ""), enabled: true)
    try vault.put(config, IntelligenceConfiguration.key)
    var ledger = PhoneLedger()
    let start = Date().addingTimeInterval(-Double(count + 40) * interval)
    var talk = makeTalk()
    talk.lines = (0..<count).map { i in
      var line = SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(i) * interval),
                            duration: 3, cluster: "a", me: true)
      line.text = "收好样品。"
      return line
    }
    let short = makeTalk()
    for item in [talk, short] {
      try vault.put(item, item.key)
      let summary = IntelligenceSummary(version: item.intelligenceVersion, title: "花园", summary: "整理样品。", points: [])
      try vault.put(summary, "intelligence/summary/\(item.id)")
      for line in item.transcript {
        ledger.deliveries[line.id] = .init(root: line.recordID, revision: line.recordID, fingerprint: Data(),
                                           date: line.start, confirmed: true)
      }
    }
    try vault.put(ledger, PhoneLedger.key(link.hub))
    let store = try Library(vault: vault)
    let legacy = try await store.phoneSummaries(for: link, capabilities: old)
    XCTAssertEqual(legacy.items.map(\.talk), [short.id])
    let bounded = try await store.phoneSummaries(for: link, capabilities: ["summary_max_records": .int(Int64(count))])
    XCTAssertEqual(bounded.items.count, 1)
    let upgraded = try await store.phoneSummaries(for: link, capabilities: current)
    XCTAssertEqual(upgraded.items.count, 2)
    let sent = try XCTUnwrap(upgraded.items.first { $0.talk == talk.id }?.wire)
    XCTAssertEqual(sent["record_ids"]?.arrayValue?.compactMap(\.stringValue), talk.lines.map(\.recordID))
    XCTAssertEqual(sent["record_revisions"]?.objectValue?.count, count)
    let small = Int(try XCTUnwrap(long["smallEnvelopeBytes"]?.intValue))
    let narrow = try await store.phoneSummaries(for: link, capabilities: current, maxEnvelopeBytes: small)
    XCTAssertEqual(narrow.items.map(\.talk), [short.id])
    XCTAssertLessThanOrEqual(try JSONEncoder().encode(narrow.request).count, (small - 1024) / 4 * 3)
    let direct = try await store.phoneSummaries(for: link, capabilities: current)
    XCTAssertEqual(direct.items.map(\.talk), upgraded.items.map(\.talk))
  }

  func testLegacySummaryWindowUsesLastStartAndResumesAfterUpgrade() async throws {
    let link = try localBinding()
    let config = IntelligenceConfiguration(service: .init(address: "https://example.invalid/v1", model: "fixture", key: ""), enabled: true)
    try vault.put(config, IntelligenceConfiguration.key)
    var ledger = PhoneLedger()
    let start = Date().addingTimeInterval(-6 * 3600)
    var talks = [Conversation]()
    for count in [25, 26] {
      var item = makeTalk()
      item.lines = (0..<count).map { i in
        var line = SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(i) * 600),
                              duration: 3, cluster: "a", me: true)
        line.text = "收好样品。"
        return line
      }
      try vault.put(item, item.key)
      let summary = IntelligenceSummary(version: item.intelligenceVersion, title: "花园", summary: "整理样品。", points: [])
      try vault.put(summary, "intelligence/summary/\(item.id)")
      for line in item.transcript {
        ledger.deliveries[line.id] = .init(root: line.recordID, revision: line.recordID, fingerprint: Data(),
                                           date: line.start, confirmed: true)
      }
      talks.append(item)
    }
    try vault.put(ledger, PhoneLedger.key(link.hub))
    let store = try Library(vault: vault)
    let legacy = try await store.phoneSummaries(for: link, capabilities: [:])
    XCTAssertEqual(legacy.items.map(\.talk), [talks[0].id])
    let upgraded = try await store.phoneSummaries(for: link, capabilities: ["summary_max_records": .int(25_000)])
    XCTAssertEqual(Set(upgraded.items.map(\.talk)), Set(talks.map(\.id)))
  }

  func testNoLeakingPreviewsAndStableReceipts() async throws {
    let link = try localBinding()
    var preview = makeTalk("只用于试听")
    preview.admitted = false
    preview.lines[0].matched = true
    var hidden = makeTalk("仅本机")
    hidden.isPrivate = true
    let talk = makeTalk()
    for stored in [preview, hidden, talk] { try vault.put(stored, stored.key) }
    library = try Library(vault: vault)
    let batch = try await library.uploadBatch(for: link)
    XCTAssertEqual(batch.map(\.id), [talk.lines[0].id])
    let item = try XCTUnwrap(batch.first)
    XCTAssertEqual(item.delivery.root.count, 26)
    XCTAssertEqual(item.wire["source"], .string("android.audio"))
    XCTAssertTrue(item.wire["body"]?.stringValue?.contains("我：明早") == true)
    XCTAssertFalse(item.wire.keys.contains("audio"))
    let restarted = try Library(vault: vault)
    let resend = try await restarted.uploadBatch(for: link)
    XCTAssertEqual(batch[0].delivery, resend[0].delivery)
    let malformed: DeviceBody = ["accepted": .int(1), "duplicates": .int(1), "rejected": .array([])]
    do { try await restarted.receive(malformed, batch: resend, binding: link); XCTFail("Invalid receipt accepted") } catch {}
    try await restarted.erase(.conversation(talk.id))
    let ok: DeviceBody = ["accepted": .int(0), "duplicates": .int(1), "rejected": .array([])]
    try await restarted.receive(ok, batch: resend, binding: link)
    let pending = try PhoneLedger.load(vault, link.hub)
    XCTAssertEqual(pending.deleted, [item.delivery.root])
    XCTAssertTrue(pending.deliveries.isEmpty)
    XCTAssertTrue(try PhoneLedger.load(vault, "another-hub").deleted.isEmpty)
  }

  func testCleanupAdvancesQueuedReminderOnlyAfterCommit() async throws {
    let binding = try localBinding()
    let now = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970))
    let oldest = now.addingTimeInterval(-6.5 * 86_400)
    let cutoff = oldest.addingTimeInterval(60)
    let journal = RecordingJournal(vault: vault)
    for start in [oldest, cutoff] {
      try journal.append(Take(session: UUID(), run: UUID(), start: start, audio: PCM([0.125])))
    }
    try await library.maintain(at: now)
    let cleanup = try PhoneCleanup(["delete_conversations": .array([]),
                                    "purge_before": .string(ISO8601DateFormatter().string(from: cutoff))])
    try vault.put("broken", "take/invalid")
    do {
      try await library.apply(cleanup, binding: binding)
      XCTFail("An incomplete cleanup must roll back")
    } catch is DecodingError {}
    let rolledBack = try await library.snapshot()
    XCTAssertEqual(rolledBack.recordingExpiry(at: now)?.captured, oldest)
    XCTAssertEqual(try vault.keys("take/").count, 3)
    try vault.remove("take/invalid")
    try await library.apply(cleanup, binding: binding)
    let after = try await library.snapshot()
    XCTAssertEqual(try vault.keys("take/").count, 1)
    XCTAssertEqual(after.recordingExpiry(at: now)?.captured, cutoff)
  }

  func testChangesAndExplicitCleanup() async throws {
    let binding = try localBinding()
    let talk = makeTalk()
    let line = talk.lines[0]
    try vault.put(talk, talk.key)
    try vault.put(PCM([0, 0, 0]), line.audioKey)
    library = try Library(vault: vault)
    let page: DeviceBody = ["cursor": .int(4), "more": .bool(false), "changes": .array([
      .object(["seq": .int(3), "kind": .string("summary_exclusion"), "id": .string(line.recordID)]),
      .object(["seq": .int(4), "kind": .string("correction"), "record": .object([
        "corrects": .string(line.recordID), "id": .string(ULID.make()), "body": .string("[09:00:00] 我：改到十点。")
      ])])
    ])]
    XCTAssertThrowsError(try PhoneChanges(page, cursor: 3))
    try await library.apply(PhoneChanges(page, cursor: 0), binding: binding)
    let cleanup = try PhoneCleanup(["delete_conversations": .array([.string(line.syncReference)]), "retention_days": .int(1)])
    try await library.apply(cleanup, binding: binding)
    let snapshot = try await library.snapshot()
    XCTAssertEqual(snapshot.days, 7)
    XCTAssertTrue(snapshot.talks.first?.excludedFromSummary == true)
    XCTAssertEqual(snapshot.search("十点").count, 1)
    XCTAssertFalse(snapshot.talks[0].lines[0].hasAudio)
    XCTAssertNil(try vault.load(PCM.self, line.audioKey))
    let delete = try PhoneChanges(["cursor": .int(5), "more": .bool(false), "changes": .array([
      .object(["seq": .int(5), "kind": .string("delete"), "id": .string(line.recordID)])
    ])], cursor: 4)
    try await library.apply(delete, binding: binding)
    let remaining = try await library.snapshot()
    XCTAssertTrue(remaining.talks.isEmpty)
    XCTAssertNil(try vault.load(Conversation.self, talk.key))
  }

  func testLostReplyThenEditGetsANewCorrectionAfterDuplicate() async throws {
    let link = try localBinding()
    var talk = makeTalk()
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    let first = try await library.uploadBatch(for: link)
    let original = try XCTUnwrap(first.first)
    talk.lines[0].textCorrection = "十点到花园。"
    try vault.put(talk, talk.key)
    let restarted = try Library(vault: vault)
    let retry = try await restarted.uploadBatch(for: link)
    XCTAssertEqual(retry.first?.delivery.root, original.delivery.root)
    try await restarted.receive(["accepted": .int(0), "duplicates": .int(1), "rejected": .array([])],
                                batch: retry, binding: link)
    let correction = try await restarted.uploadBatch(for: link)
    let item = try XCTUnwrap(correction.first)
    XCTAssertNotEqual(item.delivery.revision, original.delivery.root)
    XCTAssertEqual(item.wire["source"], .string("manual.correction"))
    XCTAssertEqual(item.wire["corrects"], .string(original.delivery.root))
    XCTAssertTrue(item.wire["body"]?.stringValue?.contains("十点") == true)
    try await restarted.receive(["accepted": .int(1), "duplicates": .int(0), "rejected": .array([])],
                                batch: correction, binding: link)
    let complete = try await restarted.uploadBatch(for: link)
    XCTAssertTrue(complete.isEmpty)
  }

  @MainActor func testRecentOperationFixtureAndReceipts() async throws {
    let link = try localBinding()
    let valid = try XCTUnwrap(fixture("RecentEventsFixture")["valid"]?.arrayValue)
    let codes: [PhoneEvent.Code] = [.recording, .interrupted, .stopped, .permissionDenied, .captureFailed, .waiting,
                                    .online, .offline, .retry, .transferRejected]
    for code in codes {
      let entry = PhoneEvent(time: Date(), code: code, id: UUID())
      let data = try XCTUnwrap(entry.wire)
      XCTAssertTrue(valid.contains { item in
        ["operation", "seq", "phase", "attrs", "outcome"].allSatisfy { data[$0] == item[$0] }
      })
    }
    XCTAssertTrue(Connection.waitingForConnection(PhoneLinkError.noRoute))
    XCTAssertFalse(Connection.waitingForConnection(PhoneLinkError.invalidReply))
    _ = try await library.events(adding: .recording)
    _ = try await library.events(adding: .storageFailed)
    let batch = try await library.pendingEvents(link)
    XCTAssertEqual(batch.map(\.code), [.recording])
    let retry = try await Library(vault: vault).pendingEvents(link)
    XCTAssertEqual(retry, batch)
    _ = try await library.events(adding: .stopped)
    try await library.acknowledgeEvents(batch, binding: link)
    let next = try await library.pendingEvents(link)
    XCTAssertEqual(next.map(\.code), [.stopped])
    try vault.remove(PhoneBinding.key)
    do {
      try await library.acknowledgeEvents(next, binding: link)
      XCTFail("Receipt outlived its pairing")
    } catch LocalError.changed {}
  }

  func testEventsExpireAndCopiedServicesAreBoundToTheViewer() async throws {
    let now = Date()
    let prior = try await library.events(adding: .recording, at: now.addingTimeInterval(-8 * 86_400))
    XCTAssertEqual(prior.count, 1)
    let current = try await library.events(adding: .interrupted, at: now)
    XCTAssertEqual(current.map(\.code), [.interrupted])
    var link = try localBinding()
    let response: DeviceBody = ["summary": .object([
      "key": .string(UUID().uuidString), "model": .string("fixture"), "base_url": .string("https://example.invalid/v1")
    ])]
    let offer = try XCTUnwrap(ComputerOffer(response, binding: link))
    XCTAssertEqual(offer.summary?.model, "fixture")
    link.role = "collect"
    try vault.put(link, PhoneBinding.key)
    XCTAssertNil(ComputerOffer(response, binding: link))
    do {
      let config = IntelligenceConfiguration(service: try XCTUnwrap(offer.summary), enabled: true)
      try await library.intelligenceConfigure(config, expected: nil, tested: true, copiedFrom: offer.binding)
      XCTFail("Revoked access")
    } catch PhoneLinkError.noAccess {}
    XCTAssertNil(try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key))
  }

  func testLocalDescriptionStaysSeparateAndIsRemovedWithPartOfATalk() async throws {
    var old = makeTalk("一号样本")
    var second = SpokenLine(id: UUID(), start: old.end.addingTimeInterval(1), duration: 1, cluster: "b")
    second.text = "二号样本"
    old.lines.append(second)
    try vault.put(old, old.key)
    library = try Library(vault: vault)
    try await library.updateActivity(old, description: "两件样本", pinned: true)
    let reopened = try Library(vault: vault)
    let book = try await reopened.snapshot()
    XCTAssertEqual(book.talks.first?.activityDescription, "两件样本")
    XCTAssertEqual(book.talks.first?.pinned, true)
    XCTAssertEqual(book.talks.first?.lines[0].text, "一号样本")
    let export = try await reopened.storageSnapshot(includePrivate: false, includeAudio: false)
    XCTAssertEqual(export.records.first?.activityDescription, "两件样本")
    do {
      try await reopened.updateActivity(old, description: "过期", pinned: false)
      XCTFail("Stale overwrite")
    } catch LocalError.changed {}
    try await reopened.erase(.since(second.start))
    let current = try await reopened.snapshot()
    XCTAssertNil(current.talks.first?.activityDescription)
    XCTAssertEqual(current.talks.first?.lines.count, 1)
  }

  func testOrganizeTracksCurrentRequestOnly() throws {
    let queued = try OrganizeState(["request": .object(["id": .string("a"), "status": .string("queued")])])
    XCTAssertTrue(queued.waiting)
    let done = try OrganizeState(["request": .object(["id": .string("a"), "status": .string("done"), "unfinished_drafts": .int(2)])])
    XCTAssertFalse(done.waiting)
    XCTAssertTrue(done.title.contains("2"))
    XCTAssertThrowsError(try OrganizeState([:]))
  }

  #if targetEnvironment(simulator)
  @MainActor func testLiveFixture() async throws {
    guard let raw = ProcessInfo.processInfo.environment["TACIT_ISOLATED_HUB_PORT"], let port = UInt16(raw) else {
      throw XCTSkip("Run with ios/verify-hub.ts and the isolated hub")
    }
    func request(_ path: String) async throws -> DeviceBody {
      let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/\(path)"))
      var request = URLRequest(url: url)
      request.httpMethod = "POST"
      let (data, response) = try await URLSession(configuration: .ephemeral).data(for: request)
      XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
      return try JSONDecoder().decode(DeviceBody.self, from: data)
    }
    func connect() async throws -> PhoneChannel {
      let invitation = try await request("invite")
      let parsed = try DevicePairingInvitation.parse(XCTUnwrap(invitation["uri"]?.stringValue))
      let origin = try XCTUnwrap(PhoneRoute.manual(XCTUnwrap(invitation["origin"]?.stringValue)))
      let transport = try await PhoneRoute.transport(hub: parsed.hubID, manual: origin, origins: [], relay: nil)
      let pending = try PhoneHandshake.prepare(parsed, vault: vault)
      let retry = try PhoneHandshake.prepare(parsed, vault: vault)
      XCTAssertEqual(pending.nonce, retry.nonce)
      let binding = try await pending.accept(parsed, vault: vault, transport: transport, manual: origin)
      XCTAssertEqual(binding.role, "view")
      return try PhoneChannel(binding: binding, transport: transport, vault: vault)
    }
    var talk = makeTalk()
    talk.lines[0].me = false
    talk.lines[0].number = 1
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    let speaker = talk.effectiveSpeaker(for: talk.lines[0])
    try await library.editTranscript(talk: talk.id, version: .init(line: talk.lines[0]),
                                     change: .name(speaker, before: nil, input: "样本松"))
    talk = try vault.require(Conversation.self, talk.key)
    let archive = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "WeChatFictionalForward", withExtension: "zip"))
    let batch = try XCTUnwrap(WeChatPickedArchive.read(archive))
    guard case .review(let draft) = try await library.prepareWeChatImport(batch) else { return XCTFail("No preview") }
    let imported = try await library.importWeChat(draft, owner: .nobody, name: "样本花园")
    XCTAssertEqual(imported.saved, 2)
    let config = IntelligenceConfiguration(service: .init(address: "https://example.invalid/v1", model: "fixture", key: ""), enabled: true)
    try vault.put(config, IntelligenceConfiguration.key)
    let source = IntelligenceOriginal(talk: talk.id, line: talk.lines[0].id, version: talk.intelligenceVersion)
    let summary = IntelligenceSummary(version: talk.intelligenceVersion, title: "花园", summary: "明早到花园。",
                                      points: [.init(text: "明早九点", sources: [source])])
    try vault.put(summary, "intelligence/summary/\(talk.id)")
    let channel = try await connect()
    let grant = try await channel.access(origin: channel.binding.manual)
    XCTAssertEqual(grant.role, "view")
    try await channel.synchronize(library)
    try await channel.synchronize(library)
    try await ComputerTimeline.pull(vault: vault, send: channel.reader)
    try await ComputerTimeline.prefetch(vault: vault, localDevice: channel.binding.device, send: channel.reader)
    XCTAssertGreaterThan(try ComputerTimeline.position(vault)?.epoch ?? 0, 0)
    var counts = try await request("counts")
    XCTAssertEqual(counts["roots"], .int(1))
    XCTAssertEqual(counts["chats"], .int(2))
    XCTAssertEqual(counts["summaries"], .int(1))
    XCTAssertEqual(counts["sources"], .int(1))
    XCTAssertEqual(counts["names"], .int(1))
    try await library.editTranscript(talk: talk.id, version: .init(line: talk.lines[0]),
                                     change: .name(speaker, before: "样本松", input: ""))
    try await channel.synchronize(library)
    counts = try await request("counts")
    XCTAssertEqual(counts["names"], .int(0))
    talk = try vault.require(Conversation.self, talk.key)
    XCTAssertEqual(try PhoneLedger.load(vault, channel.binding.hub).pendingCount, 0)
    talk.lines[0].textCorrection = "明早十点到样本花园。"
    try vault.put(talk, talk.key)
    library = try Library(vault: vault)
    try await channel.synchronize(library)
    counts = try await request("counts")
    XCTAssertEqual(counts["corrections"], .int(1))
    // The hub sends nested corrections with their immediate parent. A delete
    // carries only the deleted ID, never the surviving version.
    let line = talk.lines[0]
    let current = try XCTUnwrap(PhoneLedger.load(vault, channel.binding.hub).deliveries[line.id])
    let nested = ULID.make()
    let record: DeviceBody = [
      "id": .string(nested), "schema": .int(1), "device": .string(channel.binding.device),
      "source": .string("manual.correction"), "kind": .string("event"), "title": .string("对话记录"),
      "t_start": .string(LocalTime.iso(current.date.addingTimeInterval(2))),
      "body": .string("[09:00:00] 对方 1：下午才去样本花园。"),
      "capture": .object(["method": .string("manual")]), "sensitivity": .string("normal"),
      "corrects": .string(current.revision)
    ]
    let added = try await channel.send("ingest", ["records": .array([.object(record)])])
    XCTAssertEqual(added["accepted"], .int(1))
    try await channel.receiveChanges(library)
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines[0].text, "下午才去样本花园。")
    let removed = try await channel.send("delete", ["ids": .array([.string(nested)])])
    XCTAssertEqual(removed["deleted"], .int(1))
    try await channel.receiveChanges(library)
    XCTAssertEqual(try vault.require(Conversation.self, talk.key).lines[0].text, line.text)

    try await library.excludeFromSummary(talk.id)
    let guarded = try await library.uploadBatch(for: channel.binding)
    let sent = try await channel.send("ingest", ["records": .array(guarded.map { .object($0.wire) })])
    XCTAssertEqual(sent["rejected"], .array([]))
    // Discard the first receipt. A duplicate alone does not prove that the
    // replay matched the root's original content and actually excluded it.
    let notices = try await channel.send("sync", ["cursor": .int(0), "summary_exclusions": .bool(true)])
    XCTAssertTrue(notices["changes"]?.arrayValue?.contains {
      $0["kind"] == .string("summary_exclusion") && $0["id"] == .string(line.recordID)
    } == true)
    try await channel.sendChanges(library)
    let completed = try PhoneLedger.load(vault, channel.binding.hub)
    XCTAssertEqual(completed.failureCount, 0)
    XCTAssertEqual(completed.pendingCount, 0)
    XCTAssertTrue(try XCTUnwrap(completed.deliveries[line.id]).excluded)
    _ = try await channel.send("leave")
    try vault.remove(PhoneBinding.key)
    let second = try await connect()
    XCTAssertNotEqual(second.binding.device, channel.binding.device)
    try await library.erase(.conversation(talk.id))
    try await second.synchronize(library)
    counts = try await request("counts")
    XCTAssertEqual(counts["roots"], .int(0))
    XCTAssertEqual(counts["summaries"], .int(0))
    XCTAssertEqual(counts["sources"], .int(0))
    XCTAssertEqual(counts["chats"], .int(2))
    XCTAssertEqual(counts["corrections"], .int(0))

    // Exercise actual registration, preview, preparation and receipt processing.
    // Each independent PCM row is exactly 16,001 frames, not a round second.
    let base = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970) - 1_800)
    let epoch = SegmentCapture.microseconds(base)
    var sample = Conversation(id: UUID(), session: UUID(), admitted: true)
    for (index, text) in ["浇水。", "整理种子。", "检查花盆。"].enumerated() {
      let pcm = PCM(Array(repeating: Float(index + 1) / 8, count: 16_001))
      let start = base.addingTimeInterval(Double(index * 2))
      var line = SpokenLine(id: UUID(), start: start, duration: 1, cluster: "a", me: true)
      line.text = text
      try vault.put(pcm, line.audioKey)
      let capture = SegmentCapture.capture(scene: sample.id, epoch: epoch, start: SegmentCapture.microseconds(start), audio: pcm)
      try vault.put(capture, SegmentCapture.key(line.id))
      sample.lines.append(line)
    }
    try vault.put(sample, sample.key)
    library = try Library(vault: vault)
    try await second.synchronize(library)
    counts = try await request("counts")
    XCTAssertEqual(counts["roots"], .int(3))
    let rows = try await library.segmentOptions(talk: sample.id)
    XCTAssertEqual(rows.rows.map(\.id), sample.lines.map(\.id))
    let middle = sample.lines[1]
    let preview = try await second.segmentPreview(library, talk: sample.id, first: middle.id, last: middle.id)
    XCTAssertEqual(preview.rows.map(\.id), [middle.id])
    try await library.segmentConfirm(preview)
    try await second.synchronize(library)
    library = try Library(vault: vault)
    try await second.synchronize(library)
    let remaining = try await library.snapshot()
    XCTAssertEqual(Set(remaining.talks.flatMap { $0.lines.map(\.id) }), [sample.lines[0].id, sample.lines[2].id])
    XCTAssertNil(try vault.load(PCM.self, middle.audioKey))
    XCTAssertEqual(try vault.require(PCM.self, sample.lines[2].audioKey).count, 16_001)
    counts = try await request("counts")
    XCTAssertEqual(counts["roots"], .int(2))

    let phone = Phone()
    let suite = "isolated-\(UUID())"
    let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let mic = try Microphone(vault: vault, preferences: preferences) { XCTFail("No microphone allowed"); return false }
    phone.connect(library, microphone: mic)
    let link = phone.connection
    await link.load(library)
    _ = try await library.events(adding: .recording)
    _ = try await library.events(adding: .stopped)
    let manage = try await request("manage/" + second.binding.device)
    XCTAssertEqual(manage["changed"], .bool(true))
    await link.sync(phone, retry: true)
    XCTAssertNil(link.issue)
    XCTAssertTrue(link.canView)
    XCTAssertNotNil(try SharedRecordGrant.current(vault))
    XCTAssertNotNil(try ComputerTimeline.position(vault))
    let reader = try XCTUnwrap(link.viewerRequest(phone))
    let downgrade = try await request("collect/" + second.binding.device)
    XCTAssertEqual(downgrade["changed"], .bool(true))
    await link.sync(phone, retry: true)
    XCTAssertNil(link.issue)
    XCTAssertFalse(link.canView)
    XCTAssertNil(try SharedRecordGrant.current(vault))
    XCTAssertNil(try ComputerTimeline.position(vault))
    XCTAssertNil(link.viewerRequest(phone))
    do {
      _ = try await reader("projection.pull", Data("{}".utf8))
      XCTFail("Stale viewer could still read")
    } catch PhoneLinkError.noAccess {}
    let observed = try await request("counts")
    XCTAssertEqual(observed["recordingEvents"], .int(2))
    let outstanding = try await library.pendingEvents(second.binding)
    XCTAssertTrue(outstanding.isEmpty)
    XCTAssertFalse(phone.enabled)
    XCTAssertEqual(phone.book.talks.flatMap(\.lines).count, 2)
  }
  #endif
}
