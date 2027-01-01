import AudioAnalysis
import AudioStore
import CollectorCore
import Foundation
import Testing
@testable import ra_audio_worker

@Test func transcriptionQualitySharedContract() throws {
  struct Examples: Decodable {
    struct Weight: Decodable { let bytes: Int64; let accepted: Bool }
    let preciseWeights: [Weight]
    struct Choice: Decodable { let quality: String?; let cloud: Bool; let mac: String }
    struct Terms: Decodable { let input: [String]; let prompt: String }
    struct Context: Decodable { let input: [String]; let source: String; let output: [String] }
    let context: [Context]
    struct Line: Decodable { let input: String; let output: String? }
    let choices: [Choice]; let terms: [Terms]; let text: [Line]
  }
  let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent()
  let data = try Data(contentsOf: root.appendingPathComponent("schema/fixtures/transcription-quality.json"))
  let examples = try JSONDecoder().decode(Examples.self, from: data)
  let weights = try #require(TranscriptionQuality.precise.model?.files.first { $0.file == "model.safetensors" })
  for row in examples.preciseWeights { #expect(weights.accepts(row.bytes) == row.accepted) }
  for row in examples.choices {
    var settings = CloudTranscriptionSettings(mode: row.cloud ? .cloud : .local)
    settings.quality = row.quality
    let decoded = try JSONDecoder().decode(CloudTranscriptionSettings.self, from: JSONEncoder().encode(settings))
    #expect(decoded.localQuality.rawValue == row.mac)
  }
  for row in examples.terms { #expect(TranscriptionQuality.prompt(row.input) == row.prompt) }
  for row in examples.context { #expect(TranscriptionVocabulary(row.input).supported(in: row.source) == row.output) }
  for row in examples.text { #expect(TranscriptionQuality.line(row.input) == row.output) }
  #expect(TranscriptionQuality.prompt(["sk-" + String(repeating: "x", count: 20)]).isEmpty)
  #expect(TranscriptionQuality.prompt((0..<100).map { "Term\($0)" }).split(separator: ",").count == 24)
}

@Test func transcriptionQualityUnavailableWeightsStayLocal() throws {
  var settings = CloudTranscriptionSettings()
  settings.quality = "high"
  var loads = 0
  let cloud = CloudTranscription(settings: { settings }, readKey: { _ in Issue.record("unexpected credential lookup"); return nil })
  let engine = CloudRecordingTranscription(cloud: cloud, local: { _ in Recognition(text: "不要。", confidence: nil) }) { quality in
    loads += 1
    #expect(quality == .high)
    throw WorkerError.models
  }
  for _ in 0..<2 { #expect(try engine.transcribe([0]).text == "不要。") }
  #expect(loads == 1)
}

@Test func transcriptionQualityRefinesOnlyRetainedOriginals() async throws {
  let (root, store, recording) = try fixture([Array(repeating: 0.25, count: 160_000)], meetings: ["example.studio"])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub()
  hub.supportsRelisten = true
  let engine = FakeModels()
  engine.language = { _ in "zh" }
  let worker = Worker(store: store, hub: hub, device: "mac") { engine }
  #expect(try await worker.run() == 0)
  let id = try #require(hub.records.first?["id"] as? String)
  let original = try #require(hub.records.first?["body"] as? String)
  let detailed = FakeRecoveryTranscriber()
  detailed.recognize = { Recognition(text: "不要。\n检查 Atlas。", confidence: nil) }
  #expect(try await worker.refine(roots: [id]) { TestPrecise(detailed) } == 1)
  let batch = try #require(hub.relistenBatches.last)
  let rows = try #require(batch["lines"] as? [[String: Any]])
  #expect(rows.first?["replacement"] as? String == "不要。 检查 Atlas。")
  #expect(hub.records.count == 1 && hub.records.first?["body"] as? String == original)
  #expect(hub.paths.contains(where: { $0.contains("local_terms=1") }))
  let count = hub.relistenBatches.count
  hub.deleted = [recording.id]
  #expect(try await worker.refine(roots: [id]) { Issue.record("deleted audio"); return TestPrecise(detailed) } == 0)
  #expect(hub.relistenBatches.count == count)
}

@Test func idleModelCleanupWaitsForBothWorkerPassesOnTheSharedMacModelPath() async throws {
  let (root, store, _) = try fixture([Array(repeating: 0.25, count: 160_000)], meetings: ["example.studio"])
  defer { try? FileManager.default.removeItem(at: root) }
  // As with a remote route, the model directory and audio store have different parents.
  let physical = try #require(realpath(root.path, nil))
  defer { free(physical) }
  let local = URL(fileURLWithPath: String(cString: physical)).appendingPathComponent("local-mac")
  let models = local.appendingPathComponent("models")
  let preset = try #require(TranscriptionQuality.precise.model)
  let folder = models.appendingPathComponent(preset.directory)
  try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
  for file in preset.files {
    let url = folder.appendingPathComponent(file.file)
    try Data(repeating: 1, count: 4096).write(to: url)
    let handle = try FileHandle(forWritingTo: url)
    try handle.truncate(atOffset: UInt64(file.bytes))
    try handle.close()
  }
  let cleanup = IdleModelCleanup(in: local)
  let preview = try #require(cleanup.previews().first)
  let hub = FakeHub(), engine = FakeModels()
  hub.supportsRelisten = true
  engine.language = { _ in "zh" }
  engine.afterTranscribe = {
    #expect(cleanup.previews().isEmpty)
    #expect(cleanup.remove(preview) == .changed)
  }
  let worker = Worker(store: store, hub: hub, device: "mac", modelsDirectory: models) { engine }
  #expect(try await worker.run() == 0)
  #expect(engine.transcriptions > 0)
  #expect(cleanup.previews() == [preview])
  let id = try #require(hub.records.first?["id"] as? String)
  let refined = try await worker.refine(roots: [id]) {
    #expect(cleanup.previews().isEmpty)
    #expect(cleanup.remove(preview) == .changed)
    return TestPrecise(FakeRecoveryTranscriber())
  }
  #expect(refined == 1)
  #expect(cleanup.previews() == [preview])
}

private let qualityLab = ProcessInfo.processInfo.environment["TACIT_ASR_LAB"]

/// Optional local integration. Neither weights nor recorded speech are bundled with the app or tests.
@Test(.enabled(if: qualityLab != nil)) func transcriptionQualityDecodesSyntheticPCMWithBothModels() throws {
  let root = URL(fileURLWithPath: try #require(qualityLab))
  let data = try Data(contentsOf: root.appendingPathComponent("atlas.f32"))
  let samples = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
  for level in [TranscriptionQuality.precise, .high] {
    let model = try Qwen(models: root.appendingPathComponent("verify/models"), quality: level)
    let result = try model.transcribe(samples, terms: ["Atlas", "Quartz"])
    #expect(result.text.localizedCaseInsensitiveContains("Atlas"))
  }
}

@Test func transcriptionQualityUsesAuthenticatedTimingAfterTheAutomaticPassHasSettled() async throws {
  let lab = try SegmentRegistrationWorkerTests.Lab(offset: Date().timeIntervalSince1970 - 1_800_000_120)
  defer { try? FileManager.default.removeItem(at: lab.root) }
  let hub = FakeHub()
  hub.supportsRelisten = true
  let id = try #require(lab.meta.saved_transcript_id)
  hub.transcriptionTerms = ["服务", "风铃"]
  let body = "[09:12:20] 我：不行。\n[09:12:22] 对方：先检查服务。"
  hub.records = [["id": id, "body": body, "t_start": lab.meta.t_start, "t_end": try #require(lab.meta.t_end)]]
  let worker = Worker(store: lab.store, hub: hub, device: "mac") { FakeModels() }
  let model = FakeModels()
  model.text = { $0.count == 38_400 ? "不要。" : "检查服务。" }
  let precise = TestPrecise(model)
  #expect(try await worker.refine(roots: [id]) { precise } == 1)
  #expect(precise.hints == [[], ["服务"]])
  let rows = try #require(hub.relistenBatches.first?["lines"] as? [[String: Any]])
  #expect(rows.compactMap { $0["replacement"] as? String } == ["不要。", "检查服务。"])
  #expect(rows.compactMap { $0["original_text"] as? String } == ["不行。", "先检查服务。"])
  model.text = { $0.count == 38_400 ? "第一句。" : "…" }
  #expect(try await worker.refine(roots: [id]) { precise } == 0)
  model.text = { _ in "检查服务。" }
  model.afterTranscribe = { hub.deleted = [lab.meta.id] }
  #expect(try await worker.refine(roots: [id]) { precise } == 0)
  #expect(hub.relistenBatches.count == 1)
}

private final class TestPrecise: PreciseTranscription {
  let engine: any Transcription
  var hints: [[String]] = []
  init(_ engine: any Transcription) { self.engine = engine }
  func transcribe(_ samples: [Float], terms: [String]) throws -> Recognition {
    hints.append(terms)
    return try engine.transcribe(samples)
  }
}

@Test func transcriptionQualityScopesHintsToEachUtteranceAndReusesTheDraft() throws {
  var settings = CloudTranscriptionSettings()
  settings.quality = "precise"
  let cloud = CloudTranscription(settings: { settings }, readKey: { _ in Issue.record("unexpected key lookup"); return nil })
  let model = FakeRecoveryTranscriber(), quick = FakeRecoveryTranscriber()
  let precise = TestPrecise(model)
  quick.recognize = { Recognition(text: quick.inputs.count == 1 ? "打开纸园档案。" : "不行。", confidence: nil) }
  defer { quick.recognize = { throw WorkerError.models } }
  let engine = CloudRecordingTranscription(cloud: cloud, terms: ["纸鸢档案", "Quartz"], local: quick.transcribe) { _ in precise }
  #expect(try engine.transcribe([1]).text == "补转专用合成文字")
  model.recognize = { throw WorkerError.transcription }
  #expect(try engine.transcribe([2]).text == "不行。")
  #expect(precise.hints == [["纸鸢档案"], []])
  #expect(quick.inputs == [1, 2])
  model.recognize = { Recognition(text: "不要。", confidence: nil) }
  let noHints = CloudRecordingTranscription(cloud: cloud, local: quick.transcribe) { _ in precise }
  #expect(try noHints.transcribe([3]).text == "不要。")
  #expect(quick.inputs == [1, 2])
  settings.quality = "fast"
  #expect(try engine.transcribe([4]).text == "不行。")
  #expect(quick.inputs == [1, 2, 4])
  #expect(model.inputs == [1, 2, 3])
}
