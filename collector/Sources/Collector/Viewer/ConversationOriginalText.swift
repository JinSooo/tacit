import AppKit
import SwiftUI
import CollectorCore

/// The original stays in one text storage so selection and line wrapping survive a source jump.
struct ConversationOriginalText: View, Animatable {
  struct Line: Equatable {
    let row: Int
    let range: NSRange
    let before: String?
    let editable: Bool
    var nameable = false
    /// Display name of the speaker this line had before it was changed.
    var speakerBefore: String? = nil
    /// Speakers this line can be changed to, with their display names, and the way back.
    var speakers: [Speaker] = []
    var restore: Speaker? = nil

    struct Speaker: Equatable {
      let label: String
      let title: String
    }
    var corrected: Bool { before != nil || speakerBefore != nil }
  }
  struct Editor {
    let row: Int
    let height: CGFloat
    let view: AnyView
  }
  @Environment(\.readingScale) private var readingScale
  let text: String
  let highlights: [NSRange]
  let reference: ConversationOriginalTextView.Reference
  var intensity: Double
  var lines: [Line] = []
  var editor: Editor?
  var edit: (Int) -> Void = { _ in }
  var name: (Int) -> Void = { _ in }
  var speak: (Int, String) -> Void = { _, _ in }
  /// Delete the selected part of the original (docs/contracts.md 6.15).
  typealias CutAction = (NSRange) -> (() -> Void)?
  var cut: CutAction?

  var animatableData: Double {
    get { intensity }
    set { intensity = newValue }
  }

  var body: some View {
    OriginalTextRepresentable(text: text, highlights: intensity > 0 ? highlights : [], reference: reference,
                              highlightColor: NSColor(Palette.searchMark).withAlphaComponent(intensity),
                              fontSize: TextSize.scaled(TextSize.reading, readingScale),
                              lines: lines, editor: editor, edit: edit, name: name, speak: speak, cut: cut)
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
  let lines: [ConversationOriginalText.Line]
  let editor: ConversationOriginalText.Editor?
  let edit: (Int) -> Void
  let name: (Int) -> Void
  let speak: (Int, String) -> Void
  let cut: ConversationOriginalText.CutAction?

  func makeNSView(context: Context) -> ConversationOriginalTextContainer {
    let view = ConversationOriginalTextContainer()
    reference.view = view.text
    return view
  }

  func updateNSView(_ view: ConversationOriginalTextContainer, context: Context) {
    view.text.configure(text, fontSize: fontSize, lines: lines, editor: editor, edit: edit, name: name, speak: speak)
    view.text.cutSelection = cut
    view.text.setHighlights(highlights, color: highlightColor)
    view.needsLayout = true
  }

  func sizeThatFits(_ proposal: ProposedViewSize, nsView: ConversationOriginalTextContainer, context: Context) -> CGSize? {
    guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
    nsView.text.configure(text, fontSize: fontSize, lines: lines, editor: editor, edit: edit, name: name, speak: speak)
    return nsView.text.transcriptSize(width: width)
  }
}

final class ConversationOriginalTextContainer: NSView {
  let text = ConversationOriginalTextView()
  override var isFlipped: Bool { true }

  init() {
    super.init(frame: .zero)
    addSubview(text)
    // A text view handles its own hits and accessibility. Its sibling hosts the controls,
    // while unused pixels in that layer still reach the selectable transcript.
    addSubview(text.accessories)
  }

  required init?(coder: NSCoder) { nil }

  override func layout() {
    super.layout()
    if text.frame != bounds { text.frame = bounds }
    if text.accessories.frame != bounds { text.accessories.frame = bounds }
    text.layoutAccessories()
  }
}

final class ConversationLineAccessories: NSView {
  override var isFlipped: Bool { true }

  override func hitTest(_ point: NSPoint) -> NSView? {
    let hit = super.hitTest(point)
    return hit === self ? nil : hit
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
  private static let timestamps = try? NSRegularExpression(pattern: #"(?m)^\[[0-9]{2}:[0-9]{2}:[0-9]{2}\]"#)
  private var lines: [ConversationOriginalText.Line] = []
  private var byRow: [Int: ConversationOriginalText.Line] = [:]
  private var editorRow: Int?
  private var editorHeight: CGFloat = 0
  private var edit: (Int) -> Void = { _ in }
  private var name: (Int) -> Void = { _ in }
  private var speak: (Int, String) -> Void = { _, _ in }
  var cutSelection: ConversationOriginalText.CutAction?
  private var hovered: Int?
  private var tracking: NSTrackingArea?
  private let pencil = NSButton()
  private var markers: [Int: NSButton] = [:]
  private var editorView: NSHostingView<AnyView>?
  private var beforePopover: NSPopover?
  private var gutter: CGFloat { lines.isEmpty ? 0 : 105 }
  let accessories = ConversationLineAccessories()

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
    pencil.image = NSImage(systemSymbolName: "pencil", accessibilityDescription: L10n.editConversationLine)
    pencil.imageScaling = .scaleProportionallyDown
    pencil.setAccessibilityLabel(L10n.editConversationLine)
    pencil.toolTip = L10n.editConversationLine
    pencil.isBordered = false
    pencil.contentTintColor = NSColor(Palette.muted)
    pencil.target = self
    pencil.action = #selector(editLine(_:))
    pencil.isHidden = true
    accessories.addSubview(pencil)
  }

  required init?(coder: NSCoder) { nil }

  func configure(_ text: String, fontSize: CGFloat = TextSize.reading, lines: [ConversationOriginalText.Line],
                 editor: ConversationOriginalText.Editor?,
                 edit: @escaping (Int) -> Void, name: @escaping (Int) -> Void = { _ in },
                 speak: @escaping (Int, String) -> Void = { _, _ in }) {
    self.edit = edit
    self.name = name
    self.speak = speak
    let newRow = editor?.row
    let newHeight = editor?.height ?? 0
    let needsTextLayout = !ConversationLine.exactly(currentText, text) || currentFontSize != fontSize ||
      self.lines != lines || editorRow != newRow || editorHeight != newHeight
    if self.lines != lines {
      beforePopover?.close()
      self.lines = lines
      byRow = Dictionary(uniqueKeysWithValues: lines.map { ($0.row, $0) })
      updateMarkers()
    }
    editorRow = newRow
    editorHeight = newHeight
    if let editor {
      if let editorView { editorView.rootView = editor.view }
      else {
        let hosting = NSHostingView(rootView: editor.view)
        hosting.sizingOptions = []
        editorView = hosting
        accessories.addSubview(hosting)
        setSelectedRange(NSRange(location: selectedRange().location, length: 0))
      }
    } else {
      editorView?.removeFromSuperview()
      editorView = nil
    }
    if needsTextLayout {
      setTranscript(text, fontSize: fontSize)
      applyEditorSpacing()
      needsLayout = true
    }
  }

  private func paragraphStyle() -> NSMutableParagraphStyle {
    let paragraph = NSMutableParagraphStyle()
    paragraph.lineSpacing = TextSize.readingLineSpacing(currentFontSize)
    paragraph.paragraphSpacing = ceil(currentFontSize * 0.45)
    return paragraph
  }

  func setTranscript(_ text: String, fontSize: CGFloat = TextSize.reading) {
    let textChanged = !ConversationLine.exactly(currentText, text)
    guard textChanged || currentFontSize != fontSize else { return }
    currentText = text
    currentFontSize = fontSize
    let paragraph = paragraphStyle()
    let attributes: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: fontSize),
      .foregroundColor: NSColor(Palette.readingBody),
      .paragraphStyle: paragraph,
    ]
    storage.beginEditing()
    if textChanged {
      highlighted = []
      highlightColor = nil
      storage.setAttributedString(NSAttributedString(string: text, attributes: attributes))
    } else {
      // Relayout in place when only the font changes, preserving the selected range.
      storage.setAttributes(attributes, range: NSRange(location: 0, length: storage.length))
    }
    // Keep the transcript as one selectable string. Editor and source anchors
    // always refer to the same UTF-16 offsets, even across blank lines.
    let timeStyle: [NSAttributedString.Key: Any] = [
      .font: NSFont.monospacedDigitSystemFont(ofSize: max(TextSize.meta, fontSize - 2), weight: .medium),
      .foregroundColor: NSColor(Palette.muted),
    ]
    Self.timestamps?.enumerateMatches(in: text, range: NSRange(location: 0, length: storage.length)) { [storage] match, _, _ in
      if let match { storage.addAttributes(timeStyle, range: match.range) }
    }
    storage.endEditing()
    invalidateIntrinsicContentSize()
  }

  private func applyEditorSpacing() {
    guard storage.length > 0 else { return }
    let paragraph = paragraphStyle()
    storage.beginEditing()
    storage.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: 0, length: storage.length))
    if let editorRow, let range = byRow[editorRow]?.range, range.length > 0 {
      let edited = paragraph.mutableCopy() as! NSMutableParagraphStyle
      edited.paragraphSpacing += editorHeight
      let line = (currentText as NSString).lineRange(for: range)
      storage.addAttribute(.paragraphStyle, value: edited, range: line)
    }
    storage.endEditing()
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
    if newSize.width > 0 {
      setLayoutWidth(newSize.width)
      needsLayout = true
    }
  }

  private func setLayoutWidth(_ width: CGFloat) {
    let size = NSSize(width: max(1, width - gutter), height: .greatestFiniteMagnitude)
    if textContainer?.containerSize != size { textContainer?.containerSize = size }
  }

  func transcriptSize(width: CGFloat) -> CGSize {
    setLayoutWidth(width)
    guard let layoutManager, let textContainer else { return .zero }
    layoutManager.ensureLayout(for: textContainer)
    let fieldBottom = editorRow.flatMap { lineFragment(for: $0)?.maxY }.map { $0 + editorHeight } ?? 0
    let bottom = max(layoutManager.usedRect(for: textContainer).maxY, layoutManager.extraLineFragmentUsedRect.maxY, fieldBottom)
    return CGSize(width: width, height: ceil(bottom))
  }

  private func lineFragment(for row: Int, last: Bool = true) -> NSRect? {
    guard let line = byRow[row], line.range.length > 0, NSMaxRange(line.range) <= storage.length,
          let layoutManager else { return nil }
    layoutManager.ensureLayout(forCharacterRange: line.range)
    let glyphs = layoutManager.glyphRange(forCharacterRange: line.range, actualCharacterRange: nil)
    guard glyphs.length > 0 else { return nil }
    let glyph = last ? NSMaxRange(glyphs) - 1 : glyphs.location
    let rect = layoutManager.lineFragmentUsedRect(forGlyphAt: glyph, effectiveRange: nil)
    return rect.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
  }

  private func updateMarkers() {
    for marker in markers.values { marker.removeFromSuperview() }
    markers = [:]
    for line in lines where line.corrected {
      let marker = NSButton(title: L10n.conversationLineCorrected, target: self, action: #selector(showOriginal(_:)))
      marker.font = .systemFont(ofSize: TextSize.meta)
      marker.contentTintColor = NSColor(Palette.muted)
      marker.isBordered = false
      marker.alignment = .right
      marker.clipsToBounds = true
      marker.tag = line.row
      marker.toolTip = line.before == nil ? L10n.conversationSpeakerBefore : L10n.conversationLineBefore
      markers[line.row] = marker
      accessories.addSubview(marker)
    }
  }

  func layoutAccessories() {
    for (row, marker) in markers {
      if let rect = lineFragment(for: row) {
        marker.frame = NSRect(x: bounds.width - 80, y: rect.midY - 10, width: 54, height: 20)
        marker.isHidden = editorRow == row
      }
    }
    if let editorRow, let position = lineFragment(for: editorRow)?.maxY {
      editorView?.frame = NSRect(x: 0, y: position, width: max(1, bounds.width - gutter), height: editorHeight)
    }
    positionPencil()
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let tracking { removeTrackingArea(tracking) }
    let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeInKeyWindow, .inVisibleRect], owner: self)
    tracking = area
    addTrackingArea(area)
  }

  override func mouseEntered(with event: NSEvent) { updateHover(with: event) }
  override func mouseMoved(with event: NSEvent) { updateHover(with: event) }
  override func mouseExited(with event: NSEvent) {
    hovered = nil
    positionPencil()
  }

  private func line(at point: NSPoint) -> ConversationOriginalText.Line? {
    guard bounds.contains(point) else { return nil }
    let offset = characterIndexForInsertion(at: NSPoint(x: min(point.x, max(0, bounds.width - gutter - 1)), y: point.y))
    // At the trailing edge NSTextView can return the index just after the line.
    return lines.first { line in
      line.range.contains(offset) || NSMaxRange(line.range) == offset
    }.flatMap { line in
      guard let first = lineFragment(for: line.row, last: false), let last = lineFragment(for: line.row),
            first.minY <= point.y, point.y <= last.maxY else { return nil }
      return line
    }
  }

  private func updateHover(with event: NSEvent) {
    let point = convert(event.locationInWindow, from: nil)
    hovered = pencil.frame.contains(point) && !pencil.isHidden ? hovered : line(at: point)?.row
    positionPencil()
  }

  private func positionPencil() {
    let row = hovered ?? (window?.firstResponder === pencil ? pencil.tag : nil)
    guard let row, byRow[row]?.editable == true, editorRow == nil, let rect = lineFragment(for: row) else {
      pencil.isHidden = true
      return
    }
    pencil.frame = NSRect(x: bounds.width - 22, y: rect.midY - 10, width: 20, height: 20)
    pencil.tag = row
    pencil.isHidden = false
  }

  override func menu(for event: NSEvent) -> NSMenu? {
    let menu = baseMenu(for: event)
    // Destructive, so last and apart. Only a real selection, never the line under the pointer.
    if editorRow == nil, selectedRange().length > 0, cutSelection?(selectedRange()) != nil {
      if !menu.items.isEmpty { menu.addItem(.separator()) }
      let item = NSMenuItem(title: CutText.menu, action: #selector(cutSelected(_:)), keyEquivalent: "")
      item.target = self
      menu.addItem(item)
    }
    return menu
  }

  @objc private func cutSelected(_ sender: NSMenuItem) { cutSelection?(selectedRange())?() }

  private func baseMenu(for event: NSEvent) -> NSMenu {
    let menu = super.menu(for: event) ?? NSMenu()
    guard editorRow == nil, let line = line(at: convert(event.locationInWindow, from: nil)),
          line.editable || line.nameable || !line.speakers.isEmpty || line.restore != nil else { return menu }
    if !menu.items.isEmpty { menu.addItem(.separator()) }
    if line.editable { addAction(L10n.editConversationLine, selector: #selector(editLine(_:))) }
    if !line.speakers.isEmpty || line.restore != nil {
      let item = NSMenuItem(title: L10n.changeConversationSpeaker, action: nil, keyEquivalent: "")
      let speakers = NSMenu(title: L10n.changeConversationSpeaker)
      for speaker in line.speakers { speakers.addItem(speakerItem(speaker.title, label: speaker.label)) }
      if let restore = line.restore {
        if !line.speakers.isEmpty { speakers.addItem(.separator()) }
        speakers.addItem(speakerItem(L10n.restoreConversationSpeaker(restore.title), label: restore.label))
      }
      item.submenu = speakers
      menu.addItem(item)
    }
    if line.nameable { addAction(L10n.nameConversationParticipant, selector: #selector(nameParticipant(_:))) }
    return menu

    func speakerItem(_ title: String, label: String) -> NSMenuItem {
      let item = NSMenuItem(title: title, action: #selector(changeSpeaker(_:)), keyEquivalent: "")
      item.target = self
      item.tag = line.row
      item.representedObject = label
      return item
    }

    func addAction(_ title: String, selector: Selector) {
      let item = NSMenuItem(title: title, action: selector, keyEquivalent: "")
      item.target = self
      item.tag = line.row
      menu.addItem(item)
    }
  }

  @objc private func editLine(_ sender: NSControl) { edit(sender.tag) }
  @objc private func nameParticipant(_ sender: NSMenuItem) { name(sender.tag) }
  @objc private func changeSpeaker(_ sender: NSMenuItem) {
    guard let label = sender.representedObject as? String else { return }
    speak(sender.tag, label)
  }

  @objc private func showOriginal(_ marker: NSButton) {
    guard let line = byRow[marker.tag], line.corrected else { return }
    beforePopover?.close()
    let popover = NSPopover()
    popover.behavior = .transient
    popover.contentViewController = NSHostingController(rootView:
      VStack(alignment: .leading, spacing: 8) {
        if let speaker = line.speakerBefore {
          Text(L10n.conversationSpeakerBefore).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
          Text(speaker).font(.system(size: TextSize.body)).textSelection(.enabled)
        }
        if let text = line.before {
          Text(L10n.conversationLineBefore).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
          ScrollView {
            Text(text).font(.system(size: TextSize.body)).textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          .frame(height: text.count < 50 ? 24 : 100)
        }
      }
      .padding(12)
      .frame(width: 280, alignment: .leading))
    beforePopover = popover
    popover.show(relativeTo: marker.bounds, of: marker, preferredEdge: .minX)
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
