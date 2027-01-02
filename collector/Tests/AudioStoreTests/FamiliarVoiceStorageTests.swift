import CollectorCore
import Foundation
import Testing
@testable import AudioStore

@Suite struct FamiliarVoiceStorageTests {
  typealias Fixture = SegmentDeleteMacTests.Recording
  let embedding: [Float] = [1] + Array(repeating: 0, count: 511)
  let lines = [0..<32000, 32000..<64000, 64000..<96000]

  func excerpt(_ f: Fixture, numbers: [Int] = [2, 2, 2], sensitivity: String = "normal",
               redactions: Int = 0, days: Int = 7) throws -> VoiceExcerpt? {
    let body = numbers.enumerated().map { "[01:02:0\($0.offset)] 对方 \($0.element)：虚构例句" }.joined(separator: "\n")
    let object: [String: Any] = ["id": try #require(f.meta.saved_transcript_id), "device": "local", "source": "mac.audio",
      "t_start": f.meta.t_start, "t_end": try #require(f.meta.t_end), "source_ref": f.meta.id,
      "sensitivity": sensitivity, "redactions": redactions, "body": body]
    let record = try HubJSON.decoder().decode(HistoryRecord.self, from: JSONSerialization.data(withJSONObject: object))
    return try f.store.voiceExcerpt(record: record, anchor: 1, devices: ["local"], days: days, purge: nil,
                                    deleting: [], now: f.start.addingTimeInterval(2 * 86400))
  }

  @Test func excerptsRespectOriginalBoundariesAndPrivacy() throws {
    let f = try Fixture()
    try f.index(lines)
    let voice = try #require(try excerpt(f))
    #expect(voice.seconds == 6 && voice.participant == "2")
    #expect(try voice.samples == Array(f.store.readSamples("mic-0001.enc", meta: f.meta).prefix(96000)))
    #expect(try excerpt(f, numbers: [1, 2, 2]) == nil)
    #expect(try excerpt(f, sensitivity: "private") == nil)
    #expect(try excerpt(f, redactions: 1) == nil)
    #expect(try excerpt(f, days: 1) == nil)
    #expect(throws: AudioError.self) { try f.store.rememberVoice(voice, name: "小满", embedding: []) }
    #expect(throws: AudioError.self) { try f.store.rememberVoice(voice, name: "对方 3", embedding: embedding) }
    #expect(try f.store.savedVoices().isEmpty)
  }

  @Test func overlappingSourceFramesCannotCountTwice() throws {
    let f = try Fixture()
    try f.index([0..<32000, 31000..<63000, 64000..<96000])
    #expect(try excerpt(f) == nil)
  }

  @Test func encryptedReferenceSurvivesExpiryButNotSourceDeletion() throws {
    let f = try Fixture()
    try f.index(lines)
    let voice = try #require(try excerpt(f))
    try f.store.rememberVoice(voice, name: "小满", embedding: embedding)
    try f.store.rememberVoice(voice, name: "小满", embedding: embedding)
    let file = f.store.root.appendingPathComponent("familiar-\(f.meta.id).enc")
    let bytes = try Data(contentsOf: file)
    #expect(bytes.range(of: Data("小满".utf8)) == nil)
    let later = f.start.addingTimeInterval(10 * 86400)
    _ = try f.store.cleanup(now: later, retentionDays: 7)
    #expect(try !f.disk.exists(f.disk.directory))
    let reopened = try f.reopen()
    let rows = try reopened.savedVoices()
    #expect(rows.map(\.name) == ["小满"])
    #expect(try FamiliarVoice.closest(to: embedding, among: rows, name: \.name, embedding: \.vector)?.id == #require(rows.first).id)
    let saved = try #require(rows.first)
    func edit(_ old: String, _ new: String?, _ device: String = "local") throws {
      try reopened.editVoice(saved.id, devices: [device], expected: old, replacement: new)
    }
    #expect(throws: (any Error).self) { try edit("小满", "我") }
    #expect(throws: (any Error).self) { try edit("小满", "夏至", "other") }
    try edit("小满", "夏至")
    #expect(throws: (any Error).self) { try edit("小满", "麦冬") }
    #expect(throws: (any Error).self) { try edit("小满", nil) }
    let renamed = try #require(try f.reopen().savedVoices().first)
    #expect(renamed.name == "夏至" && renamed.vector == saved.vector && renamed.id == saved.id)
    #expect(try Data(contentsOf: file).range(of: Data("夏至".utf8)) == nil)
    #expect(throws: (any Error).self) { try reopened.rememberVoice(voice, name: "小满", embedding: embedding) }
    let deleted = try reopened.cleanup(now: later, retentionDays: 7, deleting: [f.meta.id])
    #expect(deleted.contains(f.meta.id))
    #expect(throws: (any Error).self) { try edit("夏至", "忘记后") }
    #expect(try !f.disk.exists(file))
    #expect(try f.reopen().savedVoices().isEmpty)
  }

  @Test func forgetLeavesAudioAndCommittedCutRevokesTheOldReference() throws {
    let f = try Fixture()
    try f.index(lines)
    let voice = try #require(try excerpt(f))
    try f.store.rememberVoice(voice, name: "小满", embedding: embedding)
    let first = try #require(try f.store.savedVoices().first)
    let file = f.store.root.appendingPathComponent("familiar-\(f.meta.id).enc")
    let interrupted = file.appendingPathExtension("next")
    try FileManager.default.copyItem(at: file, to: interrupted)
    try f.store.editVoice(first.id, devices: ["local"], expected: first.name, replacement: nil)
    #expect(!FileManager.default.fileExists(atPath: interrupted.path))
    try f.store.editVoice(first.id, devices: ["local"], expected: first.name, replacement: nil)
    #expect(try f.reopen().savedVoices().isEmpty)
    #expect(try excerpt(f)?.samples == voice.samples)
    try f.store.rememberVoice(voice, name: "小满", embedding: embedding)
    _ = try f.cutIntoPieces(lines, cut: 2_000_000..<4_000_000, peer: SegmentDeleteMacTests.Peer())
    #expect(try f.reopen().savedVoices().isEmpty)
    #expect(throws: (any Error).self) { try f.store.rememberVoice(voice, name: "小满", embedding: embedding) }
  }
}
