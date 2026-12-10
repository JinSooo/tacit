import Foundation
import Testing
@testable import CollectorCore

private struct LanguageFixtures: Decodable {
  // Hub applies relisten_application before returning readable turns to the Mac viewer.
  struct Example: Decodable {
    let name: String
    let segments: [ConversationLanguage.Segment]
    let expected: ConversationLanguage.Plan
  }

  let thresholds: [String: Int64]
  let cases: [Example]
  struct Outcome: Decodable {
    let name: String
    let main: String
    let original: String
    let originalLanguage: String?
    let text: String
    let language: String?
    let expected: String
  }
  let relisten_outcome: [Outcome]
}

@Test func conversationLanguageMatchesSharedFixtures() throws {
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/conversation-language.json").standardizedFileURL
  let fixture = try JSONDecoder().decode(LanguageFixtures.self, from: Data(contentsOf: url))
  typealias Thresholds = ConversationLanguage.Thresholds
  #expect(fixture.thresholds == [
    "minMainSpeechMs": Thresholds.minMainSpeechMs,
    "minMainSharePercent": Thresholds.minMainSharePercent,
    "maxUnknownSharePercent": Thresholds.maxUnknownSharePercent,
    "maxMinoritySharePercent": Thresholds.maxMinoritySharePercent,
    "maxShortSegmentMs": Thresholds.maxShortSegmentMs,
    "maxConnectedGapMs": Thresholds.maxConnectedGapMs,
  ])
  for example in fixture.cases {
    #expect(ConversationLanguage.plan(example.segments) == example.expected, Comment(rawValue: example.name))
  }
  for example in fixture.relisten_outcome {
    let expected: RelistenOutcome = example.expected == "replace"
      ? .replace(example.text.trimmingCharacters(in: .whitespacesAndNewlines)) : .collapse
    #expect(RelistenOutcome.classify(text: example.text, language: example.language, main: example.main) == expected,
            Comment(rawValue: example.name))
  }
}

@Test func audioMetadataDecodesBeforeRelistenIndexExisted() throws {
  let previous = Data("""
  {"id":"01KBZAAAAA0000000000000001","t_start":"2026-12-10T10:00:00Z","t_end":"2026-12-10T10:00:20Z",
   "segments":[{"file":"mic-0001.enc","track":"mic","t_start":"2026-12-10T10:00:00Z","t_end":"2026-12-10T10:00:12Z","dbfs":-22}],
   "meeting_apps":[],"status":"done","updated_at":"2026-12-10T10:01:00Z","saved_transcript_id":"01KBZAAAAA0000000000000002"}
  """.utf8)
  let decoded = try AudioMetadata.decode(previous)
  #expect(decoded.relisten == nil)
  #expect(decoded.status == .done)
  #expect(decoded.saved_transcript_id == "01KBZAAAAA0000000000000002")
  #expect(decoded.segments.first?.file == "mic-0001.enc")
}
