import Foundation
import Testing
import CryptoKit
import CollectorCore
@testable import AudioStore

private let daySeconds: TimeInterval = 86400

private struct ExpiryCase: Decodable {
  let name: String
  let days: Int
  let left: TimeInterval
  let show: Bool
  let keepPending, today, pastDay, deleting, purge, spansMidnight, unavailable, fenced: Bool?
  let attempts: Int?
  let status: AudioStatus?
}

private func save(_ store: AudioStore, end: Date, start: Date? = nil, status: AudioStatus = .failed,
                  attempts: Int = 3, audio: Data, track: AudioTrack = .mic) throws -> AudioMetadata {
  let begin = start ?? end.addingTimeInterval(-4)
  var meta = AudioMetadata(start: begin)
  let clip = AudioSegment(file: "\(track.rawValue)-0001.enc", track: track, start: begin,
                          end: begin.addingTimeInterval(4), dbfs: -20)
  meta.segments = [clip]
  meta.t_end = LocalTime.iso(end)
  try meta.transition(to: .closed, at: end)
  if status == .failed {
    for _ in 0..<attempts { try meta.transition(to: .failed, at: end, error: "fixture") }
  } else {
    try meta.transition(to: status, at: end)
  }
  try store.writeSegment(audio, file: clip.file, meta: meta)
  try store.writeMetadata(meta)
  return meta
}

@Test func recoveryExpiryMatchesDesktopPolicy() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("schema/fixtures/recording-recovery-expiry.json")
  let samples = try JSONDecoder().decode([ExpiryCase].self, from: Data(contentsOf: file))
  let audio = try AudioCodec.encode([Float](repeating: 0.15, count: 64000))
  let today = try #require(AudioPolicy.date("2026-12-18T00:00:00Z"))
  for (index, test) in samples.enumerated() {
    let store = try AudioStore(dataDirectory: root.appendingPathComponent(String(index)), key: SymmetricKey(size: .bits256))
    let now = today.addingTimeInterval((test.today == true || test.spansMidnight == true ? 22 : 12) * 3600)
    let from = test.pastDay == true ? today.addingTimeInterval(-daySeconds) : today
    let end = now.addingTimeInterval(test.left - Double(test.days) * daySeconds)
    let start = test.spansMidnight == true ? today.addingTimeInterval(-120) : nil
    let meta = try save(store, end: end, start: start, status: test.status ?? .failed,
                        attempts: test.attempts ?? 3, audio: audio)
    if test.fenced == true {
      try Data([1]).write(to: store.directory(for: meta).appendingPathComponent(".cut-state"))
    }
    let list = try store.recoveryListing(from: from, to: from.addingTimeInterval(daySeconds), retentionDays: test.days,
                                         purgeBefore: test.purge == true ? end.addingTimeInterval(1) : nil,
                                         deleting: test.deleting == true ? [meta.id] : [], includeExpiring: test.unavailable != true,
                                         preservingPending: test.keepPending == true, now: now)
    #expect(list.expiring.map(\.recording.id) == (test.show ? [meta.id] : []), "\(test.name)")
    if let due = list.expiring.first {
      #expect(due.deadline == now.addingTimeInterval(test.left), "\(test.name)")
      #expect(due.recording.start == meta.t_start)
    }
    if test.today == true { #expect(list.recordings.map(\.id) == [meta.id]) }
  }
}

#if DEBUG
@Test func recoveryExpiryChecksOnlyTheFailedAudioAndWithdrawsItWhenItChanges() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let today = try #require(AudioPolicy.date("2026-12-18T00:00:00Z"))
  let now = today.addingTimeInterval(3600)
  let end = now.addingTimeInterval(-29 * daySeconds - 3600)
  let audio = try AudioCodec.encode([Float](repeating: 0.2, count: 64000))
  for i in 0..<100 {
    _ = try save(store, end: end.addingTimeInterval(Double(i) * 6), status: .skipped, audio: Data([1]))
  }
  let failed = try save(store, end: end, audio: audio)
  _ = try save(store, end: now.addingTimeInterval(-14 * daySeconds), audio: audio)
  func scan() throws -> RecoveryListing {
    try store.recoveryListing(from: today, to: today.addingTimeInterval(daySeconds), retentionDays: 30,
                               purgeBefore: nil, deleting: [], includeExpiring: true, now: now)
  }
  let first = try scan()
  #expect(first.recordings.isEmpty)
  #expect(first.expiring.map(\.recording.id) == [failed.id])
  #expect(store.metadataReads == 101)
  #expect(store.recoverySegmentReads == 1)
  #expect(try scan().expiring.count == 1)
  #expect(store.metadataReads == 101)
  #expect(store.recoverySegmentReads == 1)
  let recording = try #require(first.expiring.first?.recording)
  let request = recording.request(for: recording.clips)
  let playback = try store.resolveRecoveryPlayback(request)
  #expect(try !store.readSamples(playback.clip.id, meta: playback.meta, selected: playback.clip).isEmpty)
  let file = failed.segments[0].file
  // One complete AAC frame decodes successfully but contains only encoder padding.
  let length = (Int(audio[3] & 3) << 11) | (Int(audio[4]) << 3) | Int(audio[5] >> 5)
  let padding = Data(audio.prefix(length))
  #expect(try AudioCodec.decode(padding).count == 1024)
  try store.writeSegment(padding, file: file, meta: failed)
  #expect(try store.readSamples(file, meta: failed).isEmpty)
  #expect(try scan().expiring.isEmpty)
  try store.writeSegment(Data([1, 2, 3]), file: file, meta: failed)
  #expect(try scan().expiring.isEmpty)
  try store.writeSegment(audio, file: file, meta: failed)
  #expect(try scan().expiring.count == 1)
  try FileManager.default.removeItem(at: store.directory(for: failed).appendingPathComponent(file))
  #expect(try scan().expiring.isEmpty)
  try store.writeSegment(audio, file: file, meta: failed)
  var done = failed
  try done.finishRecovery(at: now)
  try store.updateMetadata(done)
  #expect(try scan().expiring.isEmpty)
  _ = try save(store, end: end, audio: audio, track: .sys)
  #expect(try scan().expiring.isEmpty)
}
#endif
