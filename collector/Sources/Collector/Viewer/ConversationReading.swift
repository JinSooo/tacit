import CollectorCore
import SwiftUI

enum ConversationReading {
  static func bylineWidth(_ scale: CGFloat) -> CGFloat { (AppLanguage.current == .zh ? 96 : 124) * scale }

  // Drop a repeated start only inside one unedited utterance. Do this *after*
  // attaching links and highlights, leaving search, audio and raw offsets intact.
  private static let falseStart = try! NSRegularExpression(
    pattern: #"(理论上就是|实际上就是|也就是说|我们|你们|他们|这个|那个|然后|就是|所以|其实|因为|如果|比如)\1+(?=[\p{Han}A-Za-z0-9])|([我你他她])(?:\2{2,}(?=[\p{Han}A-Za-z0-9])|\2(?=觉得|认为|打算|刚才|已经|需要|准备|先|想|要|把|们))|(?:^|(?<=[。！？；]))(?:呃+[，,、 ]*|嗯+[，, ]+(?![不没未无]))(?=[\p{Han}A-Za-z0-9]{4})|(?<=[\p{Han}])呃+(?!逆)(?=[\p{Han}]{4})"#
  )

  static func readable(_ value: AttributedString, turn: ConversationDetail.Turn) -> AttributedString {
    guard let sources = turn.sources, !sources.isEmpty else { return value }
    var result = value
    let marks = turn.validSpellings
    // Match within each sentence, so a following speaker or sentence cannot
    // turn a short answer into a removable pause. Remove from the end for UTF-16.
    for source in sources.reversed() where source.recordId == source.revisionId {
      guard source.start >= 0, source.end > source.start, source.end <= turn.text.utf16.count else { continue }
      let span = NSRange(location: source.start, length: source.end - source.start)
      for match in falseStart.matches(in: turn.text, range: span).reversed() {
        guard !marks.contains(where: { $0.start < NSMaxRange(match.range) && match.range.location < $0.end }) else { continue }
        let kept = max(match.range(at: 1).length, match.range(at: 2).length)
        let removal = NSRange(location: match.range.location, length: match.range.length - kept)
        guard let range = Range(removal, in: turn.text), let target = Range(range, in: result) else { continue }
        result.removeSubrange(target)
      }
    }
    return result
  }

  static func preview(_ summary: String, compact: Bool = false) -> String {
    guard summary.count > (compact ? 38 : 72) else { return summary }
    let head = summary.prefix(compact ? 52 : 96)
    if let stop = head.firstIndex(where: { "。！？!?\n".contains($0) }) {
      return String(head[...stop]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let stop = head.range(of: ". ") { return String(head[...stop.lowerBound]) }
    if head.endIndex == summary.endIndex { return summary }
    // Do not fold away just one or two short words, or cut a word in half.
    if let space = head.lastIndex(of: " ") {
      let word = summary[summary.index(after: space)...]
      if word.utf8.count <= 24, word.wholeMatch(of: #/[A-Za-z][A-Za-z'’-]*(?: [A-Za-z][A-Za-z'’-]*)?[.!?]?/#) != nil {
        return summary
      }
      if head[space...].wholeMatch(of: #/ [A-Za-z'’-]{1,20}/#) != nil, summary[head.endIndex].isLetter {
        return String(head[..<space]) + "…"
      }
    }
    return String(head).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
  }
}

/// A stable time column, with a single hit target when audio is available.
struct ConversationTime: View {
  let date: Date
  let playable: Bool
  let playing: Bool
  let toggle: () -> Void
  @Environment(\.readingScale) private var scale
  @Environment(\.viewerAccent) private var accent
  @State private var hovered = false

  private var clock: String { L10n.clock(date, seconds: true) }

  var body: some View {
    let time = Text(clock).font(.clock(TextSize.scaled(TextSize.meta, scale))).fixedSize()
    if playable {
      let action = playing ? L10n.stopConversationPart : L10n.playConversationPart
      Button(action: toggle) {
        HStack(spacing: 6 * scale) {
          ZStack {
            Circle().fill(playing || hovered ? accent : Palette.fill)
            if playing {
              RoundedRectangle(cornerRadius: scale).frame(width: 8 * scale, height: 8 * scale)
            } else {
              PhIcon("play", fill: true, size: 12 * scale).offset(x: 0.5 * scale)
            }
          }
          .frame(width: 20 * scale, height: 20 * scale)
          .foregroundStyle(playing || hovered ? Palette.onAccent : Palette.muted)
          .animation(Motion.quick, value: playing)
          time.foregroundStyle(playing || hovered ? accent : Palette.muted)
        }
        .frame(minHeight: 24 * scale).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .hoverState($hovered)
      .accessibilityLabel("\(action) \(clock)")
      .help(action)
    } else {
      time.foregroundStyle(Palette.muted).frame(minHeight: 24 * scale)
    }
  }
}
