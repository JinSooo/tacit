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
      struct Mapping: Decodable {
        let anchors: [[Int]]
        let span: [Int64]
        let frames: [Int]
      }
      let mapping: [Mapping]
      let validFrames: Int
      let cutFrames: [Int]
      let mac: Mac
    }
    struct Scene: Decodable {
      struct Line: Decodable { let id, root: String; let line: Int; let span: [Int64] }
      struct Selection: Decodable { let span: [Int64]; let linkedRoots: [String] }
      struct Expected: Decodable { let cut: [Int64]; let removedLines, unmodified: [String] }
      let lines: [Line]
      let selection: Selection
      let expected: Expected
    }
    struct Boundary: Decodable {
      let id: String
      let selection: [Int64]
      let lines: [[Int64?]]
      let root, expected: [Int64]?
    }
    let scene: Scene
    let boundaries: [Boundary]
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
      let block = try CutBlock.write(first, file: s.file, track: s.track, timing: timing, generation: 1, removing: [cut], on: r.disk)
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

  /// Two AAC decodes of the same bytes can differ in the last bit, depending on where they run: on 2026-12-18
  /// one unused journal field flipped m02. Kept frames compared with another decode allow that; removed frames never do.
  static let decoderNoise: Float = 1e-6

  static func kept(_ actual: Float, _ first: Float, within tolerance: Float) -> Bool {
    tolerance == 0 ? actual.bitPattern == first.bitPattern : abs(actual - first) <= tolerance
  }

  func checkSamples(_ actual: [Float], _ first: [Float], _ cut: Range<Int>, _ mac: Fixture.Audio.Mac,
                    tolerance: Float = 0) throws {
    try #require(actual.count == first.count)
    var zero = 0, same = 0
    for i in actual.indices {
      if cut.contains(i) {
        guard actual[i].bitPattern == 0 else { Issue.record("nonzero at frame \(i)"); return }
        zero += 1
      } else {
        guard Self.kept(actual[i], first[i], within: tolerance) else { Issue.record("changed at frame \(i)"); return }
        same += 1
      }
    }
    #expect(zero == mac.zeroPerTrack && same == mac.sameBitsPerTrack)
    for i in [cut.lowerBound - 1, cut.lowerBound, cut.upperBound - 1, cut.upperBound] {
      #expect(cut.contains(i) ? actual[i].bitPattern == 0 : Self.kept(actual[i], first[i], within: tolerance))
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

extension SegmentDeleteMacTests {
  @Test(arguments: [false, true])
  func m01FrozenScopeAndAnchors(reverse: Bool) throws {
    let fixture = try Fixture.load(), scene = fixture.scene
    let linked = Set(scene.selection.linkedRoots)
    func range(_ pair: [Int64]) -> Range<Int64> { pair[0]..<pair[1] }
    func order<T>(_ values: [T]) -> [T] { reverse ? values.reversed() : values }
    let lines = order(scene.lines).map { SegmentRange.Line(root: $0.root, index: $0.line, startUs: $0.span[0], endUs: $0.span[1]) }
    let cut = try SegmentRange.expand(range(scene.selection.span), lines: lines, linkedRoots: linked, scene: 0..<6000000)
    #expect(cut == range(scene.expected.cut))
    let removed = scene.lines.filter { linked.contains($0.root) && range($0.span).overlaps(cut) }
    #expect(removed.map(\.id) == scene.expected.removedLines)
    #expect(Set(removed.map(\.root)).isDisjoint(with: scene.expected.unmodified))
    let local = try SegmentRange.expand(range(scene.selection.span), lines: lines, linkedRoots: ["m"], scene: 0..<6000000)
    #expect(local == 2450000..<3450000)
    for b in order(fixture.boundaries) {
      let candidates = order(b.lines.enumerated().map { SegmentRange.Line(root: "x", index: $0.offset, startUs: $0.element[0], endUs: $0.element[1]) })
      func calculate() throws -> Range<Int64> {
        try SegmentRange.expand(range(b.selection), lines: candidates, linkedRoots: ["x"], scene: range(b.root ?? [0, 40]))
      }
      if let expected = b.expected {
        #expect(try calculate() == range(expected))
      } else {
        let errors: [String: SegmentCutError] = ["empty": .invalidRange, "unknownEnd": .needsReview, "whole": .wholePreviewRequired]
        let wanted = try #require(errors[b.id])
        #expect(throws: wanted) { try calculate() }
      }
    }
    for m in order(fixture.audio.mapping) {
      let anchors = m.anchors.map { SegmentRange.Anchor(Int64($0[0]), $0[1]) }
      #expect(try SegmentRange.frames(range(m.span), anchors: anchors) == m.frames[0]..<m.frames[1])
    }
  }

  @Test func m01NoExtrapolationAndRepeatExpansionAfterRounding() throws {
    let anchors: [SegmentRange.Anchor] = [.init(0, 0), .init(100, 10), .init(200, 30)]
    #expect(try SegmentRange.frames(91..<109, anchors: anchors) == 9..<12)
    #expect(throws: SegmentCutError.needsReview) { try SegmentRange.frames(-1..<10, anchors: anchors) }
    #expect(throws: SegmentCutError.needsReview) {
      try SegmentRange.frames(10..<20, anchors: anchors, otherBound: [.init(0, 0), .init(200, 21)])
    }
    let lines: [SegmentRange.Line] = [.init(root: "x", index: 1, startUs: 20, endUs: 44),
                                      .init(root: "x", index: 2, startUs: 45, endUs: 61)]
    #expect(try SegmentRange.expand(22..<23, lines: lines, linkedRoots: ["x"], scene: 0..<200, clocks: [anchors]) == 20..<61)
    let large: [SegmentRange.Anchor] = [.init(0, 0), .init(10_000_000_000, 10_000_000_000)]
    #expect(try SegmentRange.frames(1..<9_000_000_000, anchors: large) == 1..<9_000_000_000)
  }
}

extension SegmentDeleteMacTests.Recording {
  func index(_ ranges: [Range<Int>]) throws {
    var lines: [TranscriptLine] = []
    for segment in meta.segments where segment.track == .mic {
      for range in ranges {
        var line = TranscriptLine(segment: segment, local: "", text: "合成")
        line.clipFrames = range
        lines.append(line)
      }
    }
    try store.saveSegmentLocators(lines, for: meta, rootID: #require(meta.saved_transcript_id))
  }

  func plan(_ range: Range<Int64>, indices: Set<Int>, id: String = UUID().uuidString) throws -> SegmentCutPlan {
    let mapping = try store.segmentMapping(for: meta)
    let epoch = Int64(start.timeIntervalSince1970 * 1e6)
    return .init(hub: "lab", opID: id, mapping: mapping, newGeneration: mapping.generation + 1,
                 cutUs: (epoch + range.lowerBound)..<(epoch + range.upperBound), lineIndices: indices)
  }

  func prepared() throws -> SegmentCutPlan {
    try index([0..<38400, 38400..<57600, 57600..<96000])
    return try plan(2400000..<3600000, indices: [1])
  }
}

extension SegmentDeleteMacTests {
  final class Peer {
    var drains = 0, installs = Set<String>(), acks = Set<String>()
    var failAck = false
    var replacements: [SegmentPlaybackReference] = []
    var hooks: SegmentCutBarriers {
      SegmentCutBarriers(drain: { _ in self.drains += 1 }, install: { self.installs.insert($0.opID); return self.replacements },
                         acknowledge: {
        self.acks.insert($0.opID)
        if self.failAck { throw Failure.interrupt }
      })
    }
    func commit(_ p: SegmentProgress) throws -> SegmentDecision {
      .committed(seq: 7, manifestVersion: try #require(p.manifestVersion))
    }
  }
  enum Failure: Error { case interrupt }

  @Test func m02FormalReaderAndRepeatedCut() throws {
    let r = try Recording(), peer = Peer()
    let audio = try Fixture.load().audio
    let plan = try r.prepared()
    let first = try r.meta.segments.map { s in
      let original = try r.store.readSamplesWithFingerprint(s.file, meta: r.meta, selected: nil, decode: AudioCodec.decode)
      #expect(original.fingerprint != nil)
      let raw = try AudioCodec.decode(r.store.readSegment(s.file, meta: r.meta))
      return Array(raw[audio.mac.leading..<(raw.count - audio.mac.trailing)])
    }
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    #expect(proof.phase == .prepared)
    #expect(try r.reopen().prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks) == proof)
    let done = try r.reopen().resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    #expect(done.phase == .acked && peer.installs == [plan.opID] && peer.acks == [plan.opID])
    let reader = try r.reopen()
    for (i, s) in r.meta.segments.enumerated() {
      let edited = try reader.readSamplesWithFingerprint(s.file, meta: r.meta, selected: nil, decode: { _ in throw Failure.interrupt })
      #expect(edited.fingerprint == nil)
      try checkSamples(edited.samples, first[i], audio.cutFrames[0]..<audio.cutFrames[1], audio.mac, tolerance: Self.decoderNoise)
      #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(s.file)))
      #expect(throws: SegmentCutError.blocked) { try reader.readSegment(s.file, meta: r.meta) }
      #expect(reader.containsSegment(s, in: r.meta))
    }
    #expect(try reader.segmentMapping(for: r.meta).lines.map(\.index) == [0, 2])
    let next = try r.plan(0..<2400000, indices: [0])
    let second = try reader.prepareSegmentCut(next, for: r.meta, barriers: peer.hooks)
    _ = try reader.resolveSegmentCut(second, decision: peer.commit(second), for: r.meta, barriers: peer.hooks)
    #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(".cut-1")))
    for (i, s) in r.meta.segments.enumerated() {
      let samples = try r.reopen().readSamples(s.file, meta: r.meta)
      #expect(samples.count == audio.validFrames)
      #expect(samples.indices.allSatisfy {
        $0 < 57600 ? samples[$0].bitPattern == 0 : Self.kept(samples[$0], first[i][$0], within: Self.decoderNoise)
      })
    }
    #expect(try reader.resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks) == done)
    #expect(try reader.audioGeneration(r.meta) == 2)
    let preview = try reader.previewSavedAudio(pendingSamples: [])
    #expect(preview.bytes > 0)
    #expect(try reader.removeSavedAudio(preview, pendingSamples: []) == preview.bytes)
    #expect(throws: (any Error).self) { try reader.readSamples("mic-0001.enc", meta: r.meta) }
  }

  @Test func m02SeveralBlocksAndMissingEvidence() throws {
    let r = try Recording(count: 32000, blocks: 4), peer = Peer()
    try r.index([0..<16000, 16000..<32000])
    let plan = try r.plan(1000000..<5000000, indices: [1, 2, 3, 4])
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    _ = try r.store.resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    for (i, s) in r.meta.segments.enumerated() {
      let frames = try r.reopen().readSamples(s.file, meta: r.meta)
      #expect(frames.count == 32000)
      let offset = (i / 2) * 32000
      #expect(frames.indices.allSatisfy { !(16000..<80000).contains($0 + offset) || frames[$0].bitPattern == 0 })
      #expect(try r.disk.exists(r.disk.directory.appendingPathComponent(s.file)) == (i >= 6))
    }
    let other = try Recording()
    let old = try other.prepared()
    try other.disk.remove(other.disk.directory.appendingPathComponent("sys-0001.enc.timing"))
    #expect(throws: SegmentCutError.needsReview) { try other.store.prepareSegmentCut(old, for: other.meta, barriers: peer.hooks) }
    #expect(try !other.store.readSamples("sys-0001.enc", meta: other.meta).isEmpty)
  }

  @Test func m03UnknownDecisionFencesAllLegacyAccessAndSurvivesRestart() throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    let preview = try r.store.previewSavedAudio(pendingSamples: [])
    let file = "mic-0001.enc"
    let old = try r.store.readSegment(file, meta: r.meta)
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    let store = try r.reopen()
    try store.recoverInterrupted()
    #expect(try store.recoverSegmentCuts(decide: { _ in .unknown }, barriers: peer.hooks) == [proof])
    #expect(throws: SegmentCutError.blocked) { try store.readSamples(file, meta: r.meta) }
    #expect(throws: SegmentCutError.blocked) { try store.readSegment(file, meta: r.meta) }
    #expect(throws: SegmentCutError.blocked) { try store.writeSegment(old, file: file, meta: r.meta) }
    #expect(throws: SegmentCutError.blocked) { try store.updateMetadata(r.meta) }
    #expect(throws: SegmentCutError.blocked) { try store.removeSavedAudio(preview, pendingSamples: []) }
    #expect(try store.cleanup(now: Date.distantFuture, retentionDays: 1, deleting: [r.meta.id]).isEmpty)
    #expect(try store.conversations().isEmpty)
    #expect(!store.containsSegment(r.meta.segments[0], in: r.meta))
    #expect(throws: SegmentCutError.conflict) {
      try store.resolveSegmentCut(proof, decision: .committed(seq: 1, manifestVersion: Data()), for: r.meta, barriers: peer.hooks)
    }
    let aborted = try store.recoverSegmentCuts(decide: { _ in .aborted }, barriers: peer.hooks)
    #expect(aborted.first?.phase == .aborted)
    #expect(try store.readSegment(file, meta: r.meta) == old)
    #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(".cut-1")))
    #expect(throws: SegmentCutError.conflict) { try store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks) }
  }
}

extension SegmentDeleteMacTests {
  @Test func m03InterruptEveryPublishSyncAndRemoval() throws {
    // Discover the actual I/O sequence instead of sampling one rename per phase.
    // Each replay gets an independent key, both tracks, files and journal.
    var seen: [String] = []
    for attempt in 0..<512 {
      let r = try Recording(count: 16000), peer = Peer()
      try r.index([0..<4000, 4000..<12000, 12000..<16000])
      let plan = try r.plan(250000..<750000, indices: [1])
      let file = "mic-0001.enc"
      let old = try r.store.readSegment(file, meta: r.meta)
      let baseline = try AudioCodec.decode(old)
      var disk = r.disk, event = 0
      disk.checkpoint = { name in
        if event == attempt { seen.append(name); throw Failure.interrupt }
        event += 1
      }
      var prepared: SegmentProgress?
      do {
        let p = try r.store.prepare(plan, for: r.meta, barriers: peer.hooks, on: disk)
        prepared = p
        _ = try r.store.resolve(p, decision: peer.commit(p), barriers: peer.hooks, on: disk)
        try #require(event == seen.count)
        break
      } catch Failure.interrupt {}
      let restart = try r.reopen()
      if let prepared {
        if try r.disk.journal().blocked {
          #expect(throws: SegmentCutError.blocked) { try restart.readSamples(file, meta: r.meta) }
        }
        _ = try restart.recoverSegmentCuts(decide: { _ in try peer.commit(prepared) }, barriers: peer.hooks)
        let actual = try restart.readSamples(file, meta: r.meta)
        try #require(actual.count == 16000)
        let p = try #require(AudioCodec.measuredPriming)
        #expect(actual.indices.allSatisfy {
          (4000..<12000).contains($0) ? actual[$0].bitPattern == 0 : Self.kept(actual[$0], baseline[p + $0], within: Self.decoderNoise)
        })
        #expect(peer.installs == [plan.opID] && peer.acks == [plan.opID])
        for s in r.meta.segments { #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(s.file))) }
      } else {
        _ = try restart.recoverSegmentCuts(decide: { _ in .aborted }, barriers: peer.hooks)
        #expect(try restart.readSegment(file, meta: r.meta) == old)
        #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(".cut-1")))
      }
      #expect(try r.disk.journal().progress == nil)
      #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(".cut-write")))
    }
    let required = ["beforeFileSync", "afterFileSync", "beforeDirectorySync", "afterDirectorySync",
                    "beforeRename", "afterRename", "staging", "verified", "prepared", "blocked", "firstFile",
                    "manifestSwapped", "textSwapped", "purging", "cleaned", "beforeAck"]
    #expect(Set(required).isSubset(of: seen))
    #expect(seen.count < 512)
    print("SegmentDeleteMacTests interrupted durable checkpoints: \(seen.count)")
  }

  @Test func m03FailureBeforeCommitKeepsOldCiphertextAndRequiresAbort() throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    let old = try r.store.readSegment("mic-0001.enc", meta: r.meta)
    var disk = r.disk, count = 0
    disk.checkpoint = { name in
      if name == "beforeFileSync" {
        count += 1
        if count == 4 { throw POSIXError(.ENOSPC) }
      }
    }
    #expect(throws: POSIXError(.ENOSPC)) { try r.store.prepare(plan, for: r.meta, barriers: peer.hooks, on: disk) }
    let wrong = try AudioStore(dataDirectory: r.root, key: SymmetricKey(size: .bits256))
    #expect(throws: (any Error).self) { try wrong.recoverSegmentCuts(decide: { _ in .aborted }, barriers: peer.hooks) }
    #expect(throws: (any Error).self) { try wrong.readSamples("mic-0001.enc", meta: r.meta) }
    #expect(throws: SegmentCutError.blocked) { try r.reopen().readSegment("mic-0001.enc", meta: r.meta) }
    _ = try r.reopen().recoverSegmentCuts(decide: { _ in .aborted }, barriers: peer.hooks)
    #expect(try r.store.readSegment("mic-0001.enc", meta: r.meta) == old)
  }

  @Test func m03CorruptCandidateRebuildAndLostAck() throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    let manifest = try r.disk.folder(1).appendingPathComponent("manifest")
    try Data([0]).write(to: manifest)
    #expect(throws: (any Error).self) { try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks) }
    peer.failAck = true
    #expect(throws: Failure.interrupt) {
      try r.reopen().resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    }
    #expect(try r.disk.journal().progress?.phase == .cleaned)
    let installed = try Data(contentsOf: manifest)
    peer.failAck = false
    let result = try r.reopen().recoverSegmentCuts(decide: { _ in throw Failure.interrupt }, barriers: peer.hooks)
    #expect(result.first?.phase == .acked)
    #expect(try Data(contentsOf: manifest) == installed)
    let frames = try r.reopen().readSamples("sys-0001.enc", meta: r.meta)
    #expect(frames[38400..<57600].allSatisfy { $0.bitPattern == 0 })
    try Data([0]).write(to: manifest)
    #expect(throws: SegmentCutError.damaged) { try r.reopen().readSamples("mic-0001.enc", meta: r.meta) }
  }

  @Test func m03DamagedBothGenerationsCannotReleaseOldData() throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    try Data([0]).write(to: r.disk.folder(1).appendingPathComponent("manifest"))
    try Data([0]).write(to: r.disk.directory.appendingPathComponent("mic-0001.enc"))
    #expect(throws: (any Error).self) {
      try r.reopen().resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    }
    #expect(try r.disk.journal().progress?.phase == .blocked)
    #expect(throws: SegmentCutError.conflict) {
      try r.reopen().resolveSegmentCut(proof, decision: .aborted, for: r.meta, barriers: peer.hooks)
    }
    #expect(throws: SegmentCutError.blocked) { try r.reopen().readSamples("sys-0001.enc", meta: r.meta) }
    #expect(peer.acks.isEmpty)
  }
}

extension SegmentDeleteMacTests {
  @Test func m03PlaybackUsesOnlyInstalledFragmentReferences() throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    let old = try #require(r.meta.saved_transcript_id)
    let end = r.start.addingTimeInterval(6)
    let epoch = Int64(r.start.timeIntervalSince1970 * 1e6)
    peer.replacements = [.init(recordID: ULID.make(), sourceRef: "left", startUs: epoch, endUs: epoch + 2400000),
                         .init(recordID: ULID.make(), sourceRef: "right", startUs: epoch + 3600000, endUs: epoch + 6000000)]
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    _ = try r.store.resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    let store = try r.reopen()
    #expect(throws: SegmentCutError.blocked) {
      try store.playbackRecording(reference: r.meta.id, recordID: old, start: r.meta.t_start, end: end)
    }
    let left = peer.replacements[0]
    let (meta, generation) = try store.playbackRecording(reference: left.sourceRef, recordID: left.recordID,
                                                         start: r.meta.t_start, end: r.start.addingTimeInterval(2.4))
    #expect(generation == 1 && meta.id == r.meta.id)
    #expect(throws: SegmentCutError.needsReview) {
      try store.playbackRecording(reference: left.sourceRef, recordID: left.recordID, start: r.meta.t_start, end: end)
    }
  }
}

extension SegmentDeleteMacTests {
  /// 2026-12-18: after one segment was cut, deleting the rest asks for its kept pieces by `cut-` reference.
  /// The Mac took those for bad metadata, so every later cleanup round failed and no other recording was deleted either.
  @Test func m04KeptPiecesGoWithTheirRecordingAndNeverBlockOtherDeletions() throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    let epoch = Int64(r.start.timeIntervalSince1970 * 1e6)
    let left = "cut-" + ULID.make(), right = "cut-" + ULID.make(), gone = "cut-" + ULID.make()
    peer.replacements = [.init(recordID: ULID.make(), sourceRef: left, startUs: epoch, endUs: epoch + 2400000),
                         .init(recordID: ULID.make(), sourceRef: right, startUs: epoch + 3600000, endUs: epoch + 6000000)]
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    _ = try r.store.resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)

    let begin = r.start.addingTimeInterval(600), end = begin.addingTimeInterval(1)
    var other = AudioMetadata(start: begin)
    other.meeting_periods = []
    try r.store.capture([Float](repeating: 0.1, count: 16000), file: "mic-0001.enc", meta: other, start: begin, end: end)
    other.segments.append(.init(file: "mic-0001.enc", track: .mic, start: begin, end: end, dbfs: -20))
    other.t_end = LocalTime.iso(end)
    try other.transition(to: .closed, at: end)
    try r.store.writeMetadata(other)
    let cut = try r.store.directory(for: r.meta), plain = try r.store.directory(for: other)

    let first = try r.store.cleanup(now: r.start, retentionDays: 365, deleting: [left, "../not-a-recording", other.id])
    #expect(Set(first) == [other.id, left])
    #expect(!FileManager.default.fileExists(atPath: plain.path))
    #expect(FileManager.default.fileExists(atPath: cut.path), "the right piece still plays back")

    let second = try r.store.cleanup(now: r.start, retentionDays: 365, deleting: [left, right, gone])
    #expect(Set(second).isSuperset(of: [left, right, gone]))
    #expect(!FileManager.default.fileExists(atPath: cut.path))
  }
}

extension SegmentDeleteMacTests.Recording {
  /// Cuts line 1 out, as the hub does, and returns the two kept pieces it installs.
  func cutIntoPieces(_ lines: [Range<Int>], cut: Range<Int64>, peer: SegmentDeleteMacTests.Peer) throws
    -> (left: SegmentPlaybackReference, right: SegmentPlaybackReference) {
    try index(lines)
    let epoch = Int64(start.timeIntervalSince1970 * 1e6)
    let end = Int64((try #require(AudioPolicy.date(meta.t_end)).timeIntervalSince(start) * 1e6).rounded())
    peer.replacements = [.init(recordID: ULID.make(), sourceRef: "cut-" + ULID.make(), startUs: epoch, endUs: epoch + cut.lowerBound),
                         .init(recordID: ULID.make(), sourceRef: "cut-" + ULID.make(), startUs: epoch + cut.upperBound, endUs: epoch + end)]
    let proof = try store.prepareSegmentCut(plan(cut, indices: [1]), for: meta, barriers: peer.hooks)
    _ = try store.resolveSegmentCut(proof, decision: peer.commit(proof), for: meta, barriers: peer.hooks)
    return (peer.replacements[0], peer.replacements[1])
  }

  func samples() throws -> [[Float]] {
    let store = try reopen()
    return try meta.segments.map { try store.readSamples($0.file, meta: meta) }
  }

  func plainRecording(after seconds: Double) throws -> AudioMetadata {
    let begin = start.addingTimeInterval(seconds), end = begin.addingTimeInterval(1)
    var other = AudioMetadata(start: begin)
    other.meeting_periods = []
    try store.capture([Float](repeating: 0.1, count: 16000), file: "mic-0001.enc", meta: other, start: begin, end: end)
    other.segments.append(.init(file: "mic-0001.enc", track: .mic, start: begin, end: end, dbfs: -20))
    other.t_end = LocalTime.iso(end)
    try other.transition(to: .closed, at: end)
    try store.writeMetadata(other)
    return other
  }

  func exists(_ name: String) throws -> Bool { try disk.exists(disk.directory.appendingPathComponent(name)) }
}

extension SegmentDeleteMacTests {
  /// 2026-12-18: deleting one kept piece of a cut recording left its audio on the Mac until the other pieces
  /// were deleted too, or forever with automatic clearing off. Windows cuts it out at once.
  @Test func m05OneKeptPieceLeavesAtOnceAndTheOtherStillPlays() throws {
    let r = try Recording(), peer = Peer()
    let (left, right) = try r.cutIntoPieces([0..<32000, 32000..<48000, 48000..<96000], cut: 2000000..<3000000, peer: peer)
    let before = try r.samples()
    #expect(before.allSatisfy { $0[0..<32000].contains { abs($0) > 0.1 } })

    #expect(try r.store.cleanup(now: r.start, retentionDays: 365, deleting: [left.sourceRef]) == [left.sourceRef])
    for (after, old) in try zip(r.samples(), before) {
      #expect(after.count == old.count)
      #expect(after.indices.allSatisfy { after[$0].bitPattern == ($0 < 48000 ? 0 : old[$0].bitPattern) })
    }
    #expect(try !r.exists(".cut-1"))
    let store = try r.reopen()
    let (meta, generation) = try store.playbackRecording(reference: right.sourceRef, recordID: right.recordID,
                                                         start: LocalTime.iso(r.start.addingTimeInterval(3)),
                                                         end: r.start.addingTimeInterval(6))
    #expect(try meta.id == r.meta.id && generation == 2 && store.audioGeneration(r.meta) == 2)
    #expect(throws: SegmentCutError.needsReview) {
      try store.playbackRecording(reference: left.sourceRef, recordID: left.recordID, start: r.meta.t_start,
                                  end: r.start.addingTimeInterval(2))
    }

    #expect(try store.cleanup(now: r.start, retentionDays: 365, deleting: [left.sourceRef]) == [left.sourceRef])
    #expect(FileManager.default.fileExists(atPath: r.disk.directory.path))
    #expect(try store.cleanup(now: r.start, retentionDays: 365, deleting: [right.sourceRef]).contains(right.sourceRef))
    #expect(!FileManager.default.fileExists(atPath: r.disk.directory.path))
  }

  @Test func m05InterruptedPieceRemovalFinishesAndIsNeverAcknowledgedEarly() throws {
    var seen: [String] = []
    for attempt in 0..<256 {
      let r = try Recording(count: 16000), peer = Peer()
      let (left, right) = try r.cutIntoPieces([0..<4000, 4000..<12000, 12000..<16000], cut: 250000..<750000, peer: peer)
      let before = try r.samples()
      var event = 0
      let acked = try r.store.cleanup(now: r.start, retentionDays: 365, deleting: [right.sourceRef], checkpoint: { name in
        defer { event += 1 }
        if event == attempt { seen.append(name) }
        // A crash: nothing after it reaches the disk.
        if event >= attempt { throw Failure.interrupt }
      })
      func finished() throws {
        for (after, old) in try zip(r.samples(), before) {
          #expect(after.indices.allSatisfy { after[$0].bitPattern == ($0 < 4000 ? old[$0].bitPattern : 0) })
        }
        let journal = try r.disk.journal()
        #expect(journal.removing == nil && journal.removed == [right.sourceRef] && journal.playback == [left])
        #expect(try !r.exists(".cut-1") && !r.exists(".cut-write"))
        _ = try r.reopen().playbackRecording(reference: left.sourceRef, recordID: left.recordID, start: r.meta.t_start,
                                             end: r.start.addingTimeInterval(0.25))
      }
      if event <= attempt {
        #expect(acked == [right.sourceRef] && seen.count == event)
        try finished()
        break
      }
      let journal = try r.disk.journal()
      if acked.contains(right.sourceRef) {
        try finished()
      } else if journal.removing != nil {
        #expect(throws: SegmentCutError.blocked) { try r.reopen().readSamples("mic-0001.enc", meta: r.meta) }
      } else {
        #expect(journal.removed == nil && journal.playback == [left, right])
        #expect(try r.samples() == before)
      }
      let restart = try r.reopen()
      if attempt.isMultiple(of: 2) {
        try restart.recoverSegmentCuts(decide: { _ in .unknown }, barriers: peer.hooks)
        #expect(try r.disk.journal().removing == nil)
      }
      #expect(try restart.cleanup(now: r.start, retentionDays: 365, deleting: [right.sourceRef]) == [right.sourceRef])
      try finished()
    }
    let required = ["beforeFileSync", "afterFileSync", "beforeDirectorySync", "afterDirectorySync",
                    "beforeRename", "afterRename", "pieceSwitched", "firstFile"]
    #expect(Set(required).isSubset(of: seen))
    #expect(seen.count < 256)
    print("SegmentDeleteMacTests interrupted piece removal checkpoints: \(seen.count)")
  }

  @Test func m05BusyOrUnreadableRecordingKeepsItsPieceAndOtherDeletionsGo() throws {
    let r = try Recording(), peer = Peer()
    let (left, right) = try r.cutIntoPieces([0..<32000, 32000..<48000, 48000..<96000], cut: 2000000..<3000000, peer: peer)
    let before = try r.samples()

    let busy = try r.plainRecording(after: 600)
    do {
      let lease = try r.store.lockWorker()
      defer { lease.releaseWorkerLock() }
      #expect(try r.store.cleanup(now: r.start, retentionDays: 365, deleting: [left.sourceRef, busy.id]) == [busy.id])
    }
    #expect(try !FileManager.default.fileExists(atPath: r.store.directory(for: busy).path))
    #expect(try r.samples() == before)

    let damaged = try r.plainRecording(after: 1200)
    let manifest = try r.disk.manifest(#require(r.disk.journal().active))
    let id = try #require(manifest.blocks["mic-0001.enc"]?.parts.first?.fileID)
    let part = try r.disk.folder(1).appendingPathComponent(id.uuidString)
    let original = try Data(contentsOf: part)
    try Data([0]).write(to: part)
    #expect(try r.store.cleanup(now: r.start, retentionDays: 365, deleting: [left.sourceRef, damaged.id]) == [damaged.id])
    #expect(try !FileManager.default.fileExists(atPath: r.store.directory(for: damaged).path))
    let journal = try r.disk.journal()
    #expect(journal.removing == nil && journal.playback == [left, right] && journal.active?.generation == 1)
    #expect(try !r.exists(".cut-2"))

    try original.write(to: part)
    #expect(try r.samples() == before)
    #expect(try r.store.cleanup(now: r.start, retentionDays: 365, deleting: [left.sourceRef]) == [left.sourceRef])
    #expect(try r.samples().allSatisfy { $0[0..<48000].allSatisfy { $0.bitPattern == 0 } })
  }

  @Test func m05PieceOfClearedAudioIsOnlyForgotten() throws {
    let r = try Recording(), peer = Peer()
    let (left, right) = try r.cutIntoPieces([0..<32000, 32000..<48000, 48000..<96000], cut: 2000000..<3000000, peer: peer)
    let preview = try r.store.previewSavedAudio(pendingSamples: [])
    #expect(try preview.bytes > 0 && r.store.removeSavedAudio(preview, pendingSamples: []) == preview.bytes)
    #expect(try r.store.cleanup(now: r.start, retentionDays: 365, deleting: [left.sourceRef]) == [left.sourceRef])
    let journal = try r.disk.journal()
    #expect(journal.playback == [right] && journal.removed == [left.sourceRef] && journal.active?.generation == 1)
    #expect(FileManager.default.fileExists(atPath: r.disk.directory.path))
  }
}

extension SegmentDeleteMacTests {
  /// 2026-12-18 (found deleting a kept piece in the test VM): a block that one cut silenced throughout has no files, so the
  /// next cut's purge removed its generation's emptied folder, and every later read of that block failed. The second cut
  /// then never finished and the whole recording stayed fenced.
  @Test func m06ABlockSilencedThroughoutStaysReadableAfterTheNextCut() throws {
    let r = try Recording(count: 32000, blocks: 2), peer = Peer()
    try r.index([0..<16000, 16000..<32000])
    let first = try r.plan(0..<2000000, indices: [0, 1])
    let proof = try r.store.prepareSegmentCut(first, for: r.meta, barriers: peer.hooks)
    _ = try r.store.resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    let second = try r.plan(2000000..<3000000, indices: [2])
    let next = try r.store.prepareSegmentCut(second, for: r.meta, barriers: peer.hooks)
    let done = try r.store.resolveSegmentCut(next, decision: peer.commit(next), for: r.meta, barriers: peer.hooks)
    #expect(done.phase == .acked)
    #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(".cut-1")))
    let reader = try r.reopen()
    for segment in r.meta.segments {
      let frames = try reader.readSamples(segment.file, meta: r.meta)
      #expect(frames.count == 32000)
      let silent = segment.file.hasSuffix("0001.enc") ? 0..<32000 : 0..<16000
      #expect(frames.indices.allSatisfy { !silent.contains($0) || frames[$0].bitPattern == 0 })
      #expect(silent.upperBound == 32000 || frames[16000...].contains { $0 != 0 })
      #expect(reader.containsSegment(segment, in: r.meta))
    }
  }
}

extension SegmentDeleteMacTests {
  @Test(arguments: [false, true])
  func m06ExplicitPurgeWaitsForCutAndSurvivesRestart(commit: Bool) throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    let other = try r.plainRecording(after: 30), keep = try r.plainRecording(after: 60)
    let deadline = r.start.addingTimeInterval(15)
    func sync(_ store: AudioStore) throws -> (deleted: [String], purgeComplete: Bool) {
      try store.cleanupForSync(now: Date.distantFuture, retentionDays: 0, purgeBefore: deadline, deleting: [other.id])
    }
    let first = try sync(r.reopen())
    #expect(first.deleted == [other.id])
    #expect(!first.purgeComplete)
    #expect(try r.exists("mic-0001.enc"))
    let store = try r.reopen()
    let decision: SegmentDecision = try commit ? peer.commit(proof) : .aborted
    _ = try store.resolveSegmentCut(proof, decision: decision, for: r.meta, barriers: peer.hooks)
    #expect(try store.readSamples("mic-0001.enc", meta: r.meta).contains { $0 != 0 })
    let replay = try sync(r.reopen())
    #expect(replay.purgeComplete)
    #expect(Set(replay.deleted) == [r.meta.id, other.id])
    #expect(!FileManager.default.fileExists(atPath: r.disk.directory.path))
    #expect(try sync(r.reopen()).purgeComplete)
    #expect(try r.reopen().readSamples("mic-0001.enc", meta: keep).contains { $0 != 0 })
  }

  enum BrokenJournal: CaseIterable { case missing, corrupt, link }

  @Test(arguments: BrokenJournal.allCases)
  func m06BrokenJournalKeepsOnlyItsOwnAudioFenced(_ damage: BrokenJournal) throws {
    let r = try Recording(), peer = Peer()
    let pieces = try r.cutIntoPieces([0..<38400, 38400..<57600, 57600..<96000], cut: 2400000..<3600000, peer: peer)
    let bad = try r.plainRecording(after: 60)
    let disk = try CutDisk(directory: r.store.directory(for: bad), key: r.key)
    try Data().write(to: disk.fenceURL)
    switch damage {
    case .missing: break
    case .corrupt: try Data("damaged".utf8).write(to: disk.stateURL)
    case .link: try FileManager.default.createSymbolicLink(at: disk.stateURL, withDestinationURL: r.disk.stateURL)
    }
    let store = try r.reopen()
    #expect(throws: (any Error).self) { try store.readSamples("mic-0001.enc", meta: bad) }
    let ack = try store.cleanupForSync(now: r.start, retentionDays: 0, purgeBefore: r.start.addingTimeInterval(-1),
                                       deleting: [bad.id, "cut-" + ULID.make()])
    #expect(ack.deleted.isEmpty && ack.purgeComplete)
    let (meta, generation) = try store.playbackRecording(reference: pieces.left.sourceRef, recordID: pieces.left.recordID,
                                                        start: r.meta.t_start, end: r.start.addingTimeInterval(2.4))
    #expect(meta.id == r.meta.id && generation == 1)
    let samples = try store.readSamples("mic-0001.enc", meta: meta)
    #expect(samples[0..<38400].contains { $0 != 0 })
    #expect(samples[38400..<57600].allSatisfy { $0 == 0 })
    let retry = try store.cleanupForSync(now: r.start, retentionDays: 0, purgeBefore: r.start.addingTimeInterval(120))
    #expect(!retry.purgeComplete)
    #expect(!retry.deleted.contains(bad.id))
    #expect(try disk.exists(disk.fenceURL))
  }

  @Test func m06RecoveryReportsCorruptionAfterResolvingHealthyRecordings() throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    let proof = try r.store.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    let bad = try r.plainRecording(after: 60)
    let disk = try CutDisk(directory: r.store.directory(for: bad), key: r.key)
    try Data().write(to: disk.fenceURL)
    let store = try r.reopen()
    #expect(throws: (any Error).self) {
      try store.recoverSegmentCuts(decide: { _ in .aborted }, barriers: peer.hooks)
    }
    #expect(try r.disk.journal().receipts[proof.opID]?.phase == .aborted)
    #expect(try r.reopen().readSamples("mic-0001.enc", meta: r.meta).contains { $0 != 0 })
    #expect(try disk.exists(disk.fenceURL))
  }

  @Test func staleRelistenWorkIsRetiredEvenWhenDirectorySyncFailsAfterRename() throws {
    let r = try Recording(), peer = Peer()
    let line = AudioRelistenIndex.Line(index: 0, file: "mic-0001.enc", clock: "12:00:00",
                                       startMs: Int64(r.start.timeIntervalSince1970 * 1000),
                                       firstFrame: 0, endFrame: 38400, language: "zh", speaker: nil)
    r.meta.relisten = .init(rootID: try #require(r.meta.saved_transcript_id), lines: [line], initiallyCollapsed: [])
    try r.store.updateMetadata(r.meta)
    r.store.beginTrackingRelistenRemovals()
    let proof = try r.store.prepareSegmentCut(r.prepared(), for: r.meta, barriers: peer.hooks)
    var disk = r.disk
    disk.checkpoint = { name in
      if name == "afterRename", try r.store.cutMetadata(r.disk).relisten == nil { throw Failure.interrupt }
    }
    #expect(throws: Failure.interrupt) {
      try r.store.resolve(proof, decision: peer.commit(proof), barriers: peer.hooks, on: disk)
    }
    #expect(try r.store.cutMetadata(r.disk).relisten == nil)
    #expect(r.store.takeRelistenRemovals() == [r.meta.id])
    #expect(r.store.takeRelistenRemovals().isEmpty)
    #expect(try r.reopen().recoverSegmentCuts(decide: { _ in .unknown }, barriers: peer.hooks).first?.phase == .acked)
  }

  @Test func aCleanedRecordingKeepsItsReceiptUntilAcknowledged() throws {
    let r = try Recording(), peer = Peer()
    let proof = try r.store.prepareSegmentCut(r.prepared(), for: r.meta, barriers: peer.hooks)
    peer.failAck = true
    #expect(throws: Failure.interrupt) {
      try r.store.resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    }
    let waiting = try r.reopen()
    #expect(try r.disk.journal().progress?.phase == .cleaned)
    let before = r.start.addingTimeInterval(6)
    #expect(try waiting.cleanupForSync(now: .distantFuture, retentionDays: 0, purgeBefore: before).purgeComplete)
    let deadline = before.addingTimeInterval(1)
    let first = try waiting.cleanupForSync(now: .distantFuture, retentionDays: 1, purgeBefore: deadline, deleting: [r.meta.id])
    #expect(first.deleted.isEmpty && !first.purgeComplete)
    #expect(try r.disk.journal().progress?.phase == .cleaned)
    peer.failAck = false
    _ = try r.reopen().recoverSegmentCuts(decide: { _ in .unknown }, barriers: peer.hooks)
    let second = try r.reopen().cleanupForSync(now: .distantFuture, retentionDays: 0, purgeBefore: deadline)
    #expect(second.deleted == [r.meta.id] && second.purgeComplete)
    #expect(!FileManager.default.fileExists(atPath: r.disk.directory.path))
  }
}

extension SegmentDeleteMacTests {
  enum AtPurge: CaseIterable { case openAcrossDeadline, openInQuietGap, openWhileReading, closedAfterDeadline }

  @Test(arguments: AtPurge.allCases)
  func replayedPurgePreservesActiveAndOverlappingAudio(_ state: AtPurge) throws {
    let r = try Recording(), peer = Peer()
    let cut = try r.store.prepareSegmentCut(r.prepared(), for: r.meta, barriers: peer.hooks)
    let cutoff = r.start.addingTimeInterval(10.1)
    let end = r.start.addingTimeInterval(state == .openInQuietGap || state == .openWhileReading ? 9.5 : 10.25)
    let start = end.addingTimeInterval(-1)
    let name = "mic-0001.enc"
    var active = AudioMetadata(start: start)
    try r.store.capture([Float](repeating: 0.1, count: 16000), file: name, meta: active, start: start, end: end)
    active.segments = [.init(file: name, track: .mic, start: start, end: end, dbfs: -20)]
    func finish() throws {
      active.t_end = LocalTime.iso(end)
      try active.closeCapture(at: cutoff.addingTimeInterval(1))
      try r.store.writeMetadata(active)
    }
    if state == .closedAfterDeadline { try finish() } else { try r.store.writeMetadata(active) }
    func run(_ deadline: Date) throws -> (deleted: [String], purgeComplete: Bool) {
      try r.reopen().cleanupForSync(now: cutoff.addingTimeInterval(5), retentionDays: 0, purgeBefore: deadline)
    }
    let reading = try r.store.disk(for: active)
    let first = try state == .openWhileReading ? reading.locked { try run(cutoff) } : run(cutoff)
    #expect(!first.purgeComplete && first.deleted.isEmpty)
    if state != .closedAfterDeadline { try finish() }
    _ = try r.reopen().resolveSegmentCut(cut, decision: .aborted, for: r.meta, barriers: peer.hooks)
    let retry = try run(cutoff)
    #expect(retry.purgeComplete && retry.deleted == [r.meta.id])
    #expect(try run(cutoff).deleted.isEmpty)
    #expect(try r.reopen().readSamples(name, meta: active).contains { $0 != 0 })
    #expect(try run(cutoff.addingTimeInterval(5)).deleted == [active.id])
  }

  @Test func preparedProofRequiresDurableDirectoryOnRetry() throws {
    let r = try Recording(), peer = Peer(), plan = try r.prepared()
    var disk = r.disk
    var interrupted = 0
    disk.checkpoint = { event in
      if event == "beforeDirectorySync", try r.disk.journal().progress?.phase == .prepared {
        interrupted += 1
        throw Failure.interrupt
      }
    }
    for _ in 0..<2 {
      let store = try r.reopen()
      #expect(throws: Failure.interrupt) {
        try store.prepare(plan, for: r.meta, barriers: peer.hooks, on: disk)
      }
      #expect(try r.disk.journal().progress?.phase == .prepared)
    }
    #expect(interrupted == 2)
    let proof = try r.reopen().prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    #expect(proof.phase == .prepared)
    _ = try r.reopen().resolveSegmentCut(proof, decision: .aborted, for: r.meta, barriers: peer.hooks)
    #expect(try r.reopen().readSamples("mic-0001.enc", meta: r.meta).contains { $0 != 0 })
  }
}
