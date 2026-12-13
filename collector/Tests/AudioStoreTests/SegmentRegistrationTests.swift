#if SEGMENT_DELETE_PREVIEW
import CollectorCore
import Foundation
import Testing
@testable import AudioStore

/// docs/contracts.md 6.15 `audio.cut.register`, built from M's line proofs.
@Suite struct SegmentRegistrationTests {
  @Test func clearingRelistenPreservesRegisteredAudioAndPreparation() throws {
    let lab = try SegmentDeleteMacTests.Recording()
    try lab.index([0..<38400, 38400..<57600, 57600..<96000])
    var meta = lab.meta
    meta.relisten = AudioRelistenIndex(rootID: try #require(meta.saved_transcript_id), lines: [], initiallyCollapsed: [])
    try lab.store.updateMetadata(meta)
    let registration = try lab.store.segmentRegistration(for: meta)
    let before = try lab.store.segmentMapping(for: meta)
    try lab.store.clearRelistenIndices()
    let reopened = try lab.reopen()
    let current = try #require(try reopened.segmentCutRecording(origin: meta.id))
    #expect(current.relisten == nil)
    #expect(try reopened.segmentRegistration(for: current) == registration)
    try reopened.updateMetadata(current)
    #expect(try reopened.segmentMapping(for: current).fileVersion == before.fileVersion)
    let epoch = try #require(Int64(registration.start))
    let plan = SegmentCutPlan(hub: "lab", opID: ULID.make(), mapping: before, newGeneration: 1,
                              cutUs: (epoch + 2_400_000)..<(epoch + 3_600_000), lineIndices: [1])
    let prepared = try reopened.prepareSegmentCut(plan, for: current, barriers: SegmentDeleteMacTests.Peer().hooks)
    #expect(prepared.phase == .prepared)
  }

  @Test func registrationCarriesPositionsOnlyAndMapsBackToTheSameFrames() throws {
    let lab = try SegmentDeleteMacTests.Recording()
    try lab.index([0..<38400, 38400..<57600, 57600..<96000])
    let registration = try lab.store.segmentRegistration(for: lab.meta)
    let mapping = try lab.store.segmentMapping(for: lab.meta)
    #expect(registration.origin == lab.meta.id)
    #expect(registration.root == lab.meta.saved_transcript_id)
    #expect(registration.generation == 0)
    #expect(registration.manifest == SegmentDeleteSync.Entry.proof(mapping.fileVersion))
    #expect(registration.start == String(Int64(lab.start.timeIntervalSince1970) * 1_000_000))
    #expect(registration.span == [0, 6_000_000])
    #expect(registration.lines.map(\.line) == [0, 1, 2])
    #expect(registration.lines.map(\.span) == [[0, 2_400_000], [2_400_000, 3_600_000], [3_600_000, 6_000_000]])
    #expect(registration.tracks.map(\.anchors) == [[[0, 0], [6_000_000, 96000]], [[0, 0], [6_000_000, 96000]]])
    #expect(Set(registration.tracks.map(\.id)).count == 2)

    let json = try #require(JSONSerialization.jsonObject(with: registration.json()) as? [String: Any])
    #expect(Set(json.keys) == ["v", "capability", "origin", "root", "generation", "manifest", "start", "span", "lines", "tracks"])
    #expect(json["v"] as? Int == 1 && json["capability"] as? String == "audio_cut_v1")
    let text = String(decoding: try registration.json(), as: UTF8.self)
    #expect(!text.contains("合成") && !text.contains(lab.root.path) && !text.contains(".enc"))
  }

  @Test func fractionalLastBlockIsSilencedThroughItsFinalSampleAfterReopening() throws {
    let lab = try SegmentDeleteMacTests.Recording(count: 34000, blocks: 3)
    try lab.index([0..<34000])
    let registration = try lab.store.segmentRegistration(for: lab.meta)
    #expect(registration.span == [0, 6_375_000])
    let last = try #require(registration.lines.last)
    let plan = try lab.plan(last.span[0]..<last.span[1], indices: [last.line])
    let peer = SegmentDeleteMacTests.Peer()
    let proof = try lab.store.prepareSegmentCut(plan, for: lab.meta, barriers: peer.hooks)
    let done = try lab.store.resolveSegmentCut(proof, decision: peer.commit(proof), for: lab.meta, barriers: peer.hooks)
    #expect(done.phase == .acked)
    let reader = try lab.reopen()
    for segment in lab.meta.segments.suffix(2) {
      let samples = try reader.readSamples(segment.file, meta: lab.meta)
      #expect(samples.count == 34000)
      #expect(samples.allSatisfy { $0 == 0 })
    }
    let first = try reader.readSamples(lab.meta.segments[0].file, meta: lab.meta)
    #expect(first.contains { abs($0) > 0.1 })
  }

  @Test func simultaneousSpeechNeedsDifferentInputTracks() throws {
    let lab = try SegmentDeleteMacTests.Recording()
    let root = try #require(lab.meta.saved_transcript_id)
    var mic = TranscriptLine(segment: lab.meta.segments[0], local: "", text: "蓝色")
    mic.clipFrames = 0..<48000
    var sys = TranscriptLine(segment: lab.meta.segments[1], local: "", text: "纸船")
    sys.clipFrames = 32000..<64000
    try lab.store.saveSegmentLocators([mic, sys], for: lab.meta, rootID: root)
    let registration = try lab.store.segmentRegistration(for: lab.meta)
    #expect(registration.lines.map(\.span) == [[0, 3_000_000], [2_000_000, 4_000_000]])
    try lab.index([0..<48000, 32000..<64000])
    #expect(throws: SegmentCutError.needsReview) { try lab.store.segmentRegistration(for: lab.meta) }
  }

  /// 62.5 µs per frame: rounding inward keeps neighbours apart and maps back exactly.
  @Test func oddFrameBoundariesRoundTripWithoutTouchingNeighbours() throws {
    let lab = try SegmentDeleteMacTests.Recording()
    let ranges = [0..<1, 1..<38401, 38401..<57603, 57603..<96000]
    try lab.index(ranges)
    let registration = try lab.store.segmentRegistration(for: lab.meta)
    let start = try #require(Int64(registration.start))
    let anchors = try #require(lab.store.segmentMapping(for: lab.meta).blocks.first?.anchors)
    for (line, range) in zip(registration.lines, ranges) {
      let back = try SegmentRange.frames((start + line.span[0])..<(start + line.span[1]), anchors: anchors)
      #expect(back == range)
    }
    for (a, b) in zip(registration.lines, registration.lines.dropFirst()) {
      #expect(a.span[1] <= b.span[0])
      #expect(a.span[0] <= b.span[0])
    }
  }

  @Test func exactMicrosMatchesTheHubParser() {
    #expect(SegmentRange.exactMicros("2027-01-15T08:00:00Z") == 1_800_000_000_000_000)
    #expect(SegmentRange.exactMicros("2027-01-15T16:00:00.123456+08:00") == 1_800_000_000_123_456)
    #expect(SegmentRange.exactMicros("2027-01-15T08:00:00.1Z") == 1_800_000_000_100_000)
    #expect(SegmentRange.exactMicros("2027-01-15T08:00:00.1234560Z") == 1_800_000_000_123_456)
    #expect(SegmentRange.exactMicros("2027-01-15T08:00:00.1234567Z") == nil)
    #expect(SegmentRange.exactMicros("2027-01-15 08:00:00Z") == nil)
  }

  @Test func onlyAcceptedOriginalsArePendingAndAMarkEndsRetries() throws {
    let lab = try SegmentDeleteMacTests.Recording()
    #expect(!lab.store.segmentRegistrationPending(lab.meta))
    try lab.index([0..<38400, 38400..<57600, 57600..<96000])
    #expect(lab.store.segmentRegistrationPending(lab.meta))
    try lab.store.markSegmentRegistered(lab.meta)
    #expect(!lab.store.segmentRegistrationPending(lab.meta))
    // The marker is not part of a cut generation and survives a later purge.
    #expect(Int(".cut-registered".dropFirst(5)) == nil)
  }

  @Test func aLockedRecordingIsNotRegisteredAndItsCommitSurvivesReopening() throws {
    let lab = try SegmentDeleteMacTests.Recording(), peer = SegmentDeleteMacTests.Peer()
    let plan = try lab.prepared()
    let progress = try lab.store.prepareSegmentCut(plan, for: lab.meta, barriers: peer.hooks)
    #expect(throws: SegmentCutError.blocked) { try lab.store.segmentRegistration(for: lab.meta) }
    let pending = try lab.reopen().pendingSegmentCuts()
    #expect(pending.map(\.progress) == [progress] && pending.map(\.meta.id) == [lab.meta.id])
    let refs = [SegmentPlaybackReference(recordID: ULID.make(), sourceRef: "fragment-a", startUs: 1, endUs: 2)]
    try lab.store.saveSegmentCutCommit(.init(root: "root", references: refs), opID: plan.opID, origin: lab.meta.id)
    #expect(try lab.reopen().segmentCutCommit(plan.opID, origin: lab.meta.id) == .init(root: "root", references: refs))
    let raw = try Data(contentsOf: lab.disk.directory.appendingPathComponent(".cut-commit-" + plan.opID))
    #expect(!String(decoding: raw, as: UTF8.self).contains("fragment-a"))
    try lab.store.removeSegmentCutCommit(plan.opID, origin: lab.meta.id)
    #expect(try lab.store.segmentCutCommit(plan.opID, origin: lab.meta.id) == nil)
  }

  /// The hub echoes the registered base64url manifest in its preparation task.
  @Test func preparationAcceptsTheRegisteredManifest() throws {
    let lab = try SegmentDeleteMacTests.Recording()
    try lab.index([0..<38400, 38400..<57600, 57600..<96000])
    let mapping = try lab.store.segmentMapping(for: lab.meta)
    let registration = try lab.store.segmentRegistration(for: lab.meta)
    let decision = """
    {"op":"\(ULID.make())","state":"preview","prepare":[{"root":"\(registration.root)","revision":"\(registration.root)",
    "owner":"mac-abcdefgh","origin":"\(registration.origin)","manifest":"\(registration.manifest)","ticket":"t","epoch":"\(registration.start)",
    "cut":[2400000,3600000],"removed":[{"line":1}],"generation":0}]}
    """
    let preparation = try JSONDecoder().decode(SegmentDeleteSync.Preparation.self, from: Data(decision.utf8))
    let plan = try preparation.plan(hub: "lab", device: "mac-abcdefgh", mapping: mapping)
    #expect(plan.lineIndices == [1] && plan.cutUs.count == 1_200_000)
  }
}
#endif
