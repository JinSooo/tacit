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

  func testQuotationUsesRegisteredMicrosecondsInsteadOfItsDisplayedClock() throws {
    try withRecording(quote: 22_064..<69_536) { storage, meta in
      let (transcript, record) = try fixture()
      let epoch = Int64(start.timeIntervalSince1970 * 1e6)
      func audioFor(_ from: Int64, _ to: Int64, current: String? = nil) -> ConversationAudio {
        let passage = ConversationAudio.Passage(id: "link", record_id: recordID, version_id: recordID,
          current_version_id: current ?? recordID, note_id: "note",
          cue: .init(from_us: epoch + from, to_us: epoch + to, line: 1))
        return ConversationAudio(transcript: transcript, records: [record], devices: ["this-mac"],
          storage: storage, retentionDays: 7, now: time(11), passage: passage)
      }
      let exact = audioFor(5_379_000, 8_346_000)
      XCTAssertEqual(exact.available, [0])
      let expected = Array(try samples("mic-0002.enc", store: storage, meta: meta)[22_064..<69_536])
      let wav = try XCTUnwrap(exact.bytes(for: 0))
      XCTAssertEqual(wav, WorkerLogic.wav(expected))
      XCTAssertTrue(audioFor(5_379_000, 8_346_000, current: "new-version").available.isEmpty)
      XCTAssertTrue(audioFor(5_379_000, 10_001_000).available.isEmpty)
      XCTAssertTrue(audioFor(5_379_000, 5_379_000).available.isEmpty)
      // A shorter file can authenticate even though it contains only the
      // beginning of the quoted sentence. Do not pad the rest with silence.
      try storage.writeSegment(AudioCodec.encode([Float](repeating: 0.1, count: 32_000)),
                               file: "mic-0002.enc", meta: meta)
      XCTAssertNil(try exact.bytes(for: 0))
      try FileManager.default.removeItem(at: storage.directory(for: meta).appendingPathComponent("mic-0002.enc"))
      XCTAssertTrue(audioFor(5_379_000, 8_346_000).available.isEmpty)
    }
  }

  func testRegisteredQuotationKeepsTheSubMillisecondTailButDoesNotGainAnotherFrame() throws {
    let frames = 22_064..<102_001 // one frame beyond 10.375, which is all the clip timestamp preserves
    try withRecording(quote: frames, extra: 6_001) { storage, meta in
      let (transcript, record) = try fixture()
      let registration = try storage.segmentRegistration(for: meta)
      let span = try XCTUnwrap(registration.lines.last?.span)
      let epoch = try XCTUnwrap(Int64(registration.start))
      XCTAssertGreaterThan(span[1], 10_375_000)
      func sound(_ delta: Int64 = 0) -> ConversationAudio {
        let cue = ConversationAudio.Passage(id: "link", record_id: recordID, version_id: recordID,
          current_version_id: recordID, note_id: "note",
          cue: .init(from_us: epoch + span[0], to_us: epoch + span[1] + delta, line: 1))
        return ConversationAudio(transcript: transcript, records: [record], devices: ["this-mac"],
          storage: storage, retentionDays: 7, now: time(11), passage: cue)
      }
      let expected = Array(try samples("mic-0002.enc", store: storage, meta: meta)[frames])
      XCTAssertEqual(sound().available, [0])
      let actual = try XCTUnwrap(sound().bytes(for: 0))
      XCTAssertEqual(actual, WorkerLogic.wav(expected))
      XCTAssertTrue(sound(63).available.isEmpty)
      let path = try storage.directory(for: meta).appendingPathComponent("mic-0002.enc.timing")
      try FileManager.default.removeItem(at: path)
      XCTAssertTrue(sound().available.isEmpty)
    }
  }

  func testOnlyOneCommittedCutPrefixIsAcceptedForRecordingRetention() {
    XCTAssertTrue(ConversationAudioSource.validRecordingReference(recordingID))
    XCTAssertTrue(ConversationAudioSource.validRecordingReference("cut-" + recordingID))
    XCTAssertFalse(ConversationAudioSource.validRecordingReference("cut-cut-" + recordingID))
    XCTAssertFalse(ConversationAudioSource.validRecordingReference("cut-invalid"))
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

  func testKeptOriginalIsOnlyForControlledPlaybackAndCancellationInvalidatesAnOpenRead() throws {
    try withRecording { storage, meta in
      let (transcript, record) = try fixture()
      let source = ConversationAudioSource { (["this-mac"], storage) }
      let early = AudioCoordinator.RecoveryPolicy(days: 0, purge: nil, deleting: [], device: "this-mac")
      let preview = try XCTUnwrap(source.retention(for: record, policy: early, change: nil))
      let kept = try XCTUnwrap(source.retention(for: record, policy: early, change: (preview.version, true)))
      XCTAssertTrue(kept.kept)
      let late = time(8 * 86400)
      let reader = audio(transcript, record, in: storage, now: late)
      XCTAssertEqual(reader.available, [0, 1])
      XCTAssertNotNil(try reader.bytes(for: 1))
      XCTAssertTrue(reader.refinable.isEmpty)
      let revoked = ConversationAudio(transcript: transcript, records: [record], devices: ["this-mac"],
        storage: storage, retentionDays: 7, now: late, allowKept: false)
      XCTAssertTrue(revoked.available.isEmpty)
      XCTAssertTrue(AudioPolicy.shouldDelete(meta, now: late, retentionDays: 7))
      let (_, redacted) = try fixture(firstLine: timed(2, "我：[已脱敏:密码]。"))
      XCTAssertFalse(audio(transcript, redacted, in: storage, now: late).available.contains(0))
      for policy in [
        AudioCoordinator.RecoveryPolicy(days: 7, purge: late, deleting: [], device: nil),
        AudioCoordinator.RecoveryPolicy(days: 7, purge: nil, deleting: [recordingID], device: nil)
      ] {
        let denied = ConversationAudio(transcript: transcript, records: [record], devices: ["this-mac"],
          storage: storage, retentionDays: policy.days, now: late, purge: policy.purge, deleting: policy.deleting)
        XCTAssertTrue(denied.available.isEmpty)
        XCTAssertThrowsError(try source.retention(for: record, policy: policy, change: nil))
      }
      let (_, other) = try fixture(device: "other")
      XCTAssertThrowsError(try source.retention(for: other, policy: early, change: (kept.version, false)))
      let (_, phone) = try fixture(source: "android.audio")
      XCTAssertThrowsError(try source.retention(for: phone, policy: early, change: (kept.version, false)))
      XCTAssertFalse(try XCTUnwrap(source.retention(for: record, policy: early, change: (kept.version, false))).kept)
      XCTAssertNil(try reader.bytes(for: 1))
      XCTAssertTrue(audio(transcript, record, in: storage, now: late).available.isEmpty)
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
      for masked in ["[已脱敏]", "[REDACTED:phrase]"] {
        let (_, legacy) = try fixture(firstLine: timed(2, "我：先量纸桥，口令是" + masked))
        XCTAssertFalse(audio(corrected, legacy, in: storage).available.contains(0))
      }
      let dir = try storage.directory(for: meta)
      try FileManager.default.removeItem(at: dir.appendingPathComponent("mic-0001.enc"))
      XCTAssertFalse(audio(corrected, record, in: storage).available.contains(0))
      XCTAssertNil(try audio(corrected, record, in: storage).bytes(for: 0))
    }
  }

  @MainActor func testKeepRequiresTheLiveOwnerResponseAndMostRecentCorrection() async throws {
    let revision = "01J00000000000000000000003"
    let target = try MacReaderAudio.Source(["id": recordID, "revision": revision])
    let root: DeviceJSON = .object([
      "id": .string(recordID), "device": .string("this-mac"), "source": .string("mac.audio"),
      "source_ref": .string(recordingID), "t_start": .string(stamp(0)), "t_end": .string(stamp(10)), "body": .string("[")
    ])
    let correction: DeviceJSON = .object([
      "id": .string(recordID), "corrections": .array([.object([
        "id": .string(revision), "source": .string("manual.correction"), "t_start": .string(stamp(20)), "body": .string("[")
      ])])
    ])
    func live(_ rows: [DeviceJSON], status: Int = 200, cursor: DeviceJSON = .null) async throws -> HistoryRecord {
      let fake = HubAPI(base: { URL(string: "https://invalid.test")! }, token: { nil },
        deviceAction: { op, body, _, _ in
          XCTAssertEqual(op, "records.get")
          XCTAssertEqual(body["ids"], .array([.string(target.id)]))
          XCTAssertEqual(body["include_private"], .bool(true))
          XCTAssertEqual(body["include_corrections"], .bool(true))
          return .init(status: status, body: ["records": .array(rows), "next_cursor": cursor], bodyData: Data())
        })
      return try await MacReaderAudio.liveOriginal(target, api: fake, on: .local)
    }
    let result = try await live([root, correction])
    XCTAssertEqual(result.sourceRef, recordingID)
    for (rows, status, cursor) in [([root], 200, DeviceJSON.null), ([root, correction], 403, .null),
                                   ([root, correction], 200, .string("more")), ([], 200, .null)] {
      do {
        _ = try await live(rows, status: status, cursor: cursor)
        XCTFail("An unavailable or stale record cannot authorize retention")
      } catch NSHFailure.changed {}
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

  private func withRecording(quote: Range<Int>? = nil, extra: Int = 0, _ test: (AudioStore, AudioMetadata) throws -> Void) throws {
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
      let count = 16_000 * range.count + (index == 1 ? extra : 0)
      let samples = (0..<count).map { indexInClip in
        Float(sin(Double(indexInClip) * Double(index + 1) / 20)) * 0.2
      }
      let lower = time(Double(range.lowerBound))
      let upper = lower.addingTimeInterval(Double(count) / 16_000)
      let segment = AudioSegment(file: file, track: .mic, start: lower, end: upper, dbfs: -12)
      if quote != nil {
        try store.capture(samples, file: file, meta: meta, start: lower, end: upper)
      } else {
        try store.writeSegment(AudioCodec.encode(samples), file: file, meta: meta)
      }
      meta.segments.append(segment)
    }
    try store.writeMetadata(meta)
    if let quote {
      var first = TranscriptLine(segment: meta.segments[0], local: "me", text: "先量纸桥。")
      first.clipFrames = 32_000..<50_000
      var last = TranscriptLine(segment: meta.segments[1], local: "other", text: "下午再量一次。")
      last.clipFrames = quote
      try store.saveSegmentLocators([first, last], for: meta, rootID: recordID)
    }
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
