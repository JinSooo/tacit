import CryptoKit
import Foundation
import XCTest
@testable import Tacit_Watch

final class WristRecipientTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let key = SymmetricKey(size: .bits256)
  private let phone = Curve25519.KeyAgreement.PrivateKey()
  private let other = Curve25519.KeyAgreement.PrivateKey()
  private var box: WristOutbox { WristOutbox(root: root, deviceKey: key) }
  private var recipient: Data { phone.publicKey.rawRepresentation }

  override func setUpWithError() throws { _ = try WristTransfer.directory(root) }
  override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }

  private func offlineParts() async throws -> [WristOutbox.Entry] {
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 16_000, segmentFrames: 8_000) { _, _ in }
    let pcm = [Float](repeating: 0.125, count: 16_000)
    writer.accept(pcm, count: pcm.count, rate: 16_000, at: 0)
    let saved = try await writer.finish(interrupted: false)
    XCTAssertNil(saved.issue)
    let items = try box.pending().entries
    XCTAssertEqual(items.map(\.audio.frames), [8_000, 8_000])
    return items
  }

  private func deliver(_ id: UUID) throws -> WristManifest {
    guard case .file(let data) = try box.prepare(for: id, recipient: recipient, retention: 7) else {
      throw WristTransfer.Failure.inaccessible
    }
    let opened = try WristTransfer.decode(WristEnvelope.self, from: data).open(using: phone)
    XCTAssertEqual(opened.id, id)
    return opened
  }

  func testClockRollbackCannotPostponeTheFirstReceiptProbeOrResendAudio() async throws {
    let memo = try await offlineParts()[0]
    let now = Date()
    guard case .file = try box.prepare(for: memo.id, recipient: recipient, retention: 7, at: now)
    else { return XCTFail("Expected initial file") }
    XCTAssertNil(try box.prepare(for: memo.id, recipient: recipient, retention: 7, at: now.addingTimeInterval(899)))
    let corrected = now.addingTimeInterval(-3_600)
    let reopened = WristOutbox(root: root, deviceKey: key)
    guard case .inquiry = try reopened.prepare(for: memo.id, recipient: recipient, retention: 7, at: corrected)
    else { return XCTFail("After a clock rollback send an inquiry, not a second recording") }
    XCTAssertNil(try reopened.prepare(for: memo.id, recipient: recipient, retention: 7, at: corrected.addingTimeInterval(3599)))
    guard case .inquiry = try reopened.prepare(for: memo.id, recipient: recipient, retention: 7,
                                              at: corrected.addingTimeInterval(3600))
    else { return XCTFail("Resume the normal one-hour backoff") }
  }

  #if targetEnvironment(simulator)
  @MainActor func testPhonePeer() async throws {
    guard let port = ProcessInfo.processInfo.environment["TACIT_PEER_FIXTURE"].flatMap(UInt16.init) else {
      throw XCTSkip("Run ios/verify-watch-phone.ts with both simulator test hosts")
    }
    let broker = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)"))
    let fetch = WristNetwork().fetch
    func read(_ name: String) async throws -> Data {
      for _ in 0..<15 {
        let data = try await fetch(broker.appendingPathComponent(name), nil)
        if !data.isEmpty { return data }
      }
      throw URLError(.timedOut)
    }

    // The phone is deliberately unknown until the offline capture has ended.
    let parts = try await offlineParts().sorted { $0.audio.start < $1.audio.start }
    guard parts.count == 2 else { return XCTFail("Expected two closed files") }
    let peer = try await read("recipient")
    XCTAssertEqual(peer.count, 32)
    for (index, entry) in parts.enumerated() {
      guard case .file(let metadata) = try box.prepare(for: entry.id, recipient: peer, retention: 7)
      else { return XCTFail("Missing sealed file") }
      _ = try await fetch(broker.appendingPathComponent("envelope-\(index)"), metadata)
      _ = try await fetch(broker.appendingPathComponent("file-\(index)"), Data(contentsOf: box.file(entry.id)))
    }
    // No WC file completion or initial receipt is available. On reopening,
    // ask about each part independently and wait for its authenticated reply.
    let digest = try await read("readback")
    let reopened = WristOutbox(root: root, deviceKey: key)
    XCTAssertEqual(try reopened.pending().entries.count, 2)
    var samples = Data()
    try parts[0].audio.read(reopened.file(parts[0].id)) { samples.append($0) }
    XCTAssertEqual(digest, Data(SHA256.hash(data: samples)))
    for (index, entry) in parts.enumerated() {
      let due = try XCTUnwrap(reopened.load(entry.id).dispatch.due)
      guard case .inquiry(let packet) = try reopened.prepare(for: entry.id, recipient: peer, retention: 7, at: due)
      else { return XCTFail("Expected inquiry instead of resending a recording") }
      _ = try await fetch(broker.appendingPathComponent("inquiry-\(index)"), packet)
      let reply = try await read("receipt-\(index)")
      let receipt = try WristTransfer.decode(WristReceipt.self, from: reply)
      XCTAssertEqual(receipt.id, entry.id)
      XCTAssertEqual(receipt.outcome, index == 0 ? .saved : .removed)
      XCTAssertEqual(try reopened.receive(receipt), index == 0)
    }
    XCTAssertEqual(try reopened.pending().entries.map(\.id), [parts[1].id])
    XCTAssertTrue(try reopened.load(parts[1].id).dispatch.removedOnPhone == true)
    XCTAssertNil(try reopened.prepare(for: parts[1].id, recipient: peer, retention: 7, manual: true))
    try await checkLiveRelay(broker: broker, read: read)
    _ = try await fetch(broker.appendingPathComponent("watch-finished"), Data([1]))
  }

  @MainActor private func checkLiveRelay(broker: URL, read: (String) async throws -> Data) async throws {
    let alreadyPresent = Set(try box.pending().entries.map(\.id))
    let input = SyntheticMic()
    let recorder = WristRecorder(input: input, thermalState: { .nominal })
    let courier = WatchCourier(recorder: recorder, box: box, session: nil)
    let fetch = WristNetwork().fetch
    var announced: WristOffer?
    courier.link.isCharging = { false }
    courier.link.announce = { announced = $0 }
    func wait(_ ready: () -> Bool) async throws {
      let deadline = ContinuousClock.now + .seconds(3)
      while !ready() {
        guard .now < deadline else { throw URLError(.timedOut) }
        try await Task.sleep(for: .milliseconds(10))
      }
    }
    func respond(_ name: String, _ reply: RecordingRelay) async throws {
      _ = try await fetch(broker.appendingPathComponent(name), reply.packet)
    }
    func inspect(_ stage: String) async throws {
      let question = RecordingRelay.read(try await read("inspect-" + stage))
      XCTAssertEqual(question, .inspect)
      try await respond("reply-" + stage, courier.link.answer(question))
    }
    courier.setActive(true)
    courier.press()
    try await wait { input.running }
    input.send(12_000)
    try await wait { recorder.phase == .recording }
    let source = try XCTUnwrap(announced)
    try await inspect("missing")
    try await inspect("initial")
    let reserve = RecordingRelay.read(try await read("reserve"))
    XCTAssertEqual(reserve, .reserve(source))
    try await respond("permit", courier.link.answer(reserve))
    let request = RecordingRelay.read(try await read("take"))
    guard case let .take(permit) = request else { return XCTFail("Expected takeover") }
    XCTAssertTrue(input.running)
    let answer = await request.deliver { challenge in
      do {
        try await respond("verify", challenge)
        return RecordingRelay.read(try await read("proof"))
      } catch { XCTFail("Handoff verification failed: \(error)"); return nil }
    } apply: { courier.link.answer($0) }
    XCTAssertEqual(answer, .accepted)
    XCTAssertFalse(input.running)
    try await respond("accepted", answer)
    for suffix in ["-lost", ""] {
      let resolve = RecordingRelay.read(try await read("resolve" + suffix))
      XCTAssertEqual(resolve, .resolve(permit))
      try await respond("resolved" + suffix, courier.link.answer(resolve))
      XCTAssertFalse(input.running)
    }
    try await wait { recorder.phase == .idle }
    courier.press()
    courier.press()
    XCTAssertEqual(recorder.phase, .idle)
    try await inspect("cancelled")
    let phoneStillRecording = try await read("phone-continues")
    XCTAssertEqual(phoneStillRecording, Data([1]))
    XCTAssertEqual(input.starts, 1)
    courier.press()
    try await wait { input.running }
    XCTAssertEqual(courier.link.answer(.inspect, ready: false), .transferred(source.session))
    input.send(12_000)
    try await wait { recorder.phase == .recording }
    let returned = try XCTUnwrap(announced)
    XCTAssertEqual(returned.returningFrom, source.session)
    try await respond("return-hint", .changed(returned))
    try await inspect("returned")
    let done = try await read("phone-finished")
    XCTAssertEqual(done, Data([1]))
    XCTAssertTrue(input.running)
    XCTAssertEqual(input.starts, 2)
    courier.press()
    try await wait { recorder.phase == .idle }
    let saved = try box.pending().entries.filter { !alreadyPresent.contains($0.id) }
    XCTAssertEqual(try saved.map { try $0.audio.read(box.file($0.id)).frames }, [4_000, 4_000])
  }
  #endif

  func testRestartBeforeSecondPrepareCannotSendOfflineTailToAnotherPhone() async throws {
    let parts = try await offlineParts()
    let first = try XCTUnwrap(parts.first)
    let tail = try XCTUnwrap(parts.last)
    _ = try deliver(first.id)
    // Simulate termination between WC submissions. No prepare, inventory
    // refresh or receipt has yet touched the second file.
    let reopened = WristOutbox(root: root, deviceKey: key)
    do {
      if case .file(let data) = try reopened.prepare(for: tail.id, recipient: other.publicKey.rawRepresentation, retention: 7) {
        let leaked = try WristTransfer.decode(WristEnvelope.self, from: data).open(using: other)
        let audio = try leaked.read(reopened.file(tail.id))
        return XCTFail("The replacement phone decrypted \(audio.frames) frames of the offline tail")
      }
      XCTFail("The replacement phone should be reported as changed")
    } catch WristTransfer.Failure.changedPhone {}
    XCTAssertNil(try reopened.load(tail.id).dispatch.due)
    XCTAssertEqual(try deliver(tail.id).frames, 8_000)
  }

  private func assertChanged(_ id: UUID, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertThrowsError(try box.prepare(for: id, recipient: other.publicKey.rawRepresentation, retention: 7, manual: true),
                         file: file, line: line) { error in
      guard case WristTransfer.Failure.changedPhone = error else {
        return XCTFail("Expected a phone change, got \(error)", file: file, line: line)
      }
    }
  }

  private func record(_ count: Int, after prior: UUID? = nil, recipient: Data? = nil,
                      interrupted: Bool = false) async throws -> UUID {
    let date = try prior.map {
      let audio = try box.load($0).audio
      return audio.start.addingTimeInterval(audio.duration + 7)
    } ?? Date(timeIntervalSince1970: 1_720_000_000)
    let writer = try WristWriter(box: box, start: date, recipient: recipient, rate: 16_000,
                                 segmentFrames: 4_096, resumedFrom: prior) { _, _ in }
    writer.accept([Float](repeating: 0.125, count: count), count: count, rate: 16_000, at: 0)
    let result = try await writer.finish(interrupted: interrupted)
    XCTAssertNil(result.issue)
    XCTAssertEqual(result.frames, Int64(count))
    return try XCTUnwrap(result.lastSaved)
  }

  func testOfflineResumeKeepsFirstPhoneAfterReceiptAndRelaunch() async throws {
    let prior = try await record(2_000, interrupted: true)
    let resumed = try await record(3_000, after: prior)
    XCTAssertEqual(try box.load(resumed).audio.resumedFrom, prior)
    let sent = try deliver(prior)
    XCTAssertTrue(try box.receive(sent.receipt(.saved)))
    let reopened = WristOutbox(root: root, deviceKey: key)
    XCTAssertEqual(try reopened.pending().entries.map(\.id), [resumed])
    do {
      if case .file(let packet) = try reopened.prepare(for: resumed, recipient: other.publicKey.rawRepresentation,
                                                       retention: 7, manual: true) {
        let opened = try WristTransfer.decode(WristEnvelope.self, from: packet).open(using: other)
        let leaked = try opened.read(reopened.file(resumed))
        return XCTFail("A replacement phone decrypted \(leaked.frames) resumed frames")
      }
      XCTFail("Expected a changed phone")
    } catch WristTransfer.Failure.changedPhone {}
    XCTAssertFalse(try reopened.load(resumed).dispatch.submitted)
    XCTAssertThrowsError(try reopened.receive(box.load(resumed).audio.receipt(.saved)))
    let received = try deliver(resumed)
    XCTAssertEqual(received.frames, 3_000)
    XCTAssertNotNil(sent.interruption)
    XCTAssertEqual(received.resumedFrom, sent.id)
    XCTAssertEqual(received.start.timeIntervalSince(sent.start) - sent.duration, 7, accuracy: 0.0001)
    XCTAssertNil(received.interruption)
  }

  func testMultipleOfflineResumesKeepOneRecipientAcrossOrdinaryCuts() async throws {
    let a = try await record(9_000, interrupted: true)
    let b = try await record(5_000, after: a, interrupted: true)
    let c = try await record(8_500, after: b)
    let parts = try box.pending().entries
    XCTAssertEqual(parts.map(\.audio.frames), [4_096, 4_096, 808, 4_096, 904, 4_096, 4_096, 308])
    XCTAssertEqual(parts.compactMap(\.audio.resumedFrom), [a, b])
    XCTAssertEqual(parts.filter(\.audio.interrupted).map(\.id), [a, b])
    XCTAssertEqual(parts.last?.id, c)
    XCTAssertNil(try box.prepare(for: c, recipient: recipient, retention: 7, recording: true))
    XCTAssertTrue(try box.pending().entries.allSatisfy { $0.recipient == nil })
    XCTAssertNil(try box.prepare(for: c, recipient: recipient, retention: 7, fileSlot: false))
    let reopened = try box.pending().entries
    XCTAssertEqual(reopened.filter { $0.recipient == recipient }.count, parts.count)
    for part in reopened {
      XCTAssertFalse(part.dispatch.submitted)
      assertChanged(part.id)
    }
  }

  func testManualResumeUsesTheBoundRecipientEvenIfThePhoneChangedWhilePaused() async throws {
    let prior = try await record(5_000, interrupted: true)
    let first = try XCTUnwrap(box.pending().entries.first)
    let head = try deliver(first.id)
    XCTAssertTrue(try box.receive(head.receipt(.saved)))
    let last = try await record(9_000, after: prior, recipient: other.publicKey.rawRepresentation)
    let entries = try box.pending().entries
    XCTAssertEqual(entries.map(\.audio.frames), [904, 4_096, 4_096, 808])
    XCTAssertEqual(entries.last?.id, last)
    XCTAssertEqual(entries.compactMap(\.audio.resumedFrom), [prior])
    for entry in entries {
      XCTAssertEqual(entry.recipient, recipient)
      assertChanged(entry.id)
      XCTAssertEqual(try deliver(entry.id).frames, entry.audio.frames)
    }
  }

  func testPhoneDiscoveredAtManualResumeCannotSplitAnUnboundTake() async throws {
    let prior = try await record(2_000, interrupted: true)
    let last = try await record(5_000, after: prior, recipient: other.publicKey.rawRepresentation)
    XCTAssertNil(try box.prepare(for: last, recipient: other.publicKey.rawRepresentation,
                                 retention: 7, recording: true))
    XCTAssertTrue(try box.pending().entries.allSatisfy { $0.recipient == nil })
    let sent = try deliver(prior)
    XCTAssertTrue(try box.receive(sent.receipt(.saved)))
    let parts = try box.pending().entries
    XCTAssertEqual(parts.map(\.audio.frames), [4_096, 904])
    for part in parts { assertChanged(part.id) }
  }

  func testResumeWithUnavailableBindingPreservesOriginalAndNeverStartsANewGroup() async throws {
    let prior = try await record(5_000, interrupted: true)
    let group = try XCTUnwrap(box.load(prior).recording)
    let binding = root.appending(path: "\(group).phone")
    _ = try deliver(group)
    let valid = try Data(contentsOf: binding)
    let original = try Data(contentsOf: box.file(prior))
    try FileManager.default.removeItem(at: binding)
    XCTAssertThrowsError(try WristWriter(box: box, start: .now, recipient: other.publicKey.rawRepresentation,
                                         rate: 16_000, resumedFrom: prior) { _, _ in })
    XCTAssertFalse(FileManager.default.fileExists(atPath: binding.path))
    XCTAssertEqual(try Data(contentsOf: box.file(prior)), original)
    try valid.write(to: binding)
    XCTAssertEqual(try box.pending().entries.map(\.id), [group, prior])
    assertChanged(prior)
    XCTAssertEqual(try deliver(prior).frames, 904)
  }

  func testReceiptDuringPauseAllowsOnlyTheOriginalPhoneForTheLiveResume() async throws {
    let live = box
    let writer = try WristWriter(box: live, start: .now, recipient: nil, rate: 16_000) { _, _ in }
    writer.accept([0.125], count: 1, rate: 16_000, at: 0)
    let saved = try await writer.finish(interrupted: true)
    let prior = try XCTUnwrap(saved.lastSaved)
    let sent = try deliver(prior)
    XCTAssertTrue(try live.receive(sent.receipt(.saved)))
    XCTAssertTrue(try live.pending().entries.isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: live.folder(prior).path))
    // A failed automatic attempt has no new lastSaved. A subsequent tap
    // still refers to the acknowledged interruption.
    let empty = try WristWriter(box: live, start: .now, recipient: nil, rate: 16_000, resumedFrom: prior) { _, _ in }
    let cancelled = try await empty.finish(interrupted: true)
    XCTAssertNil(cancelled.lastSaved)
    XCTAssertNil(cancelled.interruption)
    XCTAssertTrue(try live.pending().entries.isEmpty)
    let resumed = try WristWriter(box: live, start: .now, recipient: other.publicKey.rawRepresentation,
                                  rate: 16_000, resumedFrom: prior) { _, _ in }
    resumed.accept([0.25], count: 1, rate: 16_000, at: 0)
    _ = try await resumed.finish(interrupted: false)
    assertChanged(resumed.id)
    XCTAssertEqual(try deliver(resumed.id).resumedFrom, prior)
    XCTAssertThrowsError(try WristWriter(box: live, start: .now, recipient: recipient,
                                         rate: 16_000, resumedFrom: UUID()) { _, _ in })
  }

  func testRecoveredSingleAndCrashedResumeKeepOneRecipientAndSeparateEvents() throws {
    let prior: UUID
    do {
      let old = try WristDraft(box: box, start: .now, recipient: nil)
      try old.append(Data(repeating: 5, count: 3_200))
      prior = old.entry.id
    }
    let recovered = try XCTUnwrap(box.pending().entries.first)
    XCTAssertNil(recovered.recording)
    let firstEvent = try XCTUnwrap(recovered.audio.interruption)
    let original = try Data(contentsOf: box.file(prior))
    var full = box
    let write = full.disk.writeMetadata
    full.disk.writeMetadata = { data, url in
      if url.lastPathComponent == "memo.sealed" { throw CocoaError(.fileWriteOutOfSpace) }
      try write(data, url)
    }
    XCTAssertThrowsError(try WristDraft(box: full, start: .now, recipient: nil, resumedFrom: prior))
    XCTAssertEqual(try box.pending().entries.map(\.id), [prior])
    XCTAssertNil(try box.load(prior).recording)
    let resumed: UUID
    do {
      let next = try WristDraft(box: box, start: .now, recipient: nil, resumedFrom: prior)
      try next.append(Data(repeating: 8, count: 4_000))
      resumed = next.entry.id
    }
    XCTAssertEqual(try Data(contentsOf: box.file(prior)), original)
    let sent = try deliver(prior)
    XCTAssertEqual(sent.interruption, firstEvent)
    XCTAssertTrue(try box.receive(sent.receipt(.saved)))
    XCTAssertTrue(try box.pending(recoverDrafts: false).entries.isEmpty)
    let repaired = try XCTUnwrap(box.pending().entries.first)
    XCTAssertEqual(repaired.id, resumed)
    XCTAssertEqual(repaired.recipient, recipient)
    XCTAssertNotEqual(try XCTUnwrap(repaired.audio.interruption), firstEvent)
    assertChanged(resumed)
    let delivered = try deliver(resumed)
    XCTAssertEqual(delivered.resumedFrom, prior)
    XCTAssertEqual(delivered.interruption, repaired.audio.interruption)
    XCTAssertEqual(try delivered.read(box.file(resumed)).frames, 2_000)
  }

  func testSubmittedLegacyInterruptionKeepsItsJournalAndOriginalRecipient() async throws {
    let prior = try await record(2_000)
    var legacy = try box.load(prior)
    legacy.audio.interrupted = true // Old v1 journals had no group or event UUID.
    try box.save(legacy)
    let sent = try deliver(prior)
    XCTAssertNil(sent.interruption)
    let journal = box.folder(prior).appending(path: "memo.sealed")
    let published = try Data(contentsOf: journal)
    let last = try await record(5_000, after: prior, recipient: other.publicKey.rawRepresentation)
    XCTAssertEqual(try Data(contentsOf: journal), published)
    XCTAssertTrue(try box.receive(sent.receipt(.saved)))
    let resumed = try box.pending().entries
    XCTAssertEqual(resumed.map(\.audio.frames), [4_096, 904])
    XCTAssertEqual(resumed.last?.id, last)
    for part in resumed {
      assertChanged(part.id)
      XCTAssertEqual(try deliver(part.id).frames, part.audio.frames)
    }
  }

  func testAcknowledgingOrCancellingTheFirstPartCannotReleaseTheTail() async throws {
    for acknowledged in [true, false] {
      let parts = try await offlineParts()
      let head = try XCTUnwrap(parts.first)
      let tail = try XCTUnwrap(parts.last)
      let sent = try deliver(head.id)
      XCTAssertEqual(try box.load(tail.id).recipient, recipient)
      XCTAssertNil(try box.load(tail.id).dispatch.due)
      // Inheriting a recipient is not a submission or a receipt.
      XCTAssertThrowsError(try box.receive(tail.audio.receipt(.saved)))
      if acknowledged { XCTAssertTrue(try box.receive(sent.receipt(.saved))) }
      else { try box.removeLocalCopy(head.id, excluding: nil) }
      XCTAssertEqual(try box.pending().entries.map(\.id), [tail.id])
      assertChanged(tail.id)
      let delivered = try deliver(tail.id)
      XCTAssertTrue(try box.receive(delivered.receipt(.saved)))
      XCTAssertTrue(try box.pending().entries.isEmpty)
      XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: root.path).isEmpty)
    }
  }

  func testBusySlotCanBindTailFirstWithoutCapturingAnotherMemoAtTheSameTime() async throws {
    let parts = try await offlineParts()
    let first = try XCTUnwrap(parts.first)
    let tail = try XCTUnwrap(parts.last)
    XCTAssertThrowsError(try box.prepare(for: tail.id, recipient: Data(), retention: 7, fileSlot: false))
    XCTAssertNil(try box.load(first.id).recipient)
    XCTAssertNil(try box.prepare(for: tail.id, recipient: recipient, retention: 7, fileSlot: false))
    XCTAssertNil(try box.load(first.id).dispatch.due)
    XCTAssertNil(try box.load(tail.id).dispatch.due)
    assertChanged(first.id)
    let independent = try WristDraft(box: box, start: tail.audio.start, recipient: nil)
    try independent.append(Data(repeating: 42, count: 800))
    let single = try XCTUnwrap(independent.finish(interrupted: false))
    guard case .file(let data) = try box.prepare(for: single.id, recipient: other.publicKey.rawRepresentation, retention: 7)
    else { return XCTFail("An unrelated legacy-style memo must remain independent") }
    XCTAssertEqual(try WristTransfer.decode(WristEnvelope.self, from: data).open(using: other).id, single.id)
    XCTAssertEqual(try deliver(first.id).frames, 8_000)
  }

  func testManualLaterPartBindsEveryCutWithoutRedirectingAnOverlappingRecording() async throws {
    let start = Date(timeIntervalSince1970: 1_720_000_000)
    func record() async throws -> UUID {
      let writer = try WristWriter(box: box, start: start, recipient: nil, rate: 16_000, segmentFrames: 8_000) { _, _ in }
      writer.accept([Float](repeating: 0.25, count: 25_600), count: 25_600, rate: 16_000, at: 0)
      _ = try await writer.finish(interrupted: false)
      return writer.id
    }
    _ = try await record()
    let parts = try box.pending().entries
    XCTAssertEqual(parts.map(\.audio.frames), [8_000, 8_000, 8_000, 1_600])
    let last = try XCTUnwrap(parts.last)
    let separate = try await record()
    guard case .file = try box.prepare(for: last.id, recipient: recipient, retention: 7, manual: true)
    else { return XCTFail("A user may select the last part first") }
    try box.transportFailed(last.id)
    for part in parts { assertChanged(part.id) }
    let due = try XCTUnwrap(box.load(last.id).dispatch.due)
    guard case .inquiry(let check) = try box.prepare(for: last.id, recipient: recipient, retention: 7, at: due)
    else { return XCTFail("Only the original phone may receive a retry inquiry") }
    XCTAssertEqual(try WristTransfer.decode(WristInquiry.self, from: check).envelope.open(using: phone).id, last.id)
    guard case .file(let data) = try box.prepare(for: separate, recipient: other.publicKey.rawRepresentation, retention: 7)
    else { return XCTFail("Identical recording times must not imply a shared phone") }
    XCTAssertEqual(try WristTransfer.decode(WristEnvelope.self, from: data).open(using: other).id, separate)
  }

  func testDraftRemainsBoundAfterBackgroundAcknowledgmentAndDamagedRecovery() async throws {
    let durable = expectation(description: "One sealed part and a durable draft")
    do {
      let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 16_000, segmentFrames: 32_000) { _, event in
        if case .saved(48_000) = event { durable.fulfill() }
      }
      writer.accept([Float](repeating: 0.125, count: 53_248), count: 53_248, rate: 16_000, at: 0)
      await fulfillment(of: [durable], timeout: 5)
      // Process exit leaves the second journal unfinished.
    }
    let ready = try box.pending(recoverDrafts: false).entries
    XCTAssertEqual(ready.count, 1)
    let head = try deliver(XCTUnwrap(ready.first).id)
    XCTAssertTrue(try box.receive(head.receipt(.saved)))
    XCTAssertTrue(try box.pending(recoverDrafts: false).entries.isEmpty)
    let ids = try FileManager.default.contentsOfDirectory(atPath: root.path).compactMap(UUID.init(uuidString:))
    let tail = try XCTUnwrap(ids.first)
    XCTAssertFalse(try box.load(tail).finished)
    XCTAssertThrowsError(try box.prepare(for: tail, recipient: recipient, retention: 7))

    let file = box.file(tail)
    let original = try Data(contentsOf: file)
    var damaged = original
    damaged[damaged.count - 1] ^= 1
    try damaged.write(to: file)
    XCTAssertEqual(try box.pending().damaged, [tail])
    XCTAssertEqual(try Data(contentsOf: file), damaged)
    try original.write(to: file)
    let recovered = try XCTUnwrap(box.pending().entries.first)
    XCTAssertTrue(recovered.audio.interrupted)
    XCTAssertEqual(recovered.recipient, recipient)
    assertChanged(tail)
    XCTAssertEqual(try deliver(tail).frames, 16_000)
  }

  func testStorageFailureBeforeOrAfterBindingNeverAuthorizesAnUncommittedFile() async throws {
    let parts = try await offlineParts()
    let first = try XCTUnwrap(parts.first)
    let tail = try XCTUnwrap(parts.last)
    var full = box
    full.disk.writeMetadata = { _, _ in throw CocoaError(.fileWriteOutOfSpace) }
    XCTAssertThrowsError(try full.prepare(for: first.id, recipient: recipient, retention: 7))
    XCTAssertNil(try box.load(first.id).recipient)
    XCTAssertNil(try box.load(first.id).dispatch.due)
    let write = box.disk.writeMetadata
    full.disk.writeMetadata = { data, url in
      if url.lastPathComponent == "memo.sealed" { throw CocoaError(.fileWriteOutOfSpace) }
      try write(data, url)
    }
    XCTAssertThrowsError(try full.prepare(for: first.id, recipient: recipient, retention: 7))
    XCTAssertNil(try box.load(first.id).dispatch.due)
    XCTAssertThrowsError(try box.receive(first.audio.receipt(.saved)))
    assertChanged(tail.id)
    XCTAssertEqual(try deliver(tail.id).frames, 8_000)
  }

  func testUnavailableOrCorruptBindingCannotBeRecreatedAsUnbound() async throws {
    let parts = try await offlineParts()
    let first = try XCTUnwrap(parts.first)
    let tail = try XCTUnwrap(parts.last)
    let binding = root.appending(path: "\(first.id).phone")
    do {
      let locked = try FileHandle(forReadingFrom: binding)
      defer { try? locked.close() }
      XCTAssertEqual(flock(locked.fileDescriptor, LOCK_EX | LOCK_NB), 0)
      XCTAssertThrowsError(try box.prepare(for: first.id, recipient: recipient, retention: 7))
      XCTAssertNil(try box.load(first.id).recipient)
    }

    let sent = try deliver(first.id)
    XCTAssertTrue(try box.receive(sent.receipt(.saved)))
    let valid = try Data(contentsOf: binding)
    XCTAssertNil(valid.range(of: recipient))
    try FileManager.default.removeItem(at: binding)
    XCTAssertThrowsError(try box.prepare(for: tail.id, recipient: other.publicKey.rawRepresentation, retention: 7))
    XCTAssertFalse(FileManager.default.fileExists(atPath: binding.path))
    var damaged = valid
    damaged[damaged.count - 1] ^= 1
    try damaged.write(to: binding)
    XCTAssertThrowsError(try box.prepare(for: tail.id, recipient: other.publicKey.rawRepresentation, retention: 7))
    XCTAssertEqual(try box.pending().damaged, [tail.id])
    XCTAssertEqual(try Data(contentsOf: binding), damaged)
    try valid.write(to: binding)
    assertChanged(tail.id)
    XCTAssertEqual(try deliver(tail.id).frames, 8_000)
  }

  func testFailedFirstCutKeepsTheAuthenticatedPrefixAndPublishesNoSibling() async throws {
    var full = box
    let write = box.disk.writeMetadata
    full.disk.writeMetadata = { data, url in
      if url.pathExtension == "phone" { throw CocoaError(.fileWriteOutOfSpace) }
      try write(data, url)
    }
    let writer = try WristWriter(box: full, start: .now, recipient: nil, rate: 16_000, segmentFrames: 8_000) { _, _ in }
    writer.accept([Float](repeating: 0.125, count: 16_000), count: 16_000, rate: 16_000, at: 0)
    let result = try await writer.finish(interrupted: false)
    XCTAssertEqual(result.issue, .storage)
    XCTAssertEqual(result.frames, 8_000)
    let queue = try box.pending()
    XCTAssertEqual(queue.entries.map(\.id), [writer.id])
    XCTAssertTrue(try XCTUnwrap(queue.entries.first).audio.interrupted)
    XCTAssertEqual(try deliver(writer.id).frames, 8_000)
    assertChanged(writer.id)
  }
}
