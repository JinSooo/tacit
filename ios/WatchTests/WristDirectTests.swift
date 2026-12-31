import CryptoKit
import Foundation
import XCTest
@testable import Tacit_Watch

func wristTestComputer() -> WristComputer {
  let publicKey = Curve25519.KeyAgreement.PrivateKey().publicKey
  return WristComputer(address: "10.0.0.1", hub: DeviceProtocol.hubID(for: publicKey), publicKey: publicKey.rawRepresentation,
                       device: "watch-abcdefgh", privateKey: Curve25519.KeyAgreement.PrivateKey().rawRepresentation)
}

final class WristDirectTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let key = SymmetricKey(size: .bits256)
  private var box: WristOutbox { WristOutbox(root: root, deviceKey: key) }

  override func setUpWithError() throws { _ = try WristTransfer.directory(root) }
  override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }

  private func sample(_ pcm: Data, to recipient: Data?) throws -> WristOutbox.Entry {
    let age = max(40.0, Double(pcm.count) / (2 * Double(WristTransfer.rate)) + 10)
    let draft = try WristDraft(box: box, start: Date().addingTimeInterval(-age), recipient: recipient)
    // Deliberately misalign file packets and transfer boundaries.
    for start in stride(from: 0, to: pcm.count, by: 29_128) {
      try draft.append(Data(pcm[start..<min(pcm.count, start + 29_128)]))
    }
    let item = try XCTUnwrap(draft.finish(interrupted: false))
    return try box.load(item.id)
  }

  func testDirectStoragePreservesQuietAudioWithoutChargingFullPCMForPauses() throws {
    let phone = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
    let desk = wristTestComputer()
    var raw = Data(count: 32_000)
    // One quiet frame surrounded by silence, then an incompressible packet
    // and a single trailing sample. All three must round-trip exactly.
    raw[27_201] = 1
    var seed: UInt32 = 42
    let random = Data((0..<32_000).map { _ in
      seed = seed &* 1_664_525 &+ 1_013_904_223
      return UInt8(seed >> 24)
    })
    XCTAssertNil(PCMDelta.pack(random, maxBytes: WristTransfer.maxBlock))
    let packets = [raw, random, Data([1, 0])]
    for recipient in [desk.recipient, phone, nil] {
      let draft = try WristDraft(box: box, start: .now, recipient: recipient)
      for packet in packets { try draft.append(packet) }
      let audio = try XCTUnwrap(draft.finish(interrupted: false))
      let file = box.file(audio.id)
      let saved = try XCTUnwrap(box.pending().entries.first { $0.id == audio.id })
      var restored = [Data]()
      try saved.audio.read(file) { restored.append($0) }
      XCTAssertEqual(restored, packets)
      let length = try Data(contentsOf: file).count
      if recipient == desk.recipient {
        XCTAssertLessThan(length, 33_000)
        XCTAssertThrowsError(try WristEnvelope(saved.audio, recipient: phone))
      } else {
        XCTAssertEqual(length, 64_002 + 3 * 32)
        XCTAssertNoThrow(try WristEnvelope(saved.audio, recipient: phone))
      }
    }
  }

  func testCompactDraftRecoversToLastCompletePacketAfterWriteError() throws {
    let desk = wristTestComputer()
    let first = Data(count: 32_000)
    let last = Data(repeating: 22, count: 6_718)
    for cut in [0, 3, 12, Int.max] {
      var storage = box
      storage.disk.write = { file, packet in
        if try file.offset() == 0 {
          try file.write(contentsOf: packet)
          return
        }
        try file.write(contentsOf: packet.prefix(cut))
        try file.synchronize()
        throw CocoaError(.fileWriteOutOfSpace)
      }
      let writer = try WristDraft(box: storage, start: .now, recipient: desk.recipient)
      try writer.append(first)
      XCTAssertThrowsError(try writer.append(last))
      let saved = try XCTUnwrap(writer.recover())
      let disk = try box.load(saved.id)
      XCTAssertTrue(disk.finished && disk.audio.interrupted)
      XCTAssertEqual(disk.recipient, desk.recipient)
      let file = box.file(saved.id)
      try disk.audio.checkFile(file)
      var audio = Data()
      try disk.audio.read(file) { audio.append($0) }
      XCTAssertEqual(audio, cut == Int.max ? first + last : first)
      XCTAssertEqual(disk.audio.localBytes, UInt64(try Data(contentsOf: file).count))
    }
  }

  func testCompactRecoveryNeverTrimsAnUnreadableCompleteBlock() throws {
    let writer = try WristDraft(box: box, start: .now, recipient: wristTestComputer().recipient)
    try writer.append(Data(count: 32_000))
    try writer.append(Data(repeating: 47, count: 32_000))
    let file = box.file(writer.entry.id)
    var bytes = try Data(contentsOf: file)
    bytes[bytes.count - 1] ^= 1
    try bytes.write(to: file)
    XCTAssertThrowsError(try writer.recover())
    XCTAssertEqual(try box.pending().unreadable, 1)
    XCTAssertEqual(try Data(contentsOf: file), bytes)
  }

  func testRestartNeverMistakesADamagedPacketLengthForAnUnfinishedWrite() throws {
    // A restart sees only the journal from before the first append. It has
    // neither an in-memory frame count nor a known-good length for the file.
    func interruptedDraft() throws -> UUID {
      let writer = try WristDraft(box: box, start: .now, recipient: wristTestComputer().recipient)
      try writer.append(Data(count: 32_000))
      try writer.append(Data(repeating: 47, count: 32_000))
      return writer.entry.id
    }
    let id = try interruptedDraft()
    let file = box.file(id)
    var bytes = try Data(contentsOf: file)
    XCTAssertLessThan(bytes.count, 32_000)
    bytes.replaceSubrange(0..<4, with: [0, 0, 0x7d, 0]) // plausible but false 32,000-byte packet
    try bytes.write(to: file)
    XCTAssertFalse(try box.load(id).finished)
    XCTAssertEqual(try box.load(id).audio.frames, 0)
    XCTAssertEqual(try box.pending().unreadable, 1)
    XCTAssertEqual(try Data(contentsOf: file), bytes)
    XCTAssertFalse(try box.load(id).finished)
  }

  func testExistingUnpackedDesktopRecordingIsNeverRewritten() throws {
    let desk = wristTestComputer()
    var old = WristManifest(start: .now)
    let pcm = Data(repeating: 5, count: 31_998)
    let packet = try old.seal(pcm)
    old.frames = pcm.count / 2
    old.blocks = 1
    _ = try WristTransfer.directory(box.folder(old.id))
    let file = box.file(old.id)
    try packet.write(to: file)
    try box.save(.init(audio: old, recipient: desk.recipient, scene: old.id, finished: true))
    let entry = try XCTUnwrap(box.pending().entries.first)
    XCTAssertNil(entry.audio.localBytes)
    var decoded = Data()
    try entry.audio.read(file) { decoded.append($0) }
    XCTAssertEqual(decoded, pcm)
    XCTAssertEqual(try Data(contentsOf: file), packet)
  }

  func testOnlyCompleteLosslessPacketsOfTheDeclaredSizeAreDecoded() throws {
    let pcm = Data(repeating: 20, count: WristTransfer.maxBlock)
    let packed = try XCTUnwrap(PCMDelta.pack(pcm, maxBytes: WristTransfer.maxBlock))
    XCTAssertEqual(PCMDelta.unpack(packed, maxBytes: WristTransfer.maxBlock), pcm)
    var invalid = packed
    invalid.replaceSubrange(0..<4, with: [255, 255, 255, 255])
    for bytes in [invalid, Data(packed.dropLast()), packed + Data([0])] {
      XCTAssertNil(PCMDelta.unpack(bytes, maxBytes: WristTransfer.maxBlock))
    }
  }

  func testLocalEndpointIsCanonicalAndNeverFollowsAnArbitraryURL() throws {
    XCTAssertEqual(try WristComputer.endpoint(" 192.168.1.15 ").absoluteString, "http://192.168.1.15:47824/v1/device")
    XCTAssertEqual(try WristComputer.endpoint("172.31.0.1:4321").port, 4321)
    for value in ["10.0.0", "1.1.1.1", "10.0.0.256", "172.32.1.1", "10.00.0.1", "10.0.0.1:0",
                  "169.254.1.2", "100.64.2.15", "0.0.0.0", "172.15.255.255",
                  "10.0.0.1:65536", "10.0.0.1@host", "http://10.0.0.1", "10.0.0.1/?", "10.0.0.1:80#x"] {
      XCTAssertThrowsError(try WristComputer.endpoint(value))
    }
  }

  func testRetentionOnlyRemovesTranscribedCopiesOfThisComputerAfterTheEnd() throws {
    let peer = wristTestComputer(), other = wristTestComputer(), disk = box
    try disk.select(peer)
    let first = try sample(Data(count: 32_000), to: peer.recipient)
    let end = first.audio.start.addingTimeInterval(first.audio.duration)
    let later = try sample(Data(count: 64_000), to: peer.recipient)
    let waiting = try sample(Data(count: 120), to: peer.recipient)
    let phone = try sample(Data(count: 120), to: Data(repeating: 8, count: 32))
    let unbound = try sample(Data(count: 120), to: nil)
    try disk.setUpload(.init(state: .ready), id: first.id, for: peer)
    try disk.setUpload(.init(state: .ready), id: later.id, for: peer)
    let entries = try disk.pending().entries
    let days = WristComputer.Policy(retention_days: 1, purge_before: nil, available: true)
    let keep = WristComputer.Policy(retention_days: 0, purge_before: nil, available: true)
    try disk.cleanPublished(entries, computer: peer, policy: keep, now: end.addingTimeInterval(1_000_000))
    try disk.cleanPublished(entries, computer: peer, policy: days, now: end.addingTimeInterval(86_399.9))
    try disk.select(other)
    XCTAssertThrowsError(try disk.cleanPublished(entries, computer: peer, policy: days, now: .distantFuture))
    try disk.cleanPublished(entries, computer: other, policy: days, now: .distantFuture)
    try disk.select(peer)
    withExtendedLifetime(WristOutbox.Capture(disk)) {
      do { try disk.cleanPublished(entries, computer: peer, policy: days, now: .distantFuture); XCTFail() }
      catch { }
    }
    XCTAssertEqual(try disk.pending().entries.count, 5)
    try disk.cleanPublished(entries, computer: peer, policy: days, now: end.addingTimeInterval(86_400.05))
    XCTAssertThrowsError(try disk.load(first.id))
    let saved = try disk.pending().entries
    XCTAssertEqual(saved.count, 4)
    try disk.setUpload(.init(state: .consent), id: later.id, for: peer)
    let cutoff = end.addingTimeInterval(600).formatted(.iso8601)
    let manual = WristComputer.Policy(retention_days: 0, purge_before: cutoff, available: true)
    try disk.cleanPublished(saved, computer: peer, policy: manual, now: .now)
    XCTAssertEqual(try disk.pending().entries.count, 4)
    try disk.setUpload(.init(state: .ready), id: later.id, for: peer)
    try disk.cleanPublished(try disk.pending().entries, computer: peer, policy: manual, now: .now)
    XCTAssertEqual(Set(try disk.pending().entries.map(\.id)), [waiting.id, phone.id, unbound.id])
  }

  func testOneSceneAcrossRollsAndResumeAfterAuthorizedCleanup() async throws {
    let disk = box, peer = wristTestComputer(), now = Date()
    try disk.select(peer)
    let origin = now.addingTimeInterval(-3 * 86_400)
    let writer = try WristWriter(box: disk, start: origin, recipient: peer.recipient, rate: 16_000,
                                 segmentFrames: 8_000) { _, _ in }
    let pcm = [Float](repeating: 0.125, count: 20_001)
    writer.accept(pcm, count: pcm.count, rate: 16_000, at: 0)
    let result = try await writer.finish(interrupted: true)
    XCTAssertNil(result.issue)
    let entries = try disk.pending().entries
    XCTAssertEqual(entries.map(\.audio.frames), [8000, 8000, 4001])
    XCTAssertEqual(Set(entries.map(\.id)).count, 3)
    XCTAssertTrue(entries.allSatisfy { $0.scene == writer.id && $0.recipient == peer.recipient })
    let last = try XCTUnwrap(entries.last)
    XCTAssertTrue(last.audio.interrupted)
    try disk.setUpload(.init(state: .ready), id: last.id, for: peer)
    try disk.cleanPublished(try disk.pending().entries, computer: peer,
                            policy: .init(retention_days: 1, purge_before: nil, available: true), now: now)
    XCTAssertThrowsError(try disk.load(last.id))
    let resumed = try WristDraft(box: disk, start: now, recipient: wristTestComputer().recipient, resumedFrom: last.id)
    XCTAssertEqual(resumed.entry.scene, writer.id)
    XCTAssertTrue(resumed.entry.recipient == peer.recipient)
    try resumed.append(Data(count: 512))
    _ = try resumed.finish(interrupted: false)
    let separate = try sample(Data(count: 120), to: peer.recipient)
    XCTAssertEqual(separate.scene, separate.id)
    XCTAssertNotEqual(separate.scene, writer.id)
  }

  @MainActor func testVerifiedAddressChangeUnblocksOnlyThatComputersDeferredRetry() throws {
    let disk = box, peer = wristTestComputer(), now = Date()
    try disk.select(peer)
    let memo = try sample(Data(count: 500), to: peer.recipient)
    var progress = WristUpload()
    for _ in 0..<5 { progress.advance(.retry, at: now) }
    try disk.setUpload(progress, id: memo.id, for: peer)
    let held = try sample(Data(count: 320), to: peer.recipient)
    try disk.setUpload(.init(state: .consent), id: held.id, for: peer)
    let queue = WristDesktopQueue()
    queue.network = WristNetwork { _, _ in throw WristComputer.Failure.connection }
    defer { queue.pause() }
    try queue.load(disk)
    let entries = try disk.pending().entries
    XCTAssertEqual(queue.run(entries, box: disk, at: now), now.addingTimeInterval(6 * 3600))
    XCTAssertNil(queue.sending)

    let other = wristTestComputer()
    try queue.select(other, box: disk)
    XCTAssertNil(queue.run(entries, box: disk, at: now))
    XCTAssertNil(queue.sending)
    let moved = WristComputer(address: "10.0.0.9", hub: peer.hub, publicKey: peer.publicKey,
                              device: peer.device, privateKey: peer.privateKey)
    try queue.select(moved, box: disk)
    XCTAssertNil(queue.run(entries, box: disk, at: now))
    XCTAssertEqual(queue.sending, memo.id, "A verified computer is reachable, even after a long offline period")
    XCTAssertEqual(try disk.load(held.id).upload?.state, .consent)
    XCTAssertEqual(try disk.load(memo.id).recipient, peer.recipient)
  }

  @MainActor func testClockCorrectionCannotPinTheDesktopQueueBehindAnOldPoll() throws {
    let disk = box, peer = wristTestComputer(), now = Date()
    try disk.select(peer)
    let memo = try sample(Data(count: 500), to: peer.recipient)
    let next = try sample(Data(count: 320), to: peer.recipient)
    var progress = WristUpload()
    progress.advance(.processing, at: now)
    try disk.setUpload(progress, id: memo.id, for: peer)
    let queue = WristDesktopQueue()
    queue.network = WristNetwork { _, _ in throw WristComputer.Failure.connection }
    defer { queue.pause() }
    try queue.load(disk)
    let entries = try disk.pending().entries
    XCTAssertEqual(queue.run(entries, box: disk, at: now), now.addingTimeInterval(6))
    XCTAssertNil(queue.sending)
    XCTAssertNil(queue.run(entries, box: disk, at: now.addingTimeInterval(-3600)))
    XCTAssertEqual(queue.sending, memo.id)
    XCTAssertNil(try disk.load(next.id).upload)
  }

  @MainActor func testRejectedConnectionPausesAcrossRestartsWithoutRerouting() async throws {
    let disk = box, peer = wristTestComputer()
    let entry = try sample(Data(count: 500), to: peer.recipient)
    let queue = WristDesktopQueue()
    try queue.select(peer, box: disk)
    queue.network = WristNetwork { _, _ in throw WristComputer.Failure.removed }
    XCTAssertNil(queue.run([entry], box: disk, at: Date()))
    for _ in 0..<100 where queue.sending != nil { try await Task.sleep(for: .milliseconds(5)) }
    XCTAssertEqual(try disk.computer()?.needsVerification, true)
    let restored = WristDesktopQueue()
    restored.network = WristNetwork { _, _ in XCTFail("No automatic retry while pairing requires review"); return Data() }
    try restored.load(disk)
    XCTAssertNil(restored.run([entry], box: disk, at: Date.distantFuture))
    XCTAssertNil(restored.sending)
    XCTAssertTrue(restored.computer?.recipient == peer.recipient)
    XCTAssertThrowsError(try disk.prepare(for: entry.id, recipient: Data(repeating: 1, count: 32), retention: 7))
    try restored.select(peer, box: disk)
    XCTAssertTrue(try disk.computer() == peer)
    XCTAssertEqual(try disk.pending().entries.count, 1)
  }

  func testPinnedCopyNeverChangesComputerOrFallsBackToPhone() async throws {
    let first = wristTestComputer(), second = wristTestComputer()
    let phone = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
    XCTAssertNil(try box.computer())
    try box.select(first)
    XCTAssertTrue(try box.computer() == first)
    let entry = try sample(Data(repeating: 3, count: 4800), to: first.recipient)
    XCTAssertThrowsError(try box.prepare(for: entry.id, recipient: phone, retention: 7))
    var consent = WristUpload()
    consent.manual = true
    try box.setUpload(consent, id: entry.id, for: first)
    try box.select(second)
    XCTAssertThrowsError(try box.setUpload(consent, id: entry.id, for: first))
    XCTAssertThrowsError(try box.setUpload(consent, id: entry.id, for: second))
    let network = WristNetwork { _, _ in XCTFail("A mismatched destination must not receive a request"); return Data() }
    do { _ = try await second.transfer(entry, from: box.file(entry.id), using: network); XCTFail() }
    catch WristComputer.Failure.changed {}
    let oldPhone = try sample(Data(count: 1000), to: phone)
    do { _ = try await second.transfer(oldPhone, from: box.file(oldPhone.id), using: network); XCTFail() }
    catch WristComputer.Failure.changed {}
    try box.select(nil)
    XCTAssertNil(try box.computer())
    XCTAssertEqual(try box.load(entry.id).upload?.manual, true)
    XCTAssertEqual(try box.pending().entries.count, 2)
    try Data(count: 25).write(to: root.appending(path: "destination.sealed"))
    XCTAssertThrowsError(try box.computer())
  }

  func testComputerRestartBetweenPartsRechecksTheFileAndRewindsPastThePacketTail() async throws {
    let peer = wristTestComputer()
    let limit = 16 * WristTransfer.rate
    var raw = Data(count: limit * 4 + 34)
    for index in stride(from: 0, to: raw.count, by: 157) {
      raw[index] = UInt8(truncatingIfNeeded: index)
    }
    var entry = try sample(raw, to: peer.recipient)
    entry.upload = WristUpload(state: .waiting, manual: true)
    var attempts = 0
    var offsets = [Int]()
    var received = Data()
    let result = try await peer.transfer(entry, from: box.file(entry.id)) { body in
      XCTAssertEqual(body["id"], .string(entry.id.uuidString.lowercased()))
      XCTAssertEqual(body["manual"], .bool(true))
      guard case let .int(offset)? = body["offset"] else {
        XCTAssertNil(body["packed"])
        XCTAssertNil(body["pcm"])
        attempts += 1
        return .init(state: "send", next: 0)
      }
      offsets.append(Int(offset))
      if attempts == 1, offset == limit {
        received.removeAll()
        return .init(state: "send", next: 0)
      }
      XCTAssertEqual(Int(offset) * 2, received.count)
      if case let .string(packed)? = body["packed"] {
        let bytes = try XCTUnwrap(DeviceProtocol.base64URLDecode(packed))
        received.append(try XCTUnwrap(PCMDelta.unpack(bytes, maxBytes: limit * 2)))
      } else if case let .string(pcm)? = body["pcm"] {
        received.append(try XCTUnwrap(DeviceProtocol.base64URLDecode(pcm)))
      } else { XCTFail("Expected an audio part") }
      if received.count == raw.count { return .init(state: "processing", next: nil) }
      return .init(state: "send", next: received.count / 2)
    }
    XCTAssertEqual(result, .processing)
    XCTAssertEqual(attempts, 2)
    XCTAssertEqual(offsets, [0, limit, 0, limit, 2 * limit])
    XCTAssertTrue(received == raw)
  }

  func testRestartStopsForConsentBacksOffOnRepeatedResetsAndRejectsOtherOffsets() async throws {
    let peer = wristTestComputer()
    let entry = try sample(Data(count: 90), to: peer.recipient)
    let file = box.file(entry.id)
    for (answer, expected) in [("needs_consent", WristUpload.State.consent), ("removed", .removed),
                               ("ready", .ready), ("send", .retry)] {
      var requests = 0
      let result = try await peer.transfer(entry, from: file) { body in
        requests += 1
        guard requests <= 4 else { throw WristComputer.Failure.invalid }
        if requests == 3 {
          XCTAssertNil(body["offset"])
          return .init(state: answer, next: answer == "send" ? 0 : nil)
        }
        if requests != 1 { XCTAssertEqual(body["offset"], .int(0)) }
        return .init(state: "send", next: 0)
      }
      XCTAssertEqual(result, expected)
      XCTAssertEqual(requests, expected == .retry ? 4 : 3)
    }
    do {
      _ = try await peer.transfer(entry, from: file) { body in
        .init(state: "send", next: body["offset"] == nil ? 0 : 1)
      }
      XCTFail("A nonzero misaligned offset is not a restart")
    } catch WristComputer.Failure.invalid {}
    XCTAssertNoThrow(try box.load(entry.id))
  }

  @MainActor func testIsolatedDesktop() async throws {
    guard let port = ProcessInfo.processInfo.environment["TACIT_WATCH_FIXTURE"].flatMap({ UInt16($0) }) else {
      throw XCTSkip("Run ios/verify-watch.ts with a loopback desktop and local speech models")
    }
    let network = WristNetwork()
    let broker = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)"))
    let destination = try await network.fetch(broker.appendingPathComponent("start"), nil)
    let address = String(decoding: destination, as: UTF8.self)
    let cancelled = try await WristComputer.begin(address, using: network)
    await cancelled.cancel(using: network)
    let pending = try await WristComputer.begin(address, using: network)
    let waiting = try await pending.finish(using: network)
    XCTAssertNil(waiting)
    _ = try await network.fetch(broker.appendingPathComponent("approve"), Data(pending.code.utf8))
    let paired = try await pending.finish(using: network)
    let peer = try XCTUnwrap(paired)
    try box.select(peer)
    let policy = try await peer.check(using: network)
    XCTAssertTrue(policy.available)
    let (bytes, response) = try await URLSession.shared.data(from: broker.appendingPathComponent("voice"))
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    let entry = try sample(bytes, to: peer.recipient)
    let file = box.file(entry.id)
    // Drive the app's actual queue, without a WCSession or starting the microphone.
    let courier = WatchCourier(recorder: WristRecorder(input: WristMicrophone()), box: box, session: nil)
    courier.setActive(true)
    defer { courier.setActive(false, background: true) }
    func waitFor(_ state: WristUpload.State) async throws {
      for _ in 0..<(bytes.count > 1_000_000 ? 1_800 : 220) {
        if courier.copies.first(where: { $0.id == entry.id })?.upload?.state == state { return }
        try await Task.sleep(for: .milliseconds(100))
      }
      XCTFail("The signed desktop decision did not reach the watch list: \(state)")
      throw WristComputer.Failure.connection
    }
    try await waitFor(.consent)
    XCTAssertFalse(try box.load(entry.id).upload?.manual == true)
    try courier.requestTranscription(entry.id)
    try await waitFor(.processing)
    courier.setActive(false, background: true)
    try await Task.sleep(for: .milliseconds(500))
    courier.setActive(true)
    try await waitFor(.ready)
    let approved = try box.load(entry.id)
    XCTAssertEqual(approved.upload?.manual, true)
    let repeated = try await peer.transfer(approved, from: file, using: network)
    XCTAssertEqual(repeated, .ready)
    var restored = Data()
    _ = try entry.audio.read(file) { restored.append($0) }
    XCTAssertTrue(restored == bytes)
    _ = try await network.fetch(broker.appendingPathComponent("verify"), nil)
  }
}
