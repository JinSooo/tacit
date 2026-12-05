import Foundation
import Testing
@testable import Collector

struct EnsoGeometryFixtureTests {
  @Test func standardOutlineMatchesSharedGeometry() throws {
    struct Fixture: Decodable {
      struct Sample: Decodable { let index: Int; let x, y: CGFloat }
      let center: [CGFloat]
      let radius, startAngle, sweep, tilt, squash: CGFloat
      let widths, drift, dryStreaks: [[CGFloat]]
      let outlineCount: Int
      let outlineSamples: [Sample]
    }
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/enso-geometry.json").standardizedFileURL
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: file))
    #expect([Enso.center.x, Enso.center.y] == fixture.center)
    #expect(Enso.radius == fixture.radius)
    #expect(Enso.startAngle == fixture.startAngle)
    #expect(Enso.sweep == fixture.sweep)
    #expect(Enso.tilt == fixture.tilt)
    #expect(Enso.squash == fixture.squash)
    #expect(Enso.widths.map { [$0.0, $0.1] } == fixture.widths)
    #expect(Enso.drift.map { [$0.0, $0.1] } == fixture.drift)
    #expect(Enso.dryStreaks.map { [$0.at, $0.from, $0.to, $0.width] } == fixture.dryStreaks)

    let outline = try #require(Enso.outlines().first)
    try #require(outline.count == fixture.outlineCount)
    for sample in fixture.outlineSamples {
      let point = outline[sample.index]
      #expect(abs(point.x - sample.x) <= 0.05, "x at \(sample.index)")
      #expect(abs(point.y - sample.y) <= 0.05, "y at \(sample.index)")
    }
  }
}
