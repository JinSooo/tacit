import AppKit
import SwiftUI
import Testing
@testable import Collector

// Exercise the real child panel without activating the user's window or stealing focus.
@MainActor private final class SettingsTestWindow: NSWindow {
  override var isKeyWindow: Bool { true }
}

@MainActor private func makeHelpWindow() -> (NSWindow, HelpBubbleAnchor) {
  _ = NSApplication.shared
  let size = NSRect(x: -4000, y: -4000, width: 320, height: 180)
  let window = SettingsTestWindow(contentRect: size, styleMask: .borderless, backing: .buffered, defer: false)
  window.appearance = NSAppearance(named: .aqua)
  let anchor = HelpBubbleAnchor(frame: NSRect(x: 24, y: 48, width: 22, height: 22))
  window.contentView?.addSubview(anchor)
  return (window, anchor)
}

@MainActor @Test func openSettingsHelpFollowsAppearanceChanges() async throws {
  let (window, anchor) = makeHelpWindow()
  defer { anchor.hide() }
  let text = AnyView(Text("Garden notes"))
  anchor.update(content: text, onDismiss: {})
  let panel = try #require(window.childWindows?.first)
  for appearance in [NSAppearance.Name.darkAqua, .aqua] {
    window.appearance = NSAppearance(named: appearance)
    anchor.update(content: text, onDismiss: {})
    #expect(panel.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == appearance)
    #expect(window.childWindows?.first === panel)
  }
}

@MainActor @Test func settingsHelpFitsShortHintsAndWrapsLongOnes() throws {
  let (window, anchor) = makeHelpWindow()
  defer { anchor.hide() }
  func size(_ text: String) throws -> NSSize {
    anchor.update(content: AnyView(SettingsHelpContent(text: text, close: {})), onDismiss: {})
    return try #require(window.childWindows?.first).frame.size
  }
  let short = try size("关闭后，本次记录会继续。")
  let long = try size("The current recording will continue until you stop it. You can change this setting again later.")
  #expect(short.width < 215)
  #expect(long.width > short.width && long.width <= 265)
  #expect(long.height > short.height)
  #expect(try size("更短的提示。").width < short.width)
}

@MainActor @Test(arguments: [true, false]) func clippingHelpFinishesTheViewUpdateBeforeDismissing(clipsToBounds: Bool) async throws {
  let (window, anchor) = makeHelpWindow()
  defer { anchor.hide() }
  anchor.clipsToBounds = clipsToBounds
  let text = AnyView(Text("Garden notes"))
  var dismissals = 0
  func update(at x: CGFloat) {
    anchor.setFrameOrigin(NSPoint(x: x, y: 48))
    anchor.update(content: text) { dismissals += 1 }
  }

  update(at: 24)
  let panel = try #require(window.childWindows?.first)
  update(at: 400)
  #expect(anchor.bounds.intersection(anchor.visibleRect).isEmpty)
  #expect(dismissals == 0)
  update(at: 24)
  await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
  #expect(window.childWindows?.first === panel)
  #expect(dismissals == 0)

  update(at: 400)
  #expect(dismissals == 0)
  await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
  #expect(dismissals == 1)
  #expect(window.childWindows?.isEmpty != false)
}
