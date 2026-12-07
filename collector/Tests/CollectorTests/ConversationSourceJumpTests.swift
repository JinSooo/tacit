import AppKit
import Testing
@testable import Collector

@MainActor
@Test func sourceJumpWaitsForAVisibleTarget() async {
  var attempts = 0
  // 这里测的是“等到看得见为止”，不是时限；机器满载时三次 40 毫秒的等待会超过默认的 1 秒（2026-12-07 全量测试里发生过）。
  let reached = await ConversationSourceJump.reach(timeout: .seconds(30), isCurrent: { true },
    scroll: { attempts += 1 }, isVisible: { attempts >= 3 })
  #expect(reached)
  #expect(attempts == 3)
}

@MainActor
@Test func sourceJumpStopsWithoutHighlightingWhenTheTargetNeverAppears() async {
  var attempts = 0
  let reached = await ConversationSourceJump.reach(timeout: .milliseconds(100), isCurrent: { true },
    scroll: { attempts += 1 }, isVisible: { false })
  #expect(!reached)
  #expect(attempts > 0)
}

@MainActor
@Test func sourceJumpDiscardsARequestSupersededWhileScrolling() async {
  var isCurrent = true
  let reached = await ConversationSourceJump.reach(isCurrent: { isCurrent },
    scroll: { isCurrent = false }, isVisible: { true })
  #expect(!reached)
}

@MainActor
@Test func sourceJumpBringsALateOriginalLineIntoTheOuterScrollView() async throws {
  let text = (0..<1_000).map { "Display case note \($0)." }.joined(separator: "\n")
  let ranges = ConversationOriginalText.ranges(in: text, for: [0, 900])
  let first = try #require(ranges[0])
  let target = try #require(ranges[900])
  let original = ConversationOriginalTextView()
  original.setTranscript(text)
  let size = original.transcriptSize(width: 320)
  original.frame = CGRect(origin: CGPoint(x: 0, y: 100), size: size)
  let document = NSView(frame: CGRect(x: 0, y: 0, width: size.width, height: size.height + 200))
  document.addSubview(original)
  let scroll = NSScrollView(frame: CGRect(x: 0, y: 0, width: 320, height: 240))
  scroll.documentView = document
  await original.scrollToSource(first, animated: false)
  #expect(original.isSourceVisible(first))
  #expect(!original.isSourceVisible(target))

  let reached = await ConversationSourceJump.reach(isCurrent: { true },
    scroll: { await original.scrollToSource(target, animated: false) },
    isVisible: { original.isSourceVisible(target) })
  #expect(reached)
  #expect(original.isSourceVisible(target))
}

@MainActor
@Test func sourceJumpAcceptsATargetThatAppearsAfterASlowScroll() async {
  // The first scroll outlasts the whole timeout, as a long layout on a busy Mac can.
  let reached = await ConversationSourceJump.reach(timeout: .milliseconds(50), isCurrent: { true },
    scroll: { try? await Task.sleep(for: .milliseconds(120)) }, isVisible: { true })
  #expect(reached)
}
