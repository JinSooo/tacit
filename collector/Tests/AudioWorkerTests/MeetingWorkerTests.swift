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
    v[Int(((samples.first ?? 0) * 10).rounded()) - 1] = 1
    return v
  }
  return models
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
