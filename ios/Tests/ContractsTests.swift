import XCTest
@testable import Tacit

final class ContractsTests: XCTestCase {
  private func fixture(_ name: String) throws -> Data {
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: "json"))
    return try Data(contentsOf: url)
  }

  func testPhoneDecisions() throws {
    struct Contract: Decodable {
      struct Prompt: Decodable { let talks: Int; let seconds: Double; let ask: Bool }
      struct Entry: Decodable { let seconds: Double; let admit: Bool }
      struct Group: Decodable { let gapMs: Double; let sameSession, join: Bool }
      struct Expiry: Decodable { let ageMs: Double; let days: Int; let remove: Bool }
      let prompt: [Prompt]
      let entry: [Entry]
      let grouping: [Group]
      let retention: [Expiry]
    }
    let rules = try JSONDecoder().decode(Contract.self, from: fixture("phone-recording"))
    for row in rules.prompt { XCTAssertEqual(PhonePolicy.ask(row.talks, row.seconds), row.ask) }
    for row in rules.entry { XCTAssertEqual(PhonePolicy.admit(row.seconds), row.admit) }
    for row in rules.grouping { XCTAssertEqual(PhonePolicy.joins(row.gapMs / 1000, sameSession: row.sameSession), row.join) }
    for row in rules.retention { XCTAssertEqual(PhonePolicy.expired(age: row.ageMs / 1000, days: row.days), row.remove) }
  }

  func testPendingAudioMatchesTheSharedPhoneWarningWindow() throws {
    struct Cases: Decodable {
      struct Row: Decodable { let ageMs: Int; let days: Int; let warn: Bool }
      let expirationWarnings: [Row]
    }
    let cases = try JSONDecoder().decode(Cases.self, from: fixture("phone-recording"))
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    for row in cases.expirationWarnings {
      let book = Daybook(days: row.days, queuedStarts: [start])
      let now = start.addingTimeInterval(Double(row.ageMs) / 1000)
      XCTAssertEqual(book.recordingExpiry(at: now)?.isDue(at: now) == true, row.warn, "\(row.days) days at \(row.ageMs) ms")
    }
  }

  func testVoiceConsolidation() throws {
    struct Sample: Decodable {
      struct Voice: Decodable { let local: String; let seconds: Double; let centroid: [Float] }
      let speakers: [Voice]
      let groups: [[String]]
      let unnumbered: [String]
    }
    let samples = try JSONDecoder().decode([Sample].self, from: fixture("speaker-consolidation"))
    for sample in samples {
      let speakers = sample.speakers.map {
        LocalSpeaker(local: $0.local, track: .mic, seconds: $0.seconds, centroid: $0.centroid,
                     weightedSum: $0.centroid.map { Double($0) })
      }
      let combined = WorkerLogic.consolidate(speakers)
      let numbered = sample.speakers.filter { $0.seconds >= 6 }.map { combined[$0.local] ?? $0.local }
      let actual = Dictionary(grouping: sample.speakers.map(\.local)) { combined[$0] ?? $0 }
      XCTAssertEqual(Set(actual.values.map { $0.sorted() }),
                     Set(sample.groups.map { $0.sorted() }))
      XCTAssertEqual(Set(actual.filter { !numbered.contains($0.key) }.values.joined()), Set(sample.unnumbered))
    }
  }

  func testMusicDecisions() throws {
    struct Row: Decodable {
      let probabilities: [Int: Float]
      let music: Bool
      let samples: Int?
      let canTag: Bool?
    }
    let rows = try JSONDecoder().decode([Row].self, from: fixture("audio-music-policy"))
    for row in rows {
      if let samples = row.samples {
        XCTAssertEqual(MusicTaggingPolicy.acceptedSamples.contains(samples), row.canTag)
      }
      XCTAssertEqual(MusicTaggingPolicy.isMusic(row.probabilities), row.music)
    }
  }

  func testSecretsRemovedFromTranscripts() throws {
    // Screen and clipboard fixtures do not apply to the microphone-only app.
    struct Cases: Decodable {
      struct Row: Decodable { let input, text: String; let count: Int }
      let strings: [Row]
    }
    let samples = try JSONDecoder().decode(Cases.self, from: fixture("redaction"))
    for (i, row) in samples.strings.enumerated() {
      let result = RecordRedaction.string(row.input)
      XCTAssertTrue(result.text == row.text && result.count == row.count, "redaction case \(i)")
    }
  }
}
