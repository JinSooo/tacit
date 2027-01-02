import NativeShell
import SwiftUI

/// Display values only. Never serialize the conversation, its audio or a
/// database identifier. Ranges stay in UTF-16 from Foundation to the reader.
struct ReaderRow: Equatable {
  let kind: String
  let text: String
  var time: String?
  var until: String?
  var title: String?
  var detail: String?
  var byline: String?
  var sources: [String] = []
  var marks: [[Int]] = []
  var regular = false
  var subdued = false
  var lines: Int?
  var detailLines: Int?
  var titleMarks: [[Int]] = []
  var bylineMarks: [[Int]] = []
  var top: CGFloat?
  var bottom: CGFloat?
  var label: String {
    [time, until, title, text, detail, byline].compactMap { $0 }.joined(separator: ", ")
  }

  func fields(_ index: Int) -> [String: Any] {
    var row: [String: Any] = ["key": String(index), "kind": kind, "text": text]
    if !sources.isEmpty { row["sources"] = sources }
    if !marks.isEmpty { row["marks"] = marks }
    if regular { row["regular"] = true }
    if subdued { row["subdued"] = true }
    row["time"] = time
    row["until"] = until
    row["title"] = title
    row["detail"] = detail
    row["byline"] = byline
    row["lines"] = lines
    row["detailLines"] = detailLines
    if !titleMarks.isEmpty { row["titleMarks"] = titleMarks }
    if !bylineMarks.isEmpty { row["bylineMarks"] = bylineMarks }
    row["top"] = top
    row["bottom"] = bottom
    return row
  }

  static func ranges(in text: String, for query: String) -> [[Int]] {
    guard !query.isEmpty else { return [] }
    var start = text.startIndex
    var result: [[Int]] = []
    while let range = text.range(of: query, options: [.literal, .caseInsensitive], range: start..<text.endIndex),
          range.upperBound > start {
      let hit = NSRange(range, in: text)
      result.append([hit.location, NSMaxRange(hit)])
      start = range.upperBound
    }
    return result
  }
}

/// A bounded run belongs to the existing lazy stack. Its native links,
/// scroll targets and context menus follow NSH's actual line breaks, including
/// after rotation and Dynamic Type changes. There is no nested scroll view.
struct MobileReader<Actions: View, Fallback: View>: View {
  @Environment(\.colorScheme) private var scheme
  @ScaledMetric(relativeTo: .body) private var typeSize: CGFloat = 17
  let rows: [ReaderRow]
  var leadingRun = false
  @ViewBuilder let actions: (Int, CGFloat) -> Actions
  @ViewBuilder let fallback: () -> Fallback
  @State private var layout: ReaderLayout?
  @State private var failed = false
  // SwiftUI prefetches offscreen groups. The first run can start immediately,
  // but the rest only need a runtime once they enter the scroll view.
  @State private var hasBeenVisible = false

  var body: some View {
    let page = ReaderPage(rows: rows, dark: scheme == .dark, scale: typeSize / 17)
    let heights = layout?.page == page ? layout?.heights : nil
    let started = leadingRun || hasBeenVisible
    let entry = rows.first?.kind == "entry"
    ZStack(alignment: .topLeading) {
      if failed || (!entry && heights == nil) {
        fallback()
      } else if heights == nil {
        // The native timeline wraps text and draws sources differently. Avoid
        // showing it for one frame, then moving every subsequent tap target.
        let line = MobileLayout.entryTop + MobileLayout.entryLine * page.scale + MobileLayout.entryBottom
        Color.clear.frame(height: CGFloat(rows.count) * line)
          .accessibilityHidden(true)
          .task(id: started ? page : nil) {
            guard started else { return }
            try? await Task.sleep(for: .milliseconds(MobileLayout.entryWaitMs))
            if !Task.isCancelled && layout?.page != page { failed = true }
          }
      }
      if started && !failed {
        ReaderSurface(page: page, layout: $layout, failed: $failed)
          .frame(maxWidth: .infinity)
          .frame(height: heights?.reduce(0, +) ?? 1)
          .allowsHitTesting(false).accessibilityHidden(true)
          .opacity(heights == nil ? 0 : 1)
        if let heights {
          VStack(spacing: 0) {
            ForEach(rows.indices, id: \.self) { index in
              actions(index, heights[index])
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { measured in
                  // A wrapping native control must never shift all later hit targets.
                  if abs(measured - heights[index]) > 1 { failed = true }
                }
            }
          }
        }
      }
    }
    .onScrollVisibilityChange(threshold: 0.01) { visible in
      if visible { hasBeenVisible = true }
    }
  }
}

private struct ReaderPage: Equatable {
  let rows: [ReaderRow]
  let dark: Bool
  let scale: CGFloat
  var inline: Bool = true
}

private struct ReaderLayout {
  let page: ReaderPage
  let heights: [CGFloat]
}

private struct ReaderSurface: UIViewRepresentable {
  let page: ReaderPage
  @Binding var layout: ReaderLayout?
  @Binding var failed: Bool

  @MainActor final class Coordinator {
    var revision = 0
    var current: ReaderPage?
    func update(_ next: ReaderPage) -> [String: Any] {
      revision += 1
      current = next
      return ["inline": next.inline, "dark": next.dark, "revision": revision,
              "rows": next.rows.enumerated().map { $0.element.fields($0.offset) }]
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeUIView(context: Context) -> NshAppView {
    let view = NshAppView()
    let coordinator = context.coordinator
    let failed = $failed, layout = $layout
    view.backgroundColor = .clear
    view.isUserInteractionEnabled = !page.inline
    view.accessibilityElementsHidden = page.inline
    if page.inline { view.accessibilityElements = [] }
    view.fontScale = page.scale
    view.params = coordinator.update(page)
    view.onAppError = { error in
      if error.isFatal { DispatchQueue.main.async { failed.wrappedValue = true } }
    }
    view.handle("reader") { [weak coordinator] value, _ in
      guard let coordinator, let page = coordinator.current, let data = value as? [String: Any],
            data["revision"] as? Int == coordinator.revision, data["event"] as? String == "layout",
            let numbers = data["heights"] as? [NSNumber], numbers.count == page.rows.count else { return }
      let heights = numbers.map { CGFloat($0.doubleValue) }
      guard heights.allSatisfy({ $0.isFinite && $0 > 0 }) else { return }
      layout.wrappedValue = ReaderLayout(page: page, heights: heights)
    }
    do {
      let url = Bundle.main.bundleURL.appending(path: "nsh/bundle.nshc")
      try view.loadBundle(at: url)
    } catch {
      DispatchQueue.main.async { failed.wrappedValue = true }
    }
    return view
  }

  func updateUIView(_ view: NshAppView, context: Context) {
    let coordinator = context.coordinator
    guard page != coordinator.current else { return }
    view.fontScale = page.scale
    view.send("page", coordinator.update(page))
  }

  static func dismantleUIView(_ view: NshAppView, coordinator: Coordinator) {
    coordinator.current = nil
    view.removeHandler("reader")
    view.onAppError = nil
  }
}

/// Keep the system scroll view lazy. A single NSH instance lays out a run
/// of neighbouring rows. Native disclosures and media break a run.
struct ReaderRun<Item: Identifiable>: Identifiable, RandomAccessCollection {
  // Large timeline entries share one snapshot. The native actions and NSH
  // both use local offsets, including for the second and subsequent runs.
  private let items: ArraySlice<Item>
  let inline: Bool
  var id: Item.ID { self[0].id }
  var startIndex: Int { 0 }
  var endIndex: Int { items.count }
  subscript(index: Int) -> Item { items[items.startIndex + index] }

  static func split(_ items: [Item], limit: Int = 16, firstLimit: Int? = nil, isolating anchor: Item.ID? = nil,
                    canGroup: (Item) -> Bool) -> [Self] {
    var runs: [Self] = []
    let selected = anchor.flatMap { id in items.firstIndex { $0.id == id } }
    var start = items.startIndex
    while start < items.endIndex {
      var end = start + 1
      let inline = canGroup(items[start])
      if inline, start != selected {
        let count = start == items.startIndex ? firstLimit ?? limit : limit
        while end < items.endIndex, end - start < count, end != selected, canGroup(items[end]) {
          end += 1
        }
      }
      runs.append(Self(items: items[start..<end], inline: inline))
      start = end
    }
    return runs
  }
}

extension ReaderRun where Item == TimelineEntry {
  static func timeline(_ entries: [TimelineEntry], isolating anchor: TimelineEntry.ID?,
                       typeSize: DynamicTypeSize) -> [Self] {
    // Fit the initial viewport on one NSH surface at regular text sizes.
    // Keep offscreen actions bounded when scrolling or finding a ruler target.
    let firstLimit = anchor == nil && typeSize <= .large ? 13 : 8
    return split(entries, limit: 8, firstLimit: firstLimit, isolating: anchor) { entry in
      switch entry {
      case .recording(.original), .message: true
      default: false
      }
    }
  }
}

struct ReaderTalk {
  let talk: Conversation
  var hit: SearchHit?
  var repeated = false
  var id: TimelineEntry.ID { .recording(talk.id) }

  @MainActor
  func row(phone: Phone, typeSize: DynamicTypeSize, query: String) -> ReaderRow {
    let watch = talk.watchRecording != nil
    let source = watch ? "watch.audio" : hit == nil ? "recording" : "ios.audio"
    let metadata = [talk.pinned == true ? words("重点", "Highlight") : nil,
                    talk.isPrivate == true ? words("私密", "Private") : nil,
                    watch ? "Apple Watch" : (hit == nil ? nil : words("手机录音", "Phone recording"))].compactMap { $0 }
    if let hit {
      let speaker = talk.speakerLabel(talk.effectiveSpeaker(for: hit.line), for: hit.line)
      let title = speaker.range(of: query, options: [.literal, .caseInsensitive]) == nil ? nil : speaker
      let leading = typeSize.isAccessibilitySize ? 0 : (typeSize > .large ? 6 : 12)
      let snippet = searchPreview(hit.line.effectiveText ?? "", matching: query, leading: leading)
      let date = talk.start.calendarLabel(month: .wide, through: talk.end)
      let count = hit.count > 1 ? [words("\(hit.count) 处匹配", "\(hit.count) matches")] : []
      let subject = talk.activityDescription ?? phone.intelligenceSummary(talk)?.title
      return ReaderRow(kind: "match", text: snippet, time: date + "  " + talk.timeSpan, title: title,
                       detail: subject == snippet ? nil : subject, byline: (metadata + count).joined(separator: " · "), sources: [source],
                       marks: ReaderRow.ranges(in: snippet, for: query), titleMarks: ReaderRow.ranges(in: title ?? "", for: query))
    }
    let summary = talk.activityDescription == nil ? phone.intelligenceSummary(talk) : nil
    let title = talk.activityDescription ?? summary?.title
    let excerpt = title == nil ? talk.excerpt : nil
    let text = title ?? excerpt ?? talk.preview ?? talk.transcriptionReason(confirmed: phone.book.confirmed)
    let until = talk.end.endClock(from: talk.start, datesShown: false)
    return ReaderRow(kind: "entry", text: text, time: talk.start.clock, until: until, detail: summary?.summary,
                     byline: metadata.isEmpty ? nil : metadata.joined(separator: " · "), sources: [source],
                     regular: title == nil, subdued: title == nil && excerpt == nil,
                     lines: excerpt != nil && (repeated || typeSize.isAccessibilitySize) ? 0 : summary == nil ? 3 : MobileLayout.titleLines)
  }
}

extension ComputerSearchHit {
  func readerRow(query: String) -> ReaderRow {
    let heading = title.isEmpty ? words("原始记录", "Original record") : title
    let text = searchPreview(excerpt.isEmpty ? heading : excerpt, matching: query, leading: 12)
    let sources = Array((entry?.segment.sources ?? []).prefix(3))
    return ReaderRow(kind: "match", text: text, time: date.calendarLabel + "  " + date.clock,
                     title: excerpt.isEmpty ? nil : heading, sources: sources,
                     marks: ReaderRow.ranges(in: text, for: query), titleMarks: ReaderRow.ranges(in: heading, for: query))
  }
}

enum ReaderItem: Identifiable {
  case recording(ReaderTalk)
  case message(WeChatEntry)

  var id: TimelineEntry.ID {
    switch self {
    case .recording(let item): item.id
    case .message(let item): .message(item.id)
    }
  }

  @MainActor
  func row(phone: Phone, typeSize: DynamicTypeSize, query: String) -> ReaderRow {
    switch self {
    case .recording(let talk): return talk.row(phone: phone, typeSize: typeSize, query: query)
    case .message(let entry):
      let privacy = entry.isPrivate == true ? words("私密", "Private") : nil
      let source = ["ios.wechat"]
      if query.isEmpty {
        let excerpt = entry.displaySender + words("：", ": ") + entry.body
        return ReaderRow(kind: "entry", text: entry.chat, time: entry.start.clock,
                         detail: excerpt, byline: privacy, sources: source,
                         lines: typeSize.isAccessibilitySize ? 0 : 2, detailLines: 4)
      }
      let byline = [entry.displaySender, privacy].compactMap { $0 }.joined(separator: " · ")
      let leading = typeSize.isAccessibilitySize ? 0 : (typeSize > .large ? 6 : 12)
      let snippet = searchPreview(entry.body, matching: query, leading: leading)
      return ReaderRow(kind: "match", text: snippet, time: entry.start.calendarLabel + "  " + entry.start.clock,
                       title: entry.chat, byline: byline, sources: source,
                       marks: ReaderRow.ranges(in: snippet, for: query),
                       titleMarks: ReaderRow.ranges(in: entry.chat, for: query),
                       bylineMarks: ReaderRow.ranges(in: byline, for: query))
    }
  }
}

struct ReaderItems: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var typeSize
  let items: [ReaderItem]
  var query = ""
  var target: TimelineEntry.ID?
  var leadingRun = false

  var body: some View {
    let rows = items.map { $0.row(phone: phone, typeSize: typeSize, query: query) }
    MobileReader(rows: rows, leadingRun: leadingRun) { index, height in
      let item = items[index]
      Group {
        switch item {
        case .recording(let recording):
          NavigationLink {
            ConversationPage(id: recording.talk.id, target: recording.hit?.line.id, query: query)
          } label: {
            let local = recording.hit == nil && recording.talk.watchRecording == nil
            ReaderLinkLabel(text: rows[index].label + (local ? ", " + words("本机录音", "Local recording") : ""), height: height)
          }
          .modifier(ActivityControls(talk: recording.talk))
        case .message(let message):
          NavigationLink {
            WeChatConversationPage(id: message.id, query: query)
          } label: {
            ReaderLinkLabel(text: words("微信", "WeChat") + ", " + rows[index].label, height: height)
          }
        }
      }
      .buttonStyle(ReaderLinkStyle())
      .id(item.id)
    } fallback: {
      LazyVStack(spacing: 0) {
        ForEach(items) { item in
          switch item {
          case .recording(let recording):
            TalkLink(talk: recording.talk, hit: recording.hit, query: query, repeatedExcerpt: recording.repeated).id(item.id)
          case .message(let message):
            WeChatRows(entries: [message], query: query, showsDay: !query.isEmpty).id(item.id)
          }
        }
      }
    }
    // The ruler isolates its destination in a one-item run. Keep the mark
    // outside the measured links so it survives a slow layout or fallback.
    .background {
      if items.count == 1, items[0].id == target {
        RoundedRectangle(cornerRadius: 10).fill(Paper.playback.opacity(0.42))
      }
    }
  }
}

struct ReaderLinkLabel: View {
  let text: String
  let height: CGFloat
  var body: some View {
    Color.clear.frame(maxWidth: .infinity).frame(height: height)
      .contentShape(Rectangle())
      .accessibilityElement(children: .ignore).accessibilityLabel(text)
  }
}

/// Native context menus would otherwise lift just the transparent tap target.
struct ReaderMenuPreview: View {
  let text: String

  var body: some View {
    SwiftUI.Text(text).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(5)
      .lineLimit(6).padding(16).frame(width: 290, alignment: .leading)
  }
}

struct ReaderLinkStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.background(RoundedRectangle(cornerRadius: 9)
      .fill(Paper.ink.opacity(configuration.isPressed ? 0.07 : 0)))
  }
}

/// Preview is a single virtual list. Copy and Share always use the host's
/// complete revision-checked text, including turns outside the viewport.
struct TranscriptPreviewReader: View {
  @Environment(\.colorScheme) private var scheme
  @ScaledMetric(relativeTo: .body) private var typeSize: CGFloat = 17
  let preview: TranscriptPreview
  let whole: Bool
  @State private var failed = false

  var body: some View {
    let rows = whole && !preview.whole.isEmpty
      ? preview.turns.map { ReaderRow(kind: "turn", text: $0.text, title: $0.speaker) }
      : [ReaderRow(kind: "turn", text: preview.first)]
    if failed {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 24) {
          ForEach(rows.indices, id: \.self) { i in
            let row = rows[i]
            if let speaker = row.title, !speaker.isEmpty {
              SwiftUI.Text(speaker).font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
            }
            SwiftUI.Text(row.text).font(Paper.body).foregroundStyle(Paper.text).lineSpacing(7)
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }
    } else {
      ReaderSurface(page: ReaderPage(rows: rows, dark: scheme == .dark, scale: typeSize / 17, inline: false),
                    layout: .constant(nil), failed: $failed)
    }
  }
}
