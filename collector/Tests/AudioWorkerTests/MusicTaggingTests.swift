@testable import AudioAnalysis
import AVFoundation
import CollectorCore
import Foundation
import Testing
@testable import ra_audio_worker

private struct MusicFixture: Decodable {
  let name: String
  let probabilities: [Int: Float]
  let music: Bool
  let samples: Int?
  let canTag: Bool?
}

@Test func musicDecisionMatchesAndroidFixtures() throws {
  // Only the input bounds and tag decision are shared. Android requires 20 seconds of confirmed speech and pauses
  // recording during speaker playback, so the direct voiceprint exception below is Mac-only.
  let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/audio-music-policy.json").standardizedFileURL
  let cases = try JSONDecoder().decode([MusicFixture].self, from: Data(contentsOf: path))
  for fixture in cases {
    if let count = fixture.samples {
      #expect(MusicTaggingPolicy.acceptedSamples.contains(count) == fixture.canTag, Comment(rawValue: fixture.name))
    }
    #expect(MusicTaggingPolicy.isMusic(fixture.probabilities) == fixture.music, Comment(rawValue: fixture.name))
  }
}

private struct FakeMusicTagger: MusicTagging {
  let infer: (ArraySlice<Float>) throws -> [Int: Float]
  func probabilities(_ window: ArraySlice<Float>) throws -> [Int: Float] { try infer(window) }
}

@Test func workerReleasesFirstPassModelsBeforeBackgroundMaintenance() async throws {
  final class Tagger: MusicTagging {
    func probabilities(_ window: ArraySlice<Float>) throws -> [Int: Float] { [:] }
  }
  let input = [Float](repeating: 0, count: 96_000)
  let (root, store, _) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  weak var models: FakeModels?
  weak var tagger: Tagger?
  var modelLoads = 0, taggerLoads = 0, finished = false
  let worker = Worker(store: store, hub: FakeHub(), device: "fixture", decode: { _ in input },
    newRecordingsDone: {
      finished = true
      #expect(modelLoads == 1 && taggerLoads == 1)
      #expect(models == nil)
      #expect(tagger == nil)
    }, loadMusicTagger: {
      let instance = Tagger()
      tagger = instance
      taggerLoads += 1
      return instance
    }) {
      let instance = FakeModels()
      models = instance
      modelLoads += 1
      return instance
    }
  #expect(try await worker.run() == 0)
  #expect(finished)
  // A later job must still be able to use both engines.
  #expect(worker.analyzer.hasMusicTagger)
  _ = try worker.analyzer.localTranscription(input)
  #expect(modelLoads == 2 && taggerLoads == 2)
}

@Test func musicIsCheckedOnceAtTheCenterOfEachSpeechSegment() throws {
  let long = (0..<96_001).map { Float($0) / 100_000 }
  let short = Array(repeating: Float(0.4), count: 15_000)
  let input = [long, [Float](repeating: 0.2, count: 32_000), short]
  let (root, store, meta) = try fixture(input, encode: { Data([UInt8(input.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var inspected: [[Float]] = []
  let worker = Worker(store: store, hub: FakeHub(), device: "fixture", decode: { data in
    [Float](repeating: 0, count: WorkerLogic.aacPriming) + input[Int(data[0])]
  }, loadMusicTagger: {
    FakeMusicTagger { inspected.append(Array($0)); return [:] }
  }) { FakeModels() }
  _ = try worker.analyzer.computeClusters(meta)
  #expect(inspected == [Array(long[24_000..<72_000]), short])
}

@Test(arguments: [true, false]) func musicCannotAdmitAConversationOrBecomeAVoiceSample(confirmed: Bool) async throws {
  let input = [Float](repeating: 0.2, count: 96_000)
  let (root, store, meta) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  hub.voice = confirmed
  hub.hit = !confirmed
  hub.requests = [["id": "request", "speaker_id": "speaker-test", "local": "S1", "conversation_ref": meta.id]]
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in input }, loadMusicTagger: {
    FakeMusicTagger { _ in [0: 0.95, 27: 0.40] }
  }) { models }
  #expect(try await worker.run() == 0)
  #expect(models.embeddings == (confirmed ? 2 : 0))
  #expect(models.transcriptions == 0)
  #expect(hub.uploads.isEmpty)
  #expect(hub.samples.isEmpty)
  #expect(hub.records.isEmpty)
  #expect(try store.conversations().first?.status == (confirmed ? .skipped : .waiting_me))
}

@Test func aClipSkippedAsMusicCanStillBeRecoveredByHand() async throws {
  let input = [Float](repeating: 0.2, count: 96_000)
  let (root, store, meta) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels(), recovery = FakeRecoveryTranscriber()
  hub.voice = true
  hub.hit = false
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in input }, loadMusicTagger: {
    FakeMusicTagger { _ in [137: 0.9] }
  }) { models }
  #expect(try await worker.run() == 0)
  #expect(try store.readMetadata(at: store.directory(for: meta)).status == .skipped)
  #expect(hub.records.isEmpty)
  let listed = try #require(try store.recoverableRecordings(from: .distantPast, to: .distantFuture,
      retentionDays: 7, purgeBefore: nil, deleting: []).first)
  try await worker.recover(listed.request(for: listed.clips)) { recovery }
  #expect(hub.records.count == 1)
  #expect(try store.readMetadata(at: store.directory(for: meta)).status == .done)
}

@Test func musicFilterUsesMeetingPeriodsAndLeavesSystemTrackAlone() async throws {
  let input = (1...4).map { n in [Float](repeating: Float(n) / 10, count: 64_000) }
  let (root, store, original) = try fixture(input, meetings: ["test.meeting"],
    encode: { Data([UInt8(input.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  var meta = original
  let meetingStart = try #require(AudioPolicy.date(meta.segments[2].t_start))
  let meetingEnd = try #require(AudioPolicy.date(meta.segments[3].t_end))
  meta.meeting_periods = [.init(app: "test.meeting", start: meetingStart, end: meetingEnd)]
  try store.updateMetadata(meta)
  let hub = FakeHub(), models = FakeModels()
  var inspected: [Float] = [], transcribed: [Float] = []
  models.vector = { $0[0] == 0.1 ? testVoiceprint(0) : testVoiceprint(1) }
  models.text = { samples in
    transcribed.append(samples[0])
    return "合成测试片段 \(samples[0])"
  }
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { input[Int($0[0])] }, loadMusicTagger: {
    FakeMusicTagger { inspected.append($0.first!); return [137: 0.9] }
  }) { models }
  #expect(try await worker.run() == 0)
  #expect(inspected == [0.1])
  // Music without speech is skipped before any voiceprint embedding.
  #expect(models.embeddings == 2)
  #expect(transcribed == [0.3, 0.4])
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains("0.3") && body.contains("0.4") && !body.contains("0.1"))
}

@Test(arguments: [true, false]) func missingOrUnloadableMusicModelLeavesTranscriptionWorking(failsToLoad: Bool) async throws {
  let input = [Float](repeating: 0.2, count: 64_000)
  let (root, store, _) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  var loads = 0
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in input }, loadMusicTagger: {
    loads += 1
    if failsToLoad { throw MusicTaggingError.load }
    return try MusicTaggerProcess.load(directory: root, executable: root.appendingPathComponent("absent"))
  }) { models }
  #expect(try await worker.run() == 0)
  #expect(loads == 1)
  #expect(models.transcriptions == 1)
  #expect(hub.records.count == 1)
  #expect(try store.conversations().first?.status == .done)
}

@Test func anInferenceErrorOnlyLetsTheAffectedSegmentThrough() async throws {
  let input = (1...3).map { n in [Float](repeating: Float(n) / 10, count: 64_000) }
  let (root, store, _) = try fixture(input, encode: { Data([UInt8(input.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  var calls: [Float] = [], transcribed: [Float] = []
  models.vector = { $0[0] == 0.3 ? testVoiceprint(0) : testVoiceprint(1) }
  models.text = { transcribed.append($0[0]); return "合成对话" }
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { input[Int($0[0])] }, loadMusicTagger: {
    FakeMusicTagger {
      calls.append($0.first!)
      if $0.first == 0.1 { throw MusicTaggingError.inference }
      return [266: 0.80]
    }
  }) { models }
  #expect(try await worker.run() == 0)
  #expect(calls == [0.1, 0.3])
  #expect(transcribed == [0.1])
  #expect(hub.records.count == 1)
}

@Test func waitingRecordingsAreRecheckedWhenOptionalModelArrives() async throws {
  let input = [Float](repeating: 0.2, count: 64_000)
  let (root, store, _) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  hub.voice = false
  let previous = Worker(store: store, hub: hub, device: "fixture", decode: { _ in input }) { models }
  #expect(try await previous.run() == 0)
  #expect(try store.conversations().first?.status == .waiting_me)

  hub.voice = true
  hub.hit = false
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in input }, loadMusicTagger: {
    FakeMusicTagger { _ in [137: 0.80] }
  }) { models }
  #expect(try await worker.run() == 0)
  #expect(models.transcriptions == 0)
  #expect(hub.records.isEmpty)
  #expect(try store.conversations().first?.status == .skipped)
}

private func testVoiceprint(_ similarity: Float) -> [Float] {
  [similarity, sqrt(1 - similarity * similarity)] + Array(repeating: 0, count: 510)
}

@Test(arguments: [true, false])
func aDirectMusicWindowCanAdmitTheConversationIfItsSpeechSurvives(survives: Bool) async throws {
  let input = [Float](repeating: 0.1, count: 48_000) + [Float](repeating: 0.2, count: 48_000)
  let (root, store, meta) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  models.vector = { testVoiceprint($0[0] == 0.2 ? 0.51 : 0) }
  models.text = { _ in survives ? "Synthetic speech over music" : "" }
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in
    [Float](repeating: 0, count: WorkerLogic.aacPriming) + input
  }, loadMusicTagger: { FakeMusicTagger { _ in [137: 0.8, 0: 0.9] } }) { models }

  #expect(try await worker.run() == 0)
  let cache = try worker.clustered(meta)
  let speaker = try #require(cache.speakers.first)
  #expect(Double(speaker.centroid[0]) < Voiceprint.defaultThreshold)
  #expect(cache.windows.count == 2)
  #expect(cache.musicSegments == [])
  #expect(cache.musicVoiceprintCheck?.matchedSegments == [0])
  #expect(models.embeddings == 2)
  #expect(models.transcriptions == 1)
  #expect(try store.conversations().first?.status == (survives ? .done : .skipped))
  if survives {
    #expect((hub.records.first?["body"] as? String)?.contains("Synthetic speech over music") == true)
  } else {
    #expect(hub.records.isEmpty)
  }
}

@Test func musicRejectedWhenOnlyTheCentroidMatches() async throws {
  let input = [Float](repeating: 0.1, count: 48_000) + [Float](repeating: 0.2, count: 48_000)
  let (root, store, meta) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  models.vector = { samples in
    let lateral: Float = 0.35
    let similarity: Float = 0.48
    let vector = [similarity, sqrt(1 - similarity * similarity - lateral * lateral), samples[0] == 0.1 ? lateral : -lateral]
    return vector + Array(repeating: 0, count: 509)
  }
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in
    [Float](repeating: 0, count: WorkerLogic.aacPriming) + input
  }, loadMusicTagger: { FakeMusicTagger { _ in [137: 0.8] } }) { models }
  let unfiltered = try worker.analyzer.computeClusters(meta, filterMusic: false)
  try #require(unfiltered.speakers.count == 1)
  #expect(Double(unfiltered.speakers[0].centroid[0]) > Voiceprint.defaultThreshold)

  #expect(try await worker.run() == 0)
  #expect(try worker.clustered(meta).musicSegments == [0])
  #expect(models.transcriptions == 0)
  #expect(hub.records.isEmpty)
}

@Test func musicRejectedWhenOnlyLooselyAttachedToSelf() async throws {
  let input = [Array(repeating: Float(0.1), count: 48_000), Array(repeating: Float(0.2), count: 48_000),
               Array(repeating: Float(0.3), count: 16_000)]
  let (root, store, meta) = try fixture(input, encode: { Data([UInt8(input.firstIndex(of: $0)!)]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  models.vector = { testVoiceprint($0[0] == 0.3 ? 0.35 : 1) }
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { input[Int($0[0])] },
    loadMusicTagger: { FakeMusicTagger { $0.first == 0.3 ? [137: 0.8] : [:] } }) { models }
  let unfiltered = try worker.analyzer.computeClusters(meta, filterMusic: false)
  #expect(unfiltered.windows.first { $0.segment == 2 }?.local == unfiltered.windows.first { $0.segment == 0 }?.local)

  #expect(try await worker.run() == 0)
  let cache = try worker.clustered(meta)
  #expect(cache.musicSegments == [2])
  #expect(cache.windows.allSatisfy { $0.segment != 2 })
  #expect(models.transcriptions == 1)
  #expect(hub.records.count == 1)
}

@Test func musicJustBelowTheConfiguredVoiceThresholdIsRejected() async throws {
  let input = [Float](repeating: 0.2, count: 64_000)
  let (root, store, meta) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  hub.voiceThreshold = 0.50
  models.vector = { _ in testVoiceprint(0.4999) }
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in input },
    loadMusicTagger: { FakeMusicTagger { _ in [137: 0.8] } }) { models }
  #expect(try await worker.run() == 0)
  #expect(try worker.clustered(meta).musicSegments == [0])
  #expect(models.transcriptions == 0)
  #expect(hub.records.isEmpty)
}

@Test(arguments: [false, true])
func firstVoiceConfirmationRechecksCachedMusic(legacy: Bool) async throws {
  let input = [Float](repeating: 0.2, count: 64_000)
  let (root, store, meta) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  hub.voice = false
  var tagCalls = 0
  let makeWorker = {
    Worker(store: store, hub: hub, device: "fixture", decode: { _ in input }, loadMusicTagger: {
      FakeMusicTagger { _ in tagCalls += 1; return [137: 0.8, 0: 0.9] }
    }) { models }
  }
  let original = makeWorker()
  #expect(try await original.run() == 0)
  #expect(try store.conversations().first?.status == .waiting_me)
  #expect(models.embeddings == 0)
  let cache = try original.clustered(meta)
  #expect(cache.musicSegments == [0])
  let check = try #require(cache.musicVoiceprintCheck)
  #expect(check.fingerprint == nil)
  if legacy {
    let url = try original.cacheURL(meta)
    let data = try store.readPrivateData(at: url)
    var fields = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    fields.removeValue(forKey: "musicVoiceprintCheck")
    try store.writePrivateData(JSONSerialization.data(withJSONObject: fields), to: url)
  }

  hub.voice = true
  let retry = makeWorker()
  #expect(try await retry.run() == 0)
  #expect(try store.conversations().first?.status == .done)
  // The recheck scores the cached music segment again to tell talking from singing.
  #expect(tagCalls == 2)
  #expect(models.embeddings == 1)
  #expect(models.transcriptions == 1)
  #expect(hub.records.count == 1)
  #expect(try retry.clustered(meta).musicVoiceprintCheck?.matchedSegments == [0])
}

@Test func nonMusicDoesNotAddVoiceprintInference() async throws {
  let input = [Float](repeating: 0.2, count: 64_000)
  let (root, store, meta) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in input },
    loadMusicTagger: { FakeMusicTagger { _ in [137: 0.39] } }) { models }
  #expect(try await worker.run() == 0)
  // One embedding for clustering and one for the existing admission check.
  #expect(models.embeddings == 2)
  #expect(try worker.clustered(meta).musicVoiceprintCheck == nil)
  #expect(hub.records.count == 1)
}

@Test func crashedTaggerRestartsForTheNextSegment() throws {
  let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: dir) }
  let files = SherpaMusicTagger.files(in: dir)
  try Data().write(to: files.model)
  try Data().write(to: files.labels)
  let executable = dir.appendingPathComponent("fake-tagger")
  try """
  #!/bin/sh
  [ "$1" = "--tag-music" ] || exit 2
  printf 'ready\\n'
  IFS= read -r payload || exit 3
  if [ ! -e "$2/attempted" ]; then
    touch "$2/attempted"
    kill -ABRT $$
  fi
  printf '{"137":0.8}\\n'
  """.write(to: executable, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: executable.path)
  let loaded = try MusicTaggerProcess.load(directory: dir, executable: executable)
  let tagger = try #require(loaded)
  let samples = [Float](repeating: 0.1, count: 2_480)
  // A too-short clip must not reach the process or cause it to restart.
  #expect(throws: (any Error).self) { try tagger.probabilities(samples.dropLast()) }
  #expect(!FileManager.default.fileExists(atPath: dir.appendingPathComponent("attempted").path))
  #expect(throws: (any Error).self) { try tagger.probabilities(samples[...]) }
  #expect(try tagger.probabilities(samples[...])[137] == 0.8)
}

@Test(.enabled(if: ProcessInfo.processInfo.environment["TACIT_AUDIO_TAGGING_DIR"]?.isEmpty == false &&
  ProcessInfo.processInfo.environment["TACIT_AUDIO_TAGGING_WAVS"]?.isEmpty == false,
  "Set TACIT_AUDIO_TAGGING_DIR and TACIT_AUDIO_TAGGING_WAVS to run the real-model probe"))
func macAudioTaggingProbe() throws {
  let env = ProcessInfo.processInfo.environment
  let modelDir = URL(fileURLWithPath: try #require(env["TACIT_AUDIO_TAGGING_DIR"]), isDirectory: true)
  let wavDir = URL(fileURLWithPath: try #require(env["TACIT_AUDIO_TAGGING_WAVS"]), isDirectory: true)
  let wavs = try FileManager.default.contentsOfDirectory(at: wavDir, includingPropertiesForKeys: nil)
    .filter { $0.pathExtension.lowercased() == "wav" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
  try #require(!wavs.isEmpty)
  let tagger = try SherpaMusicTagger(directory: modelDir)
  let speakerCheck: (models: Models, reference: Voiceprint)?
  if let model = env["TACIT_SPEAKER_MODEL"], !model.isEmpty,
     let reference = env["TACIT_AUDIO_TAGGING_REFERENCE"], !reference.isEmpty {
    try #require(model.hasPrefix("/"))
    let models = try Models(directory: modelDir, speakerModelFile: URL(fileURLWithPath: model))
    let sample = try taggingProbeSamples(URL(fileURLWithPath: reference))
    speakerCheck = (models, Voiceprint(vector: try models.embedding(sample), threshold: Voiceprint.defaultThreshold))
  } else {
    speakerCheck = nil
  }
  for wav in wavs {
    let samples = try taggingProbeSamples(wav, frameLimit: MusicTaggingPolicy.windowSamples)
    let start = ProcessInfo.processInfo.systemUptime
    let tags = try tagger.probabilities(samples[...])
    let milliseconds = (ProcessInfo.processInfo.systemUptime - start) * 1000
    // The decision and timing use the production top 10. A second pass shows probabilities
    // for all five categories even if they are outside the top 10.
    let all = try tagger.probabilities(samples[...], topK: 527)
    let categories = try MusicTaggingPolicy.categories.map { index in
      let score = try #require(all[index])
      let omitted = tags[index] == nil ? "(outside-top-10)" : ""
      return "\(index)=\(String(format: "%.4f", score))\(omitted)"
    }.joined(separator: " ")
    let isMusic = MusicTaggingPolicy.isMusic(tags)
    var result = "\(wav.lastPathComponent) \(categories) music=\(isMusic) inference_ms=\(String(format: "%.2f", milliseconds))"
    if let (models, reference) = speakerCheck {
      let clip = try taggingProbeSamples(wav)
      let similarities = try WorkerLogic.windows(count: clip.count, segment: 0).map {
        try reference.similarity(to: models.embedding($0, in: clip))
      }
      let maximum = similarities.max()
      let keep = !isMusic || maximum.map { $0 >= reference.threshold } == true
      let score = maximum.map { String(format: "%.4f", $0) } ?? "none"
      result += " max_voiceprint_cosine=\(score) decision=\(keep ? "keep" : "drop")"
    }
    print(result)
  }
}

private func taggingProbeSamples(_ wav: URL, frameLimit: Int = Int(Int32.max)) throws -> [Float] {
  let file = try AVAudioFile(forReading: wav, commonFormat: .pcmFormatFloat32, interleaved: false)
  let format = file.processingFormat
  try #require(format.sampleRate == Double(MusicTaggingPolicy.sampleRate) && format.channelCount == 1)
  let count = min(Int(file.length), frameLimit)
  try #require(count > 0)
  file.framePosition = (file.length - Int64(count)) / 2
  let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)))
  try file.read(into: buffer, frameCount: AVAudioFrameCount(count))
  return Array(UnsafeBufferPointer(start: buffer.floatChannelData?[0], count: Int(buffer.frameLength)))
}

@Test func talkingOverMusicIsNotSingingAlong() {
  #expect(MusicTaggingPolicy.isSpeechOverMusic([0: 0.97, 137: 0.42]))
  #expect(MusicTaggingPolicy.isSpeechOverMusic([0: 0.6, 137: 0.8, 266: 0.5]))
  // Singing along, a song with vocals, and plain music do not count as talking.
  #expect(!MusicTaggingPolicy.isSpeechOverMusic([0: 0.6, 137: 0.8, 27: 0.7]))
  #expect(!MusicTaggingPolicy.isSpeechOverMusic([0: 0.5, 266: 0.5]))
  #expect(!MusicTaggingPolicy.isSpeechOverMusic([137: 0.9]))
  #expect(!MusicTaggingPolicy.isSpeechOverMusic([0: 0.45, 137: 0.6]))
}

@Test func singingAlongIsSkippedEvenWhenTheVoiceIsTheUsers() async throws {
  let input = [Float](repeating: 0.2, count: 64_000)
  let (root, store, _) = try fixture([input], encode: { _ in Data([0]) })
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  hub.voice = true
  models.vector = { _ in testVoiceprint(0.9) }
  models.text = { _ in "Synthetic sung line" }
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: { _ in input }, loadMusicTagger: {
    FakeMusicTagger { _ in [137: 0.8, 27: 0.7, 0: 0.6] }
  }) { models }
  #expect(try await worker.run() == 0)
  #expect(models.transcriptions == 0)
  #expect(hub.records.isEmpty)
  #expect(try store.conversations().first?.status == .skipped)
}
