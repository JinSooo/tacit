@testable import AudioAnalysis
import CollectorCore
import Foundation
import Testing

private struct PlaybackCases: Decodable {
  struct English: Decodable {
    let mic, playback: String
    let distinct: Bool
  }
  struct Signal: Decodable {
    let frames, systemFrames, offset, delay: Int
    let leak, near: Float
    let clean: Bool
  }
  struct Phrase: Decodable {
    let original, second, reference: String
    let eligible: Bool?
    let accept: Bool
  }
  let signals: [Signal]
  let phrases: [Phrase]
  let english: [English]
}

private func noise(_ count: Int, seed: UInt32) -> [Float] {
  var value = seed
  return (0..<count).map { _ in
    value = value &* 1664525 &+ 1013904223
    return Float(Int(value >> 16) - 32768) / 131072
  }
}

@Test func meetingPlaybackSharedDecisions() throws {
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/meeting-playback.json").standardizedFileURL
  let cases = try JSONDecoder().decode(PlaybackCases.self, from: Data(contentsOf: url))
  for e in cases.english {
    #expect(MeetingPlayback.distinctEnglish(e.mic, reference: e.playback) == e.distinct)
    if e.distinct { #expect(WorkerLogic.coverage(e.mic, in: e.playback) >= 0.6) }
  }
  for s in cases.signals {
    let playback = noise(s.systemFrames, seed: 7)
    let own = noise(s.frames, seed: 71).map { $0 * s.near }
    var mixed = own
    for i in mixed.indices where playback.indices.contains(i - s.delay) { mixed[i] += playback[i - s.delay] * s.leak }
    let result = MeetingPlayback.subtract(mixed, playback: playback, offset: s.offset)
    #expect((result != nil) == s.clean, "delay \(s.delay), offset \(s.offset), gain \(s.leak)")
    if let result {
      #expect(result.count == own.count)
      let largestError = zip(result, own).map { abs($0 - $1) }.max()!
      #expect(largestError < 0.01)
    }
  }
  for p in cases.phrases {
    let eligible = MeetingPlayback.canCheck(p.original, reference: p.reference)
    if let expected = p.eligible { #expect(eligible == expected, "\(p.original) eligibility") }
    let use = eligible && MeetingPlayback.accepts(p.second, over: p.original, reference: p.reference)
    #expect(use == p.accept, "\(p.original) → \(p.second)")
  }
}

@Test func meetingPlaybackRequiresASingleSimultaneousEnglishSourceToOverrideLetterCoverage() {
  let start = Date()
  func line(_ track: AudioTrack, _ n: Int, _ text: String, offset: Double = 0, language: String? = "en") -> TranscriptLine {
    let time = start.addingTimeInterval(offset)
    let s = AudioSegment(file: "sample-\(n)", track: track, start: time, end: time.addingTimeInterval(5), dbfs: -20)
    return TranscriptLine(segment: s, local: "A", text: text, language: language)
  }
  let mic = line(.mic, 0, "We met near the blue gate before noon at the old pier.")
  let other = line(.sys, 1, "When a winter storm reached our town every shopkeeper hurried inside. Most people went straight home. Roads closed several hours later and all outdoor performances were cancelled for safety.")
  let extra = line(.sys, 2, "The blue gate is open.")
  let late = line(.sys, 3, other.text, offset: 6)
  let unknown = line(.sys, 4, other.text, language: nil)
  #expect(WorkerLogic.confirmedBleed([0], segments: [mic.segment], lines: [mic, other], meeting: { _ in true }) == [0])
  for (refs, keep) in [([other], true), ([late], false), ([extra, other], false), ([unknown], false), ([extra], false)] {
    let all = [mic] + refs
    let periods = Dictionary(uniqueKeysWithValues: all.map { ($0.segment, 0) })
    var hidden: Set<AudioSegment> = [mic.segment]
    MeetingPlayback.keepDistinctEnglish(in: all, periods: periods, hidden: &hidden)
    #expect(hidden.isEmpty == keep)
  }
}

@Test func meetingPlaybackStaysInsideTheApprovedClipAndKeepsTheFirstReadOnFailure() throws {
  let start = Date()
  let end = start.addingTimeInterval(4)
  func clip(_ i: Int, period: Int?) -> SpeechClip {
    let track: AudioTrack = i == 0 ? .mic : .sys
    let segment = AudioSegment(file: "clip-\(i)", track: track, start: start, end: end, dbfs: -20)
    return SpeechClip(source: i, segment: segment, samples: 8000..<72000, period: period)
  }
  let mic = clip(0, period: 0), system = clip(1, period: 0)
  var first = TranscriptLine(segment: mic.segment, local: "A", text: "请把包裹天晴放在车库门口。", language: "zh", clipSeconds: 4)
  first.clipFrames = mic.samples
  let remote = TranscriptLine(segment: system.segment, local: "B", text: "这里明早天晴。", language: "zh", clipSeconds: 4)
  let original = [first, remote]
  let playback = noise(64000, seed: 7), own = noise(64000, seed: 71)
  let mixed = zip(own, playback).map { $0 + $1 * 0.3 }
  var reads = 0, calls = 0
  func read(_ clip: SpeechClip) -> [Float] {
    reads += 1
    #expect(clip.samples == 8000..<72000)
    return clip.source == 0 ? mixed : playback
  }
  func local(_ samples: [Float]) -> Recognition {
    calls += 1
    let error = zip(own, samples).map { abs($0 - $1) }.max()!
    #expect(error < 0.01)
    return Recognition(text: "请把包裹放在车库门口。", confidence: 0.9, language: "zh")
  }
  for clips in [[mic], [mic, clip(1, period: 1)], [mic, system, clip(2, period: 0)], [clip(0, period: nil), system]] {
    let same = MeetingPlayback.refine(original, clips: clips, read: read, local: local)
    #expect(same.map(\.text) == original.map(\.text))
  }
  var shortMic = first, shortRef = remote, unsupported = first
  shortMic.clipSeconds = 2.999
  shortRef.clipSeconds = 2.999
  unsupported.language = "ja"
  var unrelated = remote
  unrelated.text = "新展厅周末开放。"
  for pair in [[shortMic, remote], [first, shortRef], [unsupported, remote], [first, unrelated]] {
    let same = MeetingPlayback.refine(pair, clips: [mic, system], read: read, local: local)
    #expect(same.map(\.text) == pair.map(\.text))
  }
  #expect(reads == 0)
  #expect(calls == 0)
  let updated = MeetingPlayback.refine(original, clips: [mic, system], read: read, local: local)
  #expect(calls == 1)
  #expect(updated.map(\.text) == ["请把包裹放在车库门口。", remote.text])
  #expect(updated.first?.clipFrames == first.clipFrames)
  #expect(updated.map(\.segment) == original.map(\.segment))
  #expect(updated.map(\.local) == original.map(\.local))
  let failed = MeetingPlayback.refine(original, clips: [mic, system], read: read) { _ in throw WorkerError.transcription }
  #expect(failed.map(\.text) == original.map(\.text))
  let missing = MeetingPlayback.refine(original, clips: [mic, system], read: { _ in throw WorkerError.cache }, local: local)
  #expect(missing.map(\.text) == original.map(\.text))
  #expect(calls == 1)
}
