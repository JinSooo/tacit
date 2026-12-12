import Foundation
import XCTest
@testable import Collector

final class ScreenExclusionTests: XCTestCase {
  func testSharedAppAndDomainRules() throws {
    struct Samples: Decodable {
      struct Row: Decodable { let app: String, url: String, skip: Bool }
      let cases: [Row]
    }
    let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/screen-exclusions.json").standardizedFileURL
    let data = try Data(contentsOf: path)
    let rules = try JSONDecoder().decode(ScreenExclusions.self, from: data)
    for row in try JSONDecoder().decode(Samples.self, from: data).cases {
      let skip = rules.blocks(app: row.app) || rules.blocksSite(app: row.app, url: row.url, sawWebArea: true)
      XCTAssertEqual(skip, row.skip, row.url)
    }
    XCTAssertTrue(rules.blocksSite(app: "com.apple.Safari", url: nil, sawWebArea: false))
    XCTAssertTrue(rules.blocksSite(app: "unknown", url: nil, sawWebArea: true))
    XCTAssertFalse(rules.blocksSite(app: "com.example.notes", url: nil, sawWebArea: false))
    XCTAssertFalse(ScreenExclusions().blocksSite(app: "com.apple.Safari", url: nil, sawWebArea: false))
  }

  func testExistingSettingsSurviveRestartAndClosingARuleLeavesNoPlaintext() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = ScreenExclusionStore(directory: dir)
    let rule = try XCTUnwrap(store.update {
      try $0.add(.site, value: "https://Private.Example:443/page?marker=test", now: Date(timeIntervalSince1970: 100))
      try $0.add(.site, value: "private.example")
    }.active.first)
    XCTAssertEqual(rule.value, "private.example")
    XCTAssertEqual(rule.since, 100_000)
    let restored = ScreenExclusionStore(directory: dir)
    XCTAssertEqual(restored.snapshot?.active, [rule])
    XCTAssertThrowsError(try restored.update { try $0.add(.site, value: "https://a:b@private.example") })
    XCTAssertEqual(restored.snapshot?.active, [rule])
    let off = try restored.update { $0.remove(rule, now: Date(timeIntervalSince1970: 120)) }
    XCTAssertTrue(off.active.isEmpty)
    XCTAssertEqual(off.closed.first?.until, 120_000)
    XCTAssertEqual(off.closed.first?.digest, "cbd8cc5db682a4e9b0d2e1f01fed03e54f64762043b5b250e60573745bb646d5")
    let raw = try String(contentsOf: dir.appendingPathComponent("screen-exclusions.json"), encoding: .utf8)
    XCTAssertFalse(raw.contains("private.example"))
    XCTAssertFalse(raw.contains("marker"))
    XCTAssertEqual(ScreenExclusionStore(directory: dir).snapshot, off)
  }

  func testUnreadablePolicyDoesNotBecomeAnEmptyList() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    try Data("{".utf8).write(to: dir.appendingPathComponent("screen-exclusions.json"))
    let store = ScreenExclusionStore(directory: dir)
    XCTAssertNil(store.snapshot)
    XCTAssertThrowsError(try store.update { try $0.add(.app, value: "com.example.notes") })
  }
}
