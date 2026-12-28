import AppKit
import SwiftUI
import CollectorCore

struct SettingsHelp: View {
  private enum Hover { case outside, waiting, ready, dismissed }

  let topic: String
  let text: String
  @State private var hover = Hover.outside
  @State private var pinned = false
  @State private var dismissedWhileFocused = false
  @FocusState private var focused: Bool

  private var presented: Bool {
    pinned || hover == .ready || (focused && !dismissedWhileFocused)
  }

  var body: some View {
    Button {
      if pinned { close() }
      else { pinned = true }
    } label: {
      PhIcon("info", size: 16)
        .foregroundStyle(Palette.muted)
        .frame(width: 22, height: 22)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .focused($focused)
    .accessibilityLabel(L10n.Settings.aboutSetting(topic))
    .accessibilityHint(text)
    .onHover { hover = $0 ? .waiting : .outside }
    .task(id: hover == .waiting) {
      guard hover == .waiting else { return }
      do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
      if hover == .waiting { hover = .ready }
    }
    .onChange(of: focused) { _, focused in
      if !focused { dismissedWhileFocused = false }
    }
    .background {
      HelpBubble(isPresented: presented, onDismiss: close) {
        SettingsHelpContent(text: text, close: close)
      }
      .allowsHitTesting(false)
    }
  }

  private func close() {
    pinned = false
    if hover != .outside { hover = .dismissed }
    dismissedWhileFocused = focused
  }
}

struct SettingsHelpContent: View {
  let text: String
  let close: () -> Void

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(text).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
      Button(action: close) {
        Image(systemName: "xmark").font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Palette.muted).frame(width: 20, height: 20).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(L10n.Settings.close)
    }
    .font(.system(size: TextSize.body))
    .padding(14)
    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Radius.group, style: .continuous))
  }
}

/// An anchored child window leaves AppKit's key-view loop in the settings window.
private struct HelpBubble<Content: View>: NSViewRepresentable {
  let isPresented: Bool
  let onDismiss: () -> Void
  @ViewBuilder let content: () -> Content

  func makeNSView(context: Context) -> HelpBubbleAnchor { HelpBubbleAnchor() }

  func updateNSView(_ anchor: HelpBubbleAnchor, context: Context) {
    anchor.update(content: isPresented ? AnyView(content()) : nil, onDismiss: onDismiss)
  }

  static func dismantleNSView(_ anchor: HelpBubbleAnchor, coordinator: ()) { anchor.hide() }
}

final class HelpBubbleAnchor: NSView {
  private final class Panel: NSPanel {
    var dismissHelp: (() -> Void)?
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
  }

  private var content: AnyView?
  private var onDismiss: (() -> Void)?
  private var panel: Panel?
  private var monitor: Any?
  private var clipViews: [NSClipView] {
    sequence(first: self as NSView, next: \.superview).compactMap { $0 as? NSClipView }
  }

  func update(content: AnyView?, onDismiss: @escaping () -> Void) {
    self.content = content
    self.onDismiss = onDismiss
    guard let content else { hide(); return }
    if let host = panel?.contentViewController as? NSHostingController<AnyView> { host.rootView = content }
    position()
  }

  override func viewWillMove(toWindow newWindow: NSWindow?) {
    if newWindow !== window { hide() }
    super.viewWillMove(toWindow: newWindow)
  }

  override func layout() {
    super.layout()
    position()
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    panel?.appearance = effectiveAppearance
  }

  private var canShowHelp: Bool {
    window?.isKeyWindow == true && !bounds.intersection(visibleRect).isEmpty
  }

  private func anchorRect(in window: NSWindow) -> NSRect {
    window.convertToScreen(convert(bounds, to: nil))
  }

  private func position() {
    guard let window, let content, !bounds.isEmpty else { return }
    guard canShowHelp else {
      // Layout may still be applying a SwiftUI update. Recheck the same panel on the next turn.
      if let panel {
        DispatchQueue.main.async { [weak self, weak panel] in
          guard let self, let panel, self.panel === panel, !self.canShowHelp else { return }
          self.dismiss()
        }
      }
      return
    }
    let panel = self.panel ?? makePanel(content: content, in: window)
    if panel.appearance !== effectiveAppearance { panel.appearance = effectiveAppearance }
    guard let host = panel.contentViewController as? NSHostingController<AnyView> else { return }
    // 先给出可用宽度再量高度。直接取 fittingSize 会按未换行的文字计算高度。
    let fit = host.sizeThatFits(in: NSSize(width: 265, height: CGFloat.greatestFiniteMagnitude))
    let size = NSSize(width: ceil(fit.width), height: ceil(fit.height))
    let anchor = anchorRect(in: window)
    let screen = (window.screen ?? NSScreen.main)?.visibleFrame
    let below = anchor.minY - size.height - 4
    let above = anchor.maxY + 4
    let useAbove = screen.map { below < $0.minY && above + size.height <= $0.maxY } ?? false
    let x = anchor.midX - size.width / 2
    let left = screen.map { min(max(x, $0.minX + 8), $0.maxX - size.width - 8) } ?? x
    let preferredY = useAbove ? above : below
    let bottom = screen.map { max($0.minY + 8, min(preferredY, $0.maxY - size.height - 8)) } ?? preferredY
    let frame = NSRect(origin: NSPoint(x: left, y: bottom), size: size)
    if panel.frame != frame { panel.setFrame(frame, display: true) }
    if panel.parent == nil { window.addChildWindow(panel, ordered: .above) }
  }

  private func makePanel(content: AnyView, in parent: NSWindow) -> Panel {
    let panel = Panel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                      backing: .buffered, defer: true)
    let host = NSHostingController(rootView: content)
    host.sizingOptions = []
    panel.contentViewController = host
    panel.backgroundColor = .clear
    panel.isOpaque = false
    panel.hasShadow = true
    panel.isExcludedFromWindowsMenu = true
    panel.animationBehavior = .none
    panel.dismissHelp = { [weak self] in self?.dismiss() }
    self.panel = panel

    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(windowLostFocus(_:)), name: NSWindow.didResignKeyNotification, object: parent)
    center.addObserver(self, selector: #selector(windowLostFocus(_:)), name: NSWindow.willCloseNotification, object: parent)
    center.addObserver(self, selector: #selector(anchorMoved(_:)), name: NSWindow.didMoveNotification, object: parent)
    center.addObserver(self, selector: #selector(anchorMoved(_:)), name: NSWindow.didResizeNotification, object: parent)
    for clip in clipViews {
      clip.postsBoundsChangedNotifications = true
      center.addObserver(self, selector: #selector(anchorMoved(_:)), name: NSView.boundsDidChangeNotification, object: clip)
    }
    monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]) {
      [weak self, weak parent, weak panel] event in
      guard let self, let parent, let panel else { return event }
      if event.type == .keyDown {
        if event.window === parent, event.keyCode == 53 {
          // A parked pointer and keyboard focus may each be showing help.
          for case let child as Panel in parent.childWindows ?? [] { child.dismissHelp?() }
          return nil
        }
      } else if event.window !== panel,
                event.window !== parent || !self.convert(self.bounds, to: nil).contains(event.locationInWindow) {
        self.dismiss()
      }
      return event
    }
    return panel
  }

  @objc private func anchorMoved(_ notification: Notification) { position() }
  @objc private func windowLostFocus(_ notification: Notification) { dismiss() }

  private func dismiss() {
    content = nil
    hide()
    onDismiss?()
  }

  func hide() {
    if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
    NotificationCenter.default.removeObserver(self)
    guard let panel else { return }
    panel.parent?.removeChildWindow(panel)
    panel.orderOut(nil)
    self.panel = nil
  }
}
