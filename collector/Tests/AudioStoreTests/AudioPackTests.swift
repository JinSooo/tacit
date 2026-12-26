import CollectorCore
import CryptoKit
import Foundation
import Testing
@testable import AudioStore

@Suite struct AudioPackTests {
  typealias Recording = SegmentDeleteMacTests.Recording
  enum Stop: Error { case now }

  @Test func sharedBackupFixture() throws {
    struct Sample: Decodable { var id, name: String; var audio, pack: Data; var testKeyByte: UInt8 }
    var path = URL(fileURLWithPath: #filePath)
    for _ in 0..<4 { path.deleteLastPathComponent() }
    let fixture = try JSONDecoder().decode(Sample.self, from: Data(contentsOf: path.appendingPathComponent("schema/fixtures/audio-pack.json")))
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let key = SymmetricKey(data: Data(repeating: fixture.testKeyByte, count: 32))
    let store = try AudioStore(dataDirectory: root, key: key)
    let disk = CutDisk(directory: root.appendingPathComponent(fixture.id), key: key)
    try FileManager.default.createDirectory(at: disk.directory, withIntermediateDirectories: true)
    try fixture.pack.write(to: disk.packURL)
    let pack = try #require(try AudioPack(disk))
    #expect(try store.decryptSegment(pack.read(fixture.name)) == fixture.audio)
    #expect(try !pack.read(fixture.name + ".timing").isEmpty)
    let other = CutDisk(directory: root.appendingPathComponent(ULID.make()), key: key)
    #expect(throws: (any Error).self) { try AudioPack(other, at: disk.packURL) }
  }

  func originals(_ r: Recording) throws -> [String: Data] {
    var files = [String: Data]()
    for segment in r.meta.segments {
      for name in [segment.file, segment.file + ".timing"] {
        files[name] = try r.disk.bytes(r.disk.directory.appendingPathComponent(name))
      }
    }
    return files
  }

  @Test func speakerCacheKeepsExactBytesAndCanBeDowngraded() throws {
    let r = try Recording(count: 16000)
    let url = r.disk.directory.appendingPathComponent("speakers.json")
    let json = try JSONSerialization.data(withJSONObject: ["hub": [], "legacy": Array(repeating: 0.123456789012345, count: 2000)])
    let raw = try r.store.encryptedDocument(json, name: "speakers.json")
    try raw.write(to: url)
    #expect(try r.store.rearrangeAudio(unpack: false).speakers == 1)
    let small = try r.disk.bytes(url)
    #expect(small.count < raw.count / 3)
    #expect(try r.reopen().readPrivateData(at: url) == json)
    #expect(try r.store.rearrangeAudio(unpack: false).speakers == 0)
    #expect(try r.store.rearrangeAudio(unpack: true).speakers == 1)
    #expect(try r.store.openDocument(r.disk.bytes(url), name: "speakers.json") == json)
    try r.store.writePrivateData(json, to: url)
    #expect(try r.reopen().readPrivateData(at: url) == json)
    #expect(try r.disk.bytes(url).count == small.count)
    #expect(throws: AudioError.self) { try SpeakerStorage.decode(SpeakerStorage.magic + Data(repeating: 255, count: 8)) }
  }

  @Test func manualMaintenanceRoundTripAndCleanup() throws {
    let r = try Recording(blocks: 4)
    let original = try originals(r)
    let before = try r.store.previewSavedAudio(pendingSamples: [])
    let occupied = try original.keys.reduce(Int64(0)) { total, name in
      total + (try #require(try ReclaimableFile.read(r.disk.directory.appendingPathComponent(name)))).bytes
    }
    let sample = try #require(r.meta.segments.first)
    let raw = try r.store.readSamples(sample.file, meta: r.meta)
    let result = try r.store.rearrangeAudio(unpack: false)
    #expect(result.changed == 1 && result.failed == 0)
    let reopened = try r.reopen()
    let next = try reopened.rearrangeAudio(unpack: false)
    #expect(next.changed == 0 && next.failed == 0)
    #expect(try reopened.removeSavedAudio(before, pendingSamples: []) == 0)
    #expect(reopened.containsSegment(sample, in: r.meta))
    #expect(try reopened.readSamples(sample.file, meta: r.meta) == raw)
    #expect(throws: SegmentCutError.blocked) { try reopened.writeSegment(Data(), file: sample.file, meta: r.meta) }
    let preview = try reopened.previewSavedAudio(pendingSamples: [])
    #expect(preview.bytes > 0 && preview.bytes < occupied)
    print("AudioPack allocated bytes before=\(occupied) after=\(preview.bytes)")
    #expect(try reopened.rearrangeAudio(unpack: true).changed == 1)
    #expect(try originals(r) == original)
    #expect(try !r.disk.exists(r.disk.packURL))
    reopened.packAfterWork(new: [r.meta], history: [], eligible: { _ in true })
    let current = try reopened.previewSavedAudio(pendingSamples: [])
    #expect(try reopened.removeSavedAudio(current, pendingSamples: []) == current.bytes)
    #expect(try !r.disk.exists(r.disk.packURL))
    #expect(!r.store.containsSegment(sample, in: r.meta))
    #expect(try r.reopen().readMetadata(at: r.disk.directory).saved_transcript_id == r.meta.saved_transcript_id)
    #expect(try r.store.rearrangeAudio(unpack: false).changed == 0)
  }

  @Test func cleanupRechecksWorkFileCreatedAfterPreview() throws {
    let r = try Recording(count: 16000)
    let before = try r.store.previewSavedAudio(pendingSamples: [])
    let original = try originals(r)
    var disk = r.disk
    var interrupted: Data?
    disk.checkpoint = {
      if $0 == "beforeRename" {
        interrupted = try Data(contentsOf: r.disk.packWork)
        throw Stop.now
      }
    }
    #expect(throws: Stop.now) { try r.store.packRecording(on: disk) }
    // Simulate process death, when defer cannot discard the temporary ciphertext.
    try #require(interrupted).write(to: disk.packWork)
    #expect(try disk.exists(disk.packWork))
    #expect(try !disk.exists(disk.packURL))
    let next = try r.reopen()
    #expect(try next.removeSavedAudio(before, pendingSamples: []) == 0)
    #expect(try originals(r) == original)
    let confirmed = try next.previewSavedAudio(pendingSamples: [])
    #expect(confirmed.bytes > before.bytes)
    #expect(try next.removeSavedAudio(confirmed, pendingSamples: []) == confirmed.bytes)
    #expect(try !disk.exists(disk.packWork))
    for segment in r.meta.segments {
      #expect(try !disk.exists(disk.directory.appendingPathComponent(segment.file)))
    }
  }

  @Test(arguments: ["pending", "broken", "fence"])
  func downgradeReportsHiddenCuts(_ reason: String) throws {
    let r = try Recording()
    if reason == "pending" {
      let peer = SegmentDeleteMacTests.Peer()
      _ = try r.store.prepareSegmentCut(r.prepared(), for: r.meta, barriers: peer.hooks)
    } else {
      try Data([1]).write(to: reason == "fence" ? r.disk.fenceURL : r.disk.stateURL)
    }
    let next = try r.reopen()
    #expect(try next.conversations(readOnly: true).isEmpty)
    let result = try next.rearrangeAudio(unpack: true)
    #expect(result.failed == 1 && result.changed == 0 && result.speakers == 0)
    #expect(try r.reopen().conversations().isEmpty)
  }

  @Test(arguments: [false, true])
  func downgradeIncludesRemoteGenerationsWithOrWithoutLocalAudio(local: Bool) throws {
    let r = try Recording(count: 16000)
    let fm = FileManager.default
    let original = try originals(r)
    #expect(try r.store.packRecording(on: r.disk))
    let id = try DeviceProtocol.hubID(forPublicKey: Data(repeating: 3, count: 32))
    let remote = r.root.appendingPathComponent("remote-\(id)")
    let generations = [1, 7].map { remote.appendingPathComponent("audio-generation-\($0)") }
    for generation in generations {
      try fm.createDirectory(at: generation, withIntermediateDirectories: true)
      try fm.copyItem(at: r.store.root, to: generation.appendingPathComponent("audio"))
    }
    if !local { try fm.removeItem(at: r.store.root) }
    let result = try AudioStore.unpackAudio(dataDirectory: r.root, key: r.key)
    #expect(result.changed == (local ? 3 : 2) && result.failed == 0)
    #expect(fm.fileExists(atPath: r.store.root.path) == local)
    for generation in generations {
      let store = try #require(try AudioStore.openExisting(dataDirectory: generation, key: r.key))
      let disk = try store.disk(for: r.meta)
      #expect(try !disk.exists(disk.packURL))
      for (name, bytes) in original { #expect(try disk.bytes(disk.directory.appendingPathComponent(name)) == bytes) }
    }
    #expect(try AudioStore.unpackAudio(dataDirectory: r.root, key: r.key).changed == 0)
  }

  @Test func downgradeIncludesRemoteOnlyThroughRealDirectories() throws {
    let r = try Recording(count: 16000)
    let id = try DeviceProtocol.hubID(forPublicKey: Data(repeating: 2, count: 32))
    let binding = r.root.appendingPathComponent("remote-\(id)")
    let fm = FileManager.default
    try fm.createDirectory(at: binding, withIntermediateDirectories: true)
    try fm.createSymbolicLink(at: binding.appendingPathComponent("audio-generation-1"), withDestinationURL: r.root)
    #expect(try r.store.packRecording(on: r.disk))
    #expect(throws: AudioError.self) { try AudioStore.unpackAudio(dataDirectory: r.root, key: r.key) }
    #expect(try r.disk.exists(r.disk.packURL))
  }

  @Test func previouslyRegisteredCutCanProceedWithoutAHiddenCopy() throws {
    let r = try Recording(), peer = SegmentDeleteMacTests.Peer()
    let plan = try r.prepared()
    let registration = try r.store.segmentRegistration(for: r.meta)
    #expect(try r.store.packRecording(on: r.disk))
    #expect(try r.reopen().segmentRegistration(for: r.meta) == registration)
    let proof = try r.reopen().prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    #expect(try !r.disk.exists(r.disk.packURL))
    #expect(try !r.disk.exists(r.disk.packWork))
    #expect(try !r.store.packRecording(on: r.disk))
    let done = try r.reopen().resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    #expect(done.phase == .acked)
    #expect(try !r.store.packRecording(on: r.disk))
    for segment in r.meta.segments {
      #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(segment.file)))
      let samples = try r.store.readSamples(segment.file, meta: r.meta)
      #expect(samples[38400..<57600].allSatisfy { $0 == 0 })
    }
  }

  @Test(arguments: ["beforeFileSync", "beforeRename", "afterRename", "packPublished", "packRemovedCopy", "packRestoredCopy"])
  func interruptedWritesResumeAndRestoreExactly(at step: String) throws {
    let r = try Recording(count: 16000)
    let original = try originals(r)
    var disk = r.disk
    disk.checkpoint = { if $0 == step { throw Stop.now } }
    if step == "packRestoredCopy" {
      #expect(try r.store.packRecording(on: disk))
      #expect(throws: Stop.now) { try disk.locked(exclusive: true) { try r.store.unpackRecording(r.meta, on: disk) } }
    } else {
      #expect(throws: Stop.now) { try r.store.packRecording(on: disk) }
    }
    let reopened = try r.reopen()
    for (name, bytes) in original { #expect(try reopened.originalBytes(name, on: disk) == bytes) }
    if step != "packRestoredCopy" { #expect(try reopened.packRecording(on: r.disk)) }
    #expect(try reopened.rearrangeAudio(unpack: true).changed == 1)
    #expect(try originals(r) == original)
    #expect(try !disk.exists(disk.packWork))
  }

  @Test func corruptionNeverFallsBackOrDeletesAnyLooseSource() throws {
    let r = try Recording(count: 16000)
    let original = try originals(r)
    var disk = r.disk
    disk.checkpoint = { if $0 == "packPublished" { throw Stop.now } }
    #expect(throws: Stop.now) { try r.store.packRecording(on: disk) }
    let data = try disk.bytes(disk.packURL)
    let file = r.meta.segments[0].file
    _ = try r.store.readSegment(file, meta: r.meta)
    for index in [0, data.count - 5, data.count - 1] {
      var bad = data
      bad[index] ^= 1
      try bad.write(to: disk.packURL, options: .atomic)
      #expect(throws: (any Error).self) { try r.store.readSegment(file, meta: r.meta) }
      #expect(throws: (any Error).self) { try r.store.packRecording(on: r.disk) }
      #expect(try originals(r) == original)
    }
    try data.write(to: disk.packURL)
    let loose = disk.directory.appendingPathComponent(file)
    try Data("conflict".utf8).write(to: loose)
    #expect(throws: SegmentCutError.conflict) { try r.store.packRecording(on: r.disk) }
    #expect(try originals(r).count == original.count)
    try FileManager.default.removeItem(at: disk.packURL)
    try FileManager.default.createSymbolicLink(at: disk.packURL, withDestinationURL: loose)
    #expect(throws: AudioError.self) { try r.store.readSegment(file, meta: r.meta) }
  }

  @Test func noSavingsRequiresNoTemporaryWrite() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
    let end = Date(), start = end.addingTimeInterval(-60)
    var meta = AudioMetadata(start: start)
    meta.t_end = LocalTime.iso(end)
    try meta.transition(to: .closed, at: end)
    try meta.transition(to: .skipped, at: end)
    var disk = try store.disk(for: meta)
    disk.checkpoint = { if $0 == "beforeFileSync" { throw Stop.now } }
    for n in 1...2 {
      let file = "mic-000\(n).enc"
      let content = Data(repeating: 1, count: 3000)
      try store.writeSegment(content, file: file, meta: meta)
      meta.segments.append(.init(file: file, track: .mic, start: start, end: end, dbfs: -10))
      try store.writeMetadata(meta)
      #expect(try !store.packRecording(on: disk))
      #expect(try store.readSegment(file, meta: meta) == content)
      #expect(try !disk.exists(disk.packWork))
    }
  }

  @Test func recoveryFingerprintSurvivesPackingAndActiveWorkIsExcluded() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
    let end = Date(), start = end.addingTimeInterval(-60)
    var meta = AudioMetadata(start: start)
    for n in 1...3 {
      let file = "mic-000\(n).enc"
      meta.segments.append(.init(file: file, track: .mic, start: start, end: end, dbfs: -20))
      try store.writeSegment(Data(repeating: UInt8(n), count: 50), file: file, meta: meta)
    }
    try store.writeMetadata(meta)
    let disk = try store.disk(for: meta)
    #expect(try !store.packRecording(on: disk))
    meta.t_end = LocalTime.iso(end)
    try meta.transition(to: .closed, at: end)
    try store.writeMetadata(meta)
    #expect(try !store.packRecording(on: disk))
    try meta.transition(to: .skipped, at: end)
    try store.writeMetadata(meta)
    func list() throws -> RecoverableRecording {
      try #require(try store.recoverableRecordings(from: start.addingTimeInterval(-2), to: end, retentionDays: 7,
                                               purgeBefore: nil, deleting: []).first)
    }
    let old = try list(), clip = try #require(old.clips.first)
    let request = old.request(for: [clip])
    let pending = disk.directory.appendingPathComponent("pending-transcript.enc")
    try Data().write(to: pending)
    #expect(try !store.packRecording(on: disk))
    try disk.remove(pending)
    #expect(try store.packRecording(on: disk))
    #expect(try list().clips.map(\.fingerprint) == old.clips.map(\.fingerprint))
    #expect(try store.resolveRecoveryPlayback(request).clip.fingerprint == clip.fingerprint)
    let resolved = try store.resolveRecovery(request)
    #expect(resolved.original.segments == meta.segments)
    #expect(resolved.context.segments == [clip.segment])
    #expect(try store.resolveRecovery(old.request(for: old.clips)).context.segments == meta.segments)
    #expect(try store.readRecoveryClip(clip, in: meta) == Data(repeating: 1, count: 50))
  }
}
