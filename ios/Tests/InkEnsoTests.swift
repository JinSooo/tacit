import SwiftUI
import XCTest
@testable import Tacit

final class InkEnsoTests: XCTestCase {
  private struct Reference: Decodable {
    let curves, spine: [[Int]]
    let nib: CGFloat
    let viewBox: [CGFloat]
  }

  func testSealAndSweepFollowTheSharedContour() throws {
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "EnsoGeometryFixture", withExtension: "json"))
    let reference = try JSONDecoder().decode(Reference.self, from: Data(contentsOf: url))
    XCTAssertEqual(InkEnso.curves, reference.curves)
    XCTAssertEqual(InkEnso.spine, reference.spine)
    XCTAssertEqual(InkEnso.nib, reference.nib)
    XCTAssertTrue(InkEnso.seal.cgPath.subtracting(InkEnso.sweep(0.999).cgPath).isEmpty)
    let box = InkEnso.viewBox
    XCTAssertEqual([box.minX, box.minY, box.width, box.height], reference.viewBox)
    XCTAssertTrue(box.contains(InkEnso.seal.boundingRect))
    let halfway = InkEnso.sweep(0.5)
    XCTAssertTrue(halfway.contains(InkEnso.landing))
    // The folded edge ends on the lower arc. The space inside it stays open.
    XCTAssertFalse(InkEnso.seal.contains(CGPoint(x: 61, y: 66)))
    let tip = CGPoint(x: 68, y: 79)
    XCTAssertTrue(InkEnso.seal.contains(tip))
    XCTAssertFalse(halfway.contains(tip))
    XCTAssertTrue(InkEnso.sweep(0.96).contains(tip))
  }
}
