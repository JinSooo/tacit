import AudioAnalysis
import AudioStore
import AVFoundation
import CollectorCore
import CryptoKit
import Foundation
import Testing
@testable import ra_audio_worker

private let labPath = ProcessInfo.processInfo.environment["TACIT_RELISTEN_LAB"]

@Test(arguments: [false, true]) func firstPassPreservesFragmentsOnlyWhenTheHubCanCollapseThem(supported: Bool) async throws {
  let (root, store, recording) = try fixture([
    Array(repeating: 0.25, count: 160_000), Array(repeating: 0.5, count: 16_000),
  ], meetings: ["com.synthetic.nightmarket"])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub()
  hub.supportsRelisten = supported
  let models = FakeModels()
  models.language = { $0.count > 32_000 ? "zh" : "ja" }
  models.text = { $0.count > 32_000 ? "晚市的灯塔模型放在入口。" : "あお" }
  let worker = Worker(store: store, hub: hub, device: "mac") { models }

  #expect(try await worker.run() == 0)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains("あお") == supported)
  let saved = try store.readMetadata(at: store.directory(for: recording))
  if supported {
    let batch = try #require(hub.relistenBatches.first)
    let lines = try #require(batch["lines"] as? [[String: Any]])
    #expect(hub.relistenBatches.count == 1)
    #expect(lines.first?["line_index"] as? Int == 1)
    #expect(lines.first?["original_text"] as? String == "あお")
    #expect(lines.first?["collapsed"] as? Bool == true)
    #expect(saved.relisten?.initialSent == true)
    let disk = try Data(contentsOf: store.directory(for: saved).appendingPathComponent("meta.json"))
    #expect(disk.range(of: Data("relisten".utf8)) == nil)
  } else {
    #expect(hub.relistenBatches.isEmpty)
    #expect(saved.relisten == nil)
  }
}

// TACIT_RELISTEN_LAB supplies models/ and two 16 kHz mono files of at most two seconds:
// light.wav (请点亮灯塔) and filler.wav (嗯，啊). Never read or write an existing History.
@Test(.enabled(if: labPath != nil)) func synthesizedMandarinRelistensThroughTheRealWorker() async throws {
  let lab = URL(fileURLWithPath: try #require(labPath), isDirectory: true)
  let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent()
  let server = Process(), input = Pipe(), output = Pipe()
  let runID = UUID().uuidString
  let bun = ProcessInfo.processInfo.environment["TACIT_TEST_BUN"] ??
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".bun/bin/bun").path
  server.executableURL = URL(fileURLWithPath: bun)
  server.arguments = [repo.appendingPathComponent("hub/test/fixtures/mac-relisten.ts").path]
  server.environment = ["TACIT_TEST_RUN_ID": runID, "TMPDIR": NSTemporaryDirectory(), "PATH": "/usr/bin:/bin"]
  server.standardInput = input
  server.standardOutput = output
  try server.run()
  defer {
    input.fileHandleForWriting.closeFile()
    server.waitUntilExit()
    #expect(server.terminationStatus == 0)
  }
  var replies = output.fileHandleForReading.bytes.lines.makeAsyncIterator()
  let port = try #require(UInt16(try await replies.next() ?? ""))
  let hub = Hub(base: try #require(URL(string: "http://127.0.0.1:\(port)")), token: runID)
  let rootID = "01KBZAAAAA0000000000000001"
  let original = "[10:00:00] 我：晚市的灯塔模型放在入口。\n[10:00:07] 对方 1：あお\n[10:00:11] 对方 1：ah\n[10:00:14] 我：现在模型正常了。"
  let record: [String: Any] = [
    "schema": 1, "id": rootID, "device": "mac", "source": "mac.audio", "kind": "span",
    "t_start": "2026-12-10T10:00:00Z", "t_end": "2026-12-10T10:00:20Z",
    "title": "合成展馆录音", "body": original, "capture": ["method": "asr"], "sensitivity": "normal",
  ]
  let ingest = try JSONSerialization.data(withJSONObject: ["device": "mac", "records": [record]])
  _ = try await hub.request("/v1/ingest", body: ingest)
  let start = try #require(AudioPolicy.date("2026-12-10T10:00:00Z"))
  let storage = FileManager.default.temporaryDirectory.appendingPathComponent("relisten-" + UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: storage) }
  let store = try AudioStore(dataDirectory: storage, key: SymmetricKey(size: .bits256))

  func samples(_ name: String) throws -> [Float] {
    let audio = try AVAudioFile(forReading: lab.appendingPathComponent(name + ".wav"))
    try #require(audio.processingFormat.sampleRate == 16_000 && audio.processingFormat.channelCount == 1)
    try #require((1...32_000).contains(audio.length))
    let buffer = try #require(AVAudioPCMBuffer(pcmFormat: audio.processingFormat,
                                               frameCapacity: AVAudioFrameCount(audio.length)))
    try audio.read(into: buffer)
    return Array(UnsafeBufferPointer(start: try #require(buffer.floatChannelData?[0]), count: Int(buffer.frameLength)))
  }
  let light = try samples("light")
  let filler = try samples("filler")
  #expect((1...32_000).contains(light.count))
  #expect((1...32_000).contains(filler.count))

  // Inject the first-pass labels for exactly two of the History lines. Everything after
  // that boundary, including decryption, clip extraction, SenseVoice and publication, is live.
  var meta = AudioMetadata(start: start)
  var lines: [AudioRelistenIndex.Line] = []
  let inputs: [(Double, String, [Float])] = [
    (0, "zh", Array(repeating: 0, count: 96_000)),
    (7, "ja", light),
    (11, "en", filler),
    (14, "zh", Array(repeating: 0, count: 96_000)),
  ]
  for (index, (offset, language, audio)) in inputs.enumerated() {
    let file = String(format: "mic-%04d.enc", index + 1)
    let clipStart = start.addingTimeInterval(offset)
    let duration = Double(audio.count) / 16_000
    meta.segments.append(AudioSegment(file: file, track: .mic, start: clipStart,
                                     end: clipStart.addingTimeInterval(duration), dbfs: -20))
    try store.writeSegment(AudioCodec.encode(audio), file: file, meta: meta)
    // AAC padding is trimmed by the production decoder. Record the actual available interval.
    let decoded = try AudioCodec.decode(store.readSegment(file, meta: meta))
    let sampleCount = min(decoded.count, audio.count)
    lines.append(.init(index: index, file: file, clock: String(format: "10:00:%02d", Int(offset)),
                       startMs: Int64(clipStart.timeIntervalSince1970 * 1000),
                       firstFrame: 0, endFrame: sampleCount, language: language, speaker: nil))
  }
  meta.t_end = LocalTime.iso(start.addingTimeInterval(20))
  try meta.transition(to: .closed, at: start)
  try meta.transition(to: .done, at: start)
  meta.recordSavedTranscript(rootID)
  meta.relisten = AudioRelistenIndex(rootID: rootID, lines: lines, initiallyCollapsed: [1, 2])
  try store.writeMetadata(meta)

  let model = try Models(directory: lab.appendingPathComponent("models"))
  let warm = try model.transcribe(light)
  let worker = Worker(store: store, hub: hub, device: "mac") { model }
  let sync = Sync(retention_days: 7, voiceprint: nil, sample_requests: [], purge_before: nil,
                  delete_conversations: [], conversation_relisten: 1)
  await worker.settleRelisten(sync, knownRecordings: [meta.id], now: start.addingTimeInterval(619))
  let before = try #require(JSONSerialization.jsonObject(with: await hub.request("/v1/conversations/\(rootID)", body: nil)) as? [String: Any])
  let beforeTurns = try #require(before["turns"] as? [[String: Any]])
  let initialSources = beforeTurns.flatMap { ($0["sources"] as? [[String: Any]] ?? []).compactMap { $0["line_index"] as? Int } }
  #expect(initialSources == [0, 3])
  let pending = try store.readMetadata(at: store.directory(for: meta))
  #expect(pending.relisten?.initialSent == true)

  await worker.settleRelisten(sync, knownRecordings: [meta.id], now: start.addingTimeInterval(621))
  let after = try #require(JSONSerialization.jsonObject(with: await hub.request("/v1/conversations/\(rootID)", body: nil)) as? [String: Any])
  let turns = try #require(after["turns"] as? [[String: Any]])
  let originals = try #require(after["records"] as? [[String: Any]])
  let visible = turns.compactMap { $0["text"] as? String }.joined(separator: "\n")
  #expect(visible.contains("点亮"))
  let visibleLineIndices = turns.flatMap { ($0["sources"] as? [[String: Any]] ?? []).compactMap { $0["line_index"] as? Int } }
  #expect(visibleLineIndices == [0, 1, 3])
  #expect(originals.compactMap { $0["body"] as? String } == [original])
  #expect(try store.readMetadata(at: store.directory(for: meta)).relisten == nil)
  #expect(try model.transcribe(light).text == warm.text)
}
