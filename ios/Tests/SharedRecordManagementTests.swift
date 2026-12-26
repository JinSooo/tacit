import CryptoKit
import XCTest
@testable import Tacit

final class SharedRecordManagementTests: XCTestCase {
  private struct Fixture: Decodable {
    struct Access: Decodable {
      let role: String
      let shared_revision: Int64?
    }
    struct Record: Decodable { let id, source, title, body: String }
    let enabled: Access
    let disabled: [Access]
    let record: Record
    let correction, newer: String
  }

  private enum Network: Error { case offline }
  private static let accepted = Data(#"{"accepted":true}"#.utf8)

  private func fixture() throws -> Fixture {
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "SharedRecordManagementFixture", withExtension: "json"))
    return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
  }

  private func makeVault() throws -> (Vault, URL, SymmetricKey) {
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    addTeardownBlock { try FileManager.default.removeItem(at: directory) }
    let file = directory.appending(path: "test.sqlite")
    let key = SymmetricKey(size: .bits256)
    return (try Vault(file: file, key: key), file, key)
  }

  private func binding(_ access: Fixture.Access, hub: String = "sample-hub", key: String = "sample-key",
                       identity: UInt8 = 1) -> PhoneBinding {
    PhoneBinding(device: "android-abcd2345", hub: hub, name: "Fixture", hubKey: key, identity: Data([identity]),
                 origins: [], role: access.role, sharedRevision: access.shared_revision)
  }

  private func record(_ fixture: Fixture, version: String? = nil, body: String? = nil, source: String? = nil,
                      truncated: Bool = false) -> ComputerOriginal {
    let time = Date()
    let row = fixture.record
    return ComputerOriginal(id: row.id, source: source ?? row.source, title: row.title, start: time, end: nil, app: nil,
      body: body ?? row.body, expired: false, truncated: truncated, version: version ?? row.id, versionDate: time, edits: [])
  }

  private func preview(_ record: ComputerOriginal, grant: SharedRecordGrant) -> SharedRecordPreview {
    SharedRecordPreview(target: .original(record), originals: [record], grant: grant, access: UUID(), cachedVersions: [:])
  }

  private func authorize(_ fixture: Fixture, _ vault: Vault) throws -> SharedRecordGrant {
    try vault.put(binding(fixture.enabled), PhoneBinding.key)
    return try XCTUnwrap(SharedRecordGrant.current(vault))
  }

  func testGrantRequiresViewerAndPositiveRevisionAndPinsDestination() throws {
    let data = try fixture()
    XCTAssertNotNil(SharedRecordGrant(binding(data.enabled)))
    for access in data.disabled {
      XCTAssertNil(SharedRecordGrant(binding(access)))
    }
    let original = SharedRecordGrant(binding(data.enabled))
    XCTAssertNotEqual(original, SharedRecordGrant(binding(data.enabled, hub: "other-hub")))
    XCTAssertNotEqual(original, SharedRecordGrant(binding(data.enabled, key: "other-key")))
    XCTAssertNotEqual(original, SharedRecordGrant(binding(data.enabled, identity: 2)))
  }

  func testOfflineCorrectionSurvivesReopenAndOnlyExplicitReviewReplacesIt() async throws {
    let data = try fixture()
    let (vault, file, key) = try makeVault()
    let grant = try authorize(data, vault)
    let original = record(data)
    let first = try preview(original, grant: grant).write(.edit, input: data.correction)
    try SharedRecords.enqueue(first, replacing: nil, vault: vault)
    let local = try Library(vault: vault)
    try await local.clearViewingCache()
    XCTAssertEqual(try SharedRecords.queue(vault: vault, grant: grant).pending, 1)
    do {
      try await SharedRecords.flush(vault: vault) { _, _ in throw Network.offline }
      XCTFail("An unacknowledged write must remain queued")
    } catch Network.offline {}
    try vault.checkpoint()
    XCTAssertNil(try Data(contentsOf: file).range(of: Data(data.correction.utf8)))

    let reopened = try Vault(file: file, key: key)
    XCTAssertEqual(try SharedRecords.queue(vault: reopened, grant: grant).pending, 1)
    do {
      try await SharedRecords.flush(vault: reopened) { _, _ in throw DeviceClientError.plaintextError(status: 403, message: nil) }
      XCTFail("A plaintext response must not settle a write")
    } catch DeviceClientError.plaintextError(403, _) {}
    try await SharedRecords.flush(vault: reopened) { op, raw in
      XCTAssertEqual(op, "shared.write")
      let wire = try JSONDecoder().decode(DeviceBody.self, from: raw)
      XCTAssertEqual(wire["mutation_id"], .string(first.id))
      XCTAssertEqual(wire["version_id"], .string(original.id))
      XCTAssertEqual(wire["text"], .string(data.correction))
      XCTAssertEqual(wire["shared_revision"], .int(grant.revision))
      XCTAssertNil(wire["hub"])
      throw DeviceClientError.operationError(op: op, status: 409, message: nil)
    }
    let draft = try XCTUnwrap(SharedRecords.queue(vault: reopened, grant: grant).conflicts.first)
    XCTAssertEqual(draft.text, data.correction)
    XCTAssertEqual(try SharedRecords.queue(vault: reopened, grant: grant).pending, 0)
    try await SharedRecords.flush(vault: reopened) { _, _ in
      XCTFail("A conflicting draft must wait for confirmation")
      return Self.accepted
    }
    let updated = record(data, version: "01JV0000000000000000000009", body: data.newer)
    let replacement = try preview(updated, grant: grant).write(.edit, input: try XCTUnwrap(draft.text))
    try SharedRecords.enqueue(replacement, replacing: draft.id, vault: reopened)
    try await SharedRecords.flush(vault: reopened) { _, raw in
      let wire = try JSONDecoder().decode(DeviceBody.self, from: raw)
      XCTAssertEqual(wire["version_id"], .string(updated.version))
      XCTAssertNotEqual(wire["mutation_id"], .string(first.id))
      return Self.accepted
    }
    XCTAssertEqual(try SharedRecords.queue(vault: reopened, grant: grant).pending, 0)
    XCTAssertTrue(try SharedRecords.queue(vault: reopened, grant: grant).conflicts.isEmpty)
  }

  func testAChangedPairingCannotDeliverOrConsumeThePreviousPairingsQueue() async throws {
    let data = try fixture()
    let (vault, _, _) = try makeVault()
    let original = try authorize(data, vault)
    let pending = try preview(record(data), grant: original).write(.edit, input: data.correction)
    try SharedRecords.enqueue(pending, replacing: nil, vault: vault)
    let newBinding = binding(data.enabled, identity: 2)
    try await SharedRecords.flush(vault: vault) { op, _ in
      try vault.put(newBinding, PhoneBinding.key)
      throw DeviceClientError.operationError(op: op, status: 403, message: nil)
    }
    let current = try XCTUnwrap(SharedRecordGrant.current(vault))
    XCTAssertEqual(current.revision, original.revision)
    XCTAssertNotEqual(current, original)
    XCTAssertThrowsError(try SharedRecords.enqueue(pending, replacing: nil, vault: vault))
    try await SharedRecords.flush(vault: vault) { _, _ in
      XCTFail("A write must not be sent to another pairing")
      return Self.accepted
    }
    XCTAssertEqual(try SharedRecords.queue(vault: vault, grant: current).pending, 0)
    XCTAssertTrue(try vault.keys("shared-write/").isEmpty)
  }

  func testAuthenticatedRevocationClearsWritesButRetainsReadOnlyRole() async throws {
    let data = try fixture()
    let (vault, _, _) = try makeVault()
    let grant = try authorize(data, vault)
    let pending = try preview(record(data), grant: grant).write(.edit, input: data.correction)
    try SharedRecords.enqueue(pending, replacing: nil, vault: vault)
    try await SharedRecords.flush(vault: vault) { op, _ in
      throw DeviceClientError.operationError(op: op, status: 403, message: nil)
    }
    XCTAssertEqual(try PhoneBinding.load(vault)?.role, "view")
    XCTAssertNil(try SharedRecordGrant.current(vault))
    XCTAssertTrue(try vault.keys("shared-write/").isEmpty)
  }

  func testClearingTheGrantDropsPendingAndBlockedChanges() async throws {
    let data = try fixture()
    let (vault, _, _) = try makeVault()
    let grant = try authorize(data, vault)
    let selection = preview(record(data), grant: grant)
    let edit = try selection.write(.edit, input: data.correction)
    try SharedRecords.enqueue(edit, replacing: nil, vault: vault)
    try await SharedRecords.flush(vault: vault) { op, _ in
      throw DeviceClientError.operationError(op: op, status: 409, message: nil)
    }
    try SharedRecords.enqueue(selection.write(.delete, input: ""), replacing: nil, vault: vault)
    XCTAssertEqual(try SharedRecords.queue(vault: vault, grant: grant).pending, 1)
    XCTAssertEqual(try SharedRecords.queue(vault: vault, grant: grant).conflicts.count, 1)
    try SharedRecords.clear(vault: vault)
    XCTAssertTrue(try vault.keys("shared-write/").isEmpty)
    XCTAssertEqual(try SharedRecords.queue(vault: vault, grant: grant).pending, 0)
    XCTAssertTrue(try SharedRecords.queue(vault: vault, grant: grant).conflicts.isEmpty)
  }

  func testDeleteConflictAndRateLimitRequireNewConfirmation() async throws {
    let data = try fixture()
    let (vault, _, _) = try makeVault()
    let grant = try authorize(data, vault)
    let selection = preview(record(data), grant: grant)
    for status in [409, 429] {
      let deletion = try selection.write(.delete, input: "")
      XCTAssertEqual(try SharedRecords.queue(vault: vault, grant: grant).pending, 0)
      try SharedRecords.enqueue(deletion, replacing: nil, vault: vault)
      try await SharedRecords.flush(vault: vault) { op, raw in
        XCTAssertEqual(try JSONDecoder().decode(DeviceBody.self, from: raw)["action"], .string("record.delete"))
        throw DeviceClientError.operationError(op: op, status: status, message: nil)
      }
      try await SharedRecords.flush(vault: vault) { _, _ in
        XCTFail("A refused deletion cannot retry")
        return Self.accepted
      }
      XCTAssertTrue(try SharedRecords.queue(vault: vault, grant: grant).conflicts.isEmpty)
    }
  }

  func testHighlightUsesUTF16AndRejectsTruncatedOrSkeletonOriginals() throws {
    let data = try fixture()
    let grant = try XCTUnwrap(SharedRecordGrant(binding(data.enabled)))
    let original = record(data, body: "🎠走廊")
    let selection = preview(original, grant: grant)
    let mark = try selection.write(.mark, input: "", selection: NSRange(location: 2, length: 2), marked: true)
    XCTAssertEqual(mark.body["start"], .int(2))
    XCTAssertEqual(mark.body["end"], .int(4))
    XCTAssertEqual(mark.body["marked"], .bool(true))
    XCTAssertThrowsError(try selection.write(.mark, input: "", selection: NSRange(location: 1, length: 2)))
    XCTAssertThrowsError(try preview(record(data, truncated: true), grant: grant).write(.edit, input: data.correction))
    XCTAssertThrowsError(try preview(record(data, source: "mac.browser"), grant: grant).write(.edit, input: data.correction))
  }

  func testOfflineMixedDraftRequiresOrderedCompleteVersionsAndWithdrawsAfterAck() async throws {
    let data = try fixture()
    let (vault, _, _) = try makeVault()
    let grant = try authorize(data, vault)
    let first = record(data)
    var line = SpokenLine(id: UUID(), start: Date(), duration: 3, cluster: "fixture", me: true)
    line.text = "Check the hall."
    var talk = Conversation(id: UUID(), session: UUID())
    talk.admitted = true
    talk.lines = [line]
    try vault.put(talk, talk.key)
    let library = try Library(vault: vault)
    var receipt = try XCTUnwrap(line.upload(talk: talk, device: grant.device, existing: nil, now: Date())).delivery
    receipt.confirmed = true
    receipt.revision = "01JV0000000000000000000016"
    var ledger = PhoneLedger()
    ledger.deliveries[line.id] = receipt
    try vault.put(ledger, PhoneLedger.key(grant.hub))
    let payload: [String: Any] = ["date": "2026-12-02", "drafts": [
      ["id": "draft", "title": "Exhibit", "t_start": "2026-12-02T07:00:00Z",
       "excerpt": data.record.body, "description": "Different field", "record_ids": [line.recordID, first.id]]
    ]]
    let day = try JSONDecoder().decode(ComputerDay.self, from: JSONSerialization.data(withJSONObject: payload))
    let entry = ComputerEntry(canonicalDate: day.date, segment: try XCTUnwrap(day.drafts?.first), draft: true)
    var state = ComputerTimeline.Position(epoch: 1)
    try ComputerTimeline.saveDay(day, state: &state, vault: vault)
    try ComputerTimeline.save(state, vault)
    try vault.put(first, ComputerTimeline.originalKey(first.id, state))
    let target = SharedRecordTarget.segment(entry)
    let incomplete = SharedRecordPreview(target: target, originals: [first], grant: grant, access: state.access, cachedVersions: [:])
    XCTAssertThrowsError(try incomplete.write(.delete, input: ""))
    let complete = try await SharedRecordPreview.load(target, grant: grant, access: state.access, vault: vault,
                                                     send: nil, library: library)
    XCTAssertEqual(complete.originals.first?.body, line.syncText)
    XCTAssertFalse(try complete.changedInCache(vault))
    let deletion = try complete.write(.delete, input: "")
    XCTAssertEqual(deletion.body["expected_description"], .string(data.record.body))
    XCTAssertEqual(deletion.body["version_ids"], .array([.string(receipt.revision), .string(first.version)]))
    XCTAssertNil(deletion.body["description"])
    XCTAssertNotNil(try ComputerTimeline.readDay(day.date, state: state, vault: vault))
    try SharedRecords.enqueue(deletion, replacing: nil, vault: vault)
    try await SharedRecords.flush(vault: vault) { _, _ in Self.accepted }
    XCTAssertNotEqual(try ComputerTimeline.access(vault), state.access)
    XCTAssertNil(try ComputerTimeline.readDay(day.date, state: state, vault: vault))
    XCTAssertNil(try vault.load(ComputerOriginal.self, ComputerTimeline.originalKey(first.id, state)))
  }
}
