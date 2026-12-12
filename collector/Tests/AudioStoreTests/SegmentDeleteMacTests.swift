import CollectorCore
import CryptoKit
import Foundation
import Testing
@testable import AudioStore

// Hub owns replay, quota and transaction fixtures. Android owns PCM16 overlap.
// Delivery, identity and backup require S's authenticated transport.
@Suite struct SegmentDeleteMacTests {
  struct Fixture: Decodable {
    struct Audio: Decodable {
      struct Mac: Decodable {
        let leading, trailing, decodedFrames, zeroPerTrack, sameBitsPerTrack: Int
        let decodedCut: [Int]
      }
      let validFrames: Int
      let cutFrames: [Int]
      let mac: Mac
    }
    let audio: Audio
    static func load() throws -> Self {
      var path = URL(fileURLWithPath: #filePath)
      for _ in 0..<4 { path.deleteLastPathComponent() }
      return try JSONDecoder().decode(Self.self, from: Data(contentsOf: path.appendingPathComponent("schema/fixtures/segment-delete.json")))
    }
  }

  final class Recording {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("segment-m-" + UUID().uuidString)
    let key = SymmetricKey(size: .bits256)
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    let store: AudioStore
    var meta: AudioMetadata
    let disk: CutDisk
    init(count: Int = 96000, blocks: Int = 1) throws {
      store = try AudioStore(dataDirectory: root, key: key)
      meta = AudioMetadata(start: start)
      disk = try CutDisk(directory: store.directory(for: meta), key: key)
      meta.meeting_periods = []
      for n in 0..<blocks {
        let lower = start.addingTimeInterval(Double(n * count) / 16000)
        let upper = lower.addingTimeInterval(Double(count) / 16000)
        for track in [AudioTrack.mic, .sys] {
          let file = String(format: "%@-%04d.enc", track.rawValue, n + 1)
          let frequency = track == .mic ? 0.18 : 0.31
          let samples = (0..<count).map { Float(0.25 * sin(Double($0) * frequency)) }
          try store.capture(samples, file: file, meta: meta, start: lower, end: upper)
          meta.segments.append(.init(file: file, track: track, start: lower, end: upper, dbfs: -13))
        }
      }
      let end = start.addingTimeInterval(Double(count * blocks) / 16000)
      meta.t_end = LocalTime.iso(end)
      try meta.transition(to: .closed, at: end)
      try meta.transition(to: .done, at: end)
      meta.recordSavedTranscript(ULID.make())
      try store.writeMetadata(meta)
    }
    deinit { try? FileManager.default.removeItem(at: root) }
    func reopen() throws -> AudioStore { try AudioStore(dataDirectory: root, key: key) }
  }

  @Test func m02LosslessPartsAuthenticateEveryFrameAndTrack() throws {
    let audio = try Fixture.load().audio
    let r = try Recording(count: audio.validFrames)
    let cut = audio.cutFrames[0]..<audio.cutFrames[1]
    let dir = try r.disk.folder(1, create: true)
    var blocks: [CutBlock] = []
    for s in r.meta.segments {
      let decoded = try AudioCodec.decode(r.store.readSegment(s.file, meta: r.meta))
      let timing = try r.store.timing(s.file, on: r.disk)
      #expect(timing.decoded == audio.mac.decodedFrames)
      #expect(timing.leading == audio.mac.leading && timing.trailing == audio.mac.trailing)
      let first = try timing.validSamples(decoded, priming: AudioCodec.measuredPriming)
      #expect(first[cut].contains { abs($0) > 0.1 })
      let block = try CutBlock.write(first, segment: s, timing: timing, generation: 1, removing: [cut], on: r.disk)
      blocks.append(block)
      #expect(block.parts.map(\.count) == [cut.lowerBound, cut.count, first.count - cut.upperBound])
      #expect(block.parts[1].fileID == nil && block.parts[1].type == .zero)
      let actual = try block.read(on: CutDisk(directory: r.disk.directory, key: r.key))
      try checkSamples(actual, first, cut, audio.mac)
    }
    let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
    #expect(files.count == 4)
    let total = try files.map { try Data(contentsOf: $0).count }.reduce(0, +)
    #expect(total == 2 * audio.mac.sameBitsPerTrack * 4 + 4 * 28)
    let source = try #require(blocks[0].parts.first?.fileID)
    let other = try #require(blocks[1].parts.first?.fileID)
    try Data(contentsOf: dir.appendingPathComponent(source.uuidString)).write(to: dir.appendingPathComponent(other.uuidString))
    #expect(throws: (any Error).self) { try blocks[1].read(on: r.disk) }
    #expect(throws: (any Error).self) { try blocks[0].read(on: CutDisk(directory: r.disk.directory, key: SymmetricKey(size: .bits256))) }
  }

  func checkSamples(_ actual: [Float], _ first: [Float], _ cut: Range<Int>, _ mac: Fixture.Audio.Mac) throws {
    try #require(actual.count == first.count)
    var zero = 0, same = 0
    for i in actual.indices {
      if cut.contains(i) {
        guard actual[i].bitPattern == 0 else { Issue.record("nonzero at frame \(i)"); return }
        zero += 1
      } else {
        guard actual[i].bitPattern == first[i].bitPattern else { Issue.record("changed at frame \(i)"); return }
        same += 1
      }
    }
    #expect(zero == mac.zeroPerTrack && same == mac.sameBitsPerTrack)
    for i in [cut.lowerBound - 1, cut.lowerBound, cut.upperBound - 1, cut.upperBound] {
      #expect(actual[i].bitPattern == (cut.contains(i) ? 0 : first[i].bitPattern))
    }
  }

  @Test func m02DelayIsEvidenceNotAConstant() throws {
    let t = CutTiming(configuration: AudioCodec.configuration, input: 5, leading: 3, trailing: 1, decoded: 9,
                      startUs: 1, endUs: 301, ciphertext: Data())
    let frames = (0..<9).map(Float.init)
    #expect(try t.validSamples(frames, priming: 3) == [3, 4, 5, 6, 7])
    for unknown in [nil, 2112] as [Int?] {
      #expect(throws: SegmentCutError.needsReview) { try t.validSamples(frames, priming: unknown) }
    }
    #expect(throws: SegmentCutError.needsReview) { try t.validSamples(frames + [0], priming: 3) }
  }
}
