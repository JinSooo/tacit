import CollectorCore
import Foundation
import Testing
@testable import AudioStore

@Suite struct PackedStorageCompatibilityTests {
  typealias Recording = SegmentDeleteMacTests.Recording

  @Test func reopenCompressedAndPlainSpeakerCaches() throws {
    let r = try Recording(count: 16000)
    let url = r.disk.directory.appendingPathComponent("speakers.json")
    let json = Data(("{\"legacy\":\"" + String(repeating: "x", count: 8192) + "\"}").utf8)
    // Static raw DEFLATE fixture, independent of the production reader.
    let compressed = try #require(Data(base64Encoded: "AFNQWgEAACAN7cHRCQAQAAXAXd4YtpHkxwAku5tD3d3J7KO2nZIFAAAAAAAAAHwv9wE="))
    for payload in [compressed, json] {
      let encrypted = try r.store.encryptedDocument(payload, name: url.lastPathComponent)
      try encrypted.write(to: url)
      #expect(try r.reopen().readPrivateData(at: url) == json)
      #expect(try r.disk.bytes(url) == encrypted)
    }
    for payload in [Data(compressed.dropLast(8)), SpeakerStorage.magic + Data(repeating: 255, count: 8)] {
      try r.store.encryptedDocument(payload, name: url.lastPathComponent).write(to: url)
      #expect(throws: (any Error).self) { try r.reopen().readPrivateData(at: url) }
    }
  }

  // Assemble only a fixture. The application does not need a pack writer to open older recordings.
  private func pack(_ r: Recording, leaveLooseCopy: Bool = false) throws {
    var contents = Data(), entries: [AudioPack.Entry] = []
    for segment in r.meta.segments {
      for name in [segment.file, segment.file + ".timing"] {
        let url = r.disk.directory.appendingPathComponent(name)
        let bytes = try r.disk.bytes(url)
        entries.append(.init(name: name, bytes: bytes.count, digest: CutDisk.digest(bytes)))
        contents.append(bytes)
        if !leaveLooseCopy { try FileManager.default.removeItem(at: url) }
      }
    }
    let index = try r.disk.seal(JSONEncoder().encode(entries), AudioPack.purpose)
    contents.append(index)
    withUnsafeBytes(of: UInt32(index.count).bigEndian) { contents.append(contentsOf: $0) }
    try contents.write(to: r.disk.packURL)
  }

  @Test func packedSegmentsPlayAndCutWithoutKeepingUncutAudio() throws {
    let r = try Recording(), peer = SegmentDeleteMacTests.Peer()
    let plan = try r.prepared()
    let registration = try r.store.segmentRegistration(for: r.meta)
    let sample = try #require(r.meta.segments.first)
    let audio = try r.store.readSegment(sample.file, meta: r.meta)
    try pack(r)
    let reader = try r.reopen()
    #expect(reader.containsSegment(sample, in: r.meta))
    #expect(try reader.readSegment(sample.file, meta: r.meta) == audio)
    #expect(try reader.segmentRegistration(for: r.meta) == registration)
    let proof = try reader.prepareSegmentCut(plan, for: r.meta, barriers: peer.hooks)
    #expect(try !r.disk.exists(r.disk.packURL))
    #expect(try !r.disk.exists(r.disk.packWork))
    let done = try r.reopen().resolveSegmentCut(proof, decision: peer.commit(proof), for: r.meta, barriers: peer.hooks)
    #expect(done.phase == .acked)
    for segment in r.meta.segments {
      #expect(try !r.disk.exists(r.disk.directory.appendingPathComponent(segment.file)))
      let samples = try r.store.readSamples(segment.file, meta: r.meta)
      #expect(samples[38400..<57600].allSatisfy { $0 == 0 })
    }
  }

  @Test(arguments: ["beforeRename", "afterRename", "packRestoredCopy"])
  func failedUnpackRemovesOnlyItsNewFiles(at checkpoint: String) throws {
    struct Interrupted: Error {}
    let r = try Recording(count: 16000)
    let sample = try #require(r.meta.segments.first)
    let existing = r.disk.directory.appendingPathComponent(sample.file)
    let original = try r.disk.bytes(existing)
    try pack(r)
    try original.write(to: existing)
    let before = try r.disk.bytes(r.disk.packURL)
    let names = try FileManager.default.contentsOfDirectory(atPath: r.disk.directory.path).sorted()
    var interrupted = r.disk
    interrupted.checkpoint = { if $0 == checkpoint { throw Interrupted() } }
    #expect(throws: Interrupted.self) {
      try interrupted.locked(exclusive: true) { try r.store.unpackRecording(r.meta, on: interrupted) }
    }
    #expect(try FileManager.default.contentsOfDirectory(atPath: r.disk.directory.path).sorted() == names)
    #expect(try r.disk.bytes(existing) == original)
    #expect(try r.disk.bytes(r.disk.packURL) == before)
    let reopened = try r.reopen()
    #expect(try r.disk.locked(exclusive: true) { try reopened.unpackRecording(r.meta, on: r.disk) })
    #expect(try !r.disk.exists(r.disk.packURL))
  }

  @Test func checkingSpaceAgainDoesNotTrustACachedVolume() throws {
    let r = try Recording(count: 16000)
    let folder = r.disk.directory.appendingPathComponent("capacity-test", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    let disk = r.disk
    #expect(try disk.volumeSpace(folder).block > 0)
    try FileManager.default.removeItem(atPath: folder.path)
    // No filesystem is reachable at this location. A previously queried URL
    // may still have a cached volumeAvailableCapacity value.
    #expect(throws: SegmentCutError.insufficientSpace) { try disk.volumeSpace(folder) }
  }

  @Test func spaceLostDuringUnpackDoesNotLeaveAStagingJournal() throws {
    let r = try Recording(), peer = SegmentDeleteMacTests.Peer()
    let plan = try r.prepared()
    let segment = try #require(r.meta.segments.first)
    let audio = try r.store.readSegment(segment.file, meta: r.meta)
    try pack(r)
    var disk = r.disk
    let packURL = disk.packURL
    disk.volumeSpace = { _ in
      (FileManager.default.fileExists(atPath: packURL.path) ? 16 * 1024 * 1024 : 128 * 1024, 4096)
    }
    #expect(throws: SegmentCutError.insufficientSpace) {
      try r.store.prepare(plan, for: r.meta, barriers: peer.hooks, on: disk)
    }
    #expect(try !disk.exists(packURL))
    #expect(try disk.journal().progress == nil)
    #expect(peer.drains == 0)
    #expect(try r.reopen().readSegment(segment.file, meta: r.meta) == audio)
  }

  @Test func unpackChecksSpaceBeforePublishingAndKeepsFilesAfterUnlink() throws {
    struct Interrupted: Error {}
    let r = try Recording(count: 16000)
    let sample = try #require(r.meta.segments.first)
    let audio = try r.store.readSegment(sample.file, meta: r.meta)
    try pack(r)
    var disk = r.disk
    disk.checkpoint = { _ in throw Interrupted() }
    #expect(throws: SegmentCutError.insufficientSpace) {
      try disk.locked(exclusive: true) { try r.store.unpackRecording(r.meta, on: disk, reserving: Int64.max) }
    }
    #expect(try disk.exists(disk.packURL))
    #expect(try !disk.exists(disk.packWork))
    let packURL = disk.packURL
    disk.checkpoint = {
      if $0 == "beforeDirectorySync" && !FileManager.default.fileExists(atPath: packURL.path) { throw Interrupted() }
    }
    #expect(throws: Interrupted.self) {
      try disk.locked(exclusive: true) { try r.store.unpackRecording(r.meta, on: disk) }
    }
    #expect(try !disk.exists(disk.packURL))
    #expect(try r.reopen().readSegment(sample.file, meta: r.meta) == audio)
  }

  @Test func changedPackIsRecheckedAndLooseCopyNeverMasksDamage() throws {
    let r = try Recording(count: 16000)
    let sample = try #require(r.meta.segments.first)
    let original = try r.store.readSegment(sample.file, meta: r.meta)
    let preview = try r.store.previewSavedAudio(pendingSamples: [])
    try pack(r, leaveLooseCopy: true)
    #expect(try r.store.removeSavedAudio(preview, pendingSamples: []) == 0)
    #expect(try r.store.readSegment(sample.file, meta: r.meta) == original)
    var damaged = try r.disk.bytes(r.disk.packURL)
    damaged[damaged.count - 5] ^= 1
    try damaged.write(to: r.disk.packURL)
    #expect(throws: (any Error).self) { try r.store.readSegment(sample.file, meta: r.meta) }
    #expect(try r.disk.exists(r.disk.directory.appendingPathComponent(sample.file)))
  }
}
