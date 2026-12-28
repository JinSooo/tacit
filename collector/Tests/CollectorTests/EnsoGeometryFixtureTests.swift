import SwiftUI
import Testing
@testable import Collector

struct EnsoGeometryFixtureTests {
  @Test func printedAndCompactMarksUseTheSharedContour() throws {
    struct Fixture: Decodable {
      let curves, compact, spine: [[Int]]
      let nib: CGFloat
      let viewBox: [CGFloat]
    }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/enso-geometry.json").standardizedFileURL
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    #expect(Enso.curves(.standard) == fixture.curves)
    #expect(Enso.curves(.compact) == fixture.compact)
    #expect(Enso.spine == fixture.spine)
    #expect(Enso.nib == fixture.nib)
    let box = Enso.viewBox
    #expect([box.minX, box.minY, box.width, box.height] == fixture.viewBox)
  }

  @Test func theSweepStartsInTheOpeningWithoutUncoveringTheTail() {
    let finished = EnsoPen.mask(0.999).cgPath
    let joined = EnsoPen.mask(0.04)
    #expect(joined.contains(Enso.landing))
    #expect(!joined.contains(CGPoint(x: 55, y: 87)))
    #expect(!EnsoPen.mask(0.5).contains(CGPoint(x: 68, y: 79)))
    for style in [Enso.Style.standard, .compact] {
      let shape = Enso.path(style)
      #expect(Enso.viewBox.contains(shape.boundingBoxOfPath))
      #expect(shape.contains(Enso.landing))
      // A hole here would leave a flash when the writing mask is removed.
      let missing = shape.subtracting(finished)
      #expect(missing.isEmpty)
    }
  }
}
