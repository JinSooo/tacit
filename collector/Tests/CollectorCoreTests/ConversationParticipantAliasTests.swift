import Foundation
import Testing
@testable import CollectorCore

@Test func participantNamesUseTheSharedTranscriptAndValidationCases() throws {
  struct Fixtures: Decodable {
    struct Label: Decodable { let line: String; let number: String? }
    struct Validation: Decodable { let input: String; let normalized: String? }
    struct Root: Decodable { let id: String; let lines: [String] }
    struct Example: Decodable { let anchor: String; let line: Int; let renamed: String?; let summaryLine: String? }
    let labels: [Label]
    let validation: [Validation]
    let roots: [Root]
    let cases: [Example]
  }
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/conversation-participant-alias.json").standardizedFileURL
  let fixture = try JSONDecoder().decode(Fixtures.self, from: Data(contentsOf: url))
  for example in fixture.labels {
    #expect(ConversationParticipantAlias.number(in: example.line) == example.number)
  }
  for example in fixture.validation {
    #expect(ConversationParticipantAlias.normalized(example.input) == example.normalized)
  }
  // Hub owns scope membership and exports names linked to records. The viewer only parses
  // the original line and uses the verified name it got for that record.
  for example in fixture.cases {
    guard let renamed = example.renamed, let root = fixture.roots.first(where: { $0.id == example.anchor }) else { continue }
    #expect(ConversationParticipantAlias.display(root.lines[example.line], name: renamed) == example.summaryLine)
  }
}
