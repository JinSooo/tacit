import Foundation
import Testing
import CryptoKit
import CollectorCore
@testable import AudioStore

#if os(macOS)
@Test func firstAudioMetadataWriteUnderPrivateTmpMatchesLaterReadsAndStaysInsideTheStore() throws {
  let root = URL(fileURLWithPath: "/private/tmp", isDirectory: true).appendingPathComponent(UUID().uuidString)
  let fm = FileManager.default
  try fm.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
  defer { try? fm.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  let store = try AudioStore(dataDirectory: root, key: key)
  let meta = AudioMetadata(start: Date())
  let dir = try store.directory(for: meta)
  try store.writeMetadata(meta)
  let file = dir.appendingPathComponent("meta.json")
  #expect(try Data(contentsOf: file).starts(with: AudioStore.documentHeader))
  let reopened = try AudioStore(dataDirectory: root, key: key)
  #expect(try reopened.conversations(readOnly: true).map(\.id) == [meta.id])
  try reopened.writeMetadata(meta)
  #expect(try reopened.readMetadata(at: dir).id == meta.id)

  let outside = root.appendingPathComponent("meta.json")
  #expect(throws: AudioError.self) { try reopened.writePrivateData(Data(), to: outside) }
  let alias = dir.appendingPathComponent("redirect")
  try fm.createSymbolicLink(at: alias, withDestinationURL: root)
  #expect(throws: AudioError.self) { try reopened.writePrivateData(Data(), to: alias.appendingPathComponent("meta.json")) }
  #expect(!fm.fileExists(atPath: outside.path))
}
#endif

@Test func incompleteFirstWriteDoesNotBlockCaptureOrAcknowledgeMissingAudio() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  let original = try AudioStore(dataDirectory: root, key: key)
  let now = Date()
  let bytes = Data("synthetic segment".utf8)
  let file = "mic-0001.enc"
  func startConversation(_ store: AudioStore, seconds: Double) throws -> AudioMetadata {
    let start = now.addingTimeInterval(seconds)
    var meta = AudioMetadata(start: start)
    meta.segments = [.init(file: file, track: .mic, start: start, end: start.addingTimeInterval(1), dbfs: -15)]
    try store.writeSegment(bytes, file: file, meta: meta)
    return meta
  }
  let incomplete = try startConversation(original, seconds: -120)
  let interrupted = try startConversation(original, seconds: -30)
  try original.writeMetadata(interrupted)
  let store = try AudioStore(dataDirectory: root, key: key)
  try store.recoverInterrupted()
  let recovered = try store.conversations(readOnly: true)
  #expect(recovered.map(\.id) == [interrupted.id] && recovered.first?.status == .closed)
  let next = try startConversation(store, seconds: -4)
  try store.writeMetadata(next)
  let result = try store.cleanupForSync(now: now, retentionDays: 0, purgeBefore: now.addingTimeInterval(-60),
                                        deleting: [incomplete.id])
  #expect(!result.purgeComplete && result.deleted.isEmpty)
  #expect(try store.readSegment(file, meta: incomplete) == bytes)
  #expect(try Set(store.conversations().map(\.id)) == [interrupted.id, next.id])
  // A writer can finish after the inventory pass. Do not cache absence.
  try store.writeMetadata(incomplete)
  #expect(try Set(store.conversations(readOnly: true).map(\.id)) == [incomplete.id, interrupted.id, next.id])
  let empty = try store.directory(for: AudioMetadata(start: now.addingTimeInterval(-180)))
  try FileManager.default.createDirectory(at: empty, withIntermediateDirectories: true)
  let older = try store.cleanupForSync(now: now, retentionDays: 0, purgeBefore: now.addingTimeInterval(-300))
  #expect(older.purgeComplete && older.deleted.isEmpty)
}

@Test(arguments: [false, true])
func startupRecoversOnlyTheAuthenticatedTailOfAnOpenRecording(afterEarlierSpeech: Bool) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  func reopen() throws -> AudioStore { try AudioStore(dataDirectory: root, key: key) }
  let writer = try reopen()
  let start = Date(timeIntervalSince1970: 1_800_000_000)
  let pcm = (0..<16_000).map { Float(sin(Double($0) * 0.17) * 0.18) }
  var meta = AudioMetadata(start: start)
  meta.meeting_periods = []
  try writer.writeMetadata(meta)
  if afterEarlierSpeech {
    try writer.capture(pcm, file: "mic-0001.enc", meta: meta, start: start, end: start.addingTimeInterval(1))
    meta.segments.append(.init(file: "mic-0001.enc", track: .mic, start: start, end: start.addingTimeInterval(1), dbfs: -18))
    try writer.writeMetadata(meta)
  }
  let next = afterEarlierSpeech ? "mic-0002.enc" : "mic-0001.enc"
  let began = afterEarlierSpeech ? start.addingTimeInterval(2) : start
  let ended = began.addingTimeInterval(1)
  // Crash after the audio and its timing proof, before adding it to meta.json.
  try writer.capture(pcm, file: next, meta: meta, start: began, end: ended)
  let bytes = try writer.readSegment(next, meta: meta)
  let store = try reopen()
  try store.recoverInterrupted()
  try store.recoverInterrupted()
  let restored = try #require(store.conversations(readOnly: true).first)
  #expect(restored.status == .closed && restored.id == meta.id)
  #expect(restored.segments.map(\.file) == meta.segments.map(\.file) + [next])
  #expect(restored.meeting_periods == [] && restored.meeting_apps.isEmpty)
  #expect(AudioPolicy.date(restored.t_end) == ended)
  #expect(try store.readSegment(next, meta: restored) == bytes)
}

@Test(arguments: [false, true])
func startupRecoversOutOfOrderTracksAndConsecutiveInterruptedSaves(earlierMic: Bool) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  func open() throws -> AudioStore { try AudioStore(dataDirectory: root, key: key) }
  let writer = try open()
  let start = Calendar.current.startOfDay(for: Date()).addingTimeInterval(1200)
  let pcm = (0..<16_000).map { Float(sin(Double($0) * 0.15) * 0.19) }
  var meta = AudioMetadata(start: start)
  func append(_ file: String, _ offset: TimeInterval) throws {
    try writer.capture(pcm, file: file, meta: meta, start: start.addingTimeInterval(offset),
                       end: start.addingTimeInterval(offset + 1))
  }
  try append("sys-0001.enc", 0)
  meta.segments = [.init(file: "sys-0001.enc", track: .sys, start: start, end: start.addingTimeInterval(1), dbfs: -15)]
  try writer.writeMetadata(meta)
  if earlierMic {
    // A late callback can extend the start without changing the storage day.
    try append("mic-0001.enc", -3)
  } else {
    // The first index update failed. The process died before the retry.
    try append("sys-0002.enc", 2)
    try append("sys-0003.enc", 4)
  }
  let reader = try open()
  try reader.recoverInterrupted()
  try reader.recoverInterrupted()
  let restored = try #require(reader.conversations().first)
  #expect(restored.status == .closed && restored.id == meta.id)
  #expect(restored.segments.map(\.file) == (earlierMic ? ["sys-0001.enc", "mic-0001.enc"]
                                                     : ["sys-0001.enc", "sys-0002.enc", "sys-0003.enc"]))
  #expect(AudioPolicy.date(restored.t_start) == start.addingTimeInterval(earlierMic ? -3 : 0))
  #expect(AudioPolicy.date(restored.t_end) == start.addingTimeInterval(earlierMic ? 1 : 5))
}

@Test(arguments: [false, true])
func recoveryNeverPublishesAPartialTailWhenAnEncryptedClipIsMissing(last: Bool) throws {
  let fm = FileManager.default
  let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? fm.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  let store = try AudioStore(dataDirectory: root, key: key)
  let start = Date().addingTimeInterval(-120)
  let meta = AudioMetadata(start: start)
  try store.writeMetadata(meta)
  let files = ["mic-0001.enc", "mic-0002.enc", "mic-0003.enc"]
  for (index, file) in files.enumerated() {
    let began = start.addingTimeInterval(Double(index))
    try store.capture(Array(repeating: 0.12, count: 16000), file: file, meta: meta, start: began,
                      end: began.addingTimeInterval(1))
  }
  let dir = try store.directory(for: meta)
  let missing = dir.appendingPathComponent(files[last ? 2 : 1])
  let saved = root.appendingPathComponent("held-clip")
  try fm.moveItem(at: missing, to: saved)
  try store.recoverInterrupted()
  #expect(try store.readMetadata(at: dir) == meta)
  let cleanup = try store.cleanupForSync(now: Date(), retentionDays: 0, purgeBefore: Date(), deleting: [meta.id])
  #expect(cleanup.deleted.isEmpty && !cleanup.purgeComplete)
  try fm.moveItem(at: saved, to: missing)
  try store.recoverInterrupted()
  let closed = try store.readMetadata(at: dir)
  #expect(closed.status == .closed && closed.segments.map(\.file) == files)
}

@Test(arguments: [false, true])
func startupPreservesUnverifiedAudioWithoutPublishingOrAcknowledgingIt(mismatchedProof: Bool) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  let writer = try AudioStore(dataDirectory: root, key: key)
  let start = Date().addingTimeInterval(-100)
  let meta = AudioMetadata(start: start)
  let file = "sys-0001.enc"
  try writer.writeMetadata(meta)
  if mismatchedProof {
    try writer.capture(Array(repeating: 0.2, count: 16_000), file: file, meta: meta,
                       start: start, end: start.addingTimeInterval(1))
  }
  let bytes = Data("unlisted synthetic segment".utf8)
  try writer.writeSegment(bytes, file: file, meta: meta)
  let empty = AudioMetadata(start: start)
  try writer.writeMetadata(empty)
  let store = try AudioStore(dataDirectory: root, key: key)
  try store.recoverInterrupted()
  #expect(try store.conversations() == [meta])
  let receipt = try store.cleanupForSync(now: Date(), retentionDays: 0, purgeBefore: Date(), deleting: [meta.id])
  #expect(receipt.deleted.isEmpty && !receipt.purgeComplete)
  #expect(try store.readSegment(file, meta: meta) == bytes)
  #expect(try store.readMetadata(at: store.directory(for: meta)) == meta)
  #expect(try !FileManager.default.fileExists(atPath: store.directory(for: empty).path))
}

@Test(arguments: [false, true])
func recoveryUsesTheFullLastSecondOfLegacyEchoReferences(legacy: Bool) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let start = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970) - 120)
  let stop = start.addingTimeInterval(9)
  var meta = AudioMetadata(start: start)
  var sys = AudioSegment(file: "sys-0001.enc", track: .sys, start: start,
                         end: start.addingTimeInterval(legacy ? 4.8 : 4), dbfs: -24)
  var mic = AudioSegment(file: "mic-0001.enc", track: .mic,
                         start: start.addingTimeInterval(legacy ? 4.1 : 4), end: stop, dbfs: -20)
  if legacy {
    sys.t_start = LocalTime.iso(start); sys.t_end = LocalTime.iso(start.addingTimeInterval(4))
    mic.t_start = sys.t_end; mic.t_end = LocalTime.iso(stop)
  }
  meta.segments = [sys, mic]
  meta.t_end = LocalTime.iso(stop)
  try meta.transition(to: .closed, at: stop)
  try meta.transition(to: .skipped, at: stop)
  for segment in meta.segments {
    try store.writeSegment(Data([1, 2, 3]), file: segment.file, meta: meta)
  }
  try store.writeMetadata(meta)
  func list() throws -> [RecoverableRecording] {
    try store.recoverableRecordings(from: start.addingTimeInterval(-10), to: stop.addingTimeInterval(5),
                                    retentionDays: 7, purgeBefore: nil, deleting: [])
  }
  let item = try #require(try list().first)
  #expect(item.clips.map(\.segment) == [mic])
  let request = item.request(for: item.clips)
  let resolved = try store.resolveRecovery(request)
  #expect(resolved.context.segments == (legacy ? [sys, mic] : [mic]))
  #expect(Set(resolved.selected.keys) == [mic.file])
  try FileManager.default.removeItem(at: try store.directory(for: meta).appendingPathComponent(sys.file))
  if legacy {
    #expect(try list().isEmpty)
    #expect(throws: RecordingRecoveryError.expired) { try store.resolveRecovery(request) }
    #expect(throws: RecordingRecoveryError.expired) { try store.resolveRecoveryPlayback(request) }
  } else {
    #expect(try list().count == 1)
    #expect(try store.resolveRecovery(request).context.segments == [mic])
    #expect(try store.resolveRecoveryPlayback(request).clip.segment == mic)
  }
}

#if DEBUG
@Test func recoveryListingTracksAnotherWritersDayAndRecordingChanges() throws {
  let fm = FileManager.default, key = SymmetricKey(size: .bits256)
  let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
  defer { try? fm.removeItem(at: root) }
  let reader = try AudioStore(dataDirectory: root, key: key)
  let writer = try AudioStore(dataDirectory: root, key: key)
  let day = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_794_000_000))
  let audio = try AudioCodec.encode((0..<64_000).map { Float(sin(Double($0) * 0.08) * 0.15) })
  func add(at start: Date) throws -> AudioMetadata {
    let end = start.addingTimeInterval(4)
    var meta = AudioMetadata(start: start)
    let clip = AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: end, dbfs: -20)
    meta.segments = [clip]
    meta.t_end = LocalTime.iso(end)
    try meta.transition(to: .closed, at: end)
    try meta.transition(to: .skipped, at: end)
    try writer.writeSegment(audio, file: clip.file, meta: meta)
    try writer.writeMetadata(meta)
    return meta
  }
  func scan() throws -> [String] {
    try reader.recoverableRecordings(from: day, to: day.addingTimeInterval(86400), retentionDays: 0,
                                     purgeBefore: nil, deleting: []).map(\.id)
  }
  let first = try add(at: day.addingTimeInterval(600))
  #expect(try scan() == [first.id])
  var second = try add(at: day.addingTimeInterval(660))
  #expect(try scan() == [first.id, second.id])
  try second.finishRecovery(at: day.addingTimeInterval(720))
  try writer.updateMetadata(second)
  #expect(try scan() == [first.id])

  let recording = try writer.directory(for: first)
  let outside = root.appendingPathComponent("aside", isDirectory: true)
  for path in [recording, recording.deletingLastPathComponent()] {
    try fm.moveItem(at: path, to: outside)
    try fm.createSymbolicLink(at: path, withDestinationURL: outside)
    #expect(try scan().isEmpty)
    try fm.removeItem(at: path)
    try fm.moveItem(at: outside, to: path)
    #expect(try scan() == [first.id])
  }
}

@Test func recoveryListingReusesFingerprintsAcrossRefreshes() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let end = Date()
  let samples = (0..<64_000).map { Float(sin(Double($0) * 0.08) * 0.15) }
  let aac = try AudioCodec.encode(samples)
  for index in 0..<8 {
    let start = end.addingTimeInterval(Double(-60 * (index + 1)))
    let stop = start.addingTimeInterval(4)
    var meta = AudioMetadata(start: start)
    let tracks: [(String, AudioTrack)] = [("mic-0001.enc", .mic), ("sys-0001.enc", .sys), ("mic-0002.enc", .mic)]
    for (file, track) in tracks {
      meta.segments.append(.init(file: file, track: track, start: start, end: stop, dbfs: -20))
      try store.writeSegment(aac, file: file, meta: meta)
    }
    meta.t_end = LocalTime.iso(stop)
    try meta.transition(to: .closed, at: stop)
    try meta.transition(to: .skipped, at: stop)
    try store.writeMetadata(meta)
  }
  func scan() throws -> [RecoverableRecording] {
    try store.recoverableRecordings(from: end.addingTimeInterval(-600), to: end,
                                    retentionDays: 7, purgeBefore: nil, deleting: [])
  }
  let cold = try scan()
  let coldReads = store.recoverySegmentReads
  let warm = try scan()
  let warmReads = store.recoverySegmentReads - coldReads
  print("Recovery listing fixture: \(coldReads) cold full reads, \(warmReads) warm full reads")
  #expect(cold.count == 8)
  #expect(warm.map { $0.clips.map(\.fingerprint) } == cold.map { $0.clips.map(\.fingerprint) })
  #expect(coldReads == 24)
  #expect(warmReads == 0)

  // Replacing just meta.json, without touching its clips or advancing its
  // modification time, must invalidate the previous listing and selection.
  let other = warm[1]
  let stale = other.request(for: [try #require(other.clips.first)])
  var replacement = try store.recoveryMetadata(for: stale)
  let file = try store.directory(for: replacement).appendingPathComponent("meta.json")
  let originalTime = try #require(FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate] as? Date)
  replacement.segments[0].dbfs = -21
  try store.updateMetadata(replacement)
  try FileManager.default.setAttributes([.modificationDate: originalTime], ofItemAtPath: file.path)
  let changed = try #require(try scan().first { $0.id == other.id })
  #expect(changed.version != other.version)
  #expect(throws: RecordingRecoveryError.expired) { try store.recoveryMetadata(for: stale) }
  let fresh = changed.request(for: [try #require(changed.clips.first)])
  #expect(try store.recoveryMetadata(for: fresh) == replacement)
  #expect(store.recoverySegmentReads == coldReads)

  let row = try #require(warm.first)
  #expect(row.clips.count == 2)
  #expect(row.clips.allSatisfy { $0.segment.track == .mic })
  let clip = try #require(row.clips.first)
  let request = row.request(for: [clip])
  let original = try store.resolveRecovery(request).original
  #expect(try store.readRecoveryClip(clip, in: original) == aac)
  // Playing one clip decrypts only that clip, not every segment of the recording.
  let beforePlayback = store.recoverySegmentReads
  let playback = try store.resolveRecoveryPlayback(request)
  #expect(try store.readRecoveryClip(playback.clip, in: playback.meta) == aac)
  #expect(store.recoverySegmentReads - beforePlayback == 1)

  let directory = try store.directory(for: original)
  let path = directory.appendingPathComponent(clip.id)
  let attributes = try FileManager.default.attributesOfItem(atPath: path.path)
  let modified = try #require(attributes[.modificationDate] as? Date)
  let size = try #require(attributes[.size] as? NSNumber)
  // Re-encrypt the same bytes at the same path and restore the old modification time.
  try store.writeSegment(aac, file: clip.id, meta: original)
  try FileManager.default.setAttributes([.modificationDate: modified], ofItemAtPath: path.path)
  #expect(try FileManager.default.attributesOfItem(atPath: path.path)[.size] as? NSNumber == size)
  #expect(throws: RecordingRecoveryError.expired) { try store.readRecoveryClip(clip, in: original) }
  #expect(throws: RecordingRecoveryError.expired) { try store.resolveRecovery(request) }
  let replacementScanStart = store.recoverySegmentReads
  let updatedRow = try #require(try scan().first)
  #expect(store.recoverySegmentReads - replacementScanStart == 1)
  let updated = try #require(updatedRow.clips.first { $0.id == clip.id })
  #expect(updated.fingerprint != clip.fingerprint)
  let updatedRequest = updatedRow.request(for: [updated])
  #expect(try store.resolveRecovery(updatedRequest).selected[clip.id]?.fingerprint == updated.fingerprint)

  // The mic is still intact, but without its overlapping system segment it cannot be approved.
  try FileManager.default.removeItem(at: directory.appendingPathComponent("sys-0001.enc"))
  #expect(throws: RecordingRecoveryError.expired) { try store.resolveRecovery(updatedRequest) }
  #expect(throws: RecordingRecoveryError.expired) { try store.resolveRecoveryPlayback(updatedRequest) }
  #expect(try scan().count == 7)
}
#endif

@Test func metadataAndSpeakerCacheMigrateInPlaceAndAuthenticate() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let meta = AudioMetadata(start: Date())
  try store.writeMetadata(meta)
  let dir = try store.directory(for: meta), file = dir.appendingPathComponent("meta.json")
  #expect(try !Data(contentsOf: file).contains(Data(meta.id.utf8)))
  // 模拟升级前两份明文，读回正确后确认磁盘已没有原文。
  try meta.encoded().write(to: file)
  let speaker = dir.appendingPathComponent("speakers.json")
  let legacy = Data("{\"name\":\"合成姓名\",\"embedding\":[1,2,3]}".utf8)
  try legacy.write(to: speaker)
  #expect(try store.readMetadata(at: dir).id == meta.id)
  #expect(try store.readPrivateData(at: speaker) == legacy)
  #expect(try Data(contentsOf: speaker) != legacy)
  #expect(try !Data(contentsOf: file).contains(Data(meta.id.utf8)))
  var bytes = try Data(contentsOf: speaker); bytes[bytes.count - 1] ^= 1; try bytes.write(to: speaker)
  #expect(throws: (any Error).self) { try store.readPrivateData(at: speaker) }
}

@Test func encryptedAudioRoundTripRejectsTamperingAndUnsafePaths() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let start = Date(timeIntervalSince1970: 1_794_000_000)
  var meta = AudioMetadata(start: start)
  try store.writeMetadata(meta)
  // 合成的编码负载，不依赖权限或系统音频服务；认证与清理必须真实执行。
  let aac = Data([0xff, 0xf1, 0x60, 0x40, 0x01, 0x7f, 0xfc, 1, 2, 3])
  try store.writeSegment(aac, file: "mic-0001.enc", meta: meta)
  #expect(try store.readSegment("mic-0001.enc", meta: meta) == aac)
  let path = try store.directory(for: meta).appendingPathComponent("mic-0001.enc")
  var encrypted = try Data(contentsOf: path); #expect(encrypted != aac)
  encrypted[encrypted.count - 1] ^= 1; try encrypted.write(to: path)
  #expect(throws: (any Error).self) { try store.readSegment("mic-0001.enc", meta: meta) }
  #expect(throws: (any Error).self) { try store.readSegment("../token", meta: meta) }
  meta.segments = [AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: start.addingTimeInterval(1), dbfs: -15)]
  try store.writeMetadata(meta)
  try store.recoverInterrupted()
  #expect(try store.conversations().first?.status == .closed)
  let deleted = try store.cleanup(now: start.addingTimeInterval(2), retentionDays: 7, purgeBefore: start.addingTimeInterval(2))
  #expect(deleted == [meta.id]); #expect(try store.conversations().isEmpty)
}

@Test func cleanupDoesNotFollowSymlinksOrDeleteOpenConversation() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let meta = AudioMetadata(start: Date())
  try store.writeMetadata(meta)
  #expect(try store.cleanup(now: Date(), retentionDays: 7, purgeBefore: .distantFuture, deleting: [meta.id]).isEmpty)
  let outside = root.appendingPathComponent("sentinel")
  try Data("合成内容".utf8).write(to: outside)
  let link = try store.directory(for: meta).appendingPathComponent("mic-0001.enc")
  try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
  #expect(throws: (any Error).self) { try store.readSegment("mic-0001.enc", meta: meta) }
  #expect(try String(contentsOf: outside, encoding: .utf8) == "合成内容")
}

@Test(.enabled(if: AudioCodec.encoderAvailable, "当前运行环境未提供 AAC 编码器，需真机运行此用例"))
func aacCodecRoundTripInMemory() throws {
  let samples = (0..<16000).map { Float(sin(Double($0) * 2 * .pi * 440 / 16000) * 0.25) }
  let aac = try AudioCodec.encode(samples)
  #expect(!aac.isEmpty)
  let decoded = try AudioCodec.decode(aac)
  #expect(abs(decoded.count - samples.count) <= 4096)
  #expect(decoded.contains { abs($0) > 0.1 })
  #expect(decoded.allSatisfy { $0.isFinite })
}

// 回归：段时间戳只精确到秒，不足 1 秒的段首尾相同；去空白不能依赖时间戳，否则短段被截空、长段段首丢人声。
@Test func aacPrimingTrimKeepsOnsetForShortSegments() throws {
  for n in [3000, 16500, 48123] {
    var samples = [Float](repeating: 0, count: n)
    for i in 0..<200 { samples[1000 + i] = Float(sin(Double(i) * 0.5) * 0.5) }
    let trimmed = WorkerLogic.trimPadding(try AudioCodec.decode(AudioCodec.encode(samples)))
    #expect(trimmed.count >= n && trimmed.count < n + 1024)
    let onset = trimmed.firstIndex { abs($0) > 0.05 }
    #expect(onset.map { abs($0 - 1000) <= 2 } == true)
  }
}

@Test func earlierTrackAcrossMidnightKeepsConversationAndEncryptedSegments() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let start = AudioPolicy.date("2026-11-09T00:00:05Z")!
  var meta = AudioMetadata(start: start)
  // 固定 UTC 日期，避免依赖测试机时区。
  meta.t_start = "2026-11-09T00:00:05Z"
  try store.writeMetadata(meta)
  let audio = Data([1, 2, 3, 4]); try store.writeSegment(audio, file: "sys-0001.enc", meta: meta)
  let old = meta; meta.t_start = "2026-11-08T23:59:59Z"
  try store.moveOpenConversation(from: old, to: meta)
  #expect(try store.readSegment("sys-0001.enc", meta: meta) == audio)
  #expect(try store.conversations() == [meta])
}

@Test func inventoryReadDoesNotRewriteLegacyMetadataOrInspectSpeakerCache() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let meta = AudioMetadata(start: Date()); try store.writeMetadata(meta)
  let dir = try store.directory(for: meta), file = dir.appendingPathComponent("meta.json")
  let original = try meta.encoded();try original.write(to:file)
  try Data("deliberately invalid speaker cache".utf8).write(to:dir.appendingPathComponent("speakers.json"))
  #expect(try store.conversations(readOnly:true).map(\.id) == [meta.id])
  #expect(try Data(contentsOf:file) == original)
}


@Test func unlimitedRetentionKeepsEncryptedFilesUntilExplicitPurge() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let start = Date(timeIntervalSince1970: 1_794_000_000)
  var meta = AudioMetadata(start: start)
  meta.t_end = LocalTime.iso(start.addingTimeInterval(1))
  try meta.transition(to: .closed, at: start.addingTimeInterval(1))
  try store.writeMetadata(meta)
  let bytes = Data([1, 2, 3])
  try store.writeSegment(bytes, file: "mic-0001.enc", meta: meta)
  let future = start.addingTimeInterval(1000 * 86400)
  #expect(try store.cleanup(now: future, retentionDays: 0).isEmpty)
  #expect(try store.readSegment("mic-0001.enc", meta: meta) == bytes)
  #expect(try store.cleanup(now: future, retentionDays: 0, purgeBefore: future) == [meta.id])
  #expect(try store.conversations().isEmpty)
  #expect(!FileManager.default.fileExists(atPath: try store.directory(for: meta).appendingPathComponent("mic-0001.enc").path))
}

@Test(arguments: [false, true])
func inventoryRejectsReplacedDirectoriesEvenWithWarmCache(replaceDay: Bool) throws {
  let fm = FileManager.default
  let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? fm.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let meta = AudioMetadata(start: Date(timeIntervalSince1970: 1_794_000_000))
  try store.writeMetadata(meta)
  #expect(try store.conversations(readOnly: true) == [meta])

  // 移走目录再用链接指回它，meta.json 的 inode 和时间都没变，仍须拒绝。
  let conversation = try store.directory(for: meta)
  let dir = replaceDay ? conversation.deletingLastPathComponent() : conversation
  let outside = root.appendingPathComponent("outside")
  try fm.moveItem(at: dir, to: outside)
  try fm.createSymbolicLink(at: dir, withDestinationURL: outside)
  #expect(throws: AudioError.self) { try store.conversations(readOnly: true) }
  try fm.removeItem(at: dir)
  try fm.moveItem(at: outside, to: dir)
  #expect(try store.conversations(readOnly: true) == [meta])
}

/// 盘点缓存（2026-11-18）：另一个进程改写、删除或换成链接后，下一次盘点必须看到。
@Test func inventoryCacheSeesOtherWritersDeletesAndLinks() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  let collector = try AudioStore(dataDirectory: root, key: key), worker = try AudioStore(dataDirectory: root, key: key)
  var first = AudioMetadata(start: Date(timeIntervalSince1970: 1_794_000_000)); try worker.writeMetadata(first)
  let second = AudioMetadata(start: Date(timeIntervalSince1970: 1_794_000_100)); try worker.writeMetadata(second)
  #expect(try collector.conversations(readOnly: true).allSatisfy { $0.status == .open })
  first.t_end = LocalTime.iso(Date(timeIntervalSince1970: 1_794_000_050)); try first.transition(to: .closed, at: Date()); try worker.writeMetadata(first)
  #expect(try collector.conversations(readOnly: true).first { $0.id == first.id }?.status == .closed)
  try FileManager.default.removeItem(at: try worker.directory(for: second))
  #expect(try collector.conversations(readOnly: true).map(\.id) == [first.id])
  let file = try worker.directory(for: first).appendingPathComponent("meta.json")
  let outside = root.appendingPathComponent("outside.json"); try FileManager.default.moveItem(at: file, to: outside)
  try FileManager.default.createSymbolicLink(at: file, withDestinationURL: outside)
  #expect(throws: (any Error).self) { try collector.conversations(readOnly: true) }
}

@Test func segmentReplacementKeepsPrivateCiphertextAndRejectsNonFiles() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  let fm = FileManager.default
  defer { try? fm.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let meta = AudioMetadata(start: Date()), file = "mic-0001.enc"
  let url = try store.directory(for: meta).appendingPathComponent(file)
  for bytes in [Data([1, 2]), Data([3])] {
    try store.writeSegment(bytes, file: file, meta: meta)
    #expect(try store.readSegment(file, meta: meta) == bytes)
    #expect(try Data(contentsOf: url) != bytes)
    let attributes = try fm.attributesOfItem(atPath: url.path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
  }
  try fm.removeItem(at: url)
  try #require(mkfifo(url.path, 0o600) == 0)
  #expect(throws: (any Error).self) { try store.writeSegment(Data([4]), file: file, meta: meta) }
}

/// 存着 n 段虚构录音的库，每段带一份已加密的声纹缓存。
private func populatedStore(_ n: Int) throws -> (root: URL, store: AudioStore, metas: [AudioMetadata]) {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let metas = try (0..<n).map { i in
    let meta = AudioMetadata(start: Date(timeIntervalSince1970: 1_794_000_000 + Double(i) * 3600))
    try store.writeMetadata(meta)
    try store.writePrivateData(Data("{\"embedding\":[1,2,3]}".utf8),
                               to: store.directory(for: meta).appendingPathComponent("speakers.json"))
    return meta
  }
  return (root, store, metas)
}

// 2026-12-17：12-13 起转写进程每结束一段声音就把全部录音解密三遍，存 5000 段时转写前后共多等约 13 秒。
@Test func laterListingsInOneRunOnlyRereadChangedRecordings() throws {
  let (root, store, metas) = try populatedStore(6)
  defer { try? FileManager.default.removeItem(at: root) }
  #expect(try store.conversations().count == 6)
  #if DEBUG
  let first = store.metadataReads
  #endif
  #expect(try store.conversations(readOnly: true).count == 6)
  #if DEBUG
  #expect(store.metadataReads == first)
  #endif
  var changed = metas[2]
  changed.t_end = LocalTime.iso(AudioPolicy.date(changed.t_start)!.addingTimeInterval(1))
  try changed.transition(to: .closed, at: Date())
  try store.updateMetadata(changed)
  #expect(try store.conversations(readOnly: true).filter { $0.status == .closed }.map(\.id) == [changed.id])
  #if DEBUG
  #expect(store.metadataReads == first + 1)
  #endif
}

@Test func warmInventoryStillSeesNewRecordingsAndInPlaceChanges() throws {
  let (root, store, metas) = try populatedStore(4)
  let fm = FileManager.default
  defer { try? fm.removeItem(at: root) }
  func visible() throws -> Set<String> { Set(try store.conversations(readOnly: true).map(\.id)) }
  let initial = Set(metas.map(\.id))
  #expect(try visible() == initial)
  #if DEBUG
  let first = store.metadataReads
  #endif
  #expect(try visible() == initial)
  #if DEBUG
  #expect(store.metadataReads == first)
  #endif
  let dir = try store.directory(for: metas[1])
  let fence = dir.appendingPathComponent(".cut-fence")
  try Data().write(to: fence)
  #expect(try visible() == initial.subtracting([metas[1].id]))
  try fm.removeItem(at: fence)
  #expect(try visible() == initial)
  let disk = CutDisk(directory: dir, key: store.key)
  try disk.save(CutJournal())
  #expect(try visible() == initial)
  // A published journal may change without changing the directory's timestamp.
  try Data([1, 2, 3]).write(to: disk.stateURL)
  #expect(try visible() == initial.subtracting([metas[1].id]))
  let added = AudioMetadata(start: Date(timeIntervalSince1970: 1_794_000_100))
  try store.writeMetadata(added)
  #expect(try visible().contains(added.id))
  let freshDir = try store.directory(for: added)
  let file = freshDir.appendingPathComponent("meta.json")
  let original = try Data(contentsOf: file)
  let modified = try fm.attributesOfItem(atPath: file.path)[.modificationDate] as? Date
  var damaged = original
  damaged[damaged.count - 1] ^= 1
  try damaged.write(to: file)
  if let modified { try fm.setAttributes([.modificationDate: modified], ofItemAtPath: file.path) }
  #expect(throws: (any Error).self) { try visible() }
  try original.write(to: file)
  #expect(try visible().contains(added.id))
  try fm.removeItem(at: freshDir)
  #expect(try !visible().contains(added.id))
  try fm.createSymbolicLink(at: freshDir, withDestinationURL: root)
  #expect(throws: (any Error).self) { try visible() }
}

@Test func oneDamagedSpeakerCacheDoesNotStopTheWholeListing() throws {
  let (root, store, metas) = try populatedStore(3)
  defer { try? FileManager.default.removeItem(at: root) }
  let file = try store.directory(for: metas[1]).appendingPathComponent("speakers.json")
  var bytes = try Data(contentsOf: file); bytes[bytes.count - 1] ^= 1; try bytes.write(to: file)
  #expect(try store.conversations().count == 3)
  #expect(throws: (any Error).self) { try store.readPrivateData(at: file) }
  // 旧版留下的明文照旧在这一遍里加密。
  let legacy = Data("{\"embedding\":[4,5,6]}".utf8)
  try legacy.write(to: file)
  #expect(try store.conversations().count == 3)
  #expect(try Data(contentsOf: file) != legacy)
  #expect(try store.readPrivateData(at: file) == legacy)
}

@Test func segmentCutScanChecksTheWholeDayAcrossMultipleBatches() throws {
  let (root, store, _) = try populatedStore(0)
  let fm = FileManager.default
  defer { try? fm.removeItem(at: root) }
  let day = store.root.appendingPathComponent("2026-02-11", isDirectory: true)
  try fm.createDirectory(at: day, withIntermediateDirectories: false)
  // Even if a directory entry takes just 116 bytes, these cannot fit in 64 KiB.
  for i in 0..<640 {
    let url = day.appendingPathComponent(String(format: "%026d", i), isDirectory: true)
    try fm.createDirectory(at: url, withIntermediateDirectories: false)
  }
  #expect(try store.cutDirectories().isEmpty)
  let scan = try #require(store.cutScans[day.lastPathComponent])
  try #require(scan.recordings.count == 640)
  // Extra files and subfolders can appear anywhere in a batch. They are
  // filtered by the initial directory listing too. Never skip a recording ID.
  let canCompare = scan.matchesDirectories(in: day)
  try Data().write(to: day.appendingPathComponent(".DS_Store"))
  try fm.createDirectory(at: day.appendingPathComponent("other"), withIntermediateDirectories: false)
  try Data().write(to: day.appendingPathComponent("00000000000000000000000250.tmp"))
  #expect(try store.cutDirectories().isEmpty)
  let withExtras = try #require(store.cutScans[day.lastPathComponent])
  if canCompare { #expect(withExtras.matchesDirectories(in: day)) }
  let unexpected = day.appendingPathComponent("00000000000000000000000700")
  try Data().write(to: unexpected)
  #expect(!withExtras.matchesDirectories(in: day))
  #expect(throws: (any Error).self) { try store.cutDirectories() }
  try fm.removeItem(at: unexpected)
  let first = scan.recordings[0].directory, last = scan.recordings[639].directory
  let fence = last.appendingPathComponent(".cut-fence")
  let writing = first.appendingPathComponent(".cut-write")
  try Data().write(to: fence)
  #expect(!withExtras.matchesDirectories(in: day))
  #expect(try store.cutDirectories() == [last])
  try Data().write(to: writing)
  #expect(try store.cutDirectories() == [last])
  #expect(try Set(store.cutDirectories(includeUnpublished: true)) == Set([first, last]))
  try fm.removeItem(at: fence)
  #expect(try store.cutDirectories().isEmpty)
  #expect(try store.cutDirectories(includeUnpublished: true) == [first])

  // Same names and the same number of children, but a different marker.
  try fm.moveItem(at: writing, to: first.appendingPathComponent(".cut-fence"))
  #expect(try store.cutDirectories() == [first])
  try fm.removeItem(at: first)
  try fm.createDirectory(at: first, withIntermediateDirectories: false)
  #expect(try store.cutDirectories().isEmpty)
  try fm.removeItem(at: last)
  try fm.createSymbolicLink(at: last, withDestinationURL: first)
  #expect(throws: (any Error).self) { try store.cutDirectories() }
}

// 2026-12-17：窗口开着时这个扫描每秒一次，逐个查 5000 个文件夹占一个核的 9%。
@Test func segmentCutScanOnlyRechecksChangedRecordings() throws {
  let (root, store, metas) = try populatedStore(5)
  defer { try? FileManager.default.removeItem(at: root) }
  #expect(try store.cutDirectories().isEmpty)
  #if DEBUG
  let first = store.cutFolderChecks
  #endif
  #expect(try store.cutDirectories().isEmpty)
  #if DEBUG
  #expect(store.cutFolderChecks == first)
  #endif

  let dir = try store.directory(for: metas[3]), fence = dir.appendingPathComponent(".cut-fence")
  try Data().write(to: fence)
  #expect(try store.cutDirectories().map(\.lastPathComponent) == [metas[3].id])
  #if DEBUG
  #expect(store.cutFolderChecks == first + 1)
  #endif
  try FileManager.default.removeItem(at: fence)
  #expect(try store.cutDirectories().isEmpty)

  // 没写完的那份只在恢复时要看；结果不能和平时的混用。
  try Data([1]).write(to: dir.appendingPathComponent(".cut-write"))
  #expect(try store.cutDirectories().isEmpty)
  #expect(try store.cutDirectories(includeUnpublished: true).map(\.lastPathComponent) == [metas[3].id])

  // 新录音、整段删除和被换成链接的文件夹都要在下一次看见。
  let added = AudioMetadata(start: Date(timeIntervalSince1970: 1_794_000_100))
  try store.writeMetadata(added)
  try Data().write(to: store.directory(for: added).appendingPathComponent(".cut-fence"))
  #expect(try store.cutDirectories().map(\.lastPathComponent) == [added.id])
  try FileManager.default.removeItem(at: store.directory(for: added))
  #expect(try store.cutDirectories().isEmpty)
  let replaced = try store.directory(for: metas[0])
  try FileManager.default.removeItem(at: replaced)
  try FileManager.default.createSymbolicLink(at: replaced, withDestinationURL: root)
  #expect(throws: (any Error).self) { try store.cutDirectories() }
}
