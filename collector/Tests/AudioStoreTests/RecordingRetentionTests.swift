import CollectorCore
import Foundation
import Testing
@testable import AudioStore

@Suite struct RecordingRetentionTests {
  typealias Recording = SegmentDeleteMacTests.Recording
  let device = "mac-test"

  private func state(_ r: Recording, now: Date? = nil, change: (String, Bool)? = nil) throws -> RecordingRetention? {
    try r.reopen().recordingRetention(r.meta, record: #require(r.meta.saved_transcript_id), device: device,
      days: 7, change: change, now: { now ?? r.start.addingTimeInterval(60) })
  }

  private func keep(_ r: Recording) throws -> RecordingRetention {
    let initial = try #require(try state(r))
    #expect(!initial.kept)
    let kept = try #require(try state(r, change: (initial.version, true)))
    #expect(kept.kept)
    return kept
  }

  @Test func sharedPolicyUsesPersistedDecisions() throws {
    struct Case: Decodable {
      let name: String
      let kept, expired, manualDelete, remove: Bool
    }
    var path = URL(fileURLWithPath: #filePath)
    for _ in 0..<4 { path.deleteLastPathComponent() }
    let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: path.appendingPathComponent("schema/fixtures/recording-retention.json")))
    for item in cases {
      let r = try Recording(count: 16000)
      if item.kept { _ = try keep(r) }
      let now = r.start.addingTimeInterval(item.expired ? 8 * 86400 : 60)
      let store = try r.reopen()
      let removed = try store.cleanup(now: now, retentionDays: 7, deleting: item.manualDelete ? [r.meta.id] : [])
      #expect(removed.contains(r.meta.id) == item.remove, "\(item.name)")
      #expect(try r.disk.exists(r.disk.directory) == !item.remove, "\(item.name)")
      if !item.remove {
        #expect(try state(r, now: now)?.kept == item.kept)
        #expect(try !store.readSamples("mic-0001.enc", meta: r.meta).isEmpty)
      }
    }
  }

  @Test func reclaimRechecksKeepAndOnlyTheChosenOriginalSurvives() throws {
    let r = try Recording(count: 16000)
    let original = try #require(r.meta.saved_transcript_id)
    let other = try r.plainRecording(after: 0)
    let estimate = try r.store.previewSavedAudio(pendingSamples: [])
    #expect(estimate.bytes > 0)
    let kept = try keep(r)
    let marker = try r.disk.bytes(r.disk.retentionURL)
    #expect(marker.starts(with: AudioStore.documentHeader))
    #expect(marker.range(of: Data(original.utf8)) == nil)
    #expect(try r.store.removeSavedAudio(estimate, pendingSamples: []) == 0)
    #expect(try r.store.previewSavedAudio(pendingSamples: []).bytes == 0)
    #expect(!r.store.keptForPlayback(r.meta, record: original, device: "other"))
    #expect(!r.store.keptForPlayback(r.meta, record: ULID.make(), device: device))
    let speaker = r.disk.directory.appendingPathComponent("speakers.json")
    try r.store.writePrivateData(Data(#"{"hub":[]}"#.utf8), to: speaker)
    let retry = r.disk.directory.appendingPathComponent("retry-\(UUID().uuidString).json")
    try r.store.writePrivateData(Data("{}".utf8), to: retry)
    r.meta.relisten = .init(rootID: original, lines: [], initiallyCollapsed: [])
    try r.store.updateMetadata(r.meta)
    r.store.beginTrackingRelistenRemovals()
    let later = r.start.addingTimeInterval(8 * 86400)
    #expect(try r.store.cleanup(now: later, retentionDays: 7) == [other.id])
    #expect(r.store.takeRelistenRemovals() == [r.meta.id, other.id])
    r.meta = try r.reopen().readMetadata(at: r.disk.directory, readOnly: true)
    #expect(r.meta.relisten == nil)
    #expect(try !r.disk.exists(speaker))
    #expect(try !r.disk.exists(retry))
    #expect(try state(r, now: later, change: (kept.version, false)) == nil)
    #expect(!r.store.keptForPlayback(r.meta, record: original, device: device))
    #expect(try r.store.cleanup(now: later, retentionDays: 7) == [r.meta.id])
  }

  @Test func stalePreviewExpiredGrantAndDamagedAudioCannotBeKept() throws {
    let r = try Recording(count: 16000)
    let preview = try #require(try state(r))
    let late = r.start.addingTimeInterval(8 * 86400)
    #expect(try state(r, now: late) == nil)
    #expect(throws: RecordingRecoveryError.expired) { try state(r, now: late, change: (preview.version, true)) }
    let fresh = try AudioCodec.encode(Array(repeating: Float(0.3), count: 16000))
    try r.store.writeSegment(fresh, file: "mic-0001.enc", meta: r.meta)
    #expect(throws: RecordingRecoveryError.expired) { try state(r, change: (preview.version, true)) }
    let before = try #require(try state(r))
    let lock = try r.store.lockWorker()
    #expect(throws: AudioError.self) { try state(r, change: (before.version, true)) }
    lock.releaseWorkerLock()
    #expect(try !r.disk.exists(r.disk.retentionURL))
    try r.store.writeSegment(Data([1, 2]), file: "sys-0001.enc", meta: r.meta)
    let changed = try #require(try state(r))
    #expect(throws: (any Error).self) { try state(r, change: (changed.version, true)) }
    #expect(try !r.disk.exists(r.disk.retentionURL))
  }

  @Test func sameNameReplacementLosesTheGrantButPackingDoesNot() throws {
    let r = try Recording(count: 16000, blocks: 4)
    let old = try keep(r)
    #expect(try r.store.rearrangeAudio(unpack: false).changed == 1)
    #expect(try state(r)?.kept == true)
    #expect(try r.store.rearrangeAudio(unpack: true).changed == 1)
    #expect(try state(r)?.kept == true)
    let new = try AudioCodec.encode(Array(repeating: Float(0.1), count: 16000))
    try r.store.writeSegment(new, file: "mic-0001.enc", meta: r.meta)
    #expect(try state(r)?.kept == false)
    #expect(throws: RecordingRecoveryError.expired) { try state(r, change: (old.version, false)) }
    #expect(try r.store.cleanup(now: r.start.addingTimeInterval(8 * 86400), retentionDays: 7) == [r.meta.id])
  }

  @Test func failedPublicationDoesNotGrantOrRevokeANewerDecision() throws {
    let r = try Recording(count: 16000)
    let before = try #require(try state(r))
    let temporary = r.disk.directory.appendingPathComponent(".cut-write")
    try FileManager.default.createSymbolicLink(at: temporary, withDestinationURL: r.disk.directory)
    #expect(throws: (any Error).self) { try state(r, change: (before.version, true)) }
    #expect(try !r.disk.exists(r.disk.retentionURL))
    try FileManager.default.removeItem(at: temporary)
    let first = try keep(r)
    #expect(try state(r, change: (first.version, false))?.kept == false)
    let newest = try keep(r)
    #expect(newest.version != first.version)
    #expect(throws: RecordingRecoveryError.expired) { try state(r, change: (first.version, false)) }
    #expect(try state(r)?.kept == true)
  }

  @Test func deadlineIsCheckedAgainJustBeforeWriting() throws {
    let r = try Recording(count: 16000)
    let before = try #require(try state(r))
    var checks = 0
    #expect(throws: RecordingRecoveryError.expired) {
      try r.store.recordingRetention(r.meta, record: #require(r.meta.saved_transcript_id), device: device, days: 7,
        change: (before.version, true), now: {
          checks += 1
          return r.start.addingTimeInterval(checks == 1 ? 60 : 8 * 86400)
        })
    }
    #expect(try !r.disk.exists(r.disk.retentionURL))
  }

  @Test func anAbortedCutDoesNotRevokeTheGrant() throws {
    let r = try Recording(), peer = SegmentDeleteMacTests.Peer()
    _ = try keep(r)
    let proof = try r.store.prepareSegmentCut(r.prepared(), for: r.meta, barriers: peer.hooks)
    #expect(throws: (any Error).self) { try state(r) }
    _ = try r.reopen().resolveSegmentCut(proof, decision: .aborted, for: r.meta, barriers: peer.hooks)
    #expect(try state(r)?.kept == true)
  }

  @Test func explicitPurgeDoesNotDependOnReadableProof() throws {
    let r = try Recording(count: 16000)
    _ = try keep(r)
    try Data([0]).write(to: r.disk.retentionURL)
    let speaker = r.disk.directory.appendingPathComponent("speakers.json")
    try r.store.writePrivateData(Data("{}".utf8), to: speaker)
    let later = r.start.addingTimeInterval(8 * 86400)
    #expect(throws: (any Error).self) { try state(r, now: later) }
    #expect(try r.store.cleanup(now: later, retentionDays: 7).isEmpty)
    #expect(try !r.disk.exists(speaker))
    #expect(try r.store.previewSavedAudio(pendingSamples: []).bytes == 0)
    #expect(try r.store.cleanup(now: later, retentionDays: 0, purgeBefore: later) == [r.meta.id])
    #expect(try !r.disk.exists(r.disk.directory))
  }

  @Test func brokenCacheDoesNotBlockUnrelatedExplicitRemoval() throws {
    let r = try Recording(count: 16000)
    let other = try r.plainRecording(after: 30)
    _ = try keep(r)
    let invalid = r.disk.directory.appendingPathComponent("speakers.json")
    try FileManager.default.createDirectory(at: invalid, withIntermediateDirectories: false)
    let retry = r.disk.directory.appendingPathComponent("retry-\(UUID().uuidString).json")
    try r.store.writePrivateData(Data("{}".utf8), to: retry)
    let later = r.start.addingTimeInterval(8 * 86400)
    #expect(throws: AudioError.self) {
      try r.store.cleanup(now: later, retentionDays: 7, deleting: [other.id], preservingPending: true)
    }
    #expect(try r.disk.exists(invalid))
    #expect(try !r.disk.exists(retry))
    #expect(try !r.disk.exists(r.store.directory(for: other)))
    #expect(try state(r, now: later)?.kept == true)
    #expect(try r.store.cleanup(now: later, retentionDays: 7, deleting: [r.meta.id]) == [r.meta.id])
  }

  @Test func committedCutErasesTheSelectedAudioAndCarriesOnlyTheRemainder() throws {
    let r = try Recording(), peer = SegmentDeleteMacTests.Peer()
    let kept = try keep(r)
    let parts = try r.cutIntoPieces([0..<32000, 32000..<48000, 48000..<96000], cut: 2000000..<3000000, peer: peer)
    #expect(try !r.disk.exists(r.disk.retentionURL))
    #expect(throws: (any Error).self) { try state(r, change: (kept.version, false)) }
    for samples in try r.samples() {
      #expect(samples[32000..<48000].allSatisfy { $0 == 0 })
      #expect(samples[48000...].contains { abs($0) > 0.1 })
    }
    let later = r.start.addingTimeInterval(8 * 86400)
    let store = try r.reopen()
    #expect(try store.cleanup(now: later, retentionDays: 7).isEmpty)
    let meta = try store.cutMetadata(r.disk)
    #expect(store.keptForPlayback(meta, record: parts.left.recordID, device: device))
    #expect(store.keptForPlayback(meta, record: parts.right.recordID, device: device))
    #expect(!store.keptForPlayback(meta, record: parts.right.recordID, device: "other"))
    #expect(!store.keptForPlayback(meta, record: try #require(meta.saved_transcript_id), device: device))
    func view(_ change: (String, Bool)? = nil) throws -> RecordingRetention? {
      try store.recordingRetention(meta, record: parts.right.recordID, device: device, days: 7, change: change, now: { later })
    }
    let held = try #require(try view())
    #expect(held.kept && held.remainingEnd == meta.t_end)
    #expect(throws: (any Error).self) { try view((kept.version, false)) }
    #expect(try view((held.version, false)) == nil)
    #expect(!store.keptForPlayback(meta, record: parts.left.recordID, device: device))
    #expect(try store.cleanup(now: later, retentionDays: 7) == [meta.id])
  }
}
