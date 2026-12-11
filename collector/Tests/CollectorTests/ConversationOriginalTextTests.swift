import AppKit
import CollectorCore
import Testing
@testable import Collector

@MainActor
@Test func originalTranscriptKeepsItsSelectionAndGeometryWhileHighlightingSources() throws {
  let first = "[10:00:00] 我：先量好展柜。"
  let second = "[10:00:02] 对方 1：" + String(repeating: "再核对尺寸。", count: 12)
  let original = "\(first)\r\n\r\n\(second)\n[10:00:08] 我：好\n"
  let text = L10n.transcript(original, lang: .en)
  let ranges = ConversationOriginalText.ranges(in: text, for: [2, 0])
  let firstRange = try #require(ranges[0])
  let secondRange = try #require(ranges[2])
  #expect((text as NSString).substring(with: firstRange) == L10n.transcript(first, lang: .en))
  #expect((text as NSString).substring(with: secondRange) == L10n.transcript(second, lang: .en))

  let view = ConversationOriginalTextView()
  view.setTranscript(text)
  let size = view.transcriptSize(width: 320)
  view.setFrameSize(size)
  let firstRect = try #require(view.sourceRect(for: firstRange))
  let secondRect = try #require(view.sourceRect(for: secondRange))
  #expect(secondRect.minY > firstRect.maxY)
  #expect(secondRect.height > firstRect.height)
  #expect(view.isSelectable && !view.isEditable)

  let selection = NSRange(location: 1, length: NSMaxRange(secondRange) - 2)
  view.setSelectedRange(selection)
  view.setHighlights([firstRange, secondRange], color: .systemTeal)
  #expect(view.selectedRange() == selection)
  #expect(view.transcriptSize(width: 320) == size)
  #expect(view.layoutManager?.temporaryAttribute(.backgroundColor, atCharacterIndex: secondRange.location,
                                                  effectiveRange: nil) != nil)
  view.setHighlights([], color: .clear)
  #expect(view.layoutManager?.temporaryAttribute(.backgroundColor, atCharacterIndex: secondRange.location,
                                                  effectiveRange: nil) == nil)
  #expect(view.string == text)
  #expect(view.selectedRange() == selection)
  #expect(view.transcriptSize(width: 320) == size)
  #expect(view.sourceRect(for: secondRange) == secondRect)
}

@MainActor
@Test func resizingAnOpenTranscriptPreservesTheSelectedOriginal() throws {
  let text = "First check the sample.\n" + String(repeating: "再核对尺寸。 ", count: 12)
  let view = ConversationOriginalTextView()
  view.setTranscript(text)
  let width: CGFloat = 280
  let standard = view.transcriptSize(width: width)
  view.setFrameSize(standard)
  let range = try #require(ConversationOriginalText.ranges(in: text, for: [1])[1])
  view.setSelectedRange(range)
  view.setHighlights([range], color: .systemTeal)

  view.setTranscript(text, fontSize: ReadingTextSize.largest.readingSize)
  let enlarged = view.transcriptSize(width: width)
  view.setFrameSize(enlarged)

  #expect(enlarged.width == standard.width)
  #expect(enlarged.height > standard.height)
  #expect(view.selectedRange() == range)
  #expect(view.layoutManager?.temporaryAttribute(.backgroundColor, atCharacterIndex: range.location,
                                                  effectiveRange: nil) != nil)
  let source = try #require(view.sourceRect(for: range))
  #expect(source.maxY <= enlarged.height)
}
