import AudioAnalysis
@testable import AudioShadow
import AudioStore
import CollectorCore
import CryptoKit
import Darwin
import Foundation
@testable import ra_audio_worker
import Testing

private struct ShadowTagger: MusicTagging {
  func probabilities(_ window: ArraySlice<Float>) throws -> [Int: Float] {
    [137: window.first == 0.1 ? 0.80 : 0.91, 0: 0.99]
  }
}

private struct ShadowClip {
  let track: AudioTrack
  let start: Double
  let end: Double
  let tone: UInt8

  init(_ track: AudioTrack, _ start: Double, _ end: Double, _ tone: UInt8) {
    self.track = track
    self.start = start
    self.end = end
    self.tone = tone
  }

  static func decode(_ data: Data) throws -> [Float] {
    let bytes = Array(data)
    try #require(bytes.count == 2)
    let padding = [Float](repeating: 0, count: WorkerLogic.aacPriming)
    return padding + [Float](repeating: Float(bytes[0]) / 10, count: Int(bytes[1]) * 16_000)
  }
}

private struct ShadowFixture {
  let root: URL
  let data: URL
  let models: URL
  let key: SymmetricKey
  let store: AudioStore
  // Segment timestamps persist milliseconds while meeting periods keep the full date precision.
  let now = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970))

  init() throws {
    root = FileManager.default.temporaryDirectory.appendingPathComponent("shadow-test-" + UUID().uuidString)
    data = root.appendingPathComponent("data")
    models = data.appendingPathComponent("models")
    key = SymmetricKey(size: .bits256)
    store = try AudioStore(dataDirectory: data, key: key)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: false)
  }

  func destroy() { try? FileManager.default.removeItem(at: root) }

  func add(_ clips: [ShadowClip], status: AudioStatus = .closed, age: Double = 120,
           periods: [Range<Double>]? = []) throws -> AudioMetadata {
    let start = now.addingTimeInterval(-age)
    var meta = AudioMetadata(start: start)
    meta.meeting_periods = periods?.map {
      .init(app: "test.meeting", start: start.addingTimeInterval($0.lowerBound), end: start.addingTimeInterval($0.upperBound))
    }
    for (index, clip) in clips.enumerated() {
      let file = String(format: "%@-%04d.enc", clip.track.rawValue, index + 1)
      meta.segments.append(.init(file: file, track: clip.track, start: start.addingTimeInterval(clip.start),
                                 end: start.addingTimeInterval(clip.end), dbfs: -20))
      try store.writeSegment(Data([clip.tone, UInt8(clip.end - clip.start)]), file: file, meta: meta)
    }
    meta.t_end = LocalTime.iso(start.addingTimeInterval(clips.map(\.end).max() ?? 0))
    try meta.transition(to: .closed, at: now)
    if status != .closed { try meta.transition(to: status, at: now) }
    try store.writeMetadata(meta)
    return meta
  }

  func run(output: URL, extra: [String] = [], loadTagger: Bool = true,
           inference: FakeModels = FakeModels()) throws -> [String: Any] {
    let args = ["--data-dir", data.path, "--models", models.path, "--out", output.path] + extra
    try AudioShadow.run(args, now: now, openStore: { try AudioStore.openExisting(dataDirectory: $0, key: key) },
                        makeAnalyzer: { store, _ in
      AudioAnalyzer(store: store, decode: ShadowClip.decode, loadMusicTagger: { loadTagger ? ShadowTagger() : nil },
                    loadModels: { inference })
    })
    return try #require(JSONSerialization.jsonObject(with: Data(contentsOf: output)) as? [String: Any])
  }
}

private struct FileSnapshot: Equatable {
  let bytes: Data?
  let modifiedSeconds: Int
  let modifiedNanoseconds: Int
}

private func snapshot(_ root: URL) throws -> [String: FileSnapshot] {
  let enumerator = try #require(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil))
  let urls = [root] + enumerator.compactMap { $0 as? URL }
  return try Dictionary(uniqueKeysWithValues: urls.map { url in
    var info = stat()
    try #require(lstat(url.path, &info) == 0)
    let bytes = info.st_mode & S_IFMT == S_IFREG ? try Data(contentsOf: url) : nil
    return (url.path, FileSnapshot(bytes: bytes, modifiedSeconds: info.st_mtimespec.tv_sec,
                                   modifiedNanoseconds: info.st_mtimespec.tv_nsec))
  })
}

@Test func audioShadowLeavesEncryptedDataAndLegacyDocumentsUntouched() throws {
  let fixture = try ShadowFixture()
  defer { fixture.destroy() }
  let encrypted = try fixture.add([.init(.mic, 0, 3, 1)], status: .waiting_me)
  let legacy = try fixture.add([.init(.mic, 0, 3, 2)], status: .done, age: 240)
  let legacyDirectory = try fixture.store.directory(for: legacy)
  try legacy.encoded().write(to: legacyDirectory.appendingPathComponent("meta.json"))
  try Data("{}".utf8).write(to: legacyDirectory.appendingPathComponent("speakers.json"))
  try Data(#"{"retention_days":2}"#.utf8).write(to: fixture.data.appendingPathComponent("collector-audio-state.json"))
  _ = try fixture.add([.init(.mic, 0, 3, 1)], status: .done, age: 3 * 86_400)

  let before = try snapshot(fixture.data)
  let models = FakeModels(), output = fixture.root.appendingPathComponent("report.json")
  let report = try fixture.run(output: output, inference: models)
  #expect(try snapshot(fixture.data) == before)
  #expect(try FileManager.default.attributesOfItem(atPath: output.path)[.posixPermissions] as? Int == 0o600)

  let rows = try #require(report["recordings"] as? [[String: Any]])
  #expect(rows.compactMap { $0["id"] as? String } == [legacy.id, encrypted.id])
  #expect(report["days"] as? Int == 2)
  #expect(report["voiceprint_provided"] as? Bool == false)
  #expect(report["voiceprint_threshold"] is NSNull)
  let old = try #require(rows.last?["old"] as? [String: Any])
  #expect(old["status"] as? String == "waiting_me")
  let decision = try #require(rows.last?["new_decision"] as? [String: Any])
  #expect(decision["status"] as? String == "waiting_me")
  #expect(decision["reason"] as? String == "voiceprint_unconfirmed")
  let music = try #require(rows.last?["music"] as? [String: Any])
  #expect(music["tagged_segments"] as? Int == 1)
  #expect(music["kept_by_voiceprint"] as? Int == 0)
  #expect(rows.last?["echo"] is NSNull)
  #expect(rows.last?["temporary_meeting_self"] is NSNull)
  #expect(rows.last?["text_unavailable_reason"] as? String == "transcription_disabled")
  #expect(models.embeddings == 0 && models.transcriptions == 0)
  let summary = try #require(report["summary"] as? [String: Any])
  #expect(summary["same"] as? Int == 1)
  #expect(summary["different"] as? Int == 1)
}

@Test func audioShadowRejectsInsideOrExistingOutputBeforeOpeningData() throws {
  let fixture = try ShadowFixture()
  defer { fixture.destroy() }
  let alias = fixture.root.appendingPathComponent("alias")
  try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: fixture.data)
  let existing = fixture.root.appendingPathComponent("existing.json")
  let existingBytes = Data("original".utf8)
  try existingBytes.write(to: existing)
  let dangling = fixture.root.appendingPathComponent("dangling.json")
  try FileManager.default.createSymbolicLink(at: dangling, withDestinationURL: fixture.root.appendingPathComponent("absent"))

  for (output, error) in [
    (fixture.data.appendingPathComponent("report.json"), ShadowError.outputInsideDataDirectory),
    (alias.appendingPathComponent("audio/report.json"), .outputInsideDataDirectory),
    (existing, .outputExists),
    (dangling, .outputExists)
  ] {
    let args = ["--data-dir", fixture.data.path, "--models", fixture.models.path, "--out", output.path]
    #expect(throws: error) {
      try AudioShadow.run(args, openStore: { _ in
        Issue.record("Rejected output must not open the audio store")
        return nil
      }, makeAnalyzer: { _, _ in fatalError("No analyzer is needed for a rejected output") })
    }
  }
  #expect(try Data(contentsOf: existing) == existingBytes)
  #expect(!FileManager.default.fileExists(atPath: fixture.data.appendingPathComponent("report.json").path))

  let late = fixture.root.appendingPathComponent("late.json")
  let reserved = try ShadowOutput(dataPath: fixture.data.path, outputPath: late.path)
  try existingBytes.write(to: late)
  #expect(throws: ShadowError.outputExists) { try reserved.write(Data([1])) }
  #expect(try Data(contentsOf: late) == existingBytes)
}

@Test(arguments: [true, false]) func audioShadowAndWorkerAgreeOnMusicVoiceprintException(matches: Bool) async throws {
  let fixture = try ShadowFixture()
  defer { fixture.destroy() }
  let meta = try fixture.add([.init(.mic, 0, 3, 1), .init(.mic, 4, 7, 2)])
  let workerData = fixture.root.appendingPathComponent("worker", isDirectory: true)
  try FileManager.default.copyItem(at: fixture.data, to: workerData)
  let workerStore = try AudioStore(dataDirectory: workerData, key: fixture.key)
  let hub = FakeHub()
  hub.hit = matches
  let workerModels = FakeModels()
  workerModels.vector = { $0.first == 0.1 ? basis(0) : basis(2) }
  let worker = Worker(store: workerStore, hub: hub, device: "shadow-test", decode: ShadowClip.decode,
                      loadMusicTagger: { ShadowTagger() }, loadModels: { workerModels })
  #expect(try await worker.run() == 0)
  let actual = try workerStore.readMetadata(at: workerStore.directory(for: meta))
  let cache = try worker.clustered(meta)

  let voiceprint = fixture.root.appendingPathComponent("voiceprint.json")
  // The first reference never matches. The second reproduces the worker's one confirmed reference.
  try JSONSerialization.data(withJSONObject: ["centroids": [basis(3), basis(matches ? 0 : 1)], "threshold": 0.49])
    .write(to: voiceprint)
  try fixture.store.updateMetadata(actual)
  let shadowModels = FakeModels()
  shadowModels.vector = workerModels.vector
  let before = try snapshot(fixture.data)
  let output = fixture.root.appendingPathComponent("report.json")
  let report = try fixture.run(output: output, extra: ["--voiceprint", voiceprint.path, "--transcribe"], inference: shadowModels)
  #expect(try snapshot(fixture.data) == before)

  let row = try #require((report["recordings"] as? [[String: Any]])?.first)
  let decision = try #require(row["new_decision"] as? [String: Any])
  let music = try #require(row["music"] as? [String: Any])
  let summary = try #require(report["summary"] as? [String: Any])
  #expect(actual.status == (matches ? .done : .skipped))
  #expect(decision["status"] as? String == actual.status.rawValue)
  #expect(decision["reason"] as? String == (matches ? "direct_self_speech" : "music"))
  #expect(music["tagged_segments"] as? Int == 2)
  #expect(music["kept_by_voiceprint"] as? Int == cache.musicVoiceprintCheck?.matchedSegments.count ?? 0)
  #expect(music["maximum_probability"] as? Double == 0.91)
  #expect(summary["same"] as? Int == 1)
  #expect(!(try String(contentsOf: output, encoding: .utf8)).contains("合成测试文字"))

  let fast = try fixture.run(output: fixture.root.appendingPathComponent("fast.json"),
                             extra: ["--voiceprint", voiceprint.path], inference: shadowModels)
  let fastRow = try #require((fast["recordings"] as? [[String: Any]])?.first)
  let fastDecision = try #require(fastRow["new_decision"] as? [String: Any])
  #expect(fastDecision["before_transcription"] as? String == actual.status.rawValue)
  if matches {
    #expect(fastDecision["status"] is NSNull)
    #expect(fastDecision["reason"] as? String == "transcription_disabled")
  } else {
    #expect(fastDecision["status"] as? String == "skipped")
  }
}

@Test func audioShadowReplaysMeetingBoundariesAndTemporarySelfAfterEchoCleanup() throws {
  let fixture = try ShadowFixture()
  defer { fixture.destroy() }
  _ = try fixture.add([
    .init(.mic, 0, 22, 1),
    .init(.mic, 22, 25, 2),
    .init(.sys, 21, 27, 2)
  ], status: .done, periods: [2..<22, 18..<25])
  let models = FakeModels()
  models.vector = { $0.first == 0.1 ? basis(0) : basis(1) }
  models.text = { $0.first == 0.1 ? "synthetic microphone speech" : "synthetic system echo" }
  let output = fixture.root.appendingPathComponent("report.json")
  let report = try fixture.run(output: output, extra: ["--transcribe"], inference: models)
  let row = try #require((report["recordings"] as? [[String: Any]])?.first)
  let meeting = try #require(row["meeting"] as? [String: Any])
  let echo = try #require(row["echo"] as? [String: Any])
  #expect(meeting["has_periods"] as? Bool == true)
  #expect(meeting["total_period_seconds"] as? Double == 23)
  #expect(meeting["excluded_system_seconds"] as? Double == 2)
  #expect(meeting["outside_microphone_seconds"] as? Double == 2)
  #expect(echo["text_clips_removed"] as? Int == 1)
  #expect(row["temporary_meeting_self"] as? Bool == true)
  #expect(row["text_unavailable_reason"] is NSNull)
}

private func basis(_ index: Int) -> [Float] {
  var vector = [Float](repeating: 0, count: 512)
  vector[index] = 1
  return vector
}
