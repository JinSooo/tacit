import CryptoKit
import Foundation
import XCTest
@testable import Tacit_Watch

/// Only synthetic callbacks, through the real encrypted v1 writer and reader.
final class WristWriterTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let key = SymmetricKey(size: .bits256)
  private var box: WristOutbox { WristOutbox(root: root, deviceKey: key) }

  override func setUpWithError() throws { _ = try WristTransfer.directory(root) }
  override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }

  private func read(_ id: UUID) throws -> Data {
    let entry = try box.load(id)
    var pcm = Data()
    try entry.audio.read(box.file(id)) { pcm.append($0) }
    return pcm
  }

  func testShortCallbacksSurviveATransientWriteStallAndShedOnlyRealOverload() async throws {
    for overload in [false, true] {
      // Keep the first packet in flight while 20 ms buffers arrive, without
      // depending on the speed of the simulator's file system.
      let entered = expectation(description: "first sealed packet")
      let release = DispatchSemaphore(value: 0)
      let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 16_000) { _, event in
        if case .saved(1600) = event {
          entered.fulfill()
          if release.wait(timeout: .now() + 5) != .success { XCTFail("Input blocked while the writer was busy") }
        }
      }
      writer.accept([Float](repeating: 0.25, count: 1600), count: 1600, rate: 16_000, at: 0)
      await fulfillment(of: [entered], timeout: 3)
      var expected = [Int16](repeating: 8192, count: 1600)
      for n in 1...(overload ? 1024 : 150) {
        let samples = [Float](repeating: Float(n) / 32768, count: 320)
        writer.accept(samples, count: samples.count, rate: 16_000, at: Int64(expected.count))
        if writer.acceptsInput { expected += [Int16](repeating: Int16(n).littleEndian, count: samples.count) }
      }
      XCTAssertEqual(writer.acceptsInput, !overload)
      release.signal()
      let result = try await writer.finish(interrupted: false)
      XCTAssertEqual(result.issue, overload ? .storage : nil)
      if !overload { XCTAssertEqual(result.frames, 49_600) }
      XCTAssertEqual(result.frames, Int64(expected.count))
      XCTAssertEqual(try read(writer.id), expected.withUnsafeBytes { Data($0) })
      XCTAssertEqual(try box.load(writer.id).audio.interrupted, overload)
    }
  }

  func testOverlappingIdleScanCannotDeleteOrPublishAnotherCouriersLiveDraft() async throws {
    let firstPacket = XCTestExpectation(description: "first packet persisted")
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 16_000) { _, event in
      if case .saved(1_600) = event { firstPacket.fulfill() }
    }
    // A retiring scene can finish its idle repair after a second scene
    // has already started a fresh recording on the same directory.
    let previousScene = WristOutbox(root: root, deviceKey: key)
    XCTAssertTrue(try previousScene.pending().entries.isEmpty)
    guard FileManager.default.fileExists(atPath: box.file(writer.id).path) else {
      _ = try? await writer.finish(interrupted: true)
      return XCTFail("An idle scan removed the open file before its first sample")
    }
    writer.accept([Float](repeating: 0.25, count: 1_600), count: 1_600, rate: 16_000, at: 0)
    await fulfillment(of: [firstPacket], timeout: 3)
    XCTAssertTrue(try previousScene.pending().entries.isEmpty)
    XCTAssertFalse(try box.load(writer.id).finished)
    writer.accept([Float](repeating: 0.5, count: 800), count: 800, rate: 16_000, at: 1_600)
    let result = try await writer.finish(interrupted: true)
    XCTAssertEqual(result.lastSaved, writer.id)
    XCTAssertEqual(result.frames, 2_400)
    XCTAssertEqual(try read(writer.id).count, 4_800)
    XCTAssertEqual(try previousScene.pending().entries.map(\.id), [writer.id])
  }

  func testInterruptionExactlyAtNativeCutPublishesOnlyTheFinalEvent() async throws {
    let phone = Curve25519.KeyAgreement.PrivateKey()
    let recipient = phone.publicKey.rawRepresentation
    let full = expectation(description: "Both full segments are durable")
    let writer = try WristWriter(box: box, start: .now, recipient: recipient,
                                 rate: 16_000, segmentFrames: 2_048) { _, event in
      if case .saved(4_096) = event { full.fulfill() }
    }
    let samples = (0..<4_096).map { Int16($0 - 1_024) }
    writer.accept(samples.map { Float($0) / 32_768 }, count: samples.count, rate: 16_000, at: 0)
    await fulfillment(of: [full], timeout: 5)
    XCTAssertEqual(try box.pending(recoverDrafts: false).entries.map(\.id), [writer.id])
    guard case .file(let data) = try box.prepare(for: writer.id, recipient: recipient, retention: 7, recording: true)
    else { return XCTFail("The completed first cut should be available while recording") }
    let first = try WristTransfer.decode(WristEnvelope.self, from: data).open(using: phone)
    let original = try Data(contentsOf: box.file(first.id))
    XCTAssertFalse(first.interrupted)
    XCTAssertNil(first.interruption)
    let result = try await writer.finish(interrupted: true)
    let parts = try box.pending().entries
    XCTAssertEqual(parts.map(\.audio.frames), [2_048, 2_048])
    XCTAssertEqual(parts.map(\.audio.interrupted), [false, true])
    XCTAssertEqual(result.lastSaved, parts.last?.id)
    XCTAssertEqual(result.frames, 4_096)
    XCTAssertEqual(try Data(contentsOf: box.file(first.id)), original)
    XCTAssertEqual(try read(first.id) + read(XCTUnwrap(result.lastSaved)), samples.withUnsafeBytes { Data($0) })
    let event = try XCTUnwrap(result.interruption)
    XCTAssertEqual(parts.compactMap(\.audio.interruption), [event])
    guard let last = result.lastSaved,
          case .file(let tail) = try box.prepare(for: last, recipient: recipient, retention: 7)
    else { return XCTFail("The interrupted segment should be deliverable after stop") }
    XCTAssertEqual(try WristTransfer.decode(WristEnvelope.self, from: tail).open(using: phone).interruption, event)
  }

  func testRestartKeepsPhonePacketsWhoseLengthWouldHideCompleteAudio() throws {
    let phone = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
    for leading in [false, true] {
      let id: UUID
      do {
        let draft = try WristDraft(box: box, start: .now, recipient: leading ? phone : nil)
        if leading { try draft.append(Data(repeating: 32, count: 32_000)) }
        try draft.append(Data(repeating: 17, count: 3_200))
        id = draft.entry.id
      }
      let file = box.file(id)
      let original = try Data(contentsOf: file)
      var bad = original
      bad[(leading ? 32_032 : 0) + 3] ^= 2 // a plausible 3,230 instead of the actual 3,228
      try bad.write(to: file)
      let restarted = WristOutbox(root: root, deviceKey: key)
      let inventory = try restarted.pending()
      XCTAssertTrue(inventory.damaged.contains(id))
      XCTAssertFalse(inventory.entries.contains { $0.id == id })
      guard FileManager.default.fileExists(atPath: file.path) else {
        XCTFail("Recovery deleted a complete authenticated recording")
        continue
      }
      XCTAssertEqual(try Data(contentsOf: file), bad)
      XCTAssertFalse(try restarted.load(id).finished)
      // Restoring only the damaged header must unlock every original sample.
      try original.write(to: file)
      XCTAssertTrue(try restarted.pending().entries.contains { $0.id == id })
      XCTAssertEqual(try read(id).count, leading ? 35_200 : 3_200)
    }
  }

  func testGenuinelyTornPhoneTailStillPublishesOnlyTheCompletePrefix() throws {
    let id: UUID
    let first = Data(repeating: 3, count: 3_200)
    do {
      let draft = try WristDraft(box: box, start: .now, recipient: nil)
      try draft.append(first)
      try draft.append(Data(count: 32_000))
      id = draft.entry.id
    }
    let handle = try FileHandle(forWritingTo: box.file(id))
    try handle.truncate(atOffset: UInt64(first.count + 32 + 1912))
    try handle.close()
    let inventory = try box.pending()
    XCTAssertTrue(inventory.damaged.isEmpty)
    XCTAssertTrue(try XCTUnwrap(inventory.entries.first).audio.interrupted)
    XCTAssertEqual(try read(id), first)
  }

  func testRecoveringInterruptedDraftPersistsOneEventAcrossScans() throws {
    let id: UUID
    let samples = Data(repeating: 17, count: 800)
    do {
      let draft = try WristDraft(box: box, start: .now, recipient: nil)
      try draft.append(samples)
      id = draft.entry.id
    }
    XCTAssertTrue(try box.pending(recoverDrafts: false).entries.isEmpty)
    let recovered = try XCTUnwrap(box.pending().entries.first)
    XCTAssertEqual(recovered.id, id)
    XCTAssertTrue(recovered.audio.interrupted)
    XCTAssertEqual(try read(id), samples)
    let event = try XCTUnwrap(recovered.audio.interruption)
    XCTAssertEqual(try box.pending().entries.compactMap(\.audio.interruption), [event])
    XCTAssertEqual(try box.load(id).audio.interruption, event)
  }

  func testNativeRatePreservesHalfStepsClippingAndDigitalSilence() async throws {
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 16_000) { _, _ in }
    let input: [Float] = [-2, -1, -1.5 / 32768, -0.5 / 32768, -0.25 / 32768, 0,
                          0.25 / 32768, 0.5 / 32768, 1.5 / 32768, 32766.5 / 32768, 1, 2]
    let expected: [Int16] = [0, 0, -32768, -32768, -2, -1, 0, 0, 0, 1, 2, 32767, 32767, 32767, 0]
    writer.accept([0, -0.0], count: 2, rate: 16_000, at: 0)
    writer.accept(input, count: input.count, rate: 16_000, at: 2)
    writer.accept([0], count: 1, rate: 16_000, at: Int64(input.count + 2))
    let result = try await writer.finish(interrupted: false)
    XCTAssertNil(result.issue)
    XCTAssertEqual(try read(writer.id), expected.withUnsafeBytes { Data($0) })
  }

  func testNativeRateLargeCallbackKeepsItsTailUntilTheNextInputOrFinish() async throws {
    // A 16 kHz identity conversion can still retain a partial output batch.
    // Sealing too early loses the interruption flag at this exact boundary.
    let chunks = [2048, 16_383, 129]
    let total = chunks.reduce(0, +)
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 16_000,
                                 segmentFrames: total) { _, _ in }
    let values = (0..<total).map { Int16($0 - 10_000) }
    var offset = 0
    for count in chunks {
      let input = values[offset..<(offset + count)].map { Float($0) / 32768 }
      writer.accept(input, count: count, rate: 16_000, at: Int64(offset))
      offset += count
    }
    let result = try await writer.finish(interrupted: true)
    XCTAssertEqual(result.frames, Int64(total))
    XCTAssertTrue(try box.load(writer.id).audio.interrupted)
    XCTAssertEqual(try read(writer.id), values.withUnsafeBytes { Data($0) })
  }

  func testNonfiniteTailRejectsTheWholeCallbackAndPreservesOnlyPriorInput() async throws {
    for rate in [16_000.0, 48_000.0] {
      let good = (0..<6_325).map { Float($0 % 113 - 56) / 128 }
      let control = try WristWriter(box: box, start: .now, recipient: nil, rate: rate) { _, _ in }
      control.accept(good, count: good.count, rate: rate, at: 0)
      _ = try await control.finish(interrupted: true)
      let prefix = try read(control.id)
      for invalid in [Float.nan, .infinity, -.infinity] {
        let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: rate) { _, _ in }
        writer.accept(good, count: good.count, rate: rate, at: 0)
        var damaged = [Float](repeating: 0.25, count: 65_536)
        damaged[damaged.count - 1] = invalid
        writer.accept(damaged, count: damaged.count, rate: rate, at: Int64(good.count))
        writer.accept(good, count: good.count, rate: rate, at: Int64(good.count + damaged.count))
        let result = try await writer.finish(interrupted: false)
        XCTAssertEqual(result.issue, .input)
        XCTAssertTrue(try box.load(writer.id).audio.interrupted)
        XCTAssertEqual(try read(writer.id), prefix)
      }
    }
  }

  func testChangingTapSizesAndImmediateBufferReusePreserveResampledAudio() async throws {
    let chunks = [4096, 1, 511, 8193, 27, 2048, 3, 4096, 61]
    let signal = (0..<chunks.reduce(0, +)).map { Float($0 % 151 - 75) / 128 }
    func record(_ sizes: [Int]) async throws -> Data {
      let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: 48_000) { _, _ in }
      var at = 0
      var tap = [Float](repeating: 0, count: signal.count)
      for count in sizes {
        tap.replaceSubrange(0..<count, with: signal[at..<(at + count)])
        writer.accept(tap, count: count, rate: 48_000, at: Int64(at))
        tap[0] = .nan
        at += count
      }
      let result = try await writer.finish(interrupted: false)
      XCTAssertNil(result.issue)
      return try read(writer.id)
    }
    let continuous = try await record([signal.count])
    let fragmented = try await record(chunks)
    XCTAssertEqual(fragmented, continuous)
  }
}
