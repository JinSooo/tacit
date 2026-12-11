import AppKit
import SwiftUI

/// The original stays in one text storage so selection and line wrapping survive a source jump.
struct ConversationOriginalText: View, Animatable {
  @Environment(\.readingScale) private var readingScale
  let text: String
  let highlights: [NSRange]
  let accent: Color
  let reference: ConversationOriginalTextView.Reference
  var intensity: Double

  var animatableData: Double {
    get { intensity }
    set { intensity = newValue }
  }

  var body: some View {
    OriginalTextRepresentable(text: text, highlights: intensity > 0 ? highlights : [], reference: reference,
                              highlightColor: NSColor(accent).withAlphaComponent(0.13 * intensity),
                              fontSize: TextSize.scaled(TextSize.reading, readingScale))
  }

  /// Citations count literal LF boundaries, even when the stored line is blank or ends with CR.
  static func ranges(in text: String, for rows: Set<Int>) -> [Int: NSRange] {
    guard let last = rows.max(), last >= 0 else { return [:] }
    let body = text as NSString
    var ranges: [Int: NSRange] = [:]
    var start = 0
    for row in 0...last {
      let end = body.range(of: "\n", options: .literal, range: NSRange(location: start, length: body.length - start))
      let lineEnd = end.location == NSNotFound ? body.length : end.location
      if rows.contains(row) {
        let crlf = end.location != NSNotFound && lineEnd > start && body.character(at: lineEnd - 1) == 13
        ranges[row] = NSRange(location: start, length: lineEnd - start - (crlf ? 1 : 0))
      }
      guard end.location != NSNotFound else { break }
      start = NSMaxRange(end)
    }
    return ranges
  }
}

private struct OriginalTextRepresentable: NSViewRepresentable {
  let text: String
  let highlights: [NSRange]
  let reference: ConversationOriginalTextView.Reference
  let highlightColor: NSColor
  let fontSize: CGFloat

  func makeNSView(context: Context) -> ConversationOriginalTextView {
    let view = ConversationOriginalTextView()
    reference.view = view
    return view
  }

  func updateNSView(_ view: ConversationOriginalTextView, context: Context) {
    view.setTranscript(text, fontSize: fontSize)
    view.setHighlights(highlights, color: highlightColor)
  }

  func sizeThatFits(_ proposal: ProposedViewSize, nsView: ConversationOriginalTextView, context: Context) -> CGSize? {
    guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
    nsView.setTranscript(text, fontSize: fontSize)
    return nsView.transcriptSize(width: width)
  }
}

final class ConversationOriginalTextView: NSTextView {
  @MainActor final class Reference {
    weak var view: ConversationOriginalTextView?
  }

  private var highlighted: [NSRange] = []
  private var highlightColor: NSColor?
  /// Compare against the Swift string we set: reading `string` bridges the whole storage on every animation frame.
  private var currentText = ""
  private var currentFontSize = TextSize.reading
  private let storage = NSTextStorage()

  init() {
    let manager = NSLayoutManager()
    let container = NSTextContainer()
    storage.addLayoutManager(manager)
    manager.addTextContainer(container)
    super.init(frame: .zero, textContainer: container)
    drawsBackground = false
    isEditable = false
    isSelectable = true
    isRichText = false
    isHorizontallyResizable = false
    isVerticallyResizable = false
    textContainerInset = .zero
    textContainer?.lineFragmentPadding = 0
    textContainer?.widthTracksTextView = false
    textContainer?.heightTracksTextView = false
  }

  required init?(coder: NSCoder) { nil }

  func setTranscript(_ text: String, fontSize: CGFloat = TextSize.reading) {
    let textChanged = currentText != text
    guard textChanged || currentFontSize != fontSize else { return }
    currentText = text
    currentFontSize = fontSize
    let paragraph = NSMutableParagraphStyle()
    paragraph.lineSpacing = TextSize.readingLineSpacing(fontSize)
    let attributes: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: fontSize),
      .foregroundColor: NSColor(Palette.readingBody),
      .paragraphStyle: paragraph,
    ]
    if textChanged {
      highlighted = []
      highlightColor = nil
      storage.setAttributedString(NSAttributedString(string: text, attributes: attributes))
    } else {
      // Relayout in place when only the font changes, preserving the selected range.
      storage.setAttributes(attributes, range: NSRange(location: 0, length: storage.length))
    }
    invalidateIntrinsicContentSize()
  }

  func setHighlights(_ ranges: [NSRange], color: NSColor) {
    guard let layoutManager, let textStorage, ranges != highlighted || color != highlightColor else { return }
    for range in highlighted {
      layoutManager.removeTemporaryAttribute(.backgroundColor, forCharacterRange: range)
    }
    highlighted = ranges.filter { $0.length > 0 && NSMaxRange($0) <= textStorage.length }
    highlightColor = color
    for range in highlighted {
      layoutManager.addTemporaryAttribute(.backgroundColor, value: color, forCharacterRange: range)
    }
  }

  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    if newSize.width > 0 { setLayoutWidth(newSize.width) }
  }

  private func setLayoutWidth(_ width: CGFloat) {
    let size = NSSize(width: width, height: .greatestFiniteMagnitude)
    if textContainer?.containerSize != size { textContainer?.containerSize = size }
  }

  func transcriptSize(width: CGFloat) -> CGSize {
    setLayoutWidth(width)
    guard let layoutManager, let textContainer else { return .zero }
    layoutManager.ensureLayout(for: textContainer)
    let bottom = max(layoutManager.usedRect(for: textContainer).maxY, layoutManager.extraLineFragmentUsedRect.maxY)
    return CGSize(width: width, height: ceil(bottom))
  }

  func sourceRect(for range: NSRange) -> NSRect? {
    guard let layoutManager, let textContainer, let textStorage, bounds.width > 0,
          range.length > 0, NSMaxRange(range) <= textStorage.length else { return nil }
    setLayoutWidth(bounds.width)
    layoutManager.ensureLayout(forCharacterRange: range)
    let glyphs = layoutManager.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
    let rect = layoutManager.boundingRect(forGlyphRange: glyphs, in: textContainer)
      .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
    return rect.isEmpty ? nil : rect
  }

  func isSourceVisible(_ range: NSRange) -> Bool {
    guard let clip = enclosingScrollView?.contentView, let rect = sourceRect(for: range) else { return false }
    return clip.bounds.intersects(convert(rect, to: clip))
  }

  func scrollToSource(_ range: NSRange, animated: Bool) async {
    guard let scroll = enclosingScrollView, let rect = sourceRect(for: range) else { return }
    let clip = scroll.contentView
    let target = convert(rect, to: clip)
    var proposed = clip.bounds
    proposed.origin.y = target.midY - clip.bounds.height / 2
    let origin = clip.constrainBoundsRect(proposed).origin
    guard origin != clip.bounds.origin else { return }
    if animated {
      await withCheckedContinuation { continuation in
        NSAnimationContext.runAnimationGroup { context in
          context.duration = 0.26
          clip.animator().setBoundsOrigin(origin)
        } completionHandler: {
          continuation.resume()
        }
      }
    } else {
      clip.scroll(to: origin)
      scroll.reflectScrolledClipView(clip)
    }
  }
}
