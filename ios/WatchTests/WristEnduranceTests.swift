import CryptoKit
import Foundation
import XCTest
@testable import Tacit_Watch

/// Replay synthetic samples through the real converter, encryption, sync and
/// recovery paths. The source waits for durable progress instead of overrunning
/// the same bounded queue used by the microphone. No audio session is opened.
final class WristEnduranceTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let key = SymmetricKey(size: .bits256)
  private var box: WristOutbox { WristOutbox(root: root, deviceKey: key) }

  override func setUpWithError() throws { _ = try WristTransfer.directory(root) }
  override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }

  func testShortSilenceAtStopSurvivesConversionAndNeverCreatesSilentOnlyMemo() async throws {
    let rate = 48_000.0
    for interrupted in [false, true] {
      let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: rate) { _, _ in }
      let voice = [Float](repeating: 0.125, count: 12_000)
      let pause = [Float](repeating: 0, count: 24_000)
      writer.accept(voice, count: voice.count, rate: rate, at: 0)
      writer.accept(pause, count: pause.count, rate: rate, at: Int64(voice.count))
      _ = try await writer.finish(interrupted: interrupted)
      let entry = try box.load(writer.id)
      var samples = Data()
      try entry.audio.read(box.file(entry.id)) { samples.append($0) }
      XCTAssertEqual(entry.audio.frames, 12_000, accuracy: 1)
      XCTAssertTrue(samples.prefix(4_000).contains(where: { $0 != 0 }))
      XCTAssertEqual(samples.suffix(8_000), Data(repeating: 0, count: 8_000))
      XCTAssertEqual(entry.audio.interrupted, interrupted)
    }
    let silent = try WristWriter(box: box, start: .now, recipient: nil, rate: rate) { _, _ in }
    silent.accept([Float](repeating: 0, count: 24_000), count: 24_000, rate: rate, at: 0)
    _ = try await silent.finish(interrupted: false)
    XCTAssertEqual(try box.pending().entries.count, 2)
    XCTAssertFalse(FileManager.default.fileExists(atPath: box.folder(silent.id).path))
  }

  func testLegacyDaySizeAndInconsistentByteCounts() throws {
    var audio = WristManifest(start: .now)
    audio.frames = 86_400 * WristTransfer.rate
    audio.blocks = 86_401
    let bytes = UInt64(audio.frames) * 2 + UInt64(audio.blocks) * 32
    XCTAssertGreaterThan(audio.frames, Int(Int32.max) / 2)
    XCTAssertGreaterThan(bytes, UInt64(Int32.max))
    let file = root.appending(path: "sparse-size-only")
    try Data().write(to: file)
    let handle = try FileHandle(forWritingTo: file)
    defer { try? handle.close() }
    try handle.truncate(atOffset: bytes)
    try audio.checkFile(file)
    try handle.truncate(atOffset: bytes - 1)
    XCTAssertThrowsError(try audio.checkFile(file))
    try handle.truncate(atOffset: bytes + 1)
    XCTAssertThrowsError(try audio.checkFile(file))
    audio.frames = Int.max
    audio.blocks = 1
    XCTAssertThrowsError(try audio.check())
  }

  func testExactBoundaryAndOneSampleOverHaveNoPhantomOrMissingFile() async throws {
    for extra in [0, 1] {
      let folder = try WristTransfer.directory(root.appending(path: String(extra)))
      let box = WristOutbox(root: folder, deviceKey: key)
      let part = 8_191
      let start = Date(timeIntervalSince1970: 1_720_000_000)
      let writer = try WristWriter(box: box, start: start, recipient: nil, rate: 16_000, segmentFrames: part) { _, _ in }
      let input = (0..<(3 * part + extra)).map { Int16($0) }
      let audio = input.map { Float($0) / 32768 }
      writer.accept(audio, count: audio.count, rate: 16_000, at: 0)
      let saved = try await writer.finish(interrupted: false)
      let entries = try box.pending().entries
      XCTAssertEqual(entries.map(\.audio.frames), [part, part, part] + (extra == 1 ? [1] : []))
      XCTAssertEqual(saved.frames, Int64(audio.count))
      XCTAssertEqual(saved.lastSaved, entries.last?.id)
      XCTAssertNil(saved.interruption)
      XCTAssertTrue(entries.allSatisfy { !$0.audio.interrupted && $0.audio.interruption == nil })
      XCTAssertEqual(Set(entries.map(\.id)).count, 3 + extra)
      var pcm = Data()
      for entry in entries {
        XCTAssertEqual(entry.audio.start, start.addingTimeInterval(Double(pcm.count) / 32_000))
        try entry.audio.read(box.file(entry.id)) { pcm.append($0) }
      }
      XCTAssertEqual(pcm, input.withUnsafeBytes { Data($0) })
    }
  }

  func testConversionDoesNotResetOrDuplicateFramesAtCuts() async throws {
    let samples = (0..<48_001).map { Float($0 % 2003 - 1001) / 2048 }
    func convert(part: Int) async throws -> Data {
      let folder = try WristTransfer.directory(root.appending(path: String(part)))
      let box = WristOutbox(root: folder, deviceKey: key)
      let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 48_000, segmentFrames: part) { _, _ in }
      writer.accept(samples, count: samples.count, rate: 48_000, at: 0)
      let pause = [Float](repeating: 0, count: 12_000)
      writer.accept(pause, count: pause.count, rate: 48_000, at: Int64(samples.count))
      writer.accept(samples, count: samples.count, rate: 48_000, at: Int64(samples.count + pause.count))
      let result = try await writer.finish(interrupted: true)
      var pcm = Data()
      let entries = try box.pending().entries
      XCTAssertTrue(try XCTUnwrap(entries.last).audio.interrupted)
      XCTAssertFalse(entries.dropLast().contains(where: \.audio.interrupted))
      for entry in entries { try entry.audio.read(box.file(entry.id)) { pcm.append($0) } }
      XCTAssertEqual(result.frames, Int64(pcm.count / 2))
      XCTAssertEqual(result.frames, 36_001, accuracy: 1)
      return pcm
    }
    let split = try await convert(part: 4_037)
    let continuous = try await convert(part: WristWriter.segmentFrames)
    XCTAssertEqual(split, continuous)
  }

  func testInterruptionDuringConverterFlushMarksTheLastPartAtAnExactBoundary() async throws {
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 48_000, segmentFrames: 8_000) { _, _ in }
    writer.accept([Float](repeating: 0.25, count: 48_000), count: 48_000, rate: 48_000, at: 0)
    let result = try await writer.finish(interrupted: true)
    XCTAssertEqual(result.frames, 16_000)
    let parts = try box.pending().entries
    XCTAssertEqual(parts.map(\.audio.frames), [8_000, 8_000])
    XCTAssertEqual(parts.map(\.audio.interrupted), [false, true])
    XCTAssertEqual(parts.compactMap(\.audio.interruption), [try XCTUnwrap(result.interruption)])
  }

  func testWriteFailureKeepsOnlyAuthenticatedPacketsAndNeverResendsTail() async throws {
    for whole in [false, true] {
      let folder = try WristTransfer.directory(root.appending(path: String(whole)))
      var box = WristOutbox(root: folder, deviceKey: key)
      box.disk.write = { handle, packet in
        // The first segment starts with a short packet. A later segment
        // reaches this offset after exactly one complete second.
        if try handle.offset() == 32_032 {
          try handle.write(contentsOf: whole ? packet : Data(packet.prefix(7)))
          throw CocoaError(.fileWriteOutOfSpace)
        }
        try handle.write(contentsOf: packet)
        try handle.synchronize()
      }
      let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 16_000, segmentFrames: 32_000) { _, _ in }
      let samples = (0..<65_536).map { Int16(truncatingIfNeeded: $0) }
      writer.accept(samples.map { Float($0) / 32768 }, count: samples.count, rate: 16_000, at: 0)
      let result = try await writer.finish(interrupted: false)
      let expected = whole ? 64_000 : 48_000
      XCTAssertEqual(result.issue, .storage)
      XCTAssertEqual(result.frames, Int64(expected))
      let entries = try box.pending().entries
      XCTAssertEqual(entries.map(\.audio.interrupted), [false, true])
      XCTAssertEqual(entries.compactMap(\.audio.interruption), [try XCTUnwrap(result.interruption)])
      XCTAssertEqual(entries.map(\.audio.frames), [32_000, expected - 32_000])
      var pcm = Data()
      for entry in entries { try entry.audio.read(box.file(entry.id)) { pcm.append($0) } }
      XCTAssertEqual(pcm, samples.withUnsafeBytes { Data($0.prefix(expected * 2)) })
    }
  }

  // Keep multi-gigabyte stress fixtures out of the regular test suite.
  // Run on Simulator with OTHER_SWIFT_FLAGS='$(inherited) -D WRIST_ENDURANCE'
  // and SWIFT_OPTIMIZATION_LEVEL=-O. Each test removes its own fixture.
  #if WRIST_ENDURANCE && targetEnvironment(simulator)
  private final class Progress: @unchecked Sendable {
    let ready = NSCondition()
    var written: Int64 = 0
    var issue: WristWriter.Issue?

    func receive(_ event: WristWriter.Event) {
      ready.lock()
      defer { ready.broadcast(); ready.unlock() }
      switch event {
      case .saved(let frames): written = Int64(frames)
      case .failed(let reason): issue = reason
      case .sealed: break
      }
    }

    func wait(until target: Int64) throws {
      let deadline = Date().addingTimeInterval(15)
      ready.lock()
      defer { ready.unlock() }
      while written < target, issue == nil {
        guard ready.wait(until: deadline) else {
          throw NSError(domain: "WristReplay", code: 1,
                        userInfo: [NSLocalizedDescriptionKey: "Expected \(target) durable frames, got \(written)"])
        }
      }
      if let issue { throw issue }
    }
  }

  func testHalfHourAndPartialTailOnDisk() async throws { try await replay(seconds: 1801, tail: 739) }
  func testFullDayOnDisk() async throws { try await replay(seconds: 86_400, tail: 0) }
  func testFullDayOfLosslessLocalPacketsOnDisk() async throws {
    try await replay(seconds: 86_400, tail: 0, desktop: true)
  }

  func testDayOf48kInputCrosses32BitSampleTimeAndEndsAtCut() async throws {
    let start = Date(timeIntervalSince1970: 1_720_000_000)
    let progress = Progress()
    let writer = try WristWriter(box: box, start: start, recipient: nil, rate: 48_000) { _, event in
      progress.receive(event)
    }
    let timer = ContinuousClock.now
    let buffer = (0..<48_000).map { Float($0 % 113 - 56) / 128 }
    for second in 0..<86_400 {
      writer.accept(buffer, count: buffer.count, rate: 48_000, at: Int64(second) * 48_000)
      try progress.wait(until: Int64(second - 1) * 16_000)
    }
    let saved = try await writer.finish(interrupted: false)
    XCTAssertNil(saved.issue)
    XCTAssertEqual(saved.frames, 1_382_400_000)
    let queue = try box.pending()
    XCTAssertEqual(queue.unreadable, 0)
    XCTAssertEqual(queue.entries.count, 48)
    var decoded: Int64 = 0
    for entry in queue.entries {
      XCTAssertEqual(entry.audio.start, start.addingTimeInterval(Double(decoded) / 16_000))
      XCTAssertEqual(entry.audio.frames, 28_800_000)
      XCTAssertFalse(entry.audio.interrupted)
      try entry.audio.read(box.file(entry.id)) { decoded += Int64($0.count / 2) }
    }
    XCTAssertEqual(decoded, saved.frames)
    print("[wrist-48k] input=4147200000 frames=\(decoded) files=\(queue.entries.count) elapsed=\(ContinuousClock.now - timer)")
  }

  func testLegacyDayUnfinishedFileRecoversAllAuthenticatedAudioInOneMemo() async throws {
    let box = self.box
    try await Task.detached(priority: .utility) {
      XCTAssertFalse(Thread.isMainThread)
      let timer = ContinuousClock.now
      let id: UUID
      let packet = Data(repeating: 53, count: WristTransfer.maxBlock)
      do {
        let draft = try WristDraft(box: box, start: .now, recipient: nil)
        id = draft.entry.id
        for _ in 0..<86_400 { try draft.append(packet) }
        let handle = try FileHandle(forWritingTo: box.file(id))
        try handle.seekToEnd()
        try handle.write(contentsOf: Data([0, 0, 1]))
        try handle.close()
      }
      let written = ContinuousClock.now
      XCTAssertTrue(try box.pending(recoverDrafts: false).entries.isEmpty)
      XCTAssertFalse(try box.load(id).finished)
      let inventory = try box.pending()
      XCTAssertEqual(inventory.unreadable, 0)
      XCTAssertEqual(inventory.entries.map(\.id), [id])
      let audio = try XCTUnwrap(inventory.entries.first?.audio)
      XCTAssertTrue(audio.interrupted)
      XCTAssertEqual(audio.frames, 1_382_400_000)
      XCTAssertEqual(audio.blocks, 86_400)
      try audio.checkFile(box.file(id))
      XCTAssertTrue(try box.load(id).finished)
      print("[wrist-legacy] frames=\(audio.frames) blocks=\(audio.blocks) write=\(written - timer) repair=\(ContinuousClock.now - written)")
    }.value
  }

  private func replay(seconds: Int, tail: Int, desktop: Bool = false) async throws {
    let start = Date(timeIntervalSince1970: 1_720_000_000)
    let rate = WristTransfer.rate
    let progress = Progress()
    let destination = desktop ? wristTestComputer().recipient : nil
    let writer = try WristWriter(box: box, start: start, recipient: destination, rate: Double(rate)) { _, event in
      progress.receive(event)
    }
    let timer = ContinuousClock.now
    let batch = 4 * rate
    var audio = (0..<batch).map { Float($0 % 2003 - 1001) / 32768 }
    if desktop {
      // A periodic ramp alone compresses to almost nothing. Exercise both
      // packet types on disk, including an incompressible second per batch.
      var seed: UInt32 = 42
      for i in audio.indices {
        seed = seed &* 1_664_525 &+ 1_013_904_223
        let sample = Int16(truncatingIfNeeded: seed >> 16)
        let shift = [10, 6, 3, 0][i / rate]
        audio[i] = Float(sample >> shift) / 32768
      }
    }
    let total = Int64(seconds) * Int64(rate) + Int64(tail)
    var at: Int64 = 0
    var expected = SHA256()
    var pcm = audio.map { Int16($0 * 32768).littleEndian }
    while at < total {
      let count = Int(min(Int64(batch), total - at))
      let marker = Int16(truncatingIfNeeded: at / Int64(batch))
      audio[0] = Float(marker) / 32768
      pcm[0] = marker.littleEndian
      pcm.withUnsafeBytes { expected.update(bufferPointer: UnsafeRawBufferPointer(rebasing: $0[..<(count * 2)])) }
      writer.accept(audio, count: count, rate: Double(rate), at: at)
      at += Int64(count)
      // The converter can retain one 4096-frame output buffer and the
      // packetizer up to one second. Only finish() flushes the final tail.
      try progress.wait(until: at - Int64(rate + 4096))
    }
    let completion = try await writer.finish(interrupted: false)
    XCTAssertEqual(completion.frames, total)
    XCTAssertNil(completion.issue)
    let stored = ContinuousClock.now
    let queue = try box.pending()
    XCTAssertEqual(queue.unreadable, 0)
    let entries = queue.entries
    XCTAssertEqual(completion.lastSaved, entries.last?.id)
    var result = SHA256()
    var frames: Int64 = 0
    var bytes: UInt64 = 0
    let block = Int64(1800 * rate)
    for entry in entries {
      XCTAssertFalse(entry.audio.interrupted)
      XCTAssertEqual(entry.audio.start, start.addingTimeInterval(Double(frames) / Double(rate)))
      XCTAssertEqual(Int64(entry.audio.frames), min(block, total - frames))
      try entry.audio.read(box.file(entry.id)) { result.update(data: $0) }
      XCTAssertEqual(entry.recipient, destination)
      XCTAssertEqual(entry.audio.localBytes != nil, desktop)
      try entry.audio.checkFile(box.file(entry.id))
      bytes += entry.audio.localBytes ?? (UInt64(entry.audio.frames) * 2 + UInt64(entry.audio.blocks) * 32)
      frames += Int64(entry.audio.frames)
    }
    XCTAssertEqual(Int64(entries.count), (total + block - 1) / block)
    XCTAssertEqual(frames, total)
    XCTAssertEqual(result.finalize(), expected.finalize())
    if desktop { XCTAssertLessThan(bytes, UInt64(total) * 2) }
    print("[wrist-replay] simulatedSeconds=\(seconds) tailFrames=\(tail) frames=\(frames) files=\(entries.count) bytes=\(bytes) write=\(stored - timer) verify=\(ContinuousClock.now - stored)")
  }
  #endif
}

extension WristEnduranceTests {
  func testSealedPartCanTransferDuringRecordingAndReceiptsStayIndependent() async throws {
    let phone = Curve25519.KeyAgreement.PrivateKey()
    let key = phone.publicKey.rawRepresentation
    let ref = Date(timeIntervalSince1970: 1_720_000_000)
    let sealed = expectation(description: "Two parts closed while input is active")
    sealed.expectedFulfillmentCount = 2
    let writer = try WristWriter(box: box, start: ref, recipient: key, rate: 16_000, segmentFrames: 32_000) { _, event in
      if case .sealed = event { sealed.fulfill() }
    }
    let pcm = [Float](repeating: 0.125, count: 65_536)
    writer.accept(pcm, count: pcm.count, rate: 16_000, at: 0)
    await fulfillment(of: [sealed], timeout: 5)
    let parts = try box.pending(recoverDrafts: false).entries
    XCTAssertEqual(parts.count, 2)
    let first = try XCTUnwrap(parts.first).audio
    let second = try XCTUnwrap(parts.last).audio
    XCTAssertEqual(first.id, writer.id)
    XCTAssertNotEqual(first.id, second.id)
    XCTAssertEqual(first.duration, 2)
    XCTAssertEqual(second.start, ref.addingTimeInterval(2))
    guard case .file(let data) = try box.prepare(for: first.id, recipient: key, retention: 7, at: ref, recording: true)
    else { return XCTFail("A sealed part with its original recipient must be deliverable") }
    let received = try WristTransfer.decode(WristEnvelope.self, from: data).open(using: phone)
    XCTAssertEqual(received.id, first.id)
    XCTAssertNil(try box.prepare(for: second.id, recipient: key, retention: 7, at: ref, fileSlot: false, recording: true))
    XCTAssertNil(try box.load(second.id).dispatch.due)
    try box.transportFailed(first.id, at: ref)
    let due = try XCTUnwrap(box.load(first.id).dispatch.due)
    guard case .inquiry(let query) = try box.prepare(for: first.id, recipient: key, retention: 7, at: due,
                                                     fileSlot: false, recording: true)
    else { return XCTFail("Loss of a receipt only permits an inquiry") }
    let inquiry = try WristTransfer.decode(WristInquiry.self, from: query)
    XCTAssertFalse(try box.receive(received.receipt(.missing, inquiry: inquiry.token), at: due))
    XCTAssertNil(try box.prepare(for: first.id, recipient: key, retention: 7, at: due, fileSlot: false, recording: true))
    guard case .file = try box.prepare(for: first.id, recipient: key, retention: 7, at: due, recording: true)
    else { return XCTFail("A confirmed missing file is eligible when the slot opens") }
    let wrong = WristReceipt(id: second.id, outcome: .saved, proof: received.receipt(.saved).proof)
    XCTAssertThrowsError(try box.receive(wrong))
    XCTAssertTrue(try box.receive(received.receipt(.saved)))
    XCTAssertThrowsError(try box.receive(received.receipt(.saved)))
    XCTAssertEqual(try box.pending(recoverDrafts: false).entries.map(\.id), [second.id])
    XCTAssertThrowsError(try box.removeLocalCopy(second.id, excluding: writer.id))
    guard case .file = try box.prepare(for: second.id, recipient: key, retention: 7, recording: true)
    else { return XCTFail("Another file has an independent ledger") }
    XCTAssertFalse(try box.receive(second.receipt(.removed)))
    XCTAssertFalse(try box.receive(second.receipt(.saved)))
    XCTAssertNil(try box.prepare(for: second.id, recipient: key, retention: 7, manual: true))
    let result = try await writer.finish(interrupted: true)
    XCTAssertEqual(result.frames, Int64(pcm.count))
    let last = try box.load(XCTUnwrap(result.lastSaved))
    XCTAssertTrue(last.audio.interrupted)
    XCTAssertEqual(last.audio.frames, 1_536)
    XCTAssertEqual(last.recipient, key)
    XCTAssertEqual(try box.pending().entries.map(\.id), [second.id, last.id])
    try box.removeLocalCopy(second.id, excluding: nil)
    XCTAssertEqual(try box.pending().entries.map(\.id), [last.id])
    XCTAssertEqual(try last.audio.read(box.file(last.id)).frames, 1_536)
  }

  func testOfflineBatchBindsTogetherAfterStopAndCannotBeRerouted() async throws {
    let key = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
    let changed = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
    let start = Date(timeIntervalSince1970: 1_720_000_000)
    let writer = try WristWriter(box: box, start: start, recipient: nil, rate: 16_000, segmentFrames: 8_000) { _, _ in }
    XCTAssertThrowsError(try box.prepare(for: writer.id, recipient: key, retention: 7, recording: true))
    writer.accept([Float](repeating: 0.25, count: 16_000), count: 16_000, rate: 16_000, at: 0)
    _ = try await writer.finish(interrupted: false)
    let items = try box.pending().entries
    XCTAssertEqual(items.count, 2)
    let first = try XCTUnwrap(items.first).id
    let next = try XCTUnwrap(items.last).id
    XCTAssertNil(try box.prepare(for: first, recipient: key, retention: 7, recording: true))
    XCTAssertNil(try box.load(first).recipient)
    guard case .file = try box.prepare(for: first, recipient: key, retention: 7)
    else { return XCTFail("The first offline part can leave once the phone is identified") }
    XCTAssertNil(try box.prepare(for: next, recipient: key, retention: 7, fileSlot: false))
    XCTAssertEqual(try box.load(next).recipient, key)
    XCTAssertNil(try box.load(next).dispatch.due)
    XCTAssertThrowsError(try box.prepare(for: next, recipient: changed, retention: 7))
    guard case .file = try box.prepare(for: next, recipient: key, retention: 7)
    else { return XCTFail("Original phone must still work") }
    XCTAssertEqual(try box.pending().entries.map(\.id), [first, next])
  }
}
