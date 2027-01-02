import Foundation
import Testing
import CollectorCore

@Test func familiarVoiceUsesSharedRecognitionRules() throws {
  struct Selection: Decodable {
    let anchor, count: Int
    let frames, indices: [Int]
  }
  struct Match: Decodable { let scores: [Double]; let best: Int? }
  struct Directory: Decodable {
    struct Query: Decodable { let query: String; let indices: [[Int]] }
    let namesNewestFirst: [String]
    let queries: [Query]
    let searchStartsAt: Int
  }
  struct Fixture: Decodable { let selection: [Selection]; let matches: [Match]; let directory: Directory }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/speaker-recognition.json")
  let cases = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: file))
  let names = cases.directory.namesNewestFirst
  #expect(cases.directory.searchStartsAt == FamiliarVoice.searchStartsAt)
  for test in cases.directory.queries {
    let groups = FamiliarVoice.directory(Array(names.indices), query: test.query) { names[$0] }
    #expect(groups.map(\.samples) == test.indices)
  }
  for test in cases.selection {
    let plan = FamiliarVoice.selection(anchor: test.anchor, frames: test.frames)
    #expect(plan.map(\.index) == test.indices)
    #expect(plan.reduce(0) { $0 + $1.count } == test.count)
    if !plan.isEmpty { #expect(plan.contains { $0.index == test.anchor && $0.count >= 8000 }) }
  }
  func vector(_ score: Double) -> [Float] {
    [Float(score), Float(sqrt(1 - score * score))] + [Float](repeating: 0, count: 510)
  }
  for test in cases.matches {
    let index = FamiliarVoice.closest(to: vector(1), among: Array(test.scores.indices),
      name: { String($0) }, embedding: { vector(test.scores[$0]) })
    #expect(index == test.best)
  }
  #expect(FamiliarVoice.closest(to: vector(1), among: [0.88, 0.89], name: { _ in "同名" }, embedding: vector) == 0.89)
  for invalid: [Float] in [[], [1], Array(repeating: 0, count: 512), Array(repeating: .nan, count: 512)] {
    #expect(FamiliarVoice.unit(invalid) == nil)
    #expect(FamiliarVoice.closest(to: invalid, among: [0.91], name: { _ in "A" }, embedding: vector) == nil)
  }
}
