import AudioStore
import AVFoundation
import CollectorCore
import CryptoKit
import XCTest
@testable import Collector

final class ConversationPlaybackTests: XCTestCase {
  private let start = Date(timeIntervalSince1970: 1_796_551_200)
  private let recordID = "01J00000000000000000000001"
  private let recordingID = "01J00000000000000000000002"

  func testPartsUseFirstUtteranceNextPartAndConversationEnd() throws {
    let (transcript, _) = try fixture()
    XCTAssertEqual(transcript.playbackParts, [0: time(2)..<time(6), 1: time(6)..<time(10)])
  }

  func testMissingOrAmbiguousClocksLeaveNoPlayback() throws {
    let missing = try fixture(secondLine: "对方：下午再量一次。")
    XCTAssertTrue(missing.0.playbackParts.isEmpty)
    let merged = try fixture(firstLine: timed(2, "我：先量纸桥。") + "\n我：再标尺寸。", firstTurn: "先量纸桥。再标尺寸。")
    XCTAssertNil(merged.0.playbackParts[0])
    XCTAssertEqual(merged.0.playbackParts[1], time(6)..<time(10))
  }

  func testOnlyRetainedAudioFromThisMacIsAvailable() throws {
    try withRecording { storage, _ in
      let (transcript, record) = try fixture()
      XCTAssertEqual(audio(transcript, record, in: storage).available, [0, 1])
      XCTAssertTrue(audio(transcript, record, in: storage, now: time(10 + 8 * 86400)).available.isEmpty)
      XCTAssertEqual(audio(transcript, record, in: storage, days: 0, now: time(10 + 8 * 86400)).available, [0, 1])
      let (phone, phoneRecord) = try fixture(source: "android.audio")
      XCTAssertTrue(audio(phone, phoneRecord, in: storage).available.isEmpty)
      let (other, otherRecord) = try fixture(device: "other-mac")
      XCTAssertTrue(audio(other, otherRecord, in: storage).available.isEmpty)
    }
  }

  func testRedactedOrRemovedAudioHidesPlayback() throws {
    try withRecording { storage, meta in
      let (_, correctedRecord) = try fixture(firstLine: timed(2, "我：先量纸桥，口令是[已脱敏:密码]。"))
      let (redacted, _) = try fixture(firstLine: timed(2, "我：先量纸桥，口令是[已脱敏:密码]。"),
                                      firstTurn: "先量纸桥，口令是[已脱敏:密码]。")
      XCTAssertNil(redacted.playbackParts[0])
      let (corrected, record) = try fixture()
      XCTAssertFalse(audio(corrected, correctedRecord, in: storage).available.contains(0))
      let dir = try storage.directory(for: meta)
      try FileManager.default.removeItem(at: dir.appendingPathComponent("mic-0001.enc"))
      XCTAssertFalse(audio(corrected, record, in: storage).available.contains(0))
      XCTAssertNil(try audio(corrected, record, in: storage).bytes(for: 0))
    }
  }

  func testSelectedRangeCropsAndJoinsTwoEncryptedBlocks() throws {
    try withRecording { storage, meta in
      let (transcript, record) = try fixture()
      let bytes = try XCTUnwrap(audio(transcript, record, in: storage).bytes(for: 0))
      let first = try samples("mic-0001.enc", store: storage, meta: meta)
      let second = try samples("mic-0002.enc", store: storage, meta: meta)
      let expected = Array(first[32_000..<64_000]) + Array(second[0..<32_000])
      let wanted = WorkerLogic.wav(expected)
      XCTAssertEqual(bytes.count, wanted.count)
      XCTAssertEqual(bytes.prefix(44), wanted.prefix(44))
      // The system AAC decoder can vary by one PCM unit between playback and a separate reference decode.
      // Keep every sample aligned and compare within that quantization unit.
      let maxDifference = zip(pcmSamples(bytes), pcmSamples(wanted)).map { abs($0 - $1) }.max()
      XCTAssertLessThanOrEqual(try XCTUnwrap(maxDifference), 1)
      XCTAssertEqual(try AVAudioPlayer(data: bytes).duration, 4, accuracy: 0.001)
    }
  }

  @MainActor func testReplacingAndStoppingSelectionDiscardsPendingAudio() async throws {
    struct Clip: Identifiable { let id: Int }
    let player = LocalAudioPlayback<Int, Clip>()
    let loaded = expectation(description: "first read started")
    let stale = expectation(description: "obsolete result delivered")
    var complete: CheckedContinuation<Data, Never>?
    player.play([Clip(id: 1)], selection: 1) { _ in
      return await withCheckedContinuation { continuation in
        complete = continuation
        loaded.fulfill()
      }
    } skipped: { _, _, _ in XCTFail("Obsolete audio should be discarded") }
    await fulfillment(of: [loaded], timeout: 2)
    player.play([Clip(id: 2)], selection: 2) { _ in
      stale.fulfill()
      try await Task.sleep(for: .seconds(10))
      throw CancellationError()
    } skipped: { _, _, _ in XCTFail("Stopped audio should be discarded") }
    complete?.resume(returning: WorkerLogic.wav(Array(repeating: 0, count: 16_000)))
    await fulfillment(of: [stale], timeout: 2)
    XCTAssertEqual(player.selection, 2)
    XCTAssertFalse(player.isPlaying)
    player.stop()
    XCTAssertNil(player.selection)
    XCTAssertNil(player.clip)
  }

  private func pcmSamples(_ wave: Data) -> [Int] {
    wave.dropFirst(44).withUnsafeBytes { bytes in
      stride(from: 0, to: bytes.count - 1, by: 2).map { offset in
        Int(Int16(bitPattern: UInt16(bytes[offset]) | UInt16(bytes[offset + 1]) << 8))
      }
    }
  }

  private func time(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

  private func stamp(_ seconds: TimeInterval) -> String {
    LocalTime.iso(time(seconds), timeZone: TimeZone(secondsFromGMT: 0)!)
  }

  private func timed(_ seconds: TimeInterval, _ text: String) -> String {
    "[\(stamp(seconds).dropFirst(11).prefix(8))] \(text)"
  }

  private func fixture(source: String = "mac.audio", device: String = "this-mac", firstLine: String? = nil,
                       secondLine: String? = nil, firstTurn: String = "先量纸桥。") throws -> (ConversationTranscript, HistoryRecord) {
    let body = [firstLine ?? timed(2, "我：先量纸桥。"), secondLine ?? timed(6, "对方：下午再量一次。")].joined(separator: "\n")
    let record: [String: Any] = [
      "id": recordID, "revision_id": recordID, "device": device, "source": source, "source_ref": recordingID,
      "t_start": stamp(0), "t_end": stamp(10), "kind": "span", "body": body,
    ]
    let secondTurn = "下午再量一次。"
    var turns: [[String: Any]] = [
      ["at": stamp(2), "speaker": "我", "text": firstTurn],
      ["at": stamp(6), "speaker": "对方", "text": secondTurn],
    ]
    if firstLine == nil, secondLine == nil {
      for (index, text) in [firstTurn, secondTurn].enumerated() {
        turns[index]["sources"] = [[
          "record_id": recordID, "revision_id": recordID, "line_index": index, "start": 0, "end": text.utf16.count,
        ] as [String: Any]]
      }
    }
    let wire: [String: Any] = [
      "id": recordID, "record_ids": [recordID], "state": "ready", "start": stamp(0), "end": stamp(10),
      "points": [], "records": [record], "turns": turns,
    ]
    let decoder = HubJSON.decoder()
    return (ConversationTranscript(try decoder.decode(ConversationDetail.self, from: JSONSerialization.data(withJSONObject: wire))),
            try decoder.decode(HistoryRecord.self, from: JSONSerialization.data(withJSONObject: record)))
  }

  private func withRecording(_ test: (AudioStore, AudioMetadata) throws -> Void) throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
    var meta = AudioMetadata(id: recordingID, start: start)
    meta.t_start = stamp(0)
    meta.t_end = stamp(10)
    try meta.transition(to: .closed, at: time(10))
    try meta.transition(to: .done, at: time(10))
    meta.recordSavedTranscript(recordID)
    for (index, range) in [0..<4, 4..<10].enumerated() {
      let file = String(format: "mic-%04d.enc", index + 1)
      let duration = range.count
      let samples = (0..<(16_000 * duration)).map { indexInClip in
        Float(sin(Double(indexInClip) * Double(index + 1) / 20)) * 0.2
      }
      let segment = AudioSegment(file: file, track: .mic, start: time(Double(range.lowerBound)),
                                 end: time(Double(range.upperBound)), dbfs: -12)
      try store.writeSegment(AudioCodec.encode(samples), file: file, meta: meta)
      meta.segments.append(segment)
    }
    try store.writeMetadata(meta)
    try test(store, meta)
  }

  private func samples(_ file: String, store: AudioStore, meta: AudioMetadata) throws -> [Float] {
    WorkerLogic.trimPadding(try AudioCodec.decode(store.readSegment(file, meta: meta)))
  }

  private func audio(_ transcript: ConversationTranscript, _ record: HistoryRecord, in store: AudioStore,
                     days: Int = 7, now: Date? = nil) -> ConversationAudio {
    ConversationAudio(transcript: transcript, records: [record], devices: ["this-mac"],
                      storage: store, retentionDays: days, now: now ?? time(11))
  }
}
