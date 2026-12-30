@testable import AudioAnalysis
import AudioStore
import CollectorCore
import Foundation
import Testing
@testable import ra_audio_worker

private let meetingApp = "test.meeting"

private struct SyntheticClip {
  let track: AudioTrack
  let start: TimeInterval
  let tones: [(seconds: Int, value: Float)]

  var samples: [Float] {
    Array(repeating: 0, count: WorkerLogic.aacPriming) +
      tones.flatMap { Array(repeating: $0.value, count: $0.seconds * 16000) }
  }

  var end: TimeInterval { start + Double(tones.reduce(0) { $0 + $1.seconds }) }
}

private func meetingFixture(_ clips: [SyntheticClip], periods: [Range<TimeInterval>]?) throws
  -> (root: URL, store: AudioStore, meta: AudioMetadata, decode: (Data) throws -> [Float]) {
  let samples = clips.map(\.samples)
  let (root, store, original) = try fixture([], meetings: [meetingApp])
  let start = try #require(AudioPolicy.date(original.t_start))
  var meta = original
  meta.t_end = LocalTime.iso(start.addingTimeInterval(clips.map(\.end).max() ?? 0))
  meta.meeting_periods = periods?.map {
    .init(app: meetingApp, start: start.addingTimeInterval($0.lowerBound), end: start.addingTimeInterval($0.upperBound))
  }
  for (index, clip) in clips.enumerated() {
    let file = String(format: "%@-%04d.enc", clip.track.rawValue, index + 1)
    meta.segments.append(AudioSegment(file: file, track: clip.track, start: start.addingTimeInterval(clip.start),
                                      end: start.addingTimeInterval(clip.end), dbfs: -20))
    try store.writeSegment(Data([UInt8(index)]), file: file, meta: meta)
  }
  try store.updateMetadata(meta)
  return (root, store, meta, { samples[Int($0[0])] })
}

private func meetingModels(_ words: [Float: String]) -> FakeModels {
  let models = FakeModels()
  models.text = { samples in Set(samples).sorted().compactMap { words[$0] }.joined(separator: " ") }
  models.vector = { samples in
    var v = Array(repeating: Float(0), count: 512)
    let tone = Int(((samples.first ?? 0) * 10).rounded())
    v[max(1, min(512, tone)) - 1] = 1
    return v
  }
  return models
}

private func temporarySelfLines(_ record: [String: Any]) -> [String] {
  let context = record["context"] as? [String: Any]
  let extra = context?["extra"] as? [String: Any]
  return extra?["temporary_self_lines"] as? [String] ?? []
}

/// Intercept the encoded WAV at the last step before transport. Checking the
/// final text alone would miss audio sent just to remove an echo.
private final class RecordingRequests {
  var pcm = [[Int16]]()
  func cloud() -> CloudTranscription {
    CloudTranscription(settings: { .init(mode: .cloud, preset: "openai-compatible",
      baseURL: "https://fixture.invalid/v1", model: "fixture") }, readKey: { _ in "fixture" },
      client: CloudTranscriptionClient { request in
        let body = try #require(request.httpBody)
        let header = try #require(body.range(of: Data("RIFF".utf8))).lowerBound
        let bytes = (0..<4).reduce(0) { $0 | (Int(body[header + 40 + $1]) << (8 * $1)) }
        let start = header + 44
        self.pcm.append(stride(from: start, to: start + bytes, by: 2).map {
          Int16(bitPattern: UInt16(body[$0]) | UInt16(body[$0 + 1]) << 8)
        })
        return (Data(#"{"text":"synthetic meeting agenda"}"#.utf8), 200)
      })
  }
}

@Test(arguments: [false, true])
func cloudMeetingDoesNotSendOrPublishBystandersAcrossEitherBoundary(confirmed: Bool) async throws {
  let (root, store, _, decode) = try meetingFixture([
    .init(track: .mic, start: 0, tones: [(4, 0.2), (4, 0.3), (4, 0.4)]),
    .init(track: .sys, start: 4, tones: [(4, 0.5)]),
    .init(track: .mic, start: 28, tones: [(4, 0.6)]),
    .init(track: .sys, start: 28, tones: [(4, 0.7)])
  ], periods: [4..<8])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), requests = RecordingRequests()
  hub.voice = confirmed
  let models = meetingModels([:])
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: decode, cloud: requests.cloud()) { models }
  #expect(try await worker.run() == 0)
  #expect(requests.pcm.count == 2)
  #expect(Set(requests.pcm.flatMap { $0 }) == [9830, 16384])
  #expect((hub.records.first?["body"] as? String)?.split(separator: "\n").count == 2)
  if !confirmed {
    let speakers = try #require(hub.uploads.first?["speakers"] as? [[String: Any]])
    #expect(speakers.count == 2)
  }
}

@Test func cloudEverydaySpeechKeepsOverlappingPlaybackOnDevice() async throws {
  let (root, store, _, decode) = try meetingFixture([
    .init(track: .mic, start: 0, tones: [(4, 0.1)]),
    .init(track: .sys, start: 0, tones: [(4, 0.5)])
  ], periods: [])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), requests = RecordingRequests()
  let models = meetingModels([0.5: "local reference"])
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: decode, cloud: requests.cloud()) { models }
  #expect(try await worker.run() == 0)
  #expect(requests.pcm.count == 1)
  #expect(Set(requests.pcm.flatMap { $0 }) == [3277])
  #expect(models.transcriptions == 1)
  #expect((hub.records.first?["body"] as? String)?.contains("local reference") == false)
}

@Test(arguments: [8, 9])
func unconfirmedMeetingLabelsOneMicrophoneSpeakerAfterEchoRemoval(lastPart: Int) async throws {
  let clips = [
    SyntheticClip(track: .mic, start: 0, tones: [(11, 0.1)]),
    SyntheticClip(track: .mic, start: 14, tones: [(lastPart, 0.1)]),
    SyntheticClip(track: .mic, start: 11, tones: [(3, 0.2)]),
    SyntheticClip(track: .sys, start: 11, tones: [(3, 0.2)])
  ]
  let (root, store, _, decode) = try meetingFixture(clips, periods: [0..<24])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = meetingModels([0.1: "local update", 0.2: "remote response"])
  hub.voice = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }

  #expect(try await worker.run() == 0)
  let record = try #require(hub.records.first)
  let body = try #require(record["body"] as? String)
  #expect(body.split(separator: "\n").filter { $0.contains(" 对方 1：local update") }.count == 2)
  #expect(temporarySelfLines(record).compactMap { $0.split(separator: "/").first }.map(String.init) == (lastPart == 9 ? ["0", "2"] : []))
  #expect(body.split(separator: "\n").filter { $0.contains("remote response") }.count == 1)
  #expect(body.contains(" 对方：remote response"))
  let submitted = try #require(hub.uploads.first?["speakers"] as? [[String: Any]])
  #expect(submitted.count == 3)
  #expect(submitted.allSatisfy { $0["is_me"] == nil && $0["label"] == nil })
}

@Test func unconfirmedMeetingNumbersTwoMicrophoneSpeakers() async throws {
  let clips = [
    SyntheticClip(track: .mic, start: 0, tones: [(21, 0.1)]),
    SyntheticClip(track: .mic, start: 21, tones: [(4, 0.2)]),
    SyntheticClip(track: .sys, start: 25, tones: [(3, 0.3)])
  ]
  let (root, store, _, decode) = try meetingFixture(clips, periods: [0..<28])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = meetingModels([0.1: "first microphone", 0.2: "second microphone", 0.3: "remote participant"])
  hub.voice = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }

  #expect(try await worker.run() == 0)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains(" 对方 1：first microphone"))
  #expect(body.contains(" 对方 2：second microphone"))
  #expect(body.contains(" 对方 3：remote participant"))
  #expect(temporarySelfLines(try #require(hub.records.first)).isEmpty)
}

@Test func unconfirmedMeetingRequiresSystemSpeechInTheSamePeriod() async throws {
  let clips = [
    SyntheticClip(track: .mic, start: 0, tones: [(21, 0.1)]),
    SyntheticClip(track: .sys, start: 21, tones: [(3, 0.2)]),
    SyntheticClip(track: .sys, start: 35, tones: [(3, 0.3)])
  ]
  let (root, store, _, decode) = try meetingFixture(clips, periods: [0..<24, 35..<40])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = meetingModels([0.1: "local update", 0.3: "speech from another call"])
  hub.voice = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }

  #expect(try await worker.run() == 0)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains(" 对方 1：local update"))
  #expect(body.contains("speech from another call"))
  #expect(temporarySelfLines(try #require(hub.records.first)).isEmpty)
}

@Test(arguments: [false, true])
func confirmedVoiceprintRelabelsFifteenSecondsOfMeetingSpeech(matches: Bool) async throws {
  try await expectRelabelWithoutTemporarySelf([
    SyntheticClip(track: .mic, start: 0, tones: [(15, 0.1)]),
    SyntheticClip(track: .sys, start: 15, tones: [(3, 0.4)])
  ], words: [0.1: "local update", 0.4: "remote response"],
     originalLines: ["对方 1：local update", "对方：remote response"], selfIndex: 0, matches: matches)
}

@Test(arguments: [false, true])
func confirmedVoiceprintRelabelsOneOfTwoMeetingMicrophoneSpeakers(matches: Bool) async throws {
  try await expectRelabelWithoutTemporarySelf([
    SyntheticClip(track: .mic, start: 0, tones: [(4, 0.3)]),
    SyntheticClip(track: .mic, start: 4, tones: [(21, 0.1)]),
    SyntheticClip(track: .sys, start: 25, tones: [(3, 0.4)])
  ], words: [0.3: "another microphone speaker", 0.1: "local update", 0.4: "remote response"],
     originalLines: ["对方 1：another microphone speaker", "对方 2：local update", "对方 3：remote response"],
     selfIndex: 1, matches: matches)
}

@Test(arguments: [false, true])
func confirmedVoiceprintRelabelsMeetingWithoutSystemTranscript(matches: Bool) async throws {
  try await expectRelabelWithoutTemporarySelf([
    SyntheticClip(track: .mic, start: 0, tones: [(21, 0.1)]),
    SyntheticClip(track: .sys, start: 21, tones: [(3, 0.4)])
  ], words: [0.1: "local update"], originalLines: ["对方 1：local update"], selfIndex: 0, matches: matches)
}

private func expectRelabelWithoutTemporarySelf(_ clips: [SyntheticClip], words: [Float: String], originalLines: [String],
                                               selfIndex: Int, matches: Bool,
                                               sourceLocation: SourceLocation = #_sourceLocation) async throws {
  let (root, store, meta, decode) = try meetingFixture(clips, periods: [0..<(clips.map(\.end).max() ?? 0)])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = meetingModels(words)
  hub.voice = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }

  #expect(try await worker.run() == 0, sourceLocation: sourceLocation)
  let record = try #require(hub.records.first, sourceLocation: sourceLocation)
  let body = try #require(record["body"] as? String, sourceLocation: sourceLocation)
  let rows = body.split(separator: "\n")
  #expect(rows.map { String($0.dropFirst(11)) } == originalLines, sourceLocation: sourceLocation)
  #expect(temporarySelfLines(record).isEmpty, sourceLocation: sourceLocation)
  #expect(hub.lineUploads.isEmpty, sourceLocation: sourceLocation)

  hub.voice = true
  hub.hit = matches
  let resumed = Worker(store: store, hub: hub, device: "mac-test", decode: decode) {
    Issue.record("Relabeling should use the retained speaker data", sourceLocation: sourceLocation)
    throw WorkerError.cache
  }
  #expect(try await resumed.run() == 0, sourceLocation: sourceLocation)
  let requestCount = matches ? 1 : 0
  #expect(hub.lineUploads.count == requestCount, sourceLocation: sourceLocation)
  if matches {
    let upload = try #require(hub.lineUploads.first, sourceLocation: sourceLocation)
    let lines = try #require(upload["lines"] as? [[String: Any]], sourceLocation: sourceLocation)
    try #require(rows.indices.contains(selfIndex), sourceLocation: sourceLocation)
    #expect(upload["record_id"] as? String == record["id"] as? String, sourceLocation: sourceLocation)
    #expect(upload["conversation_ref"] as? String == meta.id, sourceLocation: sourceLocation)
    #expect(lines.map { $0["line_index"] as? Int } == [selfIndex], sourceLocation: sourceLocation)
    #expect(lines.map { $0["at"] as? String } == [String(rows[selfIndex].dropFirst().prefix(8))], sourceLocation: sourceLocation)
    #expect(lines.map { $0["role"] as? String } == ["self"], sourceLocation: sourceLocation)
  }
  #expect(try await resumed.run() == 0, sourceLocation: sourceLocation)
  #expect(hub.lineUploads.count == requestCount, sourceLocation: sourceLocation)
  #expect(hub.records.count == 1 && hub.uploads.count == 1, sourceLocation: sourceLocation)
}

@Test(arguments: [false, true])
func confirmedVoiceprintTakesPrecedenceOverMeetingGuess(matches: Bool) async throws {
  let clips = [
    SyntheticClip(track: .mic, start: 0, tones: [(21, 0.1)]),
    SyntheticClip(track: .sys, start: 21, tones: [(3, 0.3)])
  ]
  let (root, store, _, decode) = try meetingFixture(clips, periods: [0..<24])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = meetingModels([0.1: "local update", 0.3: "remote response"])
  hub.hit = matches
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }

  #expect(try await worker.run() == 0)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains(matches ? " 我：local update" : " 对方 1：local update"))
  #expect(hub.uploads.isEmpty)
  #expect(temporarySelfLines(try #require(hub.records.first)).isEmpty)
  #expect(try await worker.run() == 0)
  #expect(hub.lineUploads.isEmpty)
  #expect(hub.records.count == 1)
}

@Test func temporaryMeetingSelfDoesNotLabelOrAdmitNonmeetingSpeech() async throws {
  let clips = [
    SyntheticClip(track: .mic, start: 0, tones: [(21, 0.1)]),
    SyntheticClip(track: .sys, start: 21, tones: [(3, 0.3)]),
    SyntheticClip(track: .mic, start: 30, tones: [(5, 0.1)])
  ]
  let (root, store, original, decode) = try meetingFixture(clips, periods: [0..<24])
  defer { try? FileManager.default.removeItem(at: root) }
  let start = try #require(AudioPolicy.date(original.t_start))
  let after = start.addingTimeInterval(60)
  var ordinary = AudioMetadata(start: after)
  ordinary.meeting_periods = []
  ordinary.t_end = LocalTime.iso(after.addingTimeInterval(21))
  ordinary.segments = [.init(file: "mic-0001.enc", track: .mic, start: after, end: after.addingTimeInterval(21), dbfs: -20)]
  try ordinary.transition(to: .closed, at: Date())
  try store.writeSegment(Data([0]), file: "mic-0001.enc", meta: ordinary)
  try store.writeMetadata(ordinary)

  let hub = FakeHub(), models = meetingModels([0.1: "local update", 0.3: "remote response"])
  hub.voice = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }
  #expect(try await worker.run() == 0)
  let record = try #require(hub.records.first)
  #expect(temporarySelfLines(record).map { String($0.prefix(2)) } == ["0/"])
  #expect(try store.readMetadata(at: store.directory(for: ordinary)).status == .waiting_me)

  hub.voice = true
  hub.hit = false
  #expect(try await worker.run() == 0)
  #expect(try store.readMetadata(at: store.directory(for: ordinary)).status == .skipped)
  #expect(hub.records.count == 1)
}

@Test(arguments: [false, true])
func confirmedVoiceprintRelabelsOnlyTheRelevantOriginalMeetingLines(matches: Bool) async throws {
  let clips = [
    SyntheticClip(track: .mic, start: 0, tones: [(21, 0.1)]),
    SyntheticClip(track: .sys, start: 0, tones: [(3, 0.3)]),
    SyntheticClip(track: .mic, start: 26, tones: [(2, 0.4)]),
    SyntheticClip(track: .mic, start: 30, tones: [(3, 0.2)])
  ]
  let (root, store, _, decode) = try meetingFixture(clips, periods: [0..<24, 30..<33])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = meetingModels([0.1: "local update", 0.2: "different voice", 0.3: "remote response", 0.4: "intermission"])
  hub.voice = false
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }
  #expect(try await worker.run() == 0)
  let record = try #require(hub.records.first)
  let body = try #require(record["body"] as? String)
  let original = body.split(separator: "\n")
  try #require(original.count == 3)
  #expect(!body.contains("intermission") && original[2].contains("different voice"))
  #expect(original[0].contains(" 对方 1：local update"))
  #expect(temporarySelfLines(record).map { String($0.prefix(2)) } == ["0/"])
  #expect(original[1].contains(" 对方：remote response"))
  #expect(original[0].prefix(10) == original[1].prefix(10))
  #expect(hub.lineUploads.isEmpty)

  hub.voice = true
  hub.hit = matches
  let resumed = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }
  #expect(try await resumed.run() == 0)
  let upload = try #require(hub.lineUploads.first)
  let lines = try #require(upload["lines"] as? [[String: Any]])
  #expect(upload["record_id"] as? String == record["id"] as? String)
  #expect(lines.map { $0["line_index"] as? Int } == (matches ? [0] : [0, 2]))
  #expect(lines.map { $0["role"] as? String } == (matches ? ["self"] : ["other", "self"]))
  #expect(hub.uploads.count == 1)
  #expect(try await resumed.run() == 0)
  #expect(hub.lineUploads.count == 1)
  #expect(hub.records.count == 1)
}

@Test func systemSpeechStopsAtPaddedMeetingEnd() async throws {
  // The sampler has already extended the detected end (6 seconds) to 8 seconds.
  let clips = [SyntheticClip(track: .sys, start: 4, tones: [(2, 0.1), (2, 0.2), (4, 0.3)])]
  let (root, store, _, decode) = try meetingFixture(clips, periods: [0..<8])
  defer { try? FileManager.default.removeItem(at: root) }
  let models = meetingModels([0.1: "remote agenda", 0.2: "remote closing remark", 0.3: "unrelated playback"])
  let hub = FakeHub()
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }

  #expect(try await worker.run() == 0)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains("remote agenda remote closing remark"))
  #expect(!body.contains("unrelated playback"))
}

@Test(arguments: [false, true])
func microphoneEchoBeforeMeetingStartIsRemovedOnlyWithPeriodInformation(legacy: Bool) async throws {
  let clips = [
    SyntheticClip(track: .mic, start: 2, tones: [(4, 0.4), (6, 0.1)]),
    SyntheticClip(track: .sys, start: 2, tones: [(4, 0.4)]),
    SyntheticClip(track: .sys, start: 8, tones: [(3, 0.3)])
  ]
  let (root, store, _, decode) = try meetingFixture(clips, periods: legacy ? nil : [6..<16])
  defer { try? FileManager.default.removeItem(at: root) }
  let models = meetingModels([0.1: "local agenda and detailed notes for everyone", 0.3: "remote response", 0.4: "before meeting playback"])
  let hub = FakeHub()
  let worker = Worker(store: store, hub: hub, device: "mac-test", decode: decode) { models }

  #expect(try await worker.run() == 0)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains("local agenda"))
  #expect(body.contains("remote response"))
  #expect(body.contains("before meeting playback") == legacy)
}

@Test(arguments: [false, true])
func meetingEvidenceOnlyDuringSilenceDoesNotExemptDailyAudio(confirmed: Bool) async throws {
  let (root, store, _, decode) = try meetingFixture([
    .init(track: .mic, start: 0, tones: [(4, 0.2)]),
    .init(track: .mic, start: 12, tones: [(4, 0.2)])
  ], periods: [5..<10])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), requests = RecordingRequests()
  hub.voice = confirmed
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: decode, cloud: requests.cloud()) { meetingModels([:]) }
  #expect(try await worker.run() == 0)
  #expect(try store.conversations().first?.status == (confirmed ? .skipped : .waiting_me))
  #expect(requests.pcm.isEmpty && hub.records.isEmpty)
}

@Test func cachedMixedMeetingLimitsPendingVoiceSamplesWithoutRenumbering() async throws {
  let (root, store, original, decode) = try meetingFixture([
    .init(track: .mic, start: 0, tones: [(3, 0.1), (3, 0.2), (3, 0.3)])
  ], periods: [3..<6])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = meetingModels([:])
  let worker = Worker(store: store, hub: hub, device: "fixture", decode: decode) { models }
  var cache = try worker.clustered(original)
  cache.meetingOnly = nil
  cache.hub = cache.speakers.map { HubSpeaker(local: $0.local, speaker_id: "fixture", label: "", is_me: false) }
  try worker.save(cache, original)
  var meta = original
  try meta.transition(to: .done, at: Date())
  try store.updateMetadata(meta)
  hub.requests = cache.hub.map {
    ["id": "request-" + $0.local, "speaker_id": "fixture", "local": $0.local, "conversation_ref": meta.id]
  }
  #expect(hub.requests.count == 3)
  #expect(try await worker.run() == 0)
  #expect(hub.samples.count == 1)
  #expect(hub.samples.first?["request_id"] as? String == "request-S2")
  #expect(hub.records.isEmpty && hub.lineUploads.isEmpty)
}

@Test func meetingQueueDoesNotWaitBehindOrdinaryBackfillOrBypassEligibility() throws {
  func closed(_ id: String, meeting: Bool) throws -> AudioMetadata {
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    var meta = AudioMetadata(id: id, start: start)
    meta.t_end = LocalTime.iso(start.addingTimeInterval(1))
    meta.meeting_apps = meeting ? [meetingApp] : []
    try meta.transition(to: .closed, at: start)
    return meta
  }
  var waiting = try closed("waiting", meeting: false)
  try waiting.transition(to: .waiting_me, at: Date())
  var exhausted = try closed("failed", meeting: true)
  for _ in 0..<3 { try exhausted.transition(to: .failed, at: Date(), error: "fixture") }
  let queue = try [waiting, closed("daily", meeting: false), closed("meeting", meeting: true), exhausted]
  func drain(confirmed: Bool) -> [String] {
    var backlog = Worker.Backlog(), ids = [String]()
    while let next = backlog.next(at: 0, confirmed: confirmed, load: { queue }) { ids.append(next.id) }
    return ids
  }
  #expect(drain(confirmed: true) == ["meeting", "waiting", "daily"])
  #expect(drain(confirmed: false) == ["meeting", "daily"])

  struct Scenario: Decodable { let initial, arrivals, expected: [String] }
  let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/transcription-queue.json")
  let scenario = try JSONDecoder().decode(Scenario.self, from: Data(contentsOf: path))
  var backlog = Worker.Backlog()
  var inventory = try scenario.initial.map { try closed($0, meeting: false) }
  for (i, expected) in scenario.expected.enumerated() {
    if i == 1 { inventory += try scenario.arrivals.map { try closed($0, meeting: true) } }
    let next = backlog.next(at: Double(i * 6), confirmed: true) { inventory }
    #expect(next?.id == expected)
  }
  let exhaustedQueue = backlog.next(at: 100, confirmed: true) { inventory }
  #expect(exhaustedQueue == nil)
}

@Test func openMeetingResumesLocalClipsWithoutPublishingOrReusingChangedAudio() async throws {
  let (root, store, closed, decode) = try meetingFixture([
    .init(track: .mic, start: 0, tones: [(4, 0.2)]),
    .init(track: .sys, start: 4, tones: [(4, 0.3)]),
    .init(track: .mic, start: 20, tones: [(4, 0.4)])
  ], periods: [0..<8])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = meetingModels([0.2: "育苗讨论", 0.3: "北边温室", 0.4: "会后闲谈"])
  var open = AudioMetadata(id: closed.id, start: try #require(AudioPolicy.date(closed.t_start)))
  open.segments = closed.segments
  open.meeting_periods = closed.meeting_periods
  open.meeting_apps = closed.meeting_apps
  try store.writeMetadata(open)
  func worker() -> Worker { Worker(store: store, hub: hub, device: "fixture", decode: decode) { models } }
  #expect(try await worker().run() == 0)
  #expect(models.transcriptions == 2)
  #expect(hub.records.isEmpty)
  let file = try store.directory(for: open).appendingPathComponent("meeting-progress.enc")
  let bytes = try Data(contentsOf: file)
  #expect(bytes.range(of: Data("育苗讨论".utf8)) == nil)
  #expect(try await worker().run() == 0)
  #expect(models.transcriptions == 2)
  var changed = closed
  let start = try #require(AudioPolicy.date(closed.t_start))
  changed.meeting_periods = [.init(app: meetingApp, start: start.addingTimeInterval(1), end: start.addingTimeInterval(8))]
  try store.writeMetadata(changed)
  #expect(try await worker().run() == 0)
  #expect(models.transcriptions == 3)
  #expect(hub.records.count == 1)
  let body = try #require(hub.records.first?["body"] as? String)
  #expect(body.contains("育苗讨论") && body.contains("北边温室"))
  #expect(!body.contains("会后闲谈"))
  #expect(!FileManager.default.fileExists(atPath: file.path))
}

@Test func meetingProgressSurvivesDecodeRoundoffButRechecksReplacementAndFrameRange() throws {
  let (root, store, meta, _) = try meetingFixture([
    .init(track: .mic, start: 0, tones: [(4, 0.2)])
  ], periods: [0..<4])
  defer { try? FileManager.default.removeItem(at: root) }
  let models = FakeModels()
  models.text = { $0.first == 0.2 ? "会议原话" : "另一段声音" }
  let initial = Float(0.2)
  var next = initial
  let analyzer = AudioAnalyzer(store: store, decode: { data in
    // The same encrypted AAC can decode one ULP differently on a later pass.
    SyntheticClip(track: .mic, start: 0, tones: [(4, data[0] == 0 ? next : 0.3)]).samples
  }) { models }
  let clip = try #require(analyzer.speechClips(meta, split: true).first)
  func read(_ clip: SpeechClip) throws -> String? {
    let progress = try MeetingProgress(store: store, meta: meta)
    defer { progress.flush() }
    return try analyzer.transcribe(meta, clips: [clip], windows: [], progress: progress).first?.text
  }
  #expect(try read(clip) == "会议原话")
  next = initial.nextUp
  #expect(try read(clip) == "会议原话")
  #expect(models.transcriptions == 1)
  try store.writeSegment(Data([1]), file: clip.segment.file, meta: meta)
  #expect(try read(clip) == "另一段声音")
  #expect(models.transcriptions == 2)
  var partial = clip
  partial.samples = 0..<32_000
  #expect(try read(partial) == "另一段声音")
  #expect(models.transcriptions == 3)
  // Identical PCM in a different part of the file is still a different selection.
  partial.samples = 32_000..<64_000
  #expect(try read(partial) == "另一段声音")
  #expect(models.transcriptions == 4)
  #expect(try read(partial) == "另一段声音")
  #expect(models.transcriptions == 4)
}

@Test func meetingProgressChecksTheSurvivingSamplesOfEveryCut() throws {
  let (root, store, meta, _) = try meetingFixture([
    .init(track: .mic, start: 0, tones: [(4, 0.2)])
  ], periods: [0..<4])
  defer { try? FileManager.default.removeItem(at: root) }
  let segment = try #require(meta.segments.first)
  func recognize(_ samples: [Float], fingerprint: String?, text: String) throws -> String {
    let progress = try MeetingProgress(store: store, meta: meta)
    defer { progress.flush() }
    let audio = ClipAudio(samples: samples, frames: samples.indices, fingerprint: fingerprint)
    return try progress.recognize(segment, audio: audio) { _ in Recognition(text: text, confidence: nil) }.text
  }
  #expect(try recognize([0.2, 0.4], fingerprint: "original", text: "第一行") == "第一行")
  #expect(try recognize([0, 0.4], fingerprint: nil, text: "剩余行") == "剩余行")
  #expect(try recognize([0, 0.4], fingerprint: nil, text: "不该重听") == "剩余行")
  #expect(try recognize([0, 0], fingerprint: nil, text: "") == "")
}

@Test func meetingProgressDoesNotTrustPlaintextOrPersistSecretRecognition() throws {
  let (root, store, meta, _) = try meetingFixture([
    .init(track: .mic, start: 0, tones: [(4, 0.2)])
  ], periods: [0..<4])
  defer { try? FileManager.default.removeItem(at: root) }
  let file = try store.directory(for: meta).appendingPathComponent("meeting-progress.enc")
  try Data("[]".utf8).write(to: file)
  #expect(throws: AudioError.self) { try store.readPrivateData(at: file, migrate: false) }
  try store.clearMeetingProgress(meta)
  let cache = try MeetingProgress(store: store, meta: meta)
  let segment = try #require(meta.segments.first)
  let audio = ClipAudio(samples: [0.2], frames: 0..<1, fingerprint: nil)
  _ = try cache.recognize(segment, audio: audio) { _ in
    Recognition(text: "ghp_" + String(repeating: "x", count: 30), confidence: nil)
  }
  cache.flush()
  #expect(!FileManager.default.fileExists(atPath: file.path))
}
