import CryptoKit
import Foundation
import SQLite3
import XCTest
@testable import Tacit

private extension Library {
  func markPrivateAfterCopy() throws {
    guard !talks.isEmpty else { throw StorageError.empty }
    talks[0].isPrivate = true
    try vault.put(talks[0], talks[0].key)
  }
}

final class StorageTests: XCTestCase {
  private var folder: URL!
  private let now = Date()
  private let samples = PCM(Array(repeating: 0.125, count: PCM.rate))

  override func setUpWithError() throws {
    folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
  }

  override func tearDownWithError() throws {
    try FileManager.default.removeItem(at: folder)
  }

  private func fixture(_ name: String, talks: [Conversation]) throws -> (Library, Vault) {
    let vault = try Vault(file: folder.appending(path: name + ".sqlite"), key: SymmetricKey(size: .bits256))
    for talk in talks {
      try vault.put(talk, talk.key)
      for line in talk.lines where line.hasAudio { try vault.put(samples, line.audioKey) }
    }
    return (try Library(vault: vault), vault)
  }

  private func talk(_ text: String? = "The fictional workshop opens on Tuesday.", hours: Double = 2,
                    published: Bool = true, failed: Bool = false, isPrivate: Bool = false) -> Conversation {
    var talk = Conversation(id: UUID(), session: UUID())
    talk.admitted = published
    talk.isPrivate = isPrivate
    talk.lines = [SpokenLine(id: UUID(), start: now.addingTimeInterval(-hours * 3600), duration: 1, cluster: "voice",
                             originalText: text, failed: failed)]
    return talk
  }

  @MainActor func testCannotStartAnAudioRestoreDuringRecordingPermissionAndCanRetryAfterStop() async throws {
    let suite = "LocalRestore-\(UUID())"
    let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let (source, _) = try fixture("restore-guard-source", talks: [talk()])
    let (target, vault) = try fixture("restore-guard-target", talks: [])
    let prepared = try await StoragePreparedRestore(source.storageSnapshot(includePrivate: true, includeAudio: true))
    let mic = try Microphone(vault: vault, preferences: preferences) {
      try? await Task.sleep(for: .seconds(10))
      return false
    }
    let phone = Phone()
    phone.connect(target, microphone: mic)
    phone.setRecording(true)
    XCTAssertTrue(phone.canStopRecording)
    do {
      _ = try await phone.restoreLocal(prepared)
      XCTFail("Audio restore must not hold the recorder's write lock during startup.")
    } catch StorageError.recording {}
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    phone.setRecording(false)
    // Pause the writer at a known point instead of relying on audio duration.
    let acquired = expectation(description: "locked destination")
    let release = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      try? vault.transaction {
        acquired.fulfill()
        _ = release.wait(timeout: .now() + 10)
      }
    }
    await fulfillment(of: [acquired], timeout: 3)
    let job = Task { try await phone.restoreLocal(prepared) }
    for _ in 0..<100 where !phone.restoringAudio { await Task.yield() }
    XCTAssertTrue(phone.restoringAudio)
    phone.setRecording(true)
    XCTAssertFalse(phone.canStopRecording)
    release.signal()
    let result = try await job.value
    XCTAssertEqual(result.audio, 1)
    XCTAssertFalse(phone.restoringAudio)
    phone.setRecording(true)
    XCTAssertTrue(phone.canStopRecording)
    phone.setRecording(false)
  }

  func testLocalFolderKeepsItsIndexPrivateAndRejectsChangesBeforePublication() async throws {
    for change in ["erase", "privacy", "replace", "lost"] {
      let meeting = talk()
      let (source, _) = try fixture("pending-\(change)", talks: [meeting])
      let pending = try await StorageFolder.prepare(in: folder, key: StorageRecoveryKey(), library: source)
      let manager = FileManager.default
      let files = try manager.contentsOfDirectory(at: pending.directory, includingPropertiesForKeys: nil)
      XCTAssertFalse(files.contains { $0.lastPathComponent.hasSuffix("-index") })
      let block = try XCTUnwrap(files.first { $0.lastPathComponent.contains("-block-") })
      switch change {
      case "erase":
        try await source.erase(.conversation(meeting.id))
      case "privacy":
        try await source.markPrivateAfterCopy()
      case "replace":
        var bytes = try Data(contentsOf: block)
        bytes[bytes.count - 1] ^= 1
        try bytes.write(to: block)
      default:
        try manager.removeItem(at: block)
      }
      do {
        _ = try await pending.publish(from: source)
        XCTFail("A stale or incomplete backup must not be published.")
      } catch {}
      pending.discard()
      XCTAssertFalse(manager.fileExists(atPath: pending.directory.path))
      XCTAssertFalse(try manager.contentsOfDirectory(atPath: folder.path).contains { $0.hasPrefix("Tacit-iPhone-") })
    }
  }

  func testLocalFolderRecoversAnHourOfAudioAndSkipsAlreadyRestoredLines() async throws {
    var meeting = talk()
    let clipBytes = 30 * PCM.rate * 2
    meeting.lines = (0..<120).map { index in
      SpokenLine(id: UUID(), start: now.addingTimeInterval(Double(index * 30 - 7200)), duration: 30,
                 cluster: "fixture", originalText: "虚构的纸桥会议 \(index)")
    }
    let (library, source) = try fixture("hour-source", talks: [meeting])
    for (index, line) in meeting.lines.enumerated() {
      try source.put(PCM(bytes: Data(repeating: UInt8(index), count: clipBytes)), line.audioKey)
    }
    let preview = try await library.storageLocalPreview()
    XCTAssertTrue(preview.exceedsLimit)
    let key = StorageRecoveryKey()
    let output = try await StorageFolder.save(in: folder, key: key, library: library)
    let items = try FileManager.default.contentsOfDirectory(at: output, includingPropertiesForKeys: [.fileSizeKey])
    var total = 0
    for item in items {
      let size = try XCTUnwrap(item.resourceValues(forKeys: [.fileSizeKey]).fileSize)
      XCTAssertLessThanOrEqual(size, 1_048_576 + 28)
      XCTAssertFalse(item.lastPathComponent.contains(meeting.id.uuidString))
      total += size
    }
    XCTAssertGreaterThanOrEqual(total, 120 * clipBytes)
    let (target, vault) = try fixture("hour-target", talks: [])
    let prepared = try await StorageFolder.inspect(output, key: key, library: target)
    XCTAssertEqual(prepared.summary.audio, 120)
    XCTAssertEqual(prepared.summary.lines, 120)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    XCTAssertTrue(prepared.payload.records.flatMap(\.lines).allSatisfy { $0.pcm == nil })
    let result = try await prepared.restore(into: target)
    XCTAssertEqual(result, StorageImportResult(imported: 120, skipped: 0, audio: 120))
    let reopened = try Library(vault: vault)
    for (index, line) in meeting.lines.enumerated() {
      let clip = try await reopened.storageCloudClip(line.id)
      XCTAssertEqual(clip, Data(repeating: UInt8(index), count: clipBytes))
    }
    let repeated = try await prepared.restore(into: reopened)
    XCTAssertEqual(repeated, StorageImportResult(imported: 0, skipped: 120, audio: 0))
  }

  func testLocalFolderRejectsDamagedExternalCopiesAndStagesOnlyVerifiedClips() async throws {
    let recording = talk("Fictional rose-colored canoe.", isPrivate: true)
    let old = talk("Fictional first design.", hours: 24 * 50)
    let (library, _) = try fixture("folder-source", talks: [recording, old])
    let key = StorageRecoveryKey()
    let output = try await StorageFolder.save(in: folder, key: key, library: library)
    let (target, vault) = try fixture("folder-target", talks: [])
    func rejects(_ secret: StorageRecoveryKey) async {
      do {
        _ = try await StorageFolder.inspect(output, key: secret, library: target)
        XCTFail("Never preview an unauthenticated or incomplete folder.")
      } catch {}
    }
    await rejects(StorageRecoveryKey())
    let items = try FileManager.default.contentsOfDirectory(at: output, includingPropertiesForKeys: [.fileSizeKey])
    let block = try XCTUnwrap(items.first { $0.lastPathComponent.contains("-block-") && ((try? $0.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) > 16_000 })
    let contents = try Data(contentsOf: block)
    try FileManager.default.removeItem(at: block)
    await rejects(key)
    let external = folder.appending(path: "other-copy")
    try contents.write(to: external)
    try FileManager.default.createSymbolicLink(at: block, withDestinationURL: external)
    await rejects(key)
    try FileManager.default.removeItem(at: block)
    var corrupted = contents
    corrupted[0] ^= 1
    try corrupted.write(to: block)
    await rejects(key)
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    try contents.write(to: block)
    let prepared = try await StorageFolder.inspect(output, key: key, library: target)
    XCTAssertEqual(prepared.summary.audio, 1)
    try corrupted.write(to: block)
    let result = try await prepared.restore(into: target)
    XCTAssertEqual(result, StorageImportResult(imported: 2, skipped: 0, audio: 1))
    let snapshot = try await target.snapshot()
    XCTAssertEqual(snapshot.talks.first(where: { $0.id == recording.id })?.isPrivate, true)
    XCTAssertNil(try vault.load(PCM.self, old.lines[0].audioKey))
    try await target.erase(.conversation(recording.id))
    let retry = try await prepared.restore(into: target)
    XCTAssertEqual(retry.imported, 0)
    XCTAssertNil(try vault.load(PCM.self, recording.lines[0].audioKey))
  }

  func testLocalFolderRollbackAcrossClipsAndFailedExportNeverReplacesAnEarlierBackup() async throws {
    let first = talk(), second = talk("Fictional train.")
    let (library, source) = try fixture("rollback-source", talks: [first, second])
    let key = StorageRecoveryKey()
    let output = try await StorageFolder.save(in: folder, key: key, library: library)
    let (target, vault) = try fixture("rollback-target", talks: [])
    let prepared = try await StorageFolder.inspect(output, key: key, library: target)
    var handle: OpaquePointer?
    XCTAssertEqual(sqlite3_open(folder.appending(path: "rollback-target.sqlite").path, &handle), SQLITE_OK)
    defer { sqlite3_close(handle) }
    let trigger = """
      CREATE TRIGGER fail_late BEFORE INSERT ON vault WHEN NEW.id LIKE 'audio/%' AND EXISTS
      (SELECT 1 FROM vault WHERE id LIKE 'audio/%') BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;
      """
    XCTAssertEqual(sqlite3_exec(handle, trigger, nil, nil, nil), SQLITE_OK)
    do {
      _ = try await prepared.restore(into: target)
      XCTFail("A failed second write must roll back the entire restore.")
    } catch {}
    XCTAssertTrue(try vault.keys("audio/").isEmpty)
    let snapshot = try await target.snapshot()
    XCTAssertTrue(snapshot.talks.isEmpty)
    XCTAssertEqual(sqlite3_exec(handle, "DROP TRIGGER fail_late", nil, nil, nil), SQLITE_OK)
    let retry = try await prepared.restore(into: target)
    XCTAssertEqual(retry.audio, 2)
    let occupied = folder.appending(path: "existing-file")
    try Data("prior".utf8).write(to: occupied)
    do {
      _ = try await StorageFolder.save(in: occupied, key: key, library: library)
      XCTFail("A non-directory must not be overwritten.")
    } catch {}
    XCTAssertEqual(try Data(contentsOf: occupied), Data("prior".utf8))
    try source.put(Data([1]), second.lines[0].audioKey)
    do {
      _ = try await StorageFolder.save(in: folder, key: key, library: library)
      XCTFail("A damaged source clip must not silently disappear.")
    } catch {}
    let saved = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
    XCTAssertEqual(saved.filter { $0.lastPathComponent.hasPrefix("Tacit-iPhone-") }, [output])
    let checked = try await StorageFolder.inspect(output, key: key, library: target)
    XCTAssertEqual(checked.summary.audio, 2)
  }

  func testLocalCapacityUsesEligibleDecodedBytesAndDoesNotCreateAnExportLedger() async throws {
    var spoken = talk()
    spoken.lines[0].textCorrection = "改过的句子"
    let hidden = talk("虚构的私密记录", isPrivate: true)
    let expired = talk("虚构的旧记录", hours: 24 * 50)
    var sensitive = talk()
    sensitive.lines[0].playbackBlocked = true
    let (library, vault) = try fixture("preflight", talks: [spoken, hidden, expired, sensitive, talk(nil, failed: true), talk(published: false)])
    let prior = try vault.load(StorageLedger.self, StorageLedger.key)
    let preview = try await library.storageLocalPreview(at: now)
    XCTAssertEqual(preview.lines, 4)
    XCTAssertEqual(preview.clips, 2)
    XCTAssertFalse(preview.exceedsLimit)
    let after = try vault.load(StorageLedger.self, StorageLedger.key)
    XCTAssertEqual(after?.observed, prior?.observed)
    XCTAssertEqual(after?.source, prior?.source)
    let payload = try await library.storageSnapshot(includePrivate: true, includeAudio: true, at: now)
    XCTAssertEqual(preview.contentBytes, try payload.check(allowAudio: true))
    XCTAssertEqual(preview.clips, payload.summary.audio)
    XCTAssertGreaterThan(try XCTUnwrap(preview.contentBytes), 2 * samples.bytes.count)
  }

  func testLocalCapacityCrossesLimitBetweenThirtyAndThirtyFiveMinutesOfEligibleAudio() async throws {
    for minutes in [30, 35] {
      var meeting = talk()
      meeting.lines = (0..<(minutes * 2)).map { i in
        SpokenLine(id: UUID(), start: now.addingTimeInterval(Double(i * 30 - 7200)), duration: 30,
                   cluster: "fixture", originalText: "虚构片段 \(i)")
      }
      let (library, vault) = try fixture("minutes-\(minutes)", talks: [meeting])
      // Identical silent rows can collapse to one plist object. Keep each clip distinct.
      for (index, row) in meeting.lines.enumerated() {
        let clip = PCM(bytes: Data(repeating: UInt8(index), count: 30 * PCM.rate * 2))
        try vault.put(clip, row.audioKey)
      }
      let preview = try await library.storageLocalPreview(at: now)
      XCTAssertEqual(preview.clips, minutes * 2)
      XCTAssertEqual(preview.exceedsLimit, minutes == 35)
      if minutes == 30 {
        let key = StorageRecoveryKey()
        let sealed: Data
        do {
          let payload = try await library.storageSnapshot(includePrivate: true, includeAudio: true, at: now)
          XCTAssertEqual(preview.contentBytes, try payload.check(allowAudio: true))
          sealed = try autoreleasepool { try StorageArchive.seal(payload, key: key) }
        }
        XCTAssertGreaterThan(sealed.count, 57_600_000)
        let restored = try StorageArchive.open(sealed, key: key)
        XCTAssertEqual(restored.summary.audio, preview.clips)
        XCTAssertEqual(restored.records.first?.lines.last?.pcm?.first, 59)
      } else {
        do {
          _ = try await library.storageSnapshot(includePrivate: true, includeAudio: true, at: now)
          XCTFail("A local backup must never omit eligible recordings to fit.")
        } catch StorageError.tooLarge {}
      }
    }
  }

  func testArchiveExcludesPrivateAndUnconfirmedAndChecksIntegrity() async throws {
    let visible = talk()
    let privateTalk = talk("A fictional diary entry.", isPrivate: true)
    let draft = talk("This unconfirmed preview is not saved text.", published: false)
    let failed = talk(nil, failed: true)
    var sensitive = talk()
    let start = sensitive.lines[0].start
    sensitive.lines = [
      SpokenLine(id: UUID(), start: start, duration: 1, cluster: "voice", originalText: "-----BEGIN PRIVATE KEY-----"),
      SpokenLine(id: UUID(), start: start.addingTimeInterval(1), duration: 1, cluster: "voice", originalText: "example-no-real-key"),
      SpokenLine(id: UUID(), start: start.addingTimeInterval(2), duration: 1, cluster: "voice", originalText: "-----END PRIVATE KEY-----")
    ]
    let (source, vault) = try fixture("source", talks: [visible, privateTalk, draft, failed, sensitive])
    let fakeProfileValue = "credential-value-for-this-test"
    try vault.put(fakeProfileValue, "storage/cloud")
    try vault.put([Float(1), 0], "owner")
    let document = try await source.storageSnapshot(includePrivate: false, includeAudio: false, at: now)
    let bytes = try StorageArchive.plain(document)
    XCTAssertEqual(Set(document.records.map(\.id)), [visible.id, sensitive.id])
    let text = String(decoding: bytes, as: UTF8.self)
    XCTAssertFalse(text.contains("example-no-real-key"))
    XCTAssertFalse(text.contains("fictional diary"))
    XCTAssertFalse(text.contains(fakeProfileValue))
    XCTAssertFalse(text.contains("pcm"))
    XCTAssertEqual(try StorageArchive.open(bytes, key: nil).summary, document.summary)
    var edited = bytes
    let offset = try XCTUnwrap(edited.range(of: Data("Tuesday".utf8))?.lowerBound)
    edited[offset] ^= 1
    XCTAssertThrowsError(try StorageArchive.open(edited, key: nil))
    XCTAssertThrowsError(try StorageArchive.open(Data(bytes.dropLast()), key: nil))
    try await source.storageVerify(document)

    let encrypted = try await source.storageSnapshot(includePrivate: true, includeAudio: true, at: now)
    XCTAssertEqual(Set(encrypted.records.map(\.id)), [visible.id, privateTalk.id, sensitive.id])
    XCTAssertEqual(encrypted.summary.audio, 2)
    XCTAssertTrue(encrypted.records.first { $0.id == sensitive.id }!.lines.allSatisfy { $0.pcm == nil })
  }

  func testAndroidArchiveFixtureIncludesCorrectionsAndRejectsStaleChecksum() async throws {
    func archive(tamper: Bool = false, extraSource: String? = nil) throws -> Data {
      var index = StorageZIPIndex()
      var bytes = Data()
      var recordsHash: String?
      for (path, resource) in [("records.jsonl", "Records"), ("README.md", "Readme"),
                               ("days/2026-12-11.md", "Day"), ("manifest.json", "Manifest")] {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "PhoneExport" + resource, withExtension: "txt"))
        var data = try Data(contentsOf: url)
        if tamper && resource == "Day" { data[1] ^= 1 }
        if let extraSource, resource == "Records" {
          var row = try JSONDecoder().decode(DeviceBody.self, from: Data(try XCTUnwrap(data.split(separator: 10).first)))
          row["source"] = .string(extraSource)
          row["id"] = .string("01KA0000000000000000000003")
          row["body"] = .string("")
          data.append(try JSONEncoder().encode(row))
          data.append(10)
          recordsHash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        }
        if let recordsHash, resource == "Manifest" {
          var manifest = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
          var hashes = try XCTUnwrap(manifest["sha256"] as? [String: String])
          hashes["records.jsonl"] = recordsHash
          manifest["sha256"] = hashes
          manifest["record_count"] = 3
          data = try JSONSerialization.data(withJSONObject: manifest)
        }
        bytes.append(try index.header(path, bytes: data))
        bytes.append(data)
      }
      bytes.append(try index.finish())
      return bytes
    }
    XCTAssertThrowsError(try StorageArchive.open(archive(tamper: true), key: nil))
    XCTAssertThrowsError(try StorageArchive.open(archive(extraSource: "android.unknown"), key: nil))
    for legacy in ["android.usage", "android.notification", "manual.note"] {
      let mixed = try StorageArchive.open(archive(extraSource: legacy), key: nil)
      let (phone, _) = try fixture("mixed-" + legacy, talks: [])
      let merged = try await phone.storageRestore(mixed)
      XCTAssertEqual(merged, StorageImportResult(imported: 1, skipped: 1, audio: 0))
      let book = try await phone.snapshot()
      XCTAssertEqual(book.talks.first?.lines.first?.text, "We will plant two paper trees.")
    }
    let payload = try StorageArchive.open(archive(), key: nil)
    let (library, vault) = try fixture("from-android", talks: [])
    let saved = try await library.storageRestore(payload)
    XCTAssertEqual(saved.imported, 1)
    let reopened = try Library(vault: vault)
    let result = try await reopened.snapshot()
    let talk = try XCTUnwrap(result.talks.first)
    let line = try XCTUnwrap(talk.lines.first)
    XCTAssertEqual(line.originalText, "We will plant three paper trees.")
    XCTAssertEqual(line.text, "We will plant two paper trees.")
    XCTAssertEqual(line.recordID, "01KA0000000000000000000001")
    XCTAssertFalse(line.hasAudio)
    let exported = try await reopened.storageSnapshot(includePrivate: false, includeAudio: false)
    let zip = try StorageArchive.plain(exported)
    XCTAssertEqual(try StorageArchive.plain(exported), zip)
    let text = try StorageArchive.open(zip, key: nil)
    XCTAssertEqual(text.records.first?.lines.first?.text, line.text)
    XCTAssertEqual(text.records.first?.lines.first?.original, line.originalText)
    let duplicate = try await reopened.storageRestore(text)
    XCTAssertEqual(duplicate.imported, 0)
    try await reopened.erase(.conversation(talk.id))
    let erased = try await reopened.storageRestore(payload)
    XCTAssertEqual(erased.imported, 0)
  }

  func testLaterPhoneArchiveAddsMissingSentencesAndKeepsLocalEdits() async throws {
    var first = talk("The paper moon is blue.")
    let head = first.lines[0]
    let tail = SpokenLine(id: UUID(), start: head.end.addingTimeInterval(1), duration: 1,
                          cluster: "voice", originalText: "Pack the telescope.")
    let (source, _) = try fixture("first", talks: [first])
    let initial = try await source.storageSnapshot(includePrivate: false, includeAudio: false)
    first.lines.append(tail)
    let (later, _) = try fixture("later", talks: [first])
    let updated = try await later.storageSnapshot(includePrivate: false, includeAudio: false)
    let expanded = StoragePayload(stamp: initial.stamp, records: updated.records)
    let (target, db) = try fixture("incremental", talks: [])
    let original = try await target.storageRestore(StorageArchive.open(StorageArchive.plain(initial), key: nil))
    XCTAssertEqual(original.imported, 1)
    var edited = try db.require(Conversation.self, first.key)
    edited.lines[0].textCorrection = "The paper moon is silver."
    edited.pinned = true
    try db.put(edited, first.key)
    let fresh = try Library(vault: db)
    let archive = try StorageArchive.open(StorageArchive.plain(expanded), key: nil)
    let next = try await fresh.storageRestore(archive)
    XCTAssertEqual(next, StorageImportResult(imported: 1, skipped: 1, audio: 0))
    let duplicate = try await fresh.storageRestore(archive)
    XCTAssertEqual(duplicate, StorageImportResult(imported: 0, skipped: 2, audio: 0))
    let reloaded = try await Library(vault: db).snapshot()
    XCTAssertEqual(reloaded.talks.count, 1)
    XCTAssertEqual(reloaded.talks.first?.lines.map(\.id), [head.id, tail.id])
    XCTAssertEqual(reloaded.talks.first?.lines.compactMap(\.text), ["The paper moon is silver.", "Pack the telescope."])
    XCTAssertEqual(reloaded.talks.first?.pinned, true)
    XCTAssertEqual(reloaded.search("telescope").count, 1)
  }

  func testPartialBackupCannotAppendToLiveOrPrivateConversations() async throws {
    var source = talk("The gallery opens at noon.")
    let head = source.lines[0]
    let tail = SpokenLine(id: UUID(), start: head.end, duration: 1, cluster: "voice", originalText: "Bring the easel.")
    var pending = source
    pending.admitted = false
    let (native, nativeDB) = try fixture("native", talks: [pending])
    let (origin, _) = try fixture("head-only", talks: [source])
    let first = try await origin.storageSnapshot(includePrivate: true, includeAudio: true)
    source.lines.append(tail)
    let (later, _) = try fixture("expanded", talks: [source])
    let changed = try await later.storageSnapshot(includePrivate: true, includeAudio: true)
    let expanded = StoragePayload(stamp: first.stamp, records: changed.records)
    let refused = try await native.storageRestore(expanded)
    XCTAssertEqual(refused, StorageImportResult(imported: 0, skipped: 2, audio: 0))
    XCTAssertFalse(try nativeDB.require(Conversation.self, source.key).admitted)
    XCTAssertNil(try nativeDB.load(PCM.self, tail.audioKey))

    let (target, db) = try fixture("partial-encrypted", talks: [])
    _ = try await target.storageRestore(first)
    var hidden = expanded.records
    hidden[0].isPrivate = true
    let protected = try await target.storageRestore(StoragePayload(stamp: first.stamp, records: hidden))
    XCTAssertEqual(protected.imported, 0)
    XCTAssertNil(try db.load(PCM.self, tail.audioKey))
    // Reusing the local row UUID is not enough to establish a shared origin.
    var unrelated = expanded.records
    unrelated[0].lines[0].importedID = ULID.make(head.start)
    let conflict = try await target.storageRestore(StoragePayload(stamp: first.stamp, records: unrelated))
    XCTAssertEqual(conflict.imported, 0)
    XCTAssertNil(try db.load(PCM.self, tail.audioKey))
    let summaryKey = "intelligence/summary/\(source.id)"
    try db.put("earlier", summaryKey)
    let key = StorageRecoveryKey()
    let encrypted = try StorageArchive.seal(expanded, key: key)
    let inserted = try await target.storageRestore(StorageArchive.open(encrypted, key: key))
    XCTAssertEqual(inserted, StorageImportResult(imported: 1, skipped: 1, audio: 1))
    XCTAssertNil(try db.load(String.self, summaryKey))
    XCTAssertEqual(try db.require(PCM.self, tail.audioKey).bytes, samples.bytes)
    try await target.erase(.since(head.end))
    let blocked = try await target.storageRestore(expanded)
    XCTAssertEqual(blocked.imported, 0)
    XCTAssertNil(try db.load(PCM.self, tail.audioKey))
    let readback = try await Library(vault: db).snapshot()
    XCTAssertEqual(readback.talks.first?.lines.map(\.id), [head.id])
  }

  func testPrivateChatIsExcludedFromDefaultExportAndDeliveryAfterReopen() async throws {
    let id = UUID(), when = Date()
    let entry = WeChatEntry(id: id, wireID: ULID.make(when), start: when, sourceRef: "wxf:" + String(repeating: "a", count: 24),
                            chat: "样本", sender: "小杉", fromMe: false, group: false, body: "星图样本",
                            redactions: 0, isPrivate: true)
    let payload = StoragePayload(stamp: StorageStamp(source: UUID(), generation: 0, created: when, removed: []),
                                 records: [], messages: [entry])
    XCTAssertThrowsError(try StorageArchive.plain(payload))
    let document = try StorageArchive.plain(payload, includePrivate: true)
    let (library, vault) = try fixture("private-message", talks: [])
    let saved = try await library.storageRestore(StorageArchive.open(document, key: nil))
    XCTAssertEqual(saved.imported, 1)
    let link = PhoneBinding(device: "android-fixture", hub: "sample", name: "Fixture", hubKey: "", identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let reopened = try Library(vault: vault)
    let publicOnly = try await reopened.storageSnapshot(includePrivate: false, includeAudio: false)
    let entries = try await reopened.weChatEntries()
    let outgoing = try await reopened.uploadBatch(for: link)
    XCTAssertTrue(publicOnly.isEmpty)
    XCTAssertEqual(entries, [entry])
    XCTAssertTrue(outgoing.isEmpty)
  }

  func testImportedDeletionSurvivesRestartAndAnotherPhoneArchive() async throws {
    let erased = talk("Discard the fictional draft."), retained = talk("Keep the paper boat.")
    let (first, _) = try fixture("transfer-first", talks: [erased])
    let original = try await first.storageSnapshot(includePrivate: true, includeAudio: true)
    let (second, _) = try fixture("transfer-second", talks: [retained])
    _ = try await second.storageRestore(original)
    try await second.erase(.conversation(erased.id))
    let updated = try await second.storageSnapshot(includePrivate: true, includeAudio: true)
    let key = StorageRecoveryKey()
    let backup = try StorageArchive.open(StorageArchive.seal(updated, key: key), key: key)
    XCTAssertEqual(backup.stamp.removed, [erased.lines[0].id])
    let (third, vault) = try fixture("transfer-third", talks: [])
    _ = try await third.storageRestore(backup)
    let link = PhoneBinding(device: "android-fixture", hub: "sample", name: "Fixture", hubKey: "", identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let reopened = try Library(vault: vault)
    let audio = try await reopened.storageAudioForExport(original)
    XCTAssertTrue(audio.isEmpty)
    let replay = try await reopened.storageRestore(original)
    XCTAssertEqual(replay, StorageImportResult(imported: 0, skipped: 1, audio: 0))
    let state = try await reopened.snapshot()
    XCTAssertEqual(state.talks.map(\.id), [retained.id])
    XCTAssertNil(try vault.load(PCM.self, erased.lines[0].audioKey))
    let pending = try await reopened.uploadBatch(for: link)
    XCTAssertFalse(pending.contains { $0.id == erased.lines[0].id })
    let next = try await reopened.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(next.stamp.removed, backup.stamp.removed)

    // Import is additive. A foreign deletion cannot erase a live local copy.
    let (other, _) = try fixture("transfer-existing", talks: [erased])
    _ = try await other.storageRestore(backup)
    let merged = try await other.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(Set(merged.records.map(\.id)), [retained.id, erased.id])
    XCTAssertTrue(merged.stamp.removed.isEmpty)
  }

  func testEncryptedFileCanBeVerifiedAndMergedWithoutOverwritingOrReintroducingDeletion() async throws {
    let existing = talk("A fictional source line.")
    let erased = talk("A fictional line the user deleted.")
    var fresh = talk("A different fictional line.")
    fresh.lines[0].number = 2
    fresh.lines[0].speakerGroup = "fictional-speaker-id"
    fresh.speakerNames = ["fictional-speaker-id": "小杉"]
    let (source, _) = try fixture("source", talks: [existing, erased, fresh])
    let payload = try await source.storageSnapshot(includePrivate: true, includeAudio: true, at: now)
    let key = StorageRecoveryKey()
    let secret = try StorageRecoveryKey(key.text)
    let sealed = try StorageArchive.seal(payload, key: key)
    XCTAssertNil(sealed.range(of: Data("A fictional".utf8)))
    var tampered = sealed
    tampered[tampered.count - 1] ^= 1
    XCTAssertThrowsError(try StorageArchive.open(tampered, key: secret))
    XCTAssertThrowsError(try StorageArchive.open(sealed, key: StorageRecoveryKey()))
    let verified = try StorageArchive.open(sealed, key: secret)
    XCTAssertEqual(verified.summary.audio, 3)

    var targetExisting = existing
    targetExisting.lines[0].text = "A newer fictional edit."
    let (target, targetVault) = try fixture("destination", talks: [targetExisting, erased])
    // This deletion happened before the first archive was imported.
    try targetVault.transaction {
      try StorageLedger.recordErasure(vault: targetVault, lineIDs: erased.lines.map(\.id))
    }
    try await target.erase(.conversation(erased.id))
    let first = try await target.storageRestore(verified)
    XCTAssertEqual(first, StorageImportResult(imported: 1, skipped: 2, audio: 1))
    let next = try await target.storageRestore(verified)
    XCTAssertEqual(next, StorageImportResult(imported: 0, skipped: 3, audio: 0))
    let result = try await target.snapshot()
    let named = try XCTUnwrap(result.talks.first { $0.id == fresh.id })
    XCTAssertEqual(named.speakerLabel(named.effectiveSpeaker(for: named.lines[0])), "小杉")
    XCTAssertEqual(result.talks.first { $0.id == existing.id }?.lines[0].text, "A newer fictional edit.")
    XCTAssertFalse(result.talks.contains { $0.id == erased.id })
    let audio = try await target.audio(fresh.lines[0].id)
    XCTAssertEqual(audio.bytes, samples.bytes)

    try await source.erase(.conversation(erased.id))
    do {
      _ = try await source.storageRestore(verified)
      XCTFail("A same-library backup predating a known deletion must be rejected")
    } catch StorageError.changed {}
    let persisted = try targetVault.require(StorageLedger.self, StorageLedger.key)
    XCTAssertTrue(persisted.removed.contains(erased.lines[0].id))
  }

  func testPackedRecordingReadsAndroidFixtureAndLegacyRowsAfterReopen() throws {
    struct Fixture: Decodable { let samples: [Int16]; let `repeat`: Int; let deflateV1: Data }
    struct Legacy: Codable { let bytes: Data }
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "PCMDeflateFixture", withExtension: "json"))
    let sample = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    let pcm = Array(repeating: sample.samples, count: sample.repeat).flatMap { $0 }.withUnsafeBytes { Data($0) }
    XCTAssertEqual(try PCMDeflate.unpack(sample.deflateV1), pcm)
    let packed = try XCTUnwrap(PCMDeflate.pack(pcm))
    XCTAssertThrowsError(try PCMDeflate.unpack(packed.dropLast()))
    var tooLarge = packed
    tooLarge[3] = 127
    XCTAssertThrowsError(try PCMDeflate.unpack(tooLarge))
    let file = folder.appending(path: "recordings.sqlite"), key = SymmetricKey(size: .bits256)
    do {
      let vault = try Vault(file: file, key: key)
      try vault.put(Legacy(bytes: pcm), "audio/old")
      try vault.put(PCM(bytes: pcm), "audio/new")
      try vault.put(PCM(bytes: pcm), "take/queue")
    }
    let vault = try Vault(file: file, key: key)
    XCTAssertEqual(try vault.require(PCM.self, "audio/old").bytes, pcm)
    XCTAssertEqual(try vault.require(PCM.self, "audio/new").bytes, pcm)
    XCTAssertEqual(try vault.require(Legacy.self, "take/queue").bytes, pcm)
    XCTAssertLessThan(try vault.storedBytes("audio/new"), try vault.storedBytes("audio/old") / 10)
  }

  func testCleanupOnlyDeletesApprovedEligibleClipsAndKeepsTranscriptAndQueue() async throws {
    let remove = talk()
    let failed = talk(nil, failed: true)
    let unpublished = talk("Unconfirmed preview", published: false)
    var queued = Conversation(id: UUID(), session: remove.session)
    queued.admitted = true
    queued.lines = talk(hours: 1).lines
    let live = talk(hours: 0.01)
    let (library, vault) = try fixture("clean", talks: [remove, failed, unpublished, queued, live])
    let journal = RecordingJournal(vault: vault)
    try journal.append(Take(session: queued.session, run: UUID(), start: queued.end.addingTimeInterval(1), audio: samples))
    let preview = try await library.storageCleanupPreview(capturing: true, at: now)
    XCTAssertEqual(preview.ids, [remove.lines[0].id])
    XCTAssertEqual(preview.bytes, try vault.storedBytes(remove.lines[0].audioKey))
    XCTAssertLessThan(preview.bytes, Int64(samples.bytes.count))
    // New pending work for the approved conversation makes it ineligible before confirmation.
    let pendingRemoval = remove.end.addingTimeInterval(1)
    try journal.append(Take(session: remove.session, run: UUID(), start: pendingRemoval, audio: samples))
    let deferred = try await library.storageCleanup(preview, capturing: true, at: now)
    XCTAssertEqual(deferred.bytes, 0)
    for key in try vault.keys("take/") where try vault.require(Take.self, key).start == pendingRemoval {
      try vault.remove(key)
    }
    let reclaimed = try await library.storageCleanup(preview, capturing: true, at: now)
    XCTAssertEqual(reclaimed.bytes, preview.bytes)
    let updated = try await library.snapshot()
    XCTAssertEqual(updated.talks.first { $0.id == remove.id }?.transcript[0].text, remove.lines[0].text)
    XCTAssertNil(try vault.load(PCM.self, remove.lines[0].audioKey))
    for protected in [failed, unpublished, queued, live] {
      XCTAssertNotNil(try vault.load(PCM.self, protected.lines[0].audioKey))
    }
    XCTAssertEqual(try vault.keys("take/").count, 1)
  }

  func testWaveArchivePreservesPCMAndOmitsConversationsWithKnownDeletedAudio() async throws {
    let removed = talk("A fictional erased recording.")
    let retained = talk("A fictional kept recording.")
    let (source, _) = try fixture("wav-source", talks: [removed, retained])
    let payload = try await source.storageSnapshot(includePrivate: true, includeAudio: true, at: now)
    let (target, vault) = try fixture("wav-target", talks: [])
    try vault.transaction { try StorageLedger.recordErasure(vault: vault, lineIDs: removed.lines.map(\.id)) }
    let allowed = try await target.storageAudioForExport(payload)
    let writer = try StorageWaveArchive()
    for record in payload.records {
      for line in record.lines where allowed.contains(line.id) {
        try writer.append(XCTUnwrap(line.pcm))
      }
    }
    let file = try writer.finish()
    let zip = try Data(contentsOf: file.url)
    func val<T: FixedWidthInteger>(_ at: Int, _: T.Type) -> T {
      zip.withUnsafeBytes { T(littleEndian: $0.loadUnaligned(fromByteOffset: at, as: T.self)) }
    }
    XCTAssertEqual(val(0, UInt32.self), 0x04034b50)
    XCTAssertEqual(val(8, UInt16.self), 0)
    let offset = 30 + Int(val(26, UInt16.self))
    XCTAssertEqual(String(decoding: zip[30..<offset], as: UTF8.self), "recording-1.wav")
    XCTAssertEqual(String(decoding: zip[offset..<(offset + 4)], as: UTF8.self), "RIFF")
    XCTAssertEqual(val(offset + 24, UInt32.self), 16_000)
    XCTAssertEqual(val(offset + 40, UInt32.self), UInt32(samples.bytes.count))
    XCTAssertEqual(zip.subdata(in: (offset + 44)..<(offset + 44 + samples.bytes.count)), samples.bytes)
    XCTAssertEqual(val(zip.count - 22, UInt32.self), 0x06054b50)
    XCTAssertEqual(val(zip.count - 12, UInt16.self), 1)
  }

  func testLocalCloudRequestsMatchFixtureWithoutConnecting() throws {
    let s3 = try StoragePreset.s3.account(address: "https://storage.example", user: "fixture-user",
                                           password: "fixture-value", bucket: "sample-library", region: "us-east-1")
    let date = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-12-20T08:42:00Z"))
    let request = try s3.request("PUT", object: "fixture", body: Data("paper".utf8), create: true, at: date)
    XCTAssertEqual(request.url?.path, "/sample-library/fixture")
    XCTAssertEqual(request.value(forHTTPHeaderField: "If-None-Match"), "*")
    XCTAssertTrue(request.value(forHTTPHeaderField: "Authorization")?.hasSuffix(
      "Signature=d5fe2cd62cc5d6eef752d19e5c22d2997697275599471c02ffc2f780ae0f68bb") == true)
    let webdav = try StoragePreset.webdav.account(address: "https://storage.example/dav/files/", user: "fixture-user",
                                                   password: "fixture-value", bucket: "", region: "")
    let read = try webdav.request("GET", object: "fixture")
    XCTAssertEqual(read.url?.path, "/dav/files/fixture")
    XCTAssertEqual(read.value(forHTTPHeaderField: "Authorization"),
                   "Basic " + Data("fixture-user:fixture-value".utf8).base64EncodedString())
    for address in ["http://storage.example/dav", "https://u@storage.example/dav", "https://storage.example/a/%2e%2e/",
                    "https://storage.example/dav/?x=y", "https://storage.example:0/dav"] {
      XCTAssertThrowsError(try StoragePreset.webdav.account(address: address, user: "fixture-user",
                                                             password: "fixture-value", bucket: "", region: ""))
    }
  }

  func testMessagesOnlyBackupRoundTripsLocalAndCloudAndRespectsErasure() async throws {
    let (source, _) = try fixture("messages", talks: [])
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "WeChatFictionalForward", withExtension: "zip"))
    let picked = try XCTUnwrap(WeChatPickedArchive.read(url))
    guard case .review(let preview) = try await source.prepareWeChatImport(picked) else { return XCTFail() }
    _ = try await source.importWeChat(preview, owner: .nobody, name: "样本小组")
    let payload = try await source.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(payload.summary.lines, 2)
    try await source.storageVerify(payload)
    XCTAssertTrue(payload.records.isEmpty)
    let plain = try StorageArchive.open(StorageArchive.plain(payload), key: nil)
    XCTAssertEqual(plain.messages, payload.messages)
    let key = StorageRecoveryKey()
    let saved = try StorageArchive.seal(payload, key: key)
    let unsealed = try StorageArchive.open(saved, key: key)
    let (local, _) = try fixture("local-restore", talks: [])
    let result = try await local.storageRestore(unsealed)
    XCTAssertEqual(result.imported, 2)
    let duplicate = try await local.storageRestore(unsealed)
    XCTAssertEqual(duplicate.skipped, 2)
    let store = StorageCloudRepository(remote: StorageTestRemote(), secret: key)
    let first = try await store.save(source.storageCloudPlan(), from: source)
    let retrieved = try await store.load(first.point) { _, _ in }
    XCTAssertEqual(retrieved.messages, payload.messages)
    let before = try await local.storageGeneration()
    try await local.eraseWeChat(since: .distantPast)
    let after = try await local.storageGeneration()
    XCTAssertGreaterThan(after.generation, before.generation)
    let erased = try await local.storageRestore(retrieved)
    XCTAssertEqual(erased.imported, 0)
    let remaining = try await local.weChatEntries()
    XCTAssertTrue(remaining.isEmpty)
  }

  func testCloudReusesBlocksAndCleansUpOnlyAfterRetainedBackupIsVerified() async throws {
    let (library, _) = try fixture("remote-clean", talks: [talk()])
    let remote = StorageTestRemote()
    let store = StorageCloudRepository(remote: remote, secret: StorageRecoveryKey())
    let a = try await library.storageCloudPlan(at: now)
    let first = try await store.save(a, from: library)
    let b = try await library.storageCloudPlan(at: now.addingTimeInterval(2))
    let second = try await store.save(b, from: library)
    let blocks = await remote.blockWrites
    XCTAssertEqual(blocks, 2)
    let usage = try await store.usage()
    XCTAssertEqual(usage.versions, 2)

    let plan = try await store.preview(keep: 1)
    XCTAssertEqual(plan.versions, 1)
    XCTAssertGreaterThan(plan.bytes, 0)
    let old = try await store.load(first.point) { _, _ in }
    XCTAssertEqual(old.summary, a.text.summary)
    XCTAssertEqual(first.point.audio, 1)
    let block = await remote.names.first { $0.contains("-block-") }!
    let original = await remote.corrupt(block)
    do {
      _ = try await store.cleanup(plan) { _, _ in }
      XCTFail("The retained point must decrypt before removing earlier backups")
    } catch StorageError.invalid {}
    let stillPresent = try await store.points()
    XCTAssertEqual(stillPresent.count, 2)
    await remote.replace(block, original)
    let removed = try await store.cleanup(plan) { _, _ in }
    XCTAssertEqual(removed, plan.bytes)
    let retained = try await store.points()
    XCTAssertEqual(retained, [second.point])
    let latest = try await store.load(second.point) { _, _ in }
    XCTAssertEqual(latest.summary, b.text.summary)
  }

  func testCloudStreamsMoreThanOneLocalArchiveAndCancellingDeletesTheZip() async throws {
    var sample = talk()
    // 120 x 30 s of digital silence. This exceeds both in-memory file limits.
    sample.lines = (0..<120).map { i in
      SpokenLine(id: UUID(), start: now.addingTimeInterval(Double(i * 30 - 7200)), duration: 30,
                 cluster: "test", originalText: "试验片段 \(i + 1)")
    }
    let (source, vault) = try fixture("large", talks: [sample])
    let silence = PCM(Array(repeating: 0, count: PCM.rate * 30))
    for row in sample.lines { try vault.put(silence, row.audioKey) }
    let local = try await source.storageLocalPreview(at: now)
    XCTAssertTrue(local.exceedsLimit)
    XCTAssertEqual(local.clips, 120)
    let plan = try await source.storageCloudPlan()
    XCTAssertEqual(plan.audio.count, 120)
    XCTAssertEqual(plan.text.summary.audio, 0)
    let remote = StorageTestRemote()
    let store = StorageCloudRepository(remote: remote, secret: StorageRecoveryKey())
    let first = try await store.save(plan, from: source)
    XCTAssertEqual(first.point.audio, plan.audio.count)
    let text = try await store.load(first.point) { _, _ in }
    XCTAssertEqual(text.summary.lines, 120)
    XCTAssertEqual(text.summary.audio, 0)
    var received: [UUID] = []
    var temporary: URL?
    do {
      let writer = try StorageWaveArchive()
      try await store.readAudio(first.point, text: text, check: { _, _ in }) { id, bytes in
        XCTAssertEqual(bytes, silence.bytes)
        received.append(id)
        try writer.append(bytes)
      }
      let export = try writer.finish()
      temporary = export.url
      let size = try XCTUnwrap(export.url.resourceValues(forKeys: [.fileSizeKey]).fileSize)
      XCTAssertGreaterThan(size, StorageArchive.fileLimit)
    }
    XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(temporary).path))
    XCTAssertEqual(received, sample.lines.map(\.id))
    _ = try await source.erase(.conversation(sample.id))
    do {
      try await source.storageVerifyCloud(plan)
      XCTFail("An upload cannot be published after local deletion")
    } catch StorageError.changed {}
  }

  func testCloudRevokesPriorGenerationBeforeAFailedReplacement() async throws {
    let erased = talk()
    let retained = talk("A fictional slide is retained.")
    let (source, _) = try fixture("remote", talks: [erased, retained])
    let remote = StorageTestRemote()
    let store = StorageCloudRepository(remote: remote, secret: StorageRecoveryKey())
    let before = try await source.storageCloudPlan(at: now)
    let previous = try await store.save(before, from: source)
    try await source.erase(.conversation(erased.id))
    let after = try await source.storageCloudPlan(at: now.addingTimeInterval(1))
    await remote.failPointWrites()
    do {
      _ = try await store.save(after, from: source)
      XCTFail("Simulated interrupted upload")
    } catch StorageError.unavailable {}
    let points = try await store.points()
    XCTAssertTrue(points.isEmpty)
    do {
      _ = try await store.load(previous.point) { _, _ in }
      XCTFail("A known stale cloud backup must be unreachable")
    } catch StorageError.changed {}
  }
}

private actor StorageTestRemote: StorageRemote {
  private var objects: [String: StorageRemoteObject] = [:]
  private var counter = 0
  private var failPoints = false
  private(set) var blockWrites = 0

  var names: [String] { objects.keys.sorted() }
  func failPointWrites() { failPoints = true }

  func get(_ name: String, limit: Int) throws -> StorageRemoteObject? {
    guard let object = objects[name] else { return nil }
    guard object.data.count <= limit else { throw StorageError.tooLarge }
    return object
  }

  func head(_ name: String) -> StorageRemoteObject? {
    objects[name].map { StorageRemoteObject(data: Data(), tag: $0.tag, size: $0.size, version: $0.version) }
  }

  func put(_ name: String, _ data: Data, match: String?, create: Bool) throws {
    if failPoints && name.contains("-point-") { throw StorageError.unavailable }
    if create && objects[name] != nil || (match != nil && objects[name]?.tag != match) { throw StorageError.changed }
    if name.contains("-block-") { blockWrites += 1 }
    counter += 1
    objects[name] = StorageRemoteObject(data: data, tag: "\"v\(counter)\"", size: Int64(data.count), version: nil)
  }

  func remove(_ name: String, prior: StorageRemoteObject) throws {
    guard head(name) == prior else { throw StorageError.changed }
    objects.removeValue(forKey: name)
  }

  nonisolated func removable(_ object: StorageRemoteObject) -> Bool { object.tag != nil }

  func corrupt(_ name: String) -> StorageRemoteObject {
    let original = objects[name]!
    var data = original.data
    data[data.count - 1] ^= 1
    objects[name] = StorageRemoteObject(data: data, tag: original.tag, size: original.size, version: nil)
    return original
  }

  func replace(_ name: String, _ original: StorageRemoteObject) { objects[name] = original }
}
