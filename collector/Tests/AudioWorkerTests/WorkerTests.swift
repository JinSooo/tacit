@testable import AudioAnalysis
import Foundation
import Testing
import CryptoKit
import AVFoundation
import CollectorCore
import AudioStore
@testable import ra_audio_worker

final class FakeModels: Inference {
  var originalTiming: WordTiming?
  func timedText(_ samples: [Float]) throws -> (text: String, timing: WordTiming?) {
    (try transcribe(samples).text, originalTiming)
  }
  var lastWord: ([Float]) throws -> WordTiming? = { _ in nil }
  func wordTiming(_ samples: [Float]) throws -> WordTiming? { try lastWord(samples) }
  var transcriptions = 0
  var embeddings = 0
  var text: ([Float]) -> String = { _ in "合成测试文字" }
  var language: ([Float]) -> String? = { _ in nil }
  var vector: ([Float]) -> [Float] = { _ in [1] + Array(repeating: 0, count: 511) }
  var afterTranscribe: () throws -> Void = {}
  func embedding(_ samples: [Float]) throws -> [Float] { embeddings += 1; return vector(samples) }
  func transcribe(_ samples: [Float]) throws -> Recognition {
    transcriptions += 1
    try afterTranscribe()
    return Recognition(text: text(samples), confidence: 0.9, language: language(samples))
  }
}
final class FakeRecoveryTranscriber: Transcription {
  var inputs: [Float] = []
  var recognize: () throws -> Recognition = { Recognition(text: "补转专用合成文字", confidence: nil, language: "zh") }
  func transcribe(_ samples: [Float]) throws -> Recognition {
    inputs.append(try #require(samples.first))
    return try recognize()
  }
}
final class FakeHub: HubTransport {
  var offline = false
  var voice = true
  var hit = true
  var voiceThreshold = Voiceprint.defaultThreshold
  var reject = false
  var duplicate = false
  var ingestOverride: [String: Any]?
  var ingestContexts: [[String: Any]] = []
  var onIngest: (([[String: Any]]) throws -> Void)?
  var paths: [String] = []
  var records: [[String: Any]] = []
  var requests: [[String: Any]] = []
  var purgeBefore: String?
  var deleted: [String] = []
  var samples: [[String: Any]] = []
  var uploads: [[String: Any]] = []
  var lineUploads: [[String: Any]] = []
  var supportsRelisten = false
  var transcriptionTerms: [String] = []
  var relistenBatches: [[String: Any]] = []
  func request(_ path: String, body: Data?) async throws -> Data {
    paths.append(path)
    if offline { throw WorkerError.pendingDelivery }
    let json = try body.map { try JSONSerialization.jsonObject(with: $0) as! [String: Any] } ?? [:]
    var reply: [String: Any] = [:]
    if path.hasPrefix("/v1/audio/sync?") {
      let vector: [Float] = hit ? [1] + Array(repeating: 0, count: 511) : [0, 1] + Array(repeating: 0, count: 510)
      reply = ["retention_days": 7, "voiceprint": voice ? ["vector": vector, "threshold": voiceThreshold] : NSNull(), "sample_requests": requests, "delete_conversations": deleted, "purge_before": purgeBefore as Any? ?? NSNull()]
      if supportsRelisten { reply["conversation_relisten"] = 1 }
      if path.contains("local_terms=1") { reply["transcription_terms"] = transcriptionTerms }
    } else if path == "/v1/audio/embeddings" {
      let speakers = json["speakers"] as! [[String: Any]]
      uploads.append(json)
      // 与 hub 一致：空说话人列表返回 400。
      if speakers.isEmpty { throw WorkerError.http }
      #expect(speakers.allSatisfy { ($0["centroid"] as? [Double])?.count == 512 })
      reply = ["speakers": speakers.map { ["local": $0["local"]!, "speaker_id": "speaker-test", "label": "说话人 A", "is_me": true] }]
    } else if path == "/v1/ingest" {
      let batch = json["records"] as! [[String: Any]]
      if let context = json["operation_context"] as? [String: Any] { ingestContexts.append(context) }
      try onIngest?(batch)
      records += batch
      reply = ingestOverride ?? ["accepted": reject || duplicate ? 0 : 1, "duplicates": duplicate ? 1 : 0, "rejected": reject ? [["index": 0, "errors": ["synthetic rejection"]]] : []]
    } else if path == "/v1/audio/lines" {
      lineUploads.append(json)
      if let lines = json["lines"] as? [[String: Any]] { reply = ["stored": lines.count] }
    } else if path == "/v1/audio/samples" {
      // 和 hub 一样：每个说话人（测试里只有一个）最多存 3 段。
      let stored = samples.reduce(0) { $0 + ($1["clips"] as! [Any]).count }
      guard stored + (json["clips"] as! [Any]).count <= 3 else { throw WorkerError.http }
      samples.append(json)
    } else if path == "/v1/audio/conversation-relisten/members" {
      let root = json["record_id"] as! String
      let saved = try #require(records.first { $0["id"] as? String == root })
      reply = ["id": root, "revision_id": root, "eligible": true, "body": saved["body"]!,
               "members": [["record_id": root, "revision_id": root, "t_start": saved["t_start"]!, "t_end": saved["t_end"]!]]]
    } else if path == "/v1/audio/conversation-relisten" {
      relistenBatches.append(json)
      reply = ["duplicate": false]
    }
    return try JSONSerialization.data(withJSONObject: reply)
  }
}
func fixture(_ samples: [[Float]], meetings: [String] = [], age: TimeInterval = 120, encode: ([Float]) throws -> Data = AudioCodec.encode) throws -> (URL, AudioStore, AudioMetadata) {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("worker-test-" + UUID().uuidString)
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let start = Date().addingTimeInterval(-age)
  var meta = AudioMetadata(start: start); meta.meeting_apps = meetings
  var offset = 0.0
  for (i, audio) in samples.enumerated() {
    let track: AudioTrack = i % 2 == 0 ? .mic : .sys
    let file = String(format: "%@-%04d.enc", track.rawValue, i + 1)
    let duration = Double(audio.count) / 16000
    meta.segments.append(AudioSegment(file: file, track: track, start: start.addingTimeInterval(offset), end: start.addingTimeInterval(offset + duration), dbfs: -20))
    try store.writeSegment(encode(audio), file: file, meta: meta)
    offset += duration + 1
  }
  meta.t_end = LocalTime.iso(start.addingTimeInterval(offset))
  try meta.transition(to: .closed, at: Date()); try store.writeMetadata(meta)
  return (root, store, meta)
}

@Test func savedSpeakerCacheKeepsFinalCentroidsWithoutClusteringScratchSpace() throws {
  let (root, store, meta) = try fixture([], encode: { _ in Data() })
  defer { try? FileManager.default.removeItem(at: root) }
  let models = FakeModels()
  let worker = Worker(store: store, hub: FakeHub(), device: "mac-test") { models }
  var speakers = [LocalSpeaker]()
  for shift in 1...3 {
    let vector = (0..<512).map { Float(sin(Double(($0 + 1) * shift))) }
    _ = WorkerLogic.assign(vector: vector, track: .mic, seconds: 3.125, speakers: &speakers)
  }
  let cache = SpeakerCache(segments: meta.segments, windows: [], speakers: speakers,
                           hub: [.init(local: "S1", speaker_id: "synthetic", label: "甲", is_me: true)],
                           version: SpeakerCache.current)
  let url = try worker.cacheURL(meta)
  try store.writePrivateData(JSONEncoder().encode(cache), to: url)
  let before = try Data(contentsOf: url).count
  let old = try worker.clustered(meta)
  #expect(old.speakers.first?.weightedSum.count == 512)
  try worker.save(old, meta)
  let after = try Data(contentsOf: url).count
  print("Encrypted speaker cache fixture \(before) -> \(after) bytes")
  #expect(after < before / 2)
  #expect(try SpeakerCache.isSettled(store.readPrivateData(at: url)))
  let restored = try worker.clustered(meta)
  #expect(restored.speakers.allSatisfy { $0.weightedSum.isEmpty })
  #expect(restored.speakers.map(\.centroid) == speakers.map(\.centroid))
  #expect(restored.speakers.map(\.seconds) == speakers.map(\.seconds))
  #expect(restored.hub.first?.speaker_id == "synthetic")
  #expect(models.embeddings == 0)
}

@Test func savedAudioCleanupRemovesOnlyProvenOriginalFiles() async throws {
  let step = 2.0 * Double.pi * 440.0 / 16_000.0
  let samples = (0..<96_000).map { Float(sin(Double($0) * step) * 0.2) }
  let (root, store, accepted) = try fixture([samples], encode: { _ in Data(repeating: 7, count: 65_536) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  let textFile = root.appendingPathComponent("transcripts.json")
  hub.onIngest = { try JSONSerialization.data(withJSONObject: $0).write(to: textFile, options: .atomic) }
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in samples }) { models }
  let originalFile = try store.directory(for: accepted).appendingPathComponent(accepted.segments[0].file)
  let originalSize = try ReclaimableFile.read(originalFile)
  let bytes = try #require(originalSize).bytes
  #expect(try await worker.run() == 0)
  let savedText = try Data(contentsOf: textFile)
  let transcript = try #require(hub.records.first?["body"] as? String)
  #expect(transcript.contains("合成测试文字"))
  let stored = try store.readMetadata(at: store.directory(for: accepted))
  #expect(stored.saved_transcript_id == (hub.records.first?["id"] as? String))
  let samplePlan = try store.previewSavedAudio(pendingSamples: [accepted.id])
  #expect(samplePlan.bytes == 0)
  let plan = try store.previewSavedAudio(pendingSamples: [])
  #expect(plan.bytes == bytes)

  func additional(_ status: AudioStatus, in target: AudioStore) throws -> AudioMetadata {
    let start = Date().addingTimeInterval(-120)
    var meta = AudioMetadata(start: start)
    let end = start.addingTimeInterval(1)
    meta.segments = [AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: end, dbfs: -20)]
    if status != .open {
      meta.t_end = LocalTime.iso(end)
      try meta.transition(to: .closed, at: end)
      if status != .closed { try meta.transition(to: status, at: end, error: status == .failed ? "fixture" : nil) }
    }
    try target.writeSegment(Data(repeating: 3, count: 8_192), file: "mic-0001.enc", meta: meta)
    try target.writeMetadata(meta)
    return meta
  }

  let other = try AudioStore(dataDirectory: root.appendingPathComponent("second-device"), key: SymmetricKey(size: .bits256))
  var otherDone = try additional(.done, in: other)
  otherDone.recordSavedTranscript(ULID.make())
  try other.updateMetadata(otherDone)
  let olderPlan = try other.previewSavedAudio(pendingSamples: [])
  let speakerFile = try other.directory(for: otherDone).appendingPathComponent("speakers.json")
  try other.writePrivateData(Data(#"{"hub":[{"local":"S1"}]}"#.utf8), to: speakerFile)
  #expect(olderPlan.bytes > 0)
  #expect(try other.removeSavedAudio(olderPlan, pendingSamples: []) == 0)
  #expect(try other.previewSavedAudio(pendingSamples: nil).bytes == 0)
  #expect(try other.previewSavedAudio(pendingSamples: [otherDone.id]).bytes == 0)
  #expect(try other.previewSavedAudio(pendingSamples: []).bytes == olderPlan.bytes)
  let protected = try [AudioStatus.open, .closed, .failed, .waiting_me, .skipped, .done].map { try additional($0, in: store) }
  var finishedAfterPreview = try additional(.done, in: store)
  finishedAfterPreview.recordSavedTranscript(ULID.make())
  try store.updateMetadata(finishedAfterPreview)
  let before = try store.previewSavedAudio(pendingSamples: []).bytes

  let busy = try store.lockWorker()
  #expect(throws: AudioError.self) { try store.removeSavedAudio(plan, pendingSamples: []) }
  // Simulate the descriptor a concurrent spawn holds until exec. The real
  // owner has finished, so cleanup must be able to acquire the lock right away.
  let inherited = dup(busy.fileDescriptor)
  try #require(inherited >= 0)
  defer { _ = close(inherited) }
  busy.releaseWorkerLock()
  #expect(try store.removeSavedAudio(plan, pendingSamples: [accepted.id]) == 0)
  #expect(try store.removeSavedAudio(plan, pendingSamples: []) == bytes)
  #expect(try store.removeSavedAudio(plan, pendingSamples: []) == 0)
  #expect(try ReclaimableFile.read(originalFile) == nil)
  #expect(try store.readMetadata(at: store.directory(for: accepted)).removing_original_audio == true)
  #expect(try store.readPrivateData(at: store.directory(for: accepted).appendingPathComponent("speakers.json")).count > 0)
  #expect(hub.records.first?["body"] as? String == transcript)
  #expect(try Data(contentsOf: textFile) == savedText)
  for meta in protected + [finishedAfterPreview] {
    #expect(try store.readSegment("mic-0001.enc", meta: meta).count == 8_192)
  }
  #expect(try other.readSegment("mic-0001.enc", meta: otherDone).count == 8_192)
  let after = try store.previewSavedAudio(pendingSamples: []).bytes
  #expect(before - after == bytes)
  print("Saved audio allocated bytes: \(before) -> \(after), released \(bytes); transcript, six protected states, new completion and second device retained")
}

@Test func savedAudioCleanupKeepsEmptyMeetingAndSkipsWorkerForRemovedAudio() async throws {
  let step = 2.0 * Double.pi * 440.0 / 16_000.0
  let samples = (0..<96_000).map { Float(sin(Double($0) * step) * 0.2) }
  let (root, store, meeting) = try fixture([samples], meetings: ["test.meeting"], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  models.text = { _ in "" }
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in samples }) { models }
  #expect(try await worker.run() == 0)
  let empty = try store.readMetadata(at: store.directory(for: meeting))
  #expect(empty.status == .done)
  #expect(hub.records.first?["body"] as? String == "")
  #expect(empty.saved_transcript_id == nil)
  #expect(try store.previewSavedAudio(pendingSamples: []).bytes == 0)

  let (otherRoot, otherStore, original) = try fixture([samples, samples], meetings: ["test.meeting"], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: otherRoot) }
  let otherHub = FakeHub()
  models.text = { _ in "合成测试文字" }
  let otherWorker = Worker(store: otherStore, hub: otherHub, device: "mac-test", decode: { _ in samples }) { models }
  #expect(try await otherWorker.run() == 0)
  let originalDir = try otherStore.directory(for: original)
  var partial = try otherStore.readMetadata(at: originalDir)
  // This failure boundary only exists with loose originals. Restore that
  // layout before simulating interruption after the marker and first unlink.
  #expect(try otherStore.rearrangeAudio(unpack: true).failed == 0)
  try partial.beginOriginalAudioRemoval()
  try otherStore.updateMetadata(partial)
  try FileManager.default.removeItem(at: originalDir.appendingPathComponent(original.segments[0].file))
  let plan = try otherStore.previewSavedAudio(pendingSamples: [])
  #expect(try otherStore.removeSavedAudio(plan, pendingSamples: []) > 0)
  #expect(try ReclaimableFile.read(originalDir.appendingPathComponent(original.segments[1].file)) == nil)
  otherHub.requests = [["id": "sample-test", "speaker_id": "speaker-test", "local": "S1", "conversation_ref": original.id]]
  let transcriptions = models.transcriptions
  #expect(try await otherWorker.run() == 0)
  #expect(otherHub.lineUploads.isEmpty && otherHub.samples.isEmpty && models.transcriptions == transcriptions)
  #expect(try otherStore.previewSavedAudio(pendingSamples: []).bytes == 0)
}

@Test func workerWaitingRetryDuplicateSamplesAndSkipped() async throws {
  let step = 2.0 * Double.pi * 440.0 / 16000.0
  let synthetic: [Float] = (0..<96000).map { Float(sin(Double($0) * step) * 0.2) }
  let (root, store, meta) = try fixture([synthetic], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in synthetic }) { models }
  hub.voice = false
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == .waiting_me)
  #expect(models.transcriptions == 0)
  let original = try store.readPrivateData(at: store.directory(for: meta).appendingPathComponent("speakers.json"))
  hub.voice = true; hub.reject = true
  #expect(try await worker.run() == 1)
  #expect(try store.conversations().first?.status == .failed)
  #expect(try store.conversations().first?.attempts == 1)
  hub.reject = false; hub.duplicate = true
  hub.requests = [["id": "request-test", "speaker_id": "speaker-test", "local": "S1", "conversation_ref": meta.id]]
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.saved_transcript_id == nil)
  #expect(try store.conversations().first?.status == .done)
  #expect(!hub.samples.isEmpty)
  let clips = hub.samples[0]["clips"] as! [[String: String]]
  #expect(clips.count <= 3)
  #expect(clips.allSatisfy { Data(base64Encoded: $0["data"]!)!.count <= 320044 })
  let cached = try store.readPrivateData(at: store.directory(for: meta).appendingPathComponent("speakers.json"))
  #expect(try JSONDecoder().decode(SpeakerCache.self, from: original).windows == JSONDecoder().decode(SpeakerCache.self, from: cached).windows)
  let (otherRoot, otherStore, _) = try fixture([synthetic], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: otherRoot) }
  let otherHub = FakeHub(); otherHub.hit = false
  let other = Worker(store: otherStore, hub: otherHub, device: "mac-test", decode: { _ in synthetic }) { FakeModels() }
  #expect(try await other.run() == 0)
  #expect(try otherStore.conversations().first?.status == .skipped)
  #expect(otherHub.records.isEmpty)
  #expect(otherHub.paths.contains { $0.hasSuffix("/skipped") })
}

// 回归：每段都短于 1.5 秒时算不出声纹，曾因上传空说话人被 hub 拒绝而一直 failed。
@Test func workerHandlesConversationTooShortForVoiceprint() async throws {
  let short: [Float] = Array(repeating: 0.1, count: 16000)
  for (voice, meetings, expected) in [(false, [String](), AudioStatus.waiting_me), (true, [], .skipped), (true, ["us.zoom.xos"], .done)] {
    let (root, store, _) = try fixture([short], meetings: meetings)
    defer { try? FileManager.default.removeItem(at: root) }
    let hub = FakeHub(); hub.voice = voice
    let worker = Worker(store: store, hub: hub, device: "mac-test") { FakeModels() }
    #expect(try await worker.run() == 0)
    #expect(try store.conversations().first?.status == expected)
    #expect(!hub.paths.contains("/v1/audio/embeddings"))
  }
}

// 回归：一段对话里同一说话人有多段连续人声时，旧逻辑一次请求发多段，占满 hub 的 3 段上限，其余请求永远 400。
@Test func workerSendsOneClipPerSampleRequest() async throws {
  let step = 2.0 * Double.pi * 440.0 / 16000.0
  let synthetic: [Float] = (0..<96000).map { Float(sin(Double($0) * step) * 0.2) }
  let (root, store, meta) = try fixture([synthetic, synthetic, synthetic], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(); hub.voice = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in synthetic }) { FakeModels() }
  #expect(try await worker.run() == 0)
  hub.requests = (1...3).map { ["id": "request-\($0)", "speaker_id": "speaker-test", "local": "S1", "conversation_ref": meta.id] }
  #expect(try await worker.run() == 0)
  #expect(hub.samples.count == 3)
  #expect(hub.samples.allSatisfy { ($0["clips"] as! [Any]).count == 1 })
}

// 回归：不开会时系统声音（音乐、视频）不进记录，它的说话人也不上传到待确认列表；开会时两路都保留。
@Test func workerDropsSystemAudioOutsideMeetings() async throws {
  let step = 2.0 * Double.pi * 440.0 / 16000.0
  let synthetic: [Float] = (0..<48000).map { Float(sin(Double($0) * step) * 0.2) }
  for meetings in [[], ["us.zoom.xos"]] {
    let (root, store, _) = try fixture([synthetic, synthetic], meetings: meetings, encode: { _ in Data([1, 2, 3]) })
    defer { try? FileManager.default.removeItem(at: root) }
    let hub = FakeHub(), models = FakeModels()
    let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in synthetic }) { models }
    hub.voice = false
    #expect(try await worker.run() == 0)
    #expect(try store.conversations().first?.status == (meetings.isEmpty ? .waiting_me : .done))
    hub.voice = true
    #expect(try await worker.run() == 0)
    #expect(try store.conversations().first?.status == .done)
    #expect(hub.uploads.count == 1)
    let tracks = (hub.uploads.last?["speakers"] as? [[String: Any]])?.compactMap { $0["track"] as? String }
    let body = hub.records.first?["body"] as? String ?? ""
    let lines = body.split(separator: "\n").count
    if meetings.isEmpty {
      #expect(tracks == ["mic"]); #expect(lines == 1); #expect(models.transcriptions == 1)
    } else {
      #expect(Set(tracks ?? []) == ["mic", "sys"]); #expect(lines == 2)
    }
  }
}

@Test(arguments: [false, true], [false, true])
func workerTranscribesMeetingsBeforeVoiceConfirmation(meeting: Bool, wasWaiting: Bool) async throws {
  let audio = [[Float](repeating: 0.1, count: 48_000), [Float](repeating: 0.2, count: 48_000),
               [Float](repeating: 0.3, count: 7_000)]
  let (root, store, original) = try fixture(audio, meetings: meeting ? ["test.meeting"] : [],
    encode: { Data([UInt8(audio.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var meta = original
  if wasWaiting { try meta.transition(to: .waiting_me, at: Date()) }
  if !wasWaiting {
    let start = try #require(AudioPolicy.date(meta.t_start)), end = try #require(AudioPolicy.date(meta.t_end))
    meta.meeting_periods = meeting ? [.init(app: "test.meeting", start: start, end: end)] : []
  }
  try store.updateMetadata(meta)
  let hub = FakeHub(), models = FakeModels()
  hub.voice = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { audio[Int($0[0])] }) { models }
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == (meeting ? .done : .waiting_me))
  if meeting {
    let body = try #require(hub.records.first?["body"] as? String)
    let lines = body.split(separator: "\n")
    #expect(lines.count == 3)
    #expect(lines.allSatisfy { $0.contains(" 对方：") })
    #expect(!body.contains(" 我："))
    #expect(hub.uploads.count == 1)
    hub.requests = [["id": "synthetic-confirmation", "speaker_id": "speaker-test", "local": "S1", "conversation_ref": meta.id]]
    #expect(try await worker.run() == 0)
    #expect(hub.samples.count == 1)
    #expect(hub.records.count == 1)
  } else {
    #expect(models.transcriptions == 0)
    #expect(hub.records.isEmpty)
  }
}

@Test(arguments: [false, true])
func workerPublishesOnlyMeetingSystemSegmentsUnlessMetadataPredatesPeriods(legacy: Bool) async throws {
  let audio = (1...6).map { [Float](repeating: Float($0) / 10, count: 48_000) }
  let texts = ["outside microphone alpha", "outside speaker bravo", "live agenda", "system reply", "outside microphone charlie", "outside speaker delta"]
  let (root, store, original) = try fixture(audio, meetings: ["test.meeting"], encode: { Data([UInt8(audio.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var meta = original
  let start = try #require(AudioPolicy.date(meta.t_start))
  for i in meta.segments.indices {
    let beginning = start.addingTimeInterval(Double(i / 2 * 12))
    meta.segments[i].t_start = LocalTime.iso(beginning)
    meta.segments[i].t_end = LocalTime.iso(beginning.addingTimeInterval(3))
  }
  if !legacy {
    meta.meeting_periods = [.init(app: "test.meeting", start: start.addingTimeInterval(9), end: start.addingTimeInterval(20))]
  }
  meta.t_end = meta.segments.last?.t_end
  try store.writeMetadata(meta)
  let hub = FakeHub(), models = FakeModels()
  models.text = { texts[Int(($0[0] * 10).rounded()) - 1] }
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { audio[Int($0[0])] }) { models }
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == .done)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(texts.filter(body.contains) == (legacy ? texts : Array(texts[2...3])))
  // Even the local recognizer need not process unrelated audio in a mixed file.
  #expect(models.transcriptions == (legacy ? 6 : 2))
}

@Test func workerDoesNotUseOutsideSystemVoiceForMeetingEchoDetection() async throws {
  let audio = (1...4).map { [Float](repeating: Float($0) / 10, count: 48_000) }
  let (root, store, original) = try fixture(audio, meetings: ["test.meeting"], encode: { Data([UInt8(audio.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var meta = original
  let start = try #require(AudioPolicy.date(meta.t_start))
  for (i, bounds) in [(7.0, 10.0), (3, 8), (24, 27), (11, 14)].enumerated() {
    meta.segments[i].t_start = LocalTime.iso(start.addingTimeInterval(bounds.0))
    meta.segments[i].t_end = LocalTime.iso(start.addingTimeInterval(bounds.1))
  }
  // The outside clip's persisted end second ends exactly at the meeting start.
  meta.meeting_periods = [.init(app: "test.meeting", start: start.addingTimeInterval(9), end: start.addingTimeInterval(20))]
  meta.t_end = meta.segments[2].t_end
  try store.writeMetadata(meta)
  let hub = FakeHub(), models = FakeModels()
  models.text = { samples in
    switch samples[0] {
    case 0.2: return "Outside playback reference"
    case 0.3: return ""
    default: return "Shared synthetic words"
    }
  }
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { audio[Int($0[0])] }) { models }
  #expect(try await worker.run() == 0)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains(" 我：Shared synthetic words"))
  #expect(body.contains(" 对方：Shared synthetic words"))
  #expect(!body.contains("Outside playback reference"))
}

@Test func workerContinuesAfterCorruptConversationAndCapsRetries() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  var ids: [String] = []
  for n in 0..<2 {
    let start = Date().addingTimeInterval(Double(n - 120))
    var meta = AudioMetadata(start: start)
    meta.t_end = LocalTime.iso(start.addingTimeInterval(2))
    meta.segments = [AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: start.addingTimeInterval(2), dbfs: -20)]
    try meta.transition(to: .closed, at: Date()); try store.writeMetadata(meta); ids.append(meta.id)
  }
  let hub = FakeHub(), models = FakeModels()
  let worker = Worker(store: store, hub: hub, device: "mac-test") { models }
  for _ in 0..<3 { #expect(try await worker.run() == 2) }
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().allSatisfy { $0.status == .failed && $0.attempts == 3 && $0.error == "音频处理失败" })
  #expect(models.transcriptions == 0)
}

@Test func workerUsesTwoRolesWithAnExistingVoiceprint() async throws {
  let synthetic: [Float] = Array(repeating: 0.2, count: 48000)
  let (root, store, _) = try fixture([synthetic, synthetic], meetings: ["us.zoom.xos"], encode: { _ in Data([1]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub()
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in synthetic }) { FakeModels() }
  #expect(try await worker.run() == 0)
  let record = try #require(hub.records.first)
  let body = try #require(record["body"] as? String)
  // 对方只说了 3 秒，太短不编号。
  #expect(body.contains(" 我：")); #expect(body.contains(" 对方："))
  #expect(hub.uploads.isEmpty)
  #expect((record["people"] as? [String]) == [])
}

@Test(.enabled(if: ProcessInfo.processInfo.environment["RA_WORKER_SMOKE_MODELS"] != nil, "用 collector/scripts/worker-smoke.sh 运行真实模型集成测试"))
func vendorWorkerSmoke() async throws {
  let env = ProcessInfo.processInfo.environment
  let source = URL(fileURLWithPath: env["RA_WORKER_SMOKE_VENDOR"]!)
  func read(_ path: URL) throws -> [Float] {
    let file = try AVAudioFile(forReading: path)
    #expect(file.processingFormat.sampleRate == 16000)
    let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: buffer)
    return Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
  }
  let examples = source.appendingPathComponent("sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/test_wavs")
  let (root, store, meta) = try fixture(["zh", "en"].map { try read(examples.appendingPathComponent("\($0).wav")) }, meetings: ["us.zoom.xos"])
  defer { try? FileManager.default.removeItem(at: root) }
  let models = URL(fileURLWithPath: env["RA_WORKER_SMOKE_MODELS"]!)
  let transport: any HubTransport
  if let url = env["RA_WORKER_SMOKE_HUB"] { transport = Hub(base: URL(string: url)!, token: "synthetic-token") }
  else { transport = FakeHub() }
  let worker = Worker(store: store, hub: transport, device: "mac-test") { try Models(directory: models) }
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == .done)
  #expect(try store.conversations().first?.id == meta.id)

  // Opt-in large weights exercise the same one-shot request as the confirmation dialog.
  if env["RA_WORKER_SMOKE_WHISPER"] != nil {
    let clips = try ["notebook", "lantern", "bicycle"].map { try read(models.appendingPathComponent("\($0).wav")) }
    let (otherRoot, recoveryStore, closed) = try fixture(clips, meetings: ["test.meeting"])
    defer { try? FileManager.default.removeItem(at: otherRoot) }
    var skipped = closed
    try skipped.transition(to: .skipped, at: Date())
    try recoveryStore.updateMetadata(skipped)
    let rows = try recoveryStore.recoverableRecordings(from: .distantPast, to: .distantFuture,
                                                       retentionDays: 7, purgeBefore: nil, deleting: [])
    let row = try #require(rows.first)
    let request = row.request(for: Array(row.clips.prefix(2)))
    try recoveryStore.saveRecoveryRequest(request)
    let recoveryWorker = Worker(store: recoveryStore, hub: transport, device: "mac-test") { try Models(directory: models) }
    try await recoveryWorker.recover(request.locator) { try Whisper(modelDirectory: models) }
    #expect(try recoveryStore.conversations().first?.manually_recovered == true)
  }
}

// 沙箱没有 AAC 编码服务或监听权限时，单独测真实模型；不冒充完整加密/AAC/HTTP 链路。
@Test(.enabled(if: ProcessInfo.processInfo.environment["RA_WORKER_BENCH_VENDOR"] != nil, "需指定只读 vendor 目录"))
func vendorInferenceBenchmark() throws {
  let source = URL(fileURLWithPath: ProcessInfo.processInfo.environment["RA_WORKER_BENCH_VENDOR"]!)
  let staging = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: staging) }
  try FileManager.default.createSymbolicLink(at: staging.appendingPathComponent("sense-voice"), withDestinationURL: source.appendingPathComponent("sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"))
  let speaker = "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
  try FileManager.default.createSymbolicLink(at: staging.appendingPathComponent(speaker), withDestinationURL: source.appendingPathComponent(speaker))
  let load = Date()
  let models = try Models(directory: staging)
  print("模型加载 seconds=\(Date().timeIntervalSince(load))")
  let begin = Date()
  var speakers: [LocalSpeaker] = []
  for (i, name) in ["zh", "en"].enumerated() {
    let file = try AVAudioFile(forReading: source.appendingPathComponent("sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/test_wavs/\(name).wav"))
    let pcm = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: pcm)
    let samples = Array(UnsafeBufferPointer(start: pcm.floatChannelData![0], count: Int(pcm.frameLength)))
    let start = Date()
    for window in WorkerLogic.windows(count: samples.count, segment: i) {
      let vector = try models.embedding(Array(samples[window.offset..<(window.offset + window.count)]))
      #expect(vector.count == 512)
      _ = WorkerLogic.assign(vector: vector, track: i == 0 ? .mic : .sys, seconds: Double(window.count) / 16000, speakers: &speakers)
    }
    let recognized = try models.transcribe(samples)
    #expect(!recognized.text.isEmpty)
    print("vendor=\(name) confidence_available=\(recognized.confidence == nil ? 0 : 1)")
    print("vendor=\(name) audio_seconds=\(Double(samples.count) / 16000) processing_seconds=\(Date().timeIntervalSince(start))")
  }
  var usage = rusage(); getrusage(RUSAGE_SELF, &usage)
  print("vendor_conversation segments=2 seconds=\(Date().timeIntervalSince(begin)) peak_rss_bytes=\(usage.ru_maxrss)")
}

// 本机分析用：RA_ECHO_PROBE=对话 id，读这台机器上的录音，比较旧的整句回声规则和新规则各去掉多少 mic 行。不上传、不写库。
@Test(.enabled(if: ProcessInfo.processInfo.environment["RA_ECHO_PROBE"] != nil, "需指定对话 id"))
func echoProbe() throws {
  let env = ProcessInfo.processInfo.environment
  let root = URL(fileURLWithPath: env["RA_DATA_DIR"] ?? (NSHomeDirectory() + "/Library/Application Support/tacit"))
  let store = try AudioStore(dataDirectory: root)
  let models = try Models(directory: root.appendingPathComponent("models"))
  guard let meta = try store.conversations().first(where: { $0.id == env["RA_ECHO_PROBE"] }) else { Issue.record("找不到对话"); return }
  var lines: [TranscriptLine] = []
  for segment in meta.segments.sorted(by: { $0.t_start < $1.t_start }) {
    let text = try models.transcribe(WorkerLogic.trimPadding(AudioCodec.decode(store.readSegment(segment.file, meta: meta)))).text
    if !text.isEmpty { lines.append(TranscriptLine(segment: segment, local: "", text: text)) }
  }
  let mic = lines.filter { $0.segment.track == .mic }
  let old = mic.filter { m in !lines.contains { s in s.segment.track == .sys && m.segment.t_start < s.segment.t_end && s.segment.t_start < m.segment.t_end && WorkerLogic.similarity(m.text, s.text) >= 0.6 } }
  let new = WorkerLogic.removeEcho(lines).filter { $0.segment.track == .mic }
  print("echo_probe mic=\(mic.count) sys=\(lines.count - mic.count) old_kept=\(old.count) new_kept=\(new.count)")
  for l in new.prefix(15) { print("echo_probe kept \(l.segment.t_start.suffix(14)) \(l.text)") }
}

// 本机分析用：RA_BLEED_PROBE=对话 id，算每段 mic 和同时段 sys 的声纹相似度，看放歌、开会时能不能分开。
@Test(.enabled(if: ProcessInfo.processInfo.environment["RA_BLEED_PROBE"] != nil, "需指定对话 id"))
func bleedProbe() throws {
  let env = ProcessInfo.processInfo.environment
  let root = URL(fileURLWithPath: NSHomeDirectory() + "/Library/Application Support/tacit")
  let store = try AudioStore(dataDirectory: root)
  let models = try Models(directory: root.appendingPathComponent("models"))
  for id in env["RA_BLEED_PROBE"]!.split(separator: ",").map(String.init) {
    guard let meta = try store.conversations().first(where: { $0.id == id }) else { continue }
    let segs = meta.segments.sorted { $0.t_start < $1.t_start }
    func audio(_ s: AudioSegment) throws -> [Float] { WorkerLogic.trimPadding(try AudioCodec.decode(store.readSegment(s.file, meta: meta))) }
    var sysVec: [String: [Float]] = [:]
    for s in segs where s.track == .sys { let a = try audio(s); if a.count >= 8000 { sysVec[s.file] = try models.embedding(a) } }
    var scores: [(Double, String)] = []
    for m in segs where m.track == .mic {
      let a = try audio(m); guard a.count >= 8000 else { continue }
      let v = try models.embedding(a)
      let overl = segs.filter { $0.track == .sys && m.t_start < $0.t_end && $0.t_start < m.t_end }
      guard !overl.isEmpty else { scores.append((-2, "no-sys")); continue }
      let best = overl.compactMap { sysVec[$0.file] }.map { WorkerLogic.cosine(v, $0) }.max() ?? -1
      let text = try models.transcribe(a).text
      scores.append((best, text))
    }
    let withSys = scores.filter { $0.0 > -2 }
    print("bleed_probe \(id.suffix(6)) mic=\(scores.count) overlapping=\(withSys.count)")
    for t in [0.3, 0.4, 0.5, 0.6] { print("bleed_probe   >=\(t): \(withSys.filter { $0.0 >= t }.count)") }
    for (s, text) in withSys.sorted(by: { $0.0 > $1.0 }) { print(String(format: "bleed_probe   %.2f %@", s, String(text.prefix(30)))) }
  }
}

// 本机分析用：RA_CLUSTER_PROBE=对话 id，用新的归并重新算一遍说话人（只算不存、不上传），和"我"的声纹比。
@Test(.enabled(if: ProcessInfo.processInfo.environment["RA_CLUSTER_PROBE"] != nil, "需指定对话 id"))
func clusterProbe() throws {
  let env = ProcessInfo.processInfo.environment
  let root = URL(fileURLWithPath: NSHomeDirectory() + "/Library/Application Support/tacit")
  let store = try AudioStore(dataDirectory: root)
  let worker = Worker(store: store, hub: FakeHub(), device: "probe") { try Models(directory: root.appendingPathComponent("models")) }
  let me = env["RA_ME_VECTOR"].map { $0.split(separator: ",").compactMap { Float($0) } }
  for id in env["RA_CLUSTER_PROBE"]!.split(separator: ",").map(String.init) {
    guard var meta = try store.conversations().first(where: { $0.id == id }) else { continue }
    meta.segments.sort { $0.t_start == $1.t_start ? $0.file < $1.file : $0.t_start < $1.t_start }
    let c = try worker.analyzer.computeClusters(meta)
    let labelled = meta.segments.indices.filter { i in c.windows.contains { $0.segment == i } }.count
    print("cluster_probe \(id.suffix(6)) speakers=\(c.speakers.count) segments=\(meta.segments.count) labelled=\(labelled)")
    for s in c.speakers.sorted(by: { $0.seconds > $1.seconds }) {
      print(String(format: "cluster_probe   %@ %@ %.0fs me=%.2f", s.local, s.track.rawValue, s.seconds, me.map { WorkerLogic.cosine($0, s.centroid) } ?? -9))
    }
  }
}

// 2026-11-11：旧版写进历史的对话按新规则重认一次（另存每句是谁），之后不再重复。
@Test func workerRelabelsOldConversationsOnce() async throws {
  let step = 2.0 * Double.pi * 440.0 / 16000.0
  let synthetic: [Float] = (0..<96000).map { Float(sin(Double($0) * step) * 0.2) }
  let (root, store, meta) = try fixture([synthetic], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub()
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in synthetic }) { FakeModels() }
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == .done)
  #expect(!hub.paths.contains("/v1/audio/lines"))
  // 模拟上一版缓存和已完成标记：新版本仍须重认一次。
  let url = try store.directory(for: try store.conversations().first!).appendingPathComponent("speakers.json")
  var json = try JSONSerialization.jsonObject(with: store.readPrivateData(at: url)) as! [String: Any]
  json["version"] = 3
  try JSONSerialization.data(withJSONObject: json).write(to: url)
  try Data().write(to: store.root.appendingPathComponent("relabel-v3"))
  #expect(try await worker.run() == 0)
  #expect(hub.paths.filter { $0 == "/v1/audio/lines" }.count == 1)
  #expect(try JSONDecoder().decode(SpeakerCache.self, from: store.readPrivateData(at: url)).version == 4)
  #expect(try await worker.run() == 0)
  #expect(hub.paths.filter { $0 == "/v1/audio/lines" }.count == 1)
  // 都重认完了，留下标记，采集端不再为此启动转写进程。
  #expect(FileManager.default.fileExists(atPath: store.root.appendingPathComponent(WorkerLogic.relabelMarker).path))
  _ = meta
}

// 两处生产路径都必须用文字确认：首次转写不跳过混合段，旧录音重认上传 visible。
@Test func workerMeetingBleedAndRelabelPreserveMixedSpeech() async throws {
  let question = "呃，这个card指的是是卡片是吗？卡片对卡片呃，那大家就先从panel开始，就先后开卡片。"
  let system = "那大家就先从灯开始，就先摆开盒掉。"
  let micAudio = [Float](repeating: 0.1, count: 48000), sysAudio = [Float](repeating: 0.2, count: 48000)
  for (meetings, micText, hidden) in [(["com.tencent.meeting"], question, false), (["com.tencent.meeting"], system, true), ([], question, true)] {
    let (root, store, original) = try fixture([micAudio, sysAudio], meetings: meetings, encode: { Data([$0[0] < 0.15 ? 1 : 2]) })
    defer { try? FileManager.default.removeItem(at: root) }
    var meta = original
    let start = AudioPolicy.date(meta.t_start)!
    meta.segments[1] = AudioSegment(file: meta.segments[1].file, track: .sys, start: start.addingTimeInterval(1), end: start.addingTimeInterval(4), dbfs: -20)
    try store.writeMetadata(meta)
    let hub = FakeHub(), models = FakeModels()
    models.text = { $0[0] < 0.15 ? micText : system }
    let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { $0[0] == 1 ? micAudio : sysAudio }) { models }
    if meetings.isEmpty {
      // Legacy records could already have passed the old presence rule.
      try meta.transition(to: .done, at: Date())
      try store.updateMetadata(meta)
    } else {
      #expect(try await worker.run() == 0)
      let body = try #require(hub.records.first?["body"] as? String)
      let micClock = "[\(WorkerLogic.clock(meta.t_start, seconds: true))]"
      #expect(body.contains(micClock) == !hidden)
      if !hidden { #expect(body.contains(question)) }
      #expect(body.contains(system))
    }
    var cache = try worker.clustered(meta)
    cache.version = 3
    try worker.save(cache, meta)
    #expect(try await worker.run() == 0)
    let uploaded = try #require(hub.lineUploads.last?["lines"] as? [[String: Any]])
    let mic = try #require(uploaded.first { $0["at"] as? String == WorkerLogic.clock(meta.t_start, seconds: true) })
    #expect(mic["hidden"] as? Bool == hidden)
    #expect(mic["speaker_id"] as? String == "speaker-test")
    #expect(try await worker.run() == 0)
    #expect(hub.lineUploads.count == 1)
  }
}


@Test func workerRejectsInvalidIngestCountsAndRetries() async throws {
  let synthetic = (0..<48000).map { Float(sin(Double($0) * 0.17) * 0.2) }
  let (root, store, _) = try fixture([synthetic], meetings: ["us.zoom.xos"], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub()
  hub.ingestOverride = ["accepted": -1, "duplicates": 2, "rejected": []]
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in synthetic }) { FakeModels() }
  #expect(try await worker.run() == 1)
  #expect(try store.conversations().first?.status == .failed)
  hub.ingestOverride = nil; hub.duplicate = true
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == .done)
}

@Test func oversizedAudioMessagesLeaveTheNextRequestUsable() async throws {
  let outbound = Pipe(), inbound = Pipe()
  let host = StdioLineChannel(readFD: outbound.fileHandleForReading.fileDescriptor,
                              writeFD: inbound.fileHandleForWriting.fileDescriptor)
  let worker = StdioHubTransport(channel: StdioLineChannel(readFD: inbound.fileHandleForReading.fileDescriptor,
                                                           writeFD: outbound.fileHandleForWriting.fileDescriptor))
  let large = String(repeating: "x", count: 16 * 1024 * 1024)
  let task = Task.detached {
    defer {
      try? inbound.fileHandleForWriting.close()
      try? outbound.fileHandleForReading.close()
    }
    var operations = [String]()
    await AudioProxy.serve(channel: host, deviceID: "mac-abcd2345") { op, _ in
      operations.append(op)
      let body: [String: DeviceJSON] = op == "audio.samples" ? ["sample": .string(large)] : ["ok": .bool(true)]
      return DeviceResponsePayload(status: 200, body: body, bodyData: Data())
    }
    return operations
  }
  defer { try? outbound.fileHandleForWriting.close() }
  for (op, payload) in [("embeddings", large), ("samples", "")] {
    do {
      _ = try await worker.request("/v1/audio/" + op, body: JSONEncoder().encode(["synthetic": payload]))
      Issue.record("Oversized message was accepted")
    } catch let error as AudioRequestRefused {
      #expect(error.status == 413)
    }
  }
  let reply = try await worker.request("/v1/audio/sync")
  #expect(try JSONDecoder().decode([String: Bool].self, from: reply) == ["ok": true])
  try outbound.fileHandleForWriting.close()
  #expect(await task.value == ["audio.samples", "audio.sync"])
}

@Test(arguments: [false, true])
func aLostAudioProxyPausesTheBatchWithoutChargingTheNextRecording(brokenWrite: Bool) async throws {
  let inbound = Pipe(), outbound = Pipe()
  let worker = StdioHubTransport(channel: StdioLineChannel(readFD: inbound.fileHandleForReading.fileDescriptor,
                                                           writeFD: outbound.fileHandleForWriting.fileDescriptor))
  if brokenWrite { try outbound.fileHandleForReading.close() }
  try inbound.fileHandleForWriting.close()
  await #expect(throws: WorkerError.deliveryPaused) { try await worker.request("/v1/audio/sync") }
}

@Test(arguments: [false, true])
func workerRunsOverStdioProxyWithoutTokenFile(switchWhileTranscribing: Bool) async throws {
  let step = 2.0 * Double.pi * 440.0 / 16000.0
  let synthetic: [Float] = (0..<96000).map { Float(sin(Double($0) * step) * 0.2) }
  let (root, store, _) = try fixture([synthetic], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: root) }
  // 目录内没有 token 文件，验证子进程完全走宿主代理。
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("token").path))

  let workerToHost = Pipe()
  let hostToWorker = Pipe()
  let hostChannel = StdioLineChannel(
    readFD: workerToHost.fileHandleForReading.fileDescriptor,
    writeFD: hostToWorker.fileHandleForWriting.fileDescriptor
  )
  let workerChannel = StdioLineChannel(
    readFD: hostToWorker.fileHandleForReading.fileDescriptor,
    writeFD: workerToHost.fileHandleForWriting.fileDescriptor
  )

  var ops: [String] = []
  var ingestedDevices: [String] = []
  let gate = RemoteSwitchWriteGate()
  let proxyTask = Task.detached {
    await AudioProxy.serve(channel: hostChannel, deviceID: "mac-abcd2345") { op, body in
      ops.append(op)
      if switchWhileTranscribing && op == "ingest" { gate.setPaused(true) }
      try gate.begin()
      defer { gate.end() }
      let replyObj: [String: Any]
      switch op {
      case "audio.sync":
        let vector: [Double] = [1.0] + Array(repeating: 0.0, count: 511)
        replyObj = [
          "retention_days": 7,
          "voiceprint": ["vector": vector, "threshold": 0.49],
          "sample_requests": [],
          "delete_conversations": [],
          "purge_before": NSNull(),
        ]
      case "ingest":
        let recs = try #require(body["records"]?.arrayValue)
        ingestedDevices.append(contentsOf: recs.compactMap { $0["device"]?.stringValue })
        replyObj = ["accepted": recs.count, "duplicates": 0, "rejected": []]
      default:
        replyObj = [:]
      }
      let data = try JSONSerialization.data(withJSONObject: replyObj)
      let decoded = try JSONDecoder().decode([String: DeviceJSON].self, from: data)
      return DeviceResponsePayload(status: 200, body: decoded, bodyData: data)
    }
  }

  let worker = Worker(store: store, hub: StdioHubTransport(channel: workerChannel), device: "mac-abcd2345", decode: { _ in synthetic }) { FakeModels() }
  let failures = try await worker.run()
  try workerToHost.fileHandleForWriting.close()
  await proxyTask.value
  try? workerToHost.fileHandleForReading.close()
  try? hostToWorker.fileHandleForReading.close()
  try? hostToWorker.fileHandleForWriting.close()

  #expect(failures == 0)
  let conversation = try #require(try store.conversations().first)
  #expect(conversation.status == (switchWhileTranscribing ? .closed : .done))
  #expect((conversation.attempts ?? 0) == 0)
  #expect(ops == ["audio.sync", "ingest"])
  #expect(ingestedDevices == (switchWhileTranscribing ? [] : ["mac-abcd2345"]))
}

@Test(arguments: ["remote", "local", "purged", "deleted"])
func workerProcessesExpiredPendingAudioOnlyOnRemoteAndHonorsExplicitDeletion(mode: String) async throws {
  let samples = (0..<96_000).map { Float(sin(Double($0) * 0.17) * 0.2) }
  let (root, store, meta) = try fixture([samples], age: 8 * 86_400, encode: { _ in Data([1]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub()
  if mode == "purged" { hub.purgeBefore = LocalTime.iso(Date().addingTimeInterval(-7 * 86_400)) }
  if mode == "deleted" { hub.deleted = [meta.id] }
  let inference = FakeModels()
  let worker = Worker(store: store, hub: hub, device: "mac-fixture", remoteDelivery: mode != "local",
                      decode: { _ in samples }, loadModels: { inference })
  #expect(try await worker.run() == 0)
  if mode == "remote" {
    #expect(try store.conversations().first?.status == .done)
    #expect(hub.records.first?["id"] as? String == meta.id)
    #expect(inference.transcriptions == 1)
    #expect(try store.cleanup(now: Date(), retentionDays: 7, preservingPending: true) == [meta.id])
  } else {
    #expect(try store.conversations().first?.status == .closed)
    #expect(hub.records.isEmpty)
    #expect(inference.transcriptions == 0)
  }
}

@Test(arguments: [false, true], [false, true])
func workerRequiresSelfSpeechAfterEchoRemoval(meeting: Bool, matchingLoopbackVoiceprint: Bool) async throws {
  let audio = [Float(0.1), 0.2, -0.1].map { [Float](repeating: $0, count: 48000) }
  let (root, store, original) = try fixture(audio,
    meetings: meeting ? ["us.zoom.xos"] : [], encode: { Data([UInt8(audio.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var meta = original
  let start = try #require(AudioPolicy.date(meta.t_start))
  meta.segments[1] = AudioSegment(file: meta.segments[1].file, track: .sys,
                                  start: start.addingTimeInterval(1), end: start.addingTimeInterval(4), dbfs: -20)
  try store.writeMetadata(meta)
  let hub = FakeHub(), models = FakeModels()
  models.vector = { samples in
    let sameVoice = samples[0] == 0.1 || (samples[0] == 0.2 && matchingLoopbackVoiceprint)
    return (sameVoice ? [1, 0] : [0, 1]) + Array(repeating: 0, count: 510)
  }
  models.text = { $0[0] > 0 ? "明天下午三点开会" : "收到，我会带上测试材料" }
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { audio[Int($0[0])] }) { models }
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == (meeting ? .done : .skipped))
  if meeting {
    #expect((hub.records.first?["body"] as? String)?.contains("测试材料") == true)
  } else {
    #expect(models.transcriptions > 0)
    #expect(hub.records.isEmpty)
    #expect(hub.paths.contains("/v1/audio/conversations/\(meta.id)/skipped"))
  }
}

@Test(arguments: [false, true])
func workerRequiresADirectVoiceprintMatchBeyondTheLooselyAttachedSelfLine(directLineSurvives: Bool) async throws {
  let audio = [[Float](repeating: 0.1, count: 48_000), [Float](repeating: 0.2, count: 48_000),
               [Float](repeating: 0.3, count: 16_000)]
  let (root, store, meta) = try fixture(audio, encode: { Data([UInt8(audio.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  models.vector = { samples in
    (samples[0] == 0.3 ? [0.35, sqrt(1 - 0.35 * 0.35)] : [1, 0]) + Array(repeating: 0, count: 510)
  }
  models.text = { samples in
    if samples[0] == 0.3 { return "Synthetic short reply" }
    return directLineSurvives ? "Synthetic direct match" : ""
  }
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { audio[Int($0[0])] }) { models }
  let cache = try worker.clustered(meta)
  #expect(cache.windows.first { $0.segment == 2 }?.local == "S1")
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == (directLineSurvives ? .done : .skipped))
  if directLineSurvives {
    let body = try #require(hub.records.first?["body"] as? String)
    #expect(body.contains(" 我：Synthetic short reply"))
    #expect(body.contains(" 我：Synthetic direct match"))
  } else {
    #expect(hub.records.isEmpty)
  }
}

@Test(arguments: [false, true])
func workerDiscardsTranscriptionWhenAudioWasDeleted(remove: Bool) async throws {
  let audio = [Float](repeating: 0.1, count: 48000)
  let (root, store, meta) = try fixture([audio], encode: { _ in Data([1]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let directory = try store.directory(for: meta)
  let hub = FakeHub(), models = FakeModels()
  models.afterTranscribe = {
    if remove {
      let deleted = try store.cleanup(now: Date(), retentionDays: 7, deleting: [meta.id])
      #expect(deleted == [meta.id])
    }
  }
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in audio }) { models }
  #expect(try await worker.run() == 0)
  #expect(models.transcriptions == 1)
  #expect(FileManager.default.fileExists(atPath: directory.path) == !remove)
  #expect(hub.records.count == (remove ? 0 : 1))
  #expect(try await worker.run() == 0)
  #expect(models.transcriptions == 1)
}

@Test(arguments: [false, true])
func explicitRecoveryTranscribesOnlySelectedRetainedAudio(exhausted: Bool) async throws {
  let input = (1...7).map { Array(repeating: Float($0) / 10, count: 64_000) }
  let (root, store, closed) = try fixture(input, encode: { Data([UInt8(input.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels(), recovery = FakeRecoveryTranscriber()
  hub.hit = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { input[Int($0[0])] }) { models }
  if exhausted {
    var failed = closed
    for _ in 0..<3 { try failed.transition(to: .failed, at: Date(), error: "synthetic failure") }
    try store.updateMetadata(failed)
  } else {
    #expect(try await worker.run() == 0)
    #expect(hub.paths.contains("/v1/audio/conversations/\(closed.id)/skipped"))
  }
  #expect(try await worker.run() == 0)
  #expect(models.transcriptions == 0)
  #expect(hub.records.isEmpty)

  let list = try store.recoverableRecordings(from: .distantPast, to: .distantFuture,
                                             retentionDays: 7, purgeBefore: nil, deleting: [])
  let listed = try #require(list.first)
  #expect(listed.reason == (exhausted ? .failed : .skipped))
  #expect(listed.clips.map(\.segment.track) == [.mic, .mic, .mic, .mic])
  let request = listed.request(for: [listed.clips[1], listed.clips[3]])
  let preview = try store.resolveRecovery(request)
  let exact = try #require(preview.selected[listed.clips[1].id])
  #expect(try store.readRecoveryClip(exact, in: preview.original) == Data([2]))
  // Simulate one missing legacy file after selection. The request must
  // survive the layout change, and expire only for the missing clip.
  #expect(try store.rearrangeAudio(unpack: true).failed == 0)
  let removed = try store.directory(for: closed).appendingPathComponent(listed.clips[0].id)
  try FileManager.default.removeItem(at: removed)
  #expect(throws: RecordingRecoveryError.expired) { try store.resolveRecovery(listed.request(for: [listed.clips[0]])) }

  try store.saveRecoveryRequest(request)
  let previousEmbeddings = models.embeddings
  var recoveryLoads = 0
  try await worker.recover(request.locator) {
    recoveryLoads += 1
    return recovery
  }
  #expect(hub.records.count == 1)
  #expect(hub.records.first?["id"] as? String == closed.id)
  #expect(hub.records.first?["source_ref"] as? String == closed.id)
  #expect((hub.records.first?["body"] as? String)?.contains("补转专用合成文字") == true)
  #expect((hub.records.first?["capture"] as? [String: Any])?["confidence"] == nil)
  #expect(recoveryLoads == 1 && recovery.inputs == [0.3, 0.7])
  #expect(models.transcriptions == 0 && models.embeddings > previousEmbeddings)
  #expect(hub.uploads.isEmpty && hub.samples.isEmpty && hub.lineUploads.isEmpty)
  let stored = try store.readMetadata(at: store.directory(for: closed))
  #expect(stored.status == .done && stored.manually_recovered == true)
  #expect(stored.segments == closed.segments)
  #expect(try store.previewSavedAudio(pendingSamples: [], legacyRecords: [closed.id: closed.id]).bytes == 0)
  await #expect(throws: RecordingRecoveryError.expired) { try await worker.recover(request) { recovery } }
  #expect(try await worker.run() == 0)
  #expect(models.transcriptions == 0)
  #expect(hub.records.count == 1)
}

@Test func explicitRecoveryIgnoresUnrelatedUndecodableClipsAndRetainsEchoReferences() async throws {
  let input = (1...3).map { Array(repeating: Float($0) / 10, count: 64_000) }
  let (root, store, closed) = try fixture(input, encode: { Data([UInt8(input.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var failed = closed
  for _ in 0..<3 { try failed.transition(to: .failed, at: Date(), error: "fixture") }
  try store.updateMetadata(failed)
  let hub = FakeHub(), recovery = FakeRecoveryTranscriber()
  enum DecodeFailure: Error { case unreadable }
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { data in
    guard data == Data([0]) else { throw DecodeFailure.unreadable }
    return input[0]
  }) { FakeModels() }
  func request() throws -> RecordingRecoveryRequest {
    let list = try store.recoverableRecordings(from: .distantPast, to: .distantFuture,
                                               retentionDays: 7, purgeBefore: nil, deleting: [])
    let entry = try #require(list.first)
    return try entry.request(for: [#require(entry.clips.first)])
  }
  let first = failed.segments[0]
  let start = try #require(AudioPolicy.date(first.t_start))
  var overlap = failed
  overlap.segments[1] = .init(file: failed.segments[1].file, track: .sys, start: start,
                               end: start.addingTimeInterval(4), dbfs: -20)
  try store.updateMetadata(overlap)
  let withEcho = try request()
  #expect(try store.resolveRecovery(withEcho).context.segments.map(\.file) == [first.file, failed.segments[1].file])
  await #expect(throws: DecodeFailure.unreadable) { try await worker.recover(withEcho) { recovery } }
  #expect(hub.records.isEmpty)
  try store.updateMetadata(failed)
  try await worker.recover(request()) { recovery }
  #expect(hub.records.count == 1 && recovery.inputs == [0.1])
  #expect(try store.readMetadata(at: store.directory(for: closed)).segments == closed.segments)
}

@Test func explicitRecoveryRequiresTheSameTranscriptOnDuplicateDelivery() async throws {
  let input = Array(repeating: Float(0.25), count: 64_000)
  let (root, store, closed) = try fixture([input], encode: { _ in Data([1]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var skipped = closed
  try skipped.transition(to: .skipped, at: Date())
  try store.updateMetadata(skipped)
  let hub = FakeHub(), models = FakeModels(), recovery = FakeRecoveryTranscriber()
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in input }) { models }
  let listed = try #require(try store.recoverableRecordings(from: .distantPast, to: .distantFuture,
      retentionDays: 7, purgeBefore: nil, deleting: []).first)
  let request = listed.request(for: listed.clips)
  hub.duplicate = true
  await #expect(throws: RecordingRecoveryError.unconfirmedSelection) { try await worker.recover(request) { recovery } }
  hub.ingestOverride = ["accepted": 0, "duplicates": 1, "verified_duplicates": 0, "rejected": []]
  await #expect(throws: RecordingRecoveryError.unconfirmedSelection) { try await worker.recover(request) { recovery } }
  #expect(try store.readMetadata(at: store.directory(for: closed)).status == .skipped)
  hub.ingestOverride?["verified_duplicates"] = 1
  try await worker.recover(request) { recovery }
  #expect(try store.readMetadata(at: store.directory(for: closed)).status == .done)
}

@Test func explicitRecoveryDoesNotConsumeTheRecordingWhenTheModelFails() async throws {
  let input = Array(repeating: Float(0.25), count: 64_000)
  let (root, store, original) = try fixture([input], encode: { _ in Data([1]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var skipped = original
  try skipped.transition(to: .skipped, at: Date())
  try store.updateMetadata(skipped)
  let hub = FakeHub(), models = FakeModels(), recovery = FakeRecoveryTranscriber()
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in input }) { models }
  let listed = try #require(try store.recoverableRecordings(from: .distantPast, to: .distantFuture,
      retentionDays: 7, purgeBefore: nil, deleting: []).first)
  let failed = listed.request(for: listed.clips)
  try store.saveRecoveryRequest(failed)
  await #expect(throws: WorkerError.models) { try await worker.recover(failed.locator) { throw WorkerError.models } }
  #expect(hub.records.isEmpty && models.transcriptions == 0)
  #expect(try store.readMetadata(at: store.directory(for: original)).status == .skipped)
  #expect(throws: RecordingRecoveryError.expired) { try store.takeRecoveryRequest(failed.locator) }

  let retry = listed.request(for: listed.clips)
  try store.saveRecoveryRequest(retry)
  try await worker.recover(retry.locator) { recovery }
  #expect(hub.records.count == 1 && recovery.inputs == [0.25])
  #expect(try store.readMetadata(at: store.directory(for: original)).status == .done)
}

@Test func explicitRecoveryRejectsChangedAndExpiredClipsBeforeIngest() async throws {
  let input = Array(repeating: Float(0.25), count: 64_000)
  let (root, store, closed) = try fixture([input], age: 120, encode: { _ in Data([1]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var skipped = closed
  try skipped.transition(to: .skipped, at: Date())
  try store.updateMetadata(skipped)
  let hub = FakeHub(), models = FakeModels(), recovery = FakeRecoveryTranscriber()
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in input }) { models }
  let list = try store.recoverableRecordings(from: .distantPast, to: .distantFuture,
                                             retentionDays: 7, purgeBefore: nil, deleting: [])
  let available = try #require(list.first)
  let request = available.request(for: available.clips)
  hub.purgeBefore = LocalTime.iso(Date().addingTimeInterval(600))
  await #expect(throws: RecordingRecoveryError.expired) {
    try await worker.recover(request) {
      Issue.record("An expired selection must not load the recovery model")
      return recovery
    }
  }
  #expect(recovery.inputs.isEmpty)
  hub.purgeBefore = nil
  recovery.recognize = {
    hub.deleted = [closed.id]
    return Recognition(text: "这是要删除的虚构记录", confidence: nil)
  }
  await #expect(throws: RecordingRecoveryError.expired) { try await worker.recover(request) { recovery } }
  #expect(recovery.inputs.count == 1)
  #expect(hub.records.isEmpty)
  hub.deleted = []
  try store.writeSegment(Data([2]), file: available.clips[0].id, meta: closed)
  await #expect(throws: RecordingRecoveryError.expired) { try await worker.recover(request) { recovery } }
  #expect(recovery.inputs.count == 1)

  let updated = try store.recoverableRecordings(from: .distantPast, to: .distantFuture,
                                                retentionDays: 7, purgeBefore: nil, deleting: [])
  let snapshot = try #require(updated.first)
  let end = try #require(AudioPolicy.date(skipped.t_end))
  skipped.segments.append(.init(file: "mic-0002.enc", track: .mic, start: end, end: end.addingTimeInterval(4), dbfs: -20))
  skipped.t_end = LocalTime.iso(end.addingTimeInterval(4))
  try store.writeSegment(Data([3]), file: "mic-0002.enc", meta: skipped)
  try store.updateMetadata(skipped)
  await #expect(throws: RecordingRecoveryError.expired) { try await worker.recover(snapshot.request(for: snapshot.clips)) { recovery } }
  #expect(recovery.inputs.count == 1 && models.transcriptions == 0)
  #expect(hub.records.isEmpty)
}

@Test func recoveryListOmitsExpiredUnreadableAndUnprocessedRecordings() throws {
  let input = Array(repeating: Float(0.25), count: 64_000)
  let (root, store, closed) = try fixture([input, input], age: 86400 * 8, encode: { _ in Data([1]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var skipped = closed
  func listings(_ days: Int) throws -> [RecoverableRecording] {
    try store.recoverableRecordings(from: .distantPast, to: .distantFuture, retentionDays: days,
                                   purgeBefore: nil, deleting: [])
  }
  #expect(try listings(0).isEmpty)
  try skipped.transition(to: .skipped, at: Date())
  try store.updateMetadata(skipped)
  #expect(try listings(7).isEmpty)
  #expect(try listings(0).first?.clips.count == 1)
  let mic = try store.directory(for: skipped).appendingPathComponent(skipped.segments[0].file)
  try Data([1]).write(to: mic)
  #expect(try listings(0).isEmpty)
}

@Test func recoveryReturnsPlayableInMemoryAudio() throws {
  let waveform = (0..<64_000).map { Float(sin(Double($0) * 0.08) * 0.15) }
  let (root, store, closed) = try fixture([waveform])
  defer { try? FileManager.default.removeItem(at: root) }
  var skipped = closed
  try skipped.transition(to: .skipped, at: Date())
  try store.updateMetadata(skipped)
  let list = try store.recoverableRecordings(from: .distantPast, to: .distantFuture,
                                             retentionDays: 7, purgeBefore: nil, deleting: [])
  let row = try #require(list.first)
  let selection = try store.resolveRecovery(row.request(for: row.clips))
  let clip = try #require(selection.selected[row.clips[0].id])
  let aac = try store.readRecoveryClip(clip, in: selection.original)
  let wav = WorkerLogic.wav(WorkerLogic.trimPadding(try AudioCodec.decode(aac)))
  let player = try AVAudioPlayer(data: wav)
  #expect(player.duration > 3)
}


@Test func workerRetriesIngestOnTheSameTraceAfterRestart() async throws {
  let (root, store, meta) = try fixture([Array(repeating: 0.2, count: 32_000)], meetings: ["synthetic meeting"])
  defer { try? FileManager.default.removeItem(at: root) }
  let scope = OperationRecorder.scope(route: .local, device: "mac-fixture", identity: "synthetic-hub")
  let first = try #require(store.operationRecorder(directory: root, scope: scope, attemptWaitMilliseconds: 10_000))
  let hub = FakeHub()
  hub.onIngest = { _ in throw WorkerError.pendingDelivery }
  // The app supplies both paths. Model use and the diagnostic outbox must not share a lock.
  let models = root.appendingPathComponent("models")
  try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
  let worker = Worker(store: store, hub: hub, device: "mac-fixture", remoteDelivery: true,
                      recorder: first, modelsDirectory: models) { FakeModels() }
  #expect(try await worker.run() == 0)
  await worker.flushDiagnostics()
  #expect(try store.conversations().first?.status == .closed)
  let before = try #require(await first.batch())
  await first.acknowledge(before)

  let reopened = try #require(store.operationRecorder(directory: root, scope: scope, attemptWaitMilliseconds: 10_000))
  hub.onIngest = nil
  let restarted = Worker(store: store, hub: hub, device: "mac-fixture", remoteDelivery: true,
                         recorder: reopened, modelsDirectory: models) { FakeModels() }
  #expect(try await restarted.run() == 0)
  await restarted.flushDiagnostics()
  #expect(try store.conversations().first?.status == .done)
  #expect(hub.records.map { $0["id"] as? String } == [meta.id])
  let after = try #require(await reopened.batch())
  let batch = try JSONDecoder().decode([String: DeviceJSON].self, from: JSONEncoder().encode(after))
  let events = try #require(batch["events"]?.arrayValue)
  let attempt = try #require(events.compactMap(\.objectValue).first { $0["phase"] == .string("attempt") })
  let final = try #require(events.last?.objectValue)
  #expect(events.allSatisfy { $0.objectValue?["trace_key"] == attempt["trace_key"] })
  #expect(final["outcome"] == .string("succeeded"))
  #expect(hub.ingestContexts.count == 2)
  #expect(hub.ingestContexts.first?["trace_key"] as? String == attempt["trace_key"]?.stringValue)
  #expect(hub.ingestContexts.last?["trace_key"] as? String == attempt["trace_key"]?.stringValue)
}

// 2026-12-17 实测：存 5270 段录音时，转写进程九成时间在重读旧录音（每轮三遍），不是在处理刚结束的那段。
@Test func oneRunReadsEachSavedRecordingOnce() async throws {
  let samples = [Float](repeating: 0.1, count: 96000)
  let (root, store, meta) = try fixture([samples], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let saved = 20
  for i in 1...saved {
    var old = AudioMetadata(start: Date().addingTimeInterval(-Double(i) * 3600))
    old.t_end = LocalTime.iso(AudioPolicy.date(old.t_start)!.addingTimeInterval(10))
    try old.transition(to: .closed, at: Date()); try old.transition(to: .skipped, at: Date())
    try store.writeMetadata(old)
  }
  let hub = FakeHub(); hub.supportsRelisten = true
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in samples }) { FakeModels() }
  #if DEBUG
  let before = store.metadataReads
  #endif
  #expect(try await worker.run() == 0)
  // 新的那段存完状态后还要再读；旧的每段只读一次。
  #if DEBUG
  #expect(store.metadataReads - before < saved * 2)
  #endif
  #expect(try store.conversations(readOnly: true).first { $0.id == meta.id }?.status == .done)
}

@Test func priorityDropsOnlyAfterEveryNewTranscriptIsSaved() async throws {
  let samples = [Float](repeating: 0.1, count: 96000)
  let (root, store, _) = try fixture([samples], encode: { _ in Data([1, 2, 3]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var second = AudioMetadata(start: Date().addingTimeInterval(-3600))
  let start = AudioPolicy.date(second.t_start)!
  second.segments = [AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: start.addingTimeInterval(6), dbfs: -20)]
  try store.writeSegment(Data([1, 2, 3]), file: "mic-0001.enc", meta: second)
  second.t_end = LocalTime.iso(start.addingTimeInterval(6))
  try second.transition(to: .closed, at: Date()); try store.writeMetadata(second)
  let hub = FakeHub()
  var saved: [Int] = []
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: { _ in samples },
                      newRecordingsDone: { saved.append(hub.records.count) }) { FakeModels() }
  #expect(try await worker.run() == 0)
  #expect(saved == [2])
}

@Test func settledSpeakerCacheIsRecognizedWithoutDecoding() throws {
  var cache = SpeakerCache(segments: [], windows: [], speakers: [], hub: [])
  func settled(_ cache: SpeakerCache) throws -> Bool { SpeakerCache.isSettled(try JSONEncoder().encode(cache)) }
  #expect(try !settled(cache))
  cache.version = SpeakerCache.current
  #expect(try settled(cache))
  cache.version = SpeakerCache.current * 10
  #expect(try !settled(cache))
  cache.version = SpeakerCache.current
  cache.meetingRelabel = .init(recordID: "01JTEST0000000000000000000", microphoneLines: [])
  #expect(try !settled(cache))
}


@Test func remoteOfflineAudioPreviewDoesNotAcknowledgeOrReplayDeletion() async throws {
  let (root, store, meta) = try fixture([Array(repeating: 0.2, count: 32_000)], meetings: ["synthetic meeting"])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), device = "mac-fixture"
  let policy = try await hub.request("/v1/audio/sync?device=mac-fixture", body: nil)
  try store.saveOfflineVoice(policy, device: device)
  #expect(try store.offlineVoice(device: "mac-other") == nil)
  hub.offline = true
  func worker() -> Worker { Worker(store: store, hub: hub, device: device, remoteDelivery: true) { FakeModels() } }
  #expect(try await worker().run() == 0)
  let row = try #require(try store.pendingTranscript(meta, device: device))
  #expect(row["id"] == .string(meta.id))
  #expect(row["body"]?.stringValue?.isEmpty == false)
  #expect(try store.conversations().first?.status == .closed)
  #expect(hub.records.isEmpty)
  hub.offline = false
  hub.deleted = [meta.id]
  #expect(try await worker().run() == 0)
  #expect(hub.records.isEmpty)
  #expect(try store.pendingTranscript(meta, device: device) == nil)
  hub.deleted = []
  #expect(try await worker().run() == 0)
  #expect(hub.records.count == 1)
  #expect(try store.pendingTranscript(meta, device: device) == nil)
  #expect(try store.conversations().first?.status == .done)
}
