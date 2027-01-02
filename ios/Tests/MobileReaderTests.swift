import SwiftUI
import UIKit
import XCTest
@testable import Tacit

final class MobileReaderTests: XCTestCase {
  private func sentence(_ text: String) -> SpokenLine {
    SpokenLine(id: UUID(), start: Date(timeIntervalSince1970: 12_345), duration: 1,
               cluster: "sample", me: true, originalText: text)
  }

  func testPhoneSearchResolvesLaterRowsAndDropsStaleHits() throws {
    let talks = (0..<80).map { index in
      Conversation(id: UUID(), session: UUID(), lines: [sentence(index.isMultiple(of: 2) ? "小桥" : "第 \(index) 段纸船")],
                   admitted: true)
    }
    let book = Daybook(revision: 3, talks: talks)
    let results = try XCTUnwrap(PhoneSearchResults(book: book, needle: "纸"))
    let row = results.runs[1][1]
    XCTAssertEqual(row.resolve(in: book.talks)?.id, talks[35].id)
    XCTAssertEqual(results.runs.flatMap { $0.map(\.id) }, book.search("纸").map(\.id))
    XCTAssertNil(row.resolve(in: Array(talks.dropFirst())))
    XCTAssertNil(row.resolve(in: Array(talks.prefix(3))))
    XCTAssertNil(results.current(query: "桥", revision: 3))
    XCTAssertNil(results.current(query: "纸", revision: 4))
    XCTAssertNotNil(results.current(query: "纸", revision: 3))
  }

  func testPhoneSearchNeverShowsAnUnpublishedPreview() throws {
    var hidden = Conversation(id: UUID(), session: UUID(), lines: [sentence("窄巷入口")])
    XCTAssertTrue(hidden.transcript.isEmpty)
    var visible = sentence("公园入口")
    visible.previouslyPublished = true
    hidden.lines.append(visible)
    let book = Daybook(talks: [hidden])
    let results = try XCTUnwrap(PhoneSearchResults(book: book, needle: "入口"))
    let first = try XCTUnwrap(results.runs.first?.first?.hit)
    XCTAssertEqual(first.count, 1)
    XCTAssertEqual(first.line.id, visible.id)
    XCTAssertTrue(try XCTUnwrap(PhoneSearchResults(book: book, needle: "窄巷")).isEmpty)
  }

  func testLaterRunUsesLocalActionOffsetsAcrossNativeRows() {
    let lines = (0..<20).map { sentence("第 \($0) 句") }
    let native = lines[10]
    let runs = ReaderRun.split(lines, limit: 8) { $0.id != native.id }
    XCTAssertEqual(runs.map(\.count), [8, 2, 1, 8, 1])
    XCTAssertEqual(runs.map(\.inline), [true, true, false, true, true])
    XCTAssertEqual(runs[1][1].id, lines[9].id)
    XCTAssertEqual(runs[2].id, native.id)
    XCTAssertEqual(runs[3][0].id, lines[11].id)
    XCTAssertEqual(runs[4].id, lines.last?.id)
  }

  func testRulerCanLandOnAnUnmountedRowInsideAnyGroup() throws {
    let day = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_780_000_000))
    let entries = (0..<27).reversed().map { offset -> TimelineEntry in
      let time = day.addingTimeInterval(6.5 * 3600 + Double(offset) * 1200)
      let line = SpokenLine(id: UUID(), start: time, duration: 1, cluster: "walk", me: true, originalText: "小桥")
      return .recording(Conversation(id: UUID(), session: UUID(), lines: [line]))
    }
    let scale = try XCTUnwrap(TimelineScale(date: day, intervals: [], entries: entries))
    XCTAssertEqual(scale.nearest(to: 0)?.id, entries.last?.id)
    XCTAssertEqual(scale.points.count, entries.count)
    let ordinary = ReaderRun.timeline(entries, isolating: nil, typeSize: .large)
    let enlarged = ReaderRun.timeline(entries, isolating: nil, typeSize: .accessibility1)
    XCTAssertEqual(ordinary.flatMap { $0 }.map(\.id), entries.map(\.id))
    XCTAssertEqual(enlarged.flatMap { $0 }.map(\.id), entries.map(\.id))
    XCTAssertGreaterThan(ordinary[0].count, enlarged[0].count)
    XCTAssertTrue(ordinary.dropFirst().allSatisfy { $0.count <= 8 })
    XCTAssertTrue(enlarged.allSatisfy { $0.count <= 8 })
    for point in scale.points {
      let runs = ReaderRun.timeline(entries, isolating: point.id, typeSize: .large)
      let landing = try XCTUnwrap(runs.first { $0.id == point.id })
      XCTAssertEqual(landing.first?.id, point.id)
      XCTAssertEqual(landing.count, 1)
      XCTAssertEqual(runs.flatMap { $0 }.map(\.id), entries.map(\.id))
      XCTAssertTrue(runs.allSatisfy { $0.count <= 8 && $0.inline })
    }
  }

  @MainActor func testDragCancelsPendingRulerCorrectionsUntilAnotherSelection() {
    let landing = TimelineLanding()
    let first = TimelineEntry.ID.recording(UUID())
    let last = TimelineEntry.ID.message(UUID())
    landing.target = last
    landing.phaseChanged(.animating)
    landing.align(last)
    XCTAssertEqual(landing.position.viewID(type: TimelineEntry.ID.self), last)
    landing.phaseChanged(.interacting)
    landing.phaseChanged(.idle)
    XCTAssertNil(landing.target)
    landing.position = ScrollPosition(id: first)
    landing.align(last)
    XCTAssertEqual(landing.position.viewID(type: TimelineEntry.ID.self), first)
    landing.target = last
    landing.align(last)
    XCTAssertEqual(landing.position.viewID(type: TimelineEntry.ID.self), last)
    landing.phaseChanged(.tracking)
    XCTAssertNil(landing.target)
  }

  @MainActor func testRulerHighlightDoesNotDependOnReceivingReaderHeights() throws {
    let phone = Phone()
    let talk = Conversation(id: UUID(), session: UUID(), lines: [sentence("北门集合")], admitted: true)
    let message = WeChatEntry(id: UUID(), wireID: "sample", start: talk.start, sourceRef: "sample",
                              chat: "步道小组", sender: "小桐", fromMe: false, group: true,
                              body: "记得带地图。", redactions: 0, isPrivate: false)
    // No live NSH surface or scroll view. A jump must still mark this run
    // while its actions are unavailable, including a slow first measurement.
    func snapshot(_ item: ReaderItem, target: TimelineEntry.ID?) throws -> Data {
      let view = ReaderItems(items: [item], target: target)
        .environment(phone).frame(width: 320).background(Color.white)
      return try XCTUnwrap(ImageRenderer(content: view).uiImage?.pngData())
    }
    for item in [ReaderItem.recording(ReaderTalk(talk: talk)), .message(message)] {
      let plain = try snapshot(item, target: nil)
      XCTAssertEqual(try snapshot(item, target: .recording(UUID())), plain)
      XCTAssertNotEqual(try snapshot(item, target: item.id), plain)
    }
  }

  func testRulerKeepsTheLastTimeInViewAfterLateLineWrapping() {
    // A jump to the 10,000th entry initially left only 34 of 74 points
    // visible after the preceding groups finished measuring.
    let clipped = CGRect(x: 0, y: -716, width: 362, height: 750)
    XCTAssertEqual(TimelineLanding.correction(height: 74, viewport: clipped), TimelineLanding.anchor)
    XCTAssertNil(TimelineLanding.correction(height: 74, viewport: clipped.offsetBy(dx: 0, dy: 104)))
    XCTAssertNil(TimelineLanding.correction(height: 146, viewport: CGRect(x: 0, y: -664, width: 362, height: 874)))
    XCTAssertEqual(TimelineLanding.correction(height: 950, viewport: CGRect(x: 0, y: 44, width: 362, height: 750)), .top)
    XCTAssertNil(TimelineLanding.correction(height: 950, viewport: CGRect(x: 0, y: 0, width: 362, height: 750)))
    XCTAssertNil(TimelineLanding.correction(height: 74, viewport: nil))
  }

  func testAPlaybackControlReservesItsWholeHitAreaInEveryPassage() throws {
    var line = sentence("第一句")
    let turn = TranscriptParagraph(speaker: .me, lines: [line], text: "第一句")
    let row = try XCTUnwrap(TranscriptReadingRow.paragraph(turn).readerRow(gap: 20))
    XCTAssertEqual(row.top, 20 + 48 + 4)
    XCTAssertEqual(row.bottom, 4)
    XCTAssertNil(TranscriptReadingRow.original(line).readerRow(gap: 20))
    line.hasAudio = false
    let silent = TranscriptParagraph(speaker: .me, lines: [line], text: "第一句")
    XCTAssertEqual(TranscriptReadingRow.paragraph(silent).readerRow(gap: 20)?.top, 20 + 32 + 4)
    let group = TranscriptParagraph(speaker: .me, lines: [line, sentence("第二句")], text: "第一句，第二句")
    XCTAssertEqual(TranscriptReadingRow.paragraph(group).readerRow(gap: 20)?.top, row.top)
    XCTAssertNil(TranscriptReadingRow.audio(line).readerRow(gap: 20))
  }

  @MainActor func testLongTranscriptKeepsAnIndependentDestinationAndFullCopy() throws {
    let text = (0..<1801).map { $0 == 1618 ? "🧭临时证在门房领取。\n明早九点。" : "第 \($0) 句。" }
    let lines = text.map { sentence($0) }
    let anchor = lines[1618].id
    let runs = ReaderRun.split(lines) { $0.id != anchor }
    XCTAssertEqual(runs.flatMap { $0 }.map(\.id), lines.map(\.id))
    XCTAssertTrue(runs.allSatisfy { (1...16).contains($0.count) })
    XCTAssertEqual(runs.first { $0.id == anchor }?.count, 1)
    XCTAssertEqual(runs.first { $0.id == anchor }?.inline, false)

    let preview = try XCTUnwrap(TranscriptPreview(summary: "摘要", paragraphs: text.map { ("我", $0) }))
    XCTAssertEqual(preview.first, "摘要")
    XCTAssertEqual(preview.turns[1618].text, text[1618])
    let expected = text.map { "我\n" + $0 }.joined(separator: "\n\n")
    XCTAssertEqual(Array(preview.whole.utf8), Array(expected.utf8))
    // Exercise UIKit without writing to the user's general pasteboard.
    let board = UIPasteboard.withUniqueName()
    defer { UIPasteboard.remove(withName: board.name) }
    copyTranscript(preview.whole, to: board)
    let actual = try XCTUnwrap(board.string)
    XCTAssertEqual(Array(actual.utf8), Array(expected.utf8))
  }

  func testSearchRangesReferenceUTF16AndNeverCarryIdentifiers() throws {
    let line = sentence("🧭A北门A北门")
    let text = try XCTUnwrap(line.originalText)
    let row = ReaderRow(kind: "match", text: text, marks: ReaderRow.ranges(in: text, for: "a北门"))
    XCTAssertEqual(row.marks, [[2, 5], [5, 8]])
    XCTAssertEqual(ReaderRow.ranges(in: line.originalText ?? "", for: ""), [])
    XCTAssertEqual(row.fields(4)["key"] as? String, "4")
    let bytes = try JSONSerialization.data(withJSONObject: row.fields(4))
    XCTAssertFalse(String(decoding: bytes, as: UTF8.self).contains(line.id.uuidString))
  }

  @MainActor func testWeChatOnlySharesTheDisplayNameExcerptAndMarks() throws {
    let entry = WeChatEntry(id: UUID(), wireID: "placeholder-wire-id", start: Date(),
                            sourceRef: "placeholder-ref", chat: "北门小组", sender: "小桐", fromMe: false,
                            group: true, body: "🧭在北门等。", redactions: 0, isPrivate: true)
    let row = ReaderItem.message(entry).row(phone: Phone(), typeSize: .large, query: "北门")
    XCTAssertEqual(row.sources, ["ios.wechat"])
    XCTAssertEqual(row.marks, [[3, 5]])
    XCTAssertEqual(row.titleMarks, [[0, 2]])
    XCTAssertEqual(row.byline, "小桐 · " + words("私密", "Private"))
    let bytes = try JSONSerialization.data(withJSONObject: row.fields(1))
    let payload = String(decoding: bytes, as: UTF8.self)
    for identifier in [entry.wireID, entry.sourceRef, entry.id.uuidString] {
      XCTAssertFalse(payload.contains(identifier))
    }
  }
}
