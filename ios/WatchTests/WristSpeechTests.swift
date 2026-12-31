import AVFoundation
import CryptoKit
import Foundation
import XCTest
@testable import Tacit_Watch

/// Synthetic mono PCM only. No audio session, transfer or user files.
final class WristSpeechTests: XCTestCase {
  private let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private let rate = WristTransfer.rate

  override func tearDownWithError() throws {
    if FileManager.default.fileExists(atPath: root.path) { try FileManager.default.removeItem(at: root) }
  }

  private func outbox() throws -> WristOutbox {
    let url = try WristTransfer.directory(root.appending(path: UUID().uuidString))
    return WristOutbox(root: url, deviceKey: SymmetricKey(size: .bits256))
  }

  private func read(_ box: WristOutbox) throws -> Data {
    let inventory = try box.pending()
    XCTAssertTrue(inventory.damaged.isEmpty)
    var pcm = Data()
    for entry in inventory.entries { try entry.audio.read(box.file(entry.id)) { pcm.append($0) } }
    return pcm
  }

  private func vowel(_ frames: Int, rate: Int = 16_000, gain: Double = 40) -> [Int16] {
    var samples = [Int16]()
    let step = 2 * Double.pi * 187.5 / Double(rate)
    for i in 0..<frames {
      let angle = step * Double(i)
      let harmonics = 0.6 * sin(2 * angle) + 0.3 * sin(4 * angle)
      samples.append(Int16(gain * (sin(angle) + harmonics)))
    }
    return samples
  }

  private func estimate(_ pcm: Data, packet: Int = 16_000) -> WristSpeechEstimate {
    let stream = WristSpeechStream()
    for offset in stride(from: 0, to: pcm.count, by: packet * 2) {
      stream.accept(pcm[offset..<min(pcm.count, offset + packet * 2)], at: Int64(offset / 2))
    }
    return stream.finish(at: Int64(pcm.count / 2))
  }

  func testSoftRepliesKeepBothEdgesAndInterveningPauseAcrossPackets() {
    let quiet = Data(count: 8 * rate * 2)
    let reply = vowel(4096).withUnsafeBytes { Data($0) }
    let pause = Data(count: 64 * 512 * 2) // 2.048 seconds, on a window boundary.
    var pcm = quiet
    for part in [reply, pause, reply, quiet] { pcm.append(part) }
    let report = estimate(pcm)
    XCTAssertEqual(report, estimate(pcm, packet: 977))
    XCTAssertGreaterThan(report.speechFrames, 0)
    XCTAssertEqual(report.totalFrames, Int64(pcm.count / 2))
    XCTAssertEqual(report.unexaminedFrames, 0)
    // 3 seconds each at start, before the first reply, after the last
    // reply and at stop. The entire pause is covered once.
    XCTAssertEqual(report.estimatedKeptFrames, Int64(12 * rate + reply.count + pause.count / 2))
    XCTAssertEqual(estimate(quiet).estimatedKeptDuration, 6)
  }

  func testSingleWindowAndIncompleteTailAreKeptWithoutClaimingSpeech() {
    let quiet = Data(count: 8 * rate * 2)
    let onset = vowel(512).withUnsafeBytes { Data($0) }
    let report = estimate(quiet + onset + quiet + Data(count: 74))
    XCTAssertEqual(report.speechFrames, 0)
    XCTAssertEqual(report.uncertainFrames, 512 + 37)
    XCTAssertEqual(report.estimatedKeptFrames, Int64(12 * rate + 512 + 37))
    let short = estimate(Data(count: 2 * rate * 2) + onset)
    XCTAssertEqual(short.estimatedKeptFrames, short.totalFrames)
  }

  func testSteadyBroadbandNoiseAndHumAreNotVoiced() {
    var state: UInt32 = 91
    var samples = [Int16]()
    let step = 2 * Double.pi * 60 / Double(rate)
    for i in 0..<(24 * rate) {
      state = state &* 1_664_525 &+ 1_013_904_223
      let noise = Double(state >> 20) - 2048
      samples.append(Int16(noise + 2000 * sin(step * Double(i))))
    }
    let report = estimate(samples.withUnsafeBytes { Data($0) })
    XCTAssertEqual(report.speechFrames, 0)
    XCTAssertLessThan(report.estimatedKeptFrames, report.totalFrames / 2)
  }

  func testGapsDoNotJoinWindowsOrTreatUnseenFramesAsBackground() {
    let stream = WristSpeechStream()
    let missing = Int64(Int32.max) + 153
    let quiet = Data(count: 8 * rate * 2)
    stream.accept(quiet, at: 0)
    stream.accept(Data(count: 72), at: Int64(8 * rate))
    let next = Int64(8 * rate + 36) + missing
    stream.accept(quiet, at: next)
    let report = stream.finish(at: next + Int64(8 * rate))
    XCTAssertEqual(report.uncertainFrames, 36)
    XCTAssertEqual(report.unexaminedFrames, missing)
    XCTAssertEqual(report.estimatedKeptFrames, missing + Int64(12 * rate + 36))
    XCTAssertEqual(report.totalFrames, missing + Int64(16 * rate + 36))
  }

  func testWriterMatchesDecryptedPCMThroughResamplingCutsAndInterruption() async throws {
    for inputRate in [8_000, 16_000, 44_100, 48_000, 96_000] {
      var samples = [Int16](repeating: 1, count: inputRate / 2)
      samples.append(contentsOf: vowel(inputRate, rate: inputRate, gain: 1500))
      samples.append(contentsOf: [Int16](repeating: 1, count: inputRate * 3 / 4 + 1))
      func record(_ monitor: WristSpeechMonitor?) async throws -> (WristWriter.Completion, Data) {
        let box = try outbox()
        let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: Double(inputRate),
                                     segmentFrames: 23_003, speech: monitor) { _, _ in }
        let start = Int64(Int32.max) - 17
        for i in stride(from: 0, to: samples.count, by: 23_173) {
          let buffer = samples[i..<min(i + 23_173, samples.count)].map { Float($0) / 32_768 }
          writer.accept(buffer, count: buffer.count, rate: Double(inputRate), at: start + Int64(i))
        }
        let result = try await writer.finish(interrupted: true)
        XCTAssertNil(result.issue)
        XCTAssertNotNil(result.interruption)
        XCTAssertEqual(try box.pending().entries.count, 2)
        return (result, try read(box))
      }
      let (plain, original) = try await record(nil)
      let (saved, pcm) = try await record(WristSpeechMonitor())
      XCTAssertNil(plain.speech)
      XCTAssertEqual(pcm, original)
      XCTAssertEqual(saved.frames, Int64(pcm.count / 2))
      let report = try XCTUnwrap(saved.speech)
      XCTAssertEqual(report, estimate(pcm))
      XCTAssertGreaterThan(report.speechFrames, 0)
      XCTAssertEqual(report.estimatedKeptFrames, saved.frames)
    }
  }

  func testAnalysisBacklogIsBoundedAndLostPacketsAreCountedAsKept() async throws {
    let target = DispatchQueue(label: "blocked detector")
    let monitor = WristSpeechMonitor(target: target)
    target.suspend()
    let packet = Data(count: rate * 2)
    for i in 1...12 { monitor.observe(packet, endingAt: Int64(i * rate)) }
    target.resume()
    let result = await monitor.finish(at: Int64(12 * rate))
    let report = try XCTUnwrap(result)
    XCTAssertEqual(report.unexaminedFrames, Int64(8 * rate))
    XCTAssertEqual(report.estimatedKeptFrames, report.totalFrames)
  }

  func testInputClockJumpStopsAtSavedAudioAndEmptyRestartHasNoEstimate() async throws {
    let box = try outbox()
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: Double(rate),
                                 speech: WristSpeechMonitor()) { _, _ in }
    let samples = vowel(2037)
    let values = samples.map { Float($0) / 32_768 }
    writer.accept(values, count: values.count, rate: Double(rate), at: 0)
    writer.accept(values, count: values.count, rate: Double(rate), at: Int64(values.count + 1))
    let saved = try await writer.finish(interrupted: false)
    XCTAssertEqual(saved.issue, .interrupted)
    let pcm = try read(box)
    XCTAssertEqual(pcm, samples.withUnsafeBytes { Data($0) })
    XCTAssertEqual(saved.speech, estimate(pcm))
    let resumed = try WristWriter(box: box, start: .now, recipient: nil, rate: Double(rate),
                                  resumedFrom: saved.lastSaved, speech: WristSpeechMonitor()) { _, _ in }
    let empty = try await resumed.finish(interrupted: true)
    XCTAssertNil(empty.speech)
    XCTAssertEqual(try read(box), pcm)
  }

  func testSuspendedAnalyzerCannotBlockWritingOrStop() async throws {
    let target = DispatchQueue(label: "starved detector")
    let box = try outbox()
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: Double(rate),
                                 speech: WristSpeechMonitor(target: target)) { _, _ in }
    target.suspend()
    let input = vowel(rate * 8)
    for i in stride(from: 0, to: input.count, by: rate) {
      let samples = input[i..<(i + rate)].map { Float($0) / 32_768 }
      writer.accept(samples, count: samples.count, rate: Double(rate), at: Int64(i))
    }
    let done = expectation(description: "stop before the analyzer resumes")
    let ending = Task {
      defer { done.fulfill() }
      return try await writer.finish(interrupted: false)
    }
    await fulfillment(of: [done], timeout: 3)
    target.resume()
    let saved = try await ending.value
    XCTAssertNil(saved.issue)
    XCTAssertEqual(try read(box), input.withUnsafeBytes { Data($0) })
    XCTAssertEqual(saved.speech?.unexaminedFrames, saved.frames)
    XCTAssertEqual(saved.speech?.estimatedKeptFrames, saved.frames)
  }

  func testRecoveredPacketNotSeenByTheAnalyzerIsNeverCountedAsSilence() async throws {
    var box = try outbox()
    box.disk.write = { handle, packet in
      let first = try handle.offset() == 0
      try handle.write(contentsOf: packet)
      if !first { throw CocoaError(.fileWriteOutOfSpace) }
      try handle.synchronize()
    }
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: Double(rate),
                                 speech: WristSpeechMonitor()) { _, _ in }
    writer.accept([Float](repeating: 0.25, count: 1600), count: 1600, rate: Double(rate), at: 0)
    writer.accept([Float](repeating: 0.25, count: rate), count: rate, rate: Double(rate), at: 1600)
    let saved = try await writer.finish(interrupted: false)
    XCTAssertEqual(saved.issue, .storage)
    XCTAssertEqual(saved.frames, Int64(1600 + rate))
    XCTAssertEqual(try read(box).count, 2 * (1600 + rate))
    XCTAssertEqual(saved.speech?.unexaminedFrames, Int64(rate))
    XCTAssertEqual(saved.speech?.estimatedKeptFrames, saved.frames)
  }

  #if WRIST_ENDURANCE && targetEnvironment(simulator)
  // Opt into the project's longer, local simulator runs. ios/prepare.sh
  // synthesizes this Mandarin fixture with macOS, never the microphone.
  func testPacedMandarinCrossesAFileCutWithoutDroppingSamples() async throws {
    let fixture = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appending(path: ".build/test-voice.wav")
    let file = try AVAudioFile(forReading: fixture, commonFormat: .pcmFormatInt16, interleaved: false)
    XCTAssertEqual(file.processingFormat.sampleRate, Double(rate))
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 4096))
    let quiet = [Int16](repeating: 1, count: 8 * rate)
    var samples = quiet
    while file.framePosition < file.length {
      try file.read(into: buffer, frameCount: AVAudioFrameCount(min(4096, file.length - file.framePosition)))
      guard buffer.frameLength > 0 else { return XCTFail("Unexpected end of fixture") }
      let data = try XCTUnwrap(buffer.int16ChannelData?[0])
      samples.append(contentsOf: UnsafeBufferPointer(start: data, count: Int(buffer.frameLength)).map { $0 / 32 })
    }
    XCTAssertEqual(samples.count - quiet.count, Int(file.length))
    samples += quiet
    let box = try outbox()
    let writer = try WristWriter(box: box, start: .now, recipient: nil, rate: Double(rate),
                                 segmentFrames: 11 * rate + 37) { _, _ in }
    let start = ContinuousClock.now
    for i in stride(from: 0, to: samples.count, by: 320) {
      let end = min(i + 320, samples.count)
      try await Task.sleep(until: start + .microseconds(Int64(end) * 1_000_000 / Int64(rate)), clock: .continuous)
      let chunk = samples[i..<end].map { Float($0) / 32_768 }
      writer.accept(chunk, count: chunk.count, rate: Double(rate), at: Int64(i))
    }
    let saved = try await writer.finish(interrupted: false)
    XCTAssertNil(saved.issue)
    XCTAssertEqual(try box.pending().entries.count, 2)
    let decoded = try read(box)
    XCTAssertEqual(decoded, samples.withUnsafeBytes { Data($0) })
    let report = try XCTUnwrap(saved.speech)
    XCTAssertEqual(report, estimate(decoded))
    XCTAssertEqual(report.unexaminedFrames, 0)
    XCTAssertGreaterThan(report.speechFrames, Int64(rate))
    XCTAssertGreaterThan(report.estimatedKeptDuration, 12)
    XCTAssertLessThan(report.estimatedKeptFrames, saved.frames)
    print("[wrist-speech] frames=\(saved.frames) voice=\(report.speechFrames) uncertain=\(report.uncertainFrames) kept=\(report.estimatedKeptFrames)")
  }
  #endif
}
