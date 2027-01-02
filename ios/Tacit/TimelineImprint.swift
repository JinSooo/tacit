import SwiftUI

/// Only draw activity that can be placed on the clock. The time between two lines is unknown.
enum TimelineActivity {
  static func intervals(on date: Date, talks: [Conversation], segments: [ComputerSegment],
                        calendar: Calendar = .current) -> [DateInterval] {
    guard let day = calendar.dateInterval(of: .day, for: date) else { return [] }
    var ranges: [DateInterval] = []
    func add(_ start: Date, _ end: Date) {
      let from = max(day.start, start), to = min(day.end, end)
      if from < to { ranges.append(DateInterval(start: from, end: to)) }
    }
    for talk in talks {
      // Only the timestamps are needed on the ruler. Don't allocate a second
      // array of every published sentence just to collect its bounds.
      for line in talk.lines where line.hasPublishedText(admitted: talk.admitted) {
        add(line.start, line.end)
      }
    }
    for segment in segments {
      guard let seconds = segment.activeSeconds, seconds > 0 else { continue }
      if let spans = segment.activeIntervals {
        for span in spans {
          if let from = span.start?.date, let to = span.end?.date { add(from, to) }
        }
      } else if let to = segment.tEnd?.date, abs(to.timeIntervalSince(segment.tStart.date) - seconds) < 0.001 {
        // Legacy reads can have a total with no positions. Only a full span is unambiguous.
        add(segment.tStart.date, to)
      }
    }
    ranges.sort { $0.start < $1.start }
    var result: [DateInterval] = []
    for range in ranges {
      // Two adjacent sample boundaries can differ by a Date rounding error.
      if let last = result.last, range.start.timeIntervalSince(last.end) < 0.000001 {
        result[result.count - 1] = DateInterval(start: last.start, end: max(last.end, range.end))
      } else {
        result.append(range)
      }
    }
    return result
  }

  /// Keep even the shortest mark inside its interval. Adjacent intervals may be less than a point apart.
  static func cuts(width: CGFloat) -> (count: Int, pitch: CGFloat, thickness: CGFloat) {
    let count = max(1, Int((width / 3).rounded()))
    let pitch = width / CGFloat(count)
    return (count, pitch, min(1.5, pitch))
  }
}

/// Leave the selected time below the fading header and keep the following
/// entries in view. A tall accessibility row may not fit on one screen.
@MainActor @Observable final class TimelineLanding {
  var position = ScrollPosition(idType: TimelineEntry.ID.self)
  var target: TimelineEntry.ID?

  // ScrollPosition.isPositionedByUser can still be false on the first
  // drag frame. Invalidate even an already queued layout callback.
  func phaseChanged(_ phase: ScrollPhase) {
    if target != nil, phase == .tracking || phase == .interacting { target = nil }
  }

  func align(_ id: TimelineEntry.ID, at anchor: UnitPoint = TimelineLanding.anchor) {
    guard target == id else { return }
    position.scrollTo(id: id, anchor: anchor)
  }

  nonisolated static let anchor = UnitPoint(x: 0.5, y: MobileLayout.anchorPercent / 100)

  nonisolated static func correction(height: CGFloat, viewport: CGRect?) -> UnitPoint? {
    guard let viewport, viewport.height > 0, height > 0 else { return nil }
    // The viewport is expressed in coordinates local to the selected row.
    if height + 16 > viewport.height {
      return abs(viewport.minY) > 1 ? .top : nil
    }
    return viewport.minY > -8 || viewport.maxY < height + 8 ? anchor : nil
  }
}

/// Markers locate entries, including instant messages. Only the measured
/// interval union supplies the width of the orange activity marks.
struct TimelineScale {
  struct Point {
    let id: TimelineEntry.ID
    let time: Date
  }
  // The reader already holds these entries in descending time order. Resolve
  // only the points needed by the ruler, keeping its indices zero-based.
  struct Points: RandomAccessCollection {
    let entries: ArraySlice<TimelineEntry>
    var startIndex: Int { 0 }
    var endIndex: Int { entries.count }
    subscript(index: Int) -> Point {
      let item = entries[entries.startIndex + index]
      return Point(id: item.id, time: item.time)
    }
  }
  let start: Date
  let end: Date
  let points: Points

  init?(date: Date, intervals: [DateInterval], entries: [TimelineEntry], calendar: Calendar = .current) {
    guard let day = calendar.dateInterval(of: .day, for: date) else { return nil }
    func firstBefore(_ time: Date) -> Int {
      var low = 0, high = entries.count
      while low < high {
        let middle = low + (high - low) / 2
        if entries[middle].time >= time { low = middle + 1 } else { high = middle }
      }
      return low
    }
    points = Points(entries: entries[firstBefore(day.end)..<firstBefore(day.start)])
    guard let first = points.last, let last = points.first, first.time < last.time else { return nil }
    start = min(first.time, intervals.first?.start ?? first.time)
    end = max(last.time, intervals.last?.end ?? last.time)
    guard start.clock != end.clock || end.timeIntervalSince(start) > 3600 else { return nil }
  }

  func position(_ time: Date) -> CGFloat {
    min(1, max(0, time.timeIntervalSince(start) / end.timeIntervalSince(start)))
  }

  // Bound the drawn pins by the available space, keeping every original
  // point for taps and VoiceOver. Point order is newest first.
  func forEachPin(width: CGFloat, draw: (CGFloat) -> Void) {
    guard width.isFinite, width > 0 else { return }
    let inset = min(1.25, width / 2)
    func x(_ index: Int) -> CGFloat {
      min(width - inset, max(inset, width * position(points[index].time)))
    }
    var index = points.count - 1
    while index >= 0 {
      let at = x(index)
      draw(at)
      let next = at + MobileLayout.pinGap
      if next > width - inset { break }
      index -= 1
      if index < 0 || x(index) >= next { continue }
      var low = 0, high = index
      while low < high {
        let middle = low + (high - low) / 2
        if x(middle) >= next { low = middle + 1 } else { high = middle }
      }
      index = low - 1
    }
  }

  func nearest(to fraction: CGFloat) -> Point? {
    guard fraction.isFinite else { return nil }
    let time = start.addingTimeInterval(end.timeIntervalSince(start) * min(1, max(0, fraction)))
    // Entries are newest first. Prefer the first visible entry for a tie,
    // including repeated message times. A swipe may ask on every frame.
    func first(atOrBefore date: Date) -> Int {
      var low = 0, high = points.count
      while low < high {
        let middle = low + (high - low) / 2
        if points[middle].time > date { low = middle + 1 } else { high = middle }
      }
      return low
    }
    let index = first(atOrBefore: time)
    guard index > 0 else { return points.first }
    let later = points[index - 1].time
    if index < points.count, time.timeIntervalSince(points[index].time) < later.timeIntervalSince(time) {
      return points[index]
    }
    return points[first(atOrBefore: later)]
  }

  /// Short, medium and full marks share one clock with the printed labels.
  /// Even the shortest tick lands on a real second rather than a pixel grid.
  func ticks(width: CGFloat, calendar: Calendar = .current) -> [(date: Date, major: Bool)] {
    let span = end.timeIntervalSince(start)
    guard width > 8, span > 0,
          let step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]
            .first(where: { width * Double($0) / span >= 3.6 }) else { return [] }
    let hour = calendar.dateInterval(of: .hour, for: start)?.start ?? start
    let strideSeconds = Double(step)
    let index = Int(ceil(start.timeIntervalSince(hour) / strideSeconds))
    let first = hour.addingTimeInterval(Double(index * step))
    let major: Int = switch step {
    case _ where span >= 8 * 3600: 3600
    case 1, 2, 60, 120: step * 5
    case 5, 10, 300, 600: step * 3
    case 15, 30: 60
    default: 3600
    }
    var ticks: [(Date, Bool)] = []
    for (i, tick) in stride(from: first, to: end, by: strideSeconds).enumerated() {
      let x = width * position(tick)
      if x >= 3, x <= width - 3 { ticks.append((tick, ((index + i) * step).isMultiple(of: major))) }
    }
    return ticks
  }

  func adjusted(from current: TimelineEntry.ID?, later: Bool) -> Point? {
    let selected = points.firstIndex { $0.id == current }
    let index = later ? (selected ?? points.count) - 1 : (selected ?? -1) + 1
    return points.indices.contains(index) ? points[index] : nil
  }
}

struct TimelineImprint: View {
  let date: Date
  let talks: [Conversation]
  let segments: [ComputerSegment]
  let entries: [TimelineEntry]
  let selection: TimelineEntry.ID?
  let jump: (TimelineEntry.ID) -> Void

  var body: some View {
    let ranges = TimelineActivity.intervals(on: date, talks: talks, segments: segments)
    if let scale = TimelineScale(date: date, intervals: ranges, entries: entries) {
      TimelineRuler(scale: scale, ranges: ranges, select: { jump($0.id) })
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(words("按时间定位", "Jump to a time"))
      .accessibilityValue(selection.flatMap { selected in scale.points.first { $0.id == selected }?.time.clock } ??
        words("\(scale.start.clock) 到 \(scale.end.clock)", "\(scale.start.clock) to \(scale.end.clock)"))
      .accessibilityHint(words("上下轻扫，逐条定位", "Swipe up or down to move between entries"))
      .accessibilityAdjustableAction { change in
        if let point = scale.adjusted(from: selection, later: change == .increment) { jump(point.id) }
      }
      .sensoryFeedback(.selection, trigger: selection)
    }
  }
}

/// Don’t let a vertical scroll turn into a jump when it starts on the ruler.
private struct RulerDrag: UIGestureRecognizerRepresentable {
  let update: (CGFloat?, Bool) -> Void

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
      guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
      let velocity = pan.velocity(in: pan.view)
      return abs(velocity.x) > 1.4 * abs(velocity.y)
    }
  }

  func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }
  func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
    let pan = UIPanGestureRecognizer()
    pan.delegate = context.coordinator
    pan.maximumNumberOfTouches = 1
    return pan
  }

  func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
    let location = context.converter.localLocation
    // Move away from the strip to cancel without losing the reading position.
    let x = (-56...104).contains(location.y) ? location.x : nil
    switch recognizer.state {
    case .began, .changed: update(x, false)
    case .ended: update(x, true)
    default: update(nil, false)
    }
  }
}

private struct TimelineRuler: View {
  let scale: TimelineScale
  let ranges: [DateInterval]
  let select: (TimelineScale.Point) -> Void
  @State private var preview: TimelineScale.Point?

  @ScaledMetric(relativeTo: .caption) private var shortInset = MobileLayout.rulerInset
  @ScaledMetric(relativeTo: .caption) private var longInset = MobileLayout.longRulerInset

  var body: some View {
    let start = scale.start.clock, end = scale.end.clock
    let labelWidth = max(start.count, end.count) > 5 ? longInset : shortInset
    GeometryReader { proxy in
      let inset = max(8, min(labelWidth, proxy.size.width * 0.35))
      let width = max(1, proxy.size.width - 2 * inset)
      HStack(spacing: 0) {
        SwiftUI.Text(start).frame(width: inset - 8, alignment: .leading)
        Canvas { context, size in draw(&context, size: size) }
          .padding(.horizontal, 8)
        SwiftUI.Text(end).frame(width: inset - 8, alignment: .trailing)
      }
      .font(.caption.monospacedDigit()).lineLimit(1).minimumScaleFactor(0.65)
      .foregroundStyle(Paper.muted)
      .contentShape(Rectangle())
      .onTapGesture { location in
        if let point = scale.nearest(to: (location.x - inset) / width) { select(point) }
      }
      .gesture(RulerDrag { x, ended in
        let point = x.flatMap { scale.nearest(to: ($0 - inset) / width) }
        if ended {
          preview = nil
          if let point { select(point) }
        } else if preview?.id != point?.id {
          preview = point
        }
      })
      if let preview {
        let x = inset + scale.position(preview.time) * width
        Capsule().fill(Paper.accent).frame(width: 3, height: 16)
          .position(x: x, y: proxy.size.height / 2).allowsHitTesting(false)
        SwiftUI.Text(preview.time.clock)
          .font(.callout.monospacedDigit().weight(.semibold))
          .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
          .padding(.horizontal, 12).padding(.vertical, 3)
          .foregroundStyle(Paper.canvas).background(Paper.ink, in: Capsule())
          .fixedSize()
          .alignmentGuide(.leading) { -max(0, min(proxy.size.width - $0.width, x - $0.width / 2)) }
          .frame(maxWidth: .infinity, alignment: .leading)
          .offset(y: -18).allowsHitTesting(false)
      }
    }
    .frame(height: MobileLayout.rulerHeight)
    .sensoryFeedback(.selection, trigger: preview?.id) { _, id in id != nil }
    .onDisappear { preview = nil }
  }

  private func draw(_ context: inout GraphicsContext, size: CGSize) {
    let mid = size.height / 2
    var guide = Path()
    guide.move(to: CGPoint(x: 0, y: mid))
    guide.addLine(to: CGPoint(x: size.width, y: mid))
    for tick in scale.ticks(width: size.width) where tick.major {
      let x = size.width * scale.position(tick.date)
      guide.move(to: CGPoint(x: x, y: mid - 3))
      guide.addLine(to: CGPoint(x: x, y: mid + 3))
    }
    context.stroke(guide, with: .color(Paper.muted.opacity(0.3)), lineWidth: 0.75)
    var ink = Path()
    for range in ranges {
      let left = scale.position(range.start) * size.width
      let (count, pitch, thickness) = TimelineActivity.cuts(width: scale.position(range.end) * size.width - left)
      for k in 0..<count {
        let x = left + (CGFloat(k) + 0.5) * pitch
        ink.addRect(CGRect(x: x - thickness / 2, y: mid - 2, width: thickness, height: 4))
      }
    }
    context.fill(ink, with: .color(Paper.accent))
    var pins = Path()
    scale.forEachPin(width: size.width) { x in
      pins.move(to: CGPoint(x: x, y: mid - 3))
      pins.addLine(to: CGPoint(x: x, y: mid - 7))
    }
    context.stroke(pins, with: .color(Paper.ink.opacity(0.68)),
                   style: StrokeStyle(lineWidth: 2, lineCap: .round))
  }
}

/// A record and its original recordings share one clock column and axis.
struct TimelineSpine: DynamicProperty {
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.displayScale) private var scale
  @ScaledMetric(relativeTo: .subheadline) private var shortWidth = 44.0
  @ScaledMetric(relativeTo: .subheadline) private var longWidth = 70.0

  func width(_ time: String) -> CGFloat { time.count <= 5 ? shortWidth : longWidth }

  func visible(start: Date, end: Date?) -> Bool {
    guard typeSize < .xxLarge else { return false }
    guard let end, end > start else { return true }
    return Calendar.current.isDate(start, inSameDayAs: end)
  }

  func rule(width: CGFloat) -> some View {
    Rectangle().fill(Paper.muted.opacity(0.32)).frame(width: 1 / scale)
      .padding(.leading, width + 12)
  }
}

/// Time and the first line share a baseline. Every row draws its own piece of the
/// spine, so a lazy day never needs to measure the height of all its entries.
struct TimelineReadingRow<Source: View, Headline: View, Detail: View>: View {
  @Environment(\.timelineFoldTab) private var tab
  @ScaledMetric(relativeTo: .body) private var readingWidth = 136.0
  var spine = TimelineSpine()
  let start: Date
  var end: Date?
  var draft: Bool?
  var member = false
  @ViewBuilder var source: () -> Source
  @ViewBuilder var headline: () -> Headline
  @ViewBuilder var detail: () -> Detail

  var body: some View {
    let time = start.clock
    let stop = end.flatMap { $0 > start && $0.clock != time ? $0.clock : nil }
    let width = spine.width(time)
    Group {
      if spine.visible(start: start, end: end) {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
          VStack(alignment: .leading, spacing: 4) {
            SwiftUI.Text(time).fontWeight(member ? .medium : .semibold)
              .foregroundStyle(member ? Paper.muted : Paper.ink)
            if let stop { SwiftUI.Text(stop).foregroundStyle(Paper.muted) }
          }
          .font(.subheadline.monospacedDigit()).lineLimit(1).minimumScaleFactor(0.9)
          .frame(width: width, alignment: .leading)
          .accessibilityElement(children: .ignore)
          .accessibilityLabel(stop.map { words("\(time) 到 \($0)", "\(time) to \($0)") } ?? time)
          marker
          ViewThatFits(in: .horizontal) {
            VStack(alignment: .leading, spacing: 4) {
              HStack(alignment: .firstTextBaseline, spacing: 12) {
                // Reserve room for roughly eight characters before placing
                // badges beside a title. Ignore the unwrapped body width.
                headline().fixedSize(horizontal: false, vertical: true)
                  .frame(idealWidth: readingWidth, maxWidth: .infinity, alignment: .leading)
                badges.fixedSize()
              }
              detail().frame(idealWidth: 0, maxWidth: .infinity, alignment: .leading)
            }
            VStack(alignment: .leading, spacing: 6) {
              headline().fixedSize(horizontal: false, vertical: true)
              detail()
              badges
            }
          }.frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, member ? 8 : 12)
        .frame(minHeight: 48)
        .background(alignment: .leading) { spine.rule(width: width) }
      } else {
        VStack(alignment: .leading, spacing: 6) {
          TimelineByline(start: start, end: end, draft: draft) { badges }
          headline()
          detail()
        }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, member ? 8 : 12)
      }
    }
    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    .contentShape(Rectangle())
  }

  private var badges: some View {
    HStack(spacing: 8) { icons; disclosure }
  }

  // The tab travels with its badges when a narrow title needs the full
  // width. The entire row remains the disclosure button.
  @ViewBuilder private var disclosure: some View {
    if let tab {
      tab.scaleEffect(0.75).frame(width: 28, height: 20)
        .alignmentGuide(.firstTextBaseline) { $0.height / 2 + 6 }
    }
  }

  private var icons: some View {
    source().labelStyle(.iconOnly).font(.footnote).foregroundStyle(Paper.muted)
      .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
  }

  @ViewBuilder private var marker: some View {
    let dot = Circle().fill(draft == true ? Paper.canvas : Paper.muted)
      .overlay { Circle().strokeBorder(Paper.muted, lineWidth: 1) }
      .frame(width: member && draft != true ? 3 : 5, height: member && draft != true ? 3 : 5)
      .frame(width: 24)
      .alignmentGuide(.firstTextBaseline) { $0.height / 2 + 6 }
    if let draft {
      dot.accessibilityLabel(draft ? words("草稿", "Draft") : words("已整理", "Organized"))
    } else { dot.accessibilityHidden(true) }
  }
}

struct TimelineByline<Source: View>: View {
  let start: Date
  let end: Date?
  var draft: Bool? = nil
  var showsDate = false
  var prominent = false
  @ViewBuilder var source: () -> Source

  // The undated rows belong to a single day. Dated search and detail metadata stay compact.
  private var startFont: Font {
    if prominent { return .system(.title, design: .rounded, weight: .semibold).monospacedDigit() }
    return (showsDate ? Font.footnote : .subheadline.weight(.semibold)).monospacedDigit()
  }
  private var endFont: Font {
    if prominent { return .system(.title3, design: .rounded, weight: .medium).monospacedDigit() }
    return (showsDate ? Font.footnote : .subheadline.weight(.medium)).monospacedDigit()
  }

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: prominent ? 6 : 8) {
        if showsDate { SwiftUI.Text(start.calendarLabel(month: .wide, through: end)).fixedSize() }
        time.fixedSize()
        Spacer(minLength: 0)
        metadata(alignment: .trailing).fixedSize()
      }
      VStack(alignment: .leading, spacing: 4) {
        ViewThatFits(in: .horizontal) {
          if showsDate && draft == nil {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
              SwiftUI.Text(start.calendarLabel(month: .abbreviated, through: end))
              if let end, stop != nil, Calendar.current.isDate(start, inSameDayAs: end),
                 Bundle.main.preferredLocalizations.first?.hasPrefix("zh") != true {
                SwiftUI.Text((start..<end).formatted(.interval.hour().minute()))
                  .font(startFont).foregroundStyle(Paper.ink)
              } else {
                time
              }
            }.fixedSize()
          }
          VStack(alignment: .leading, spacing: 4) {
            if showsDate { SwiftUI.Text(start.calendarLabel(month: .wide, through: end)) }
            ViewThatFits(in: .horizontal) {
              time.fixedSize()
              VStack(alignment: .leading, spacing: 4) {
                startTime
                if let stop { SwiftUI.Text(words("至 \(stop)", "to \(stop)")).font(endFont) }
              }
            }
          }
        }
        metadata(alignment: .leading)
      }
    }
    .font(.footnote).foregroundStyle(Paper.muted)
  }

  @ViewBuilder private func metadata(alignment: HorizontalAlignment) -> some View {
    if prominent {
      VStack(alignment: alignment, spacing: 4) {
        SwiftUI.Text(start.calendarLabel(month: .wide, through: end))
        source()
      }
    } else {
      source()
    }
  }

  private var stop: String? { end?.endClock(from: start, datesShown: showsDate || prominent) }

  private var startTime: some View {
    HStack(spacing: 6) {
      if let draft {
        Image(systemName: draft ? "circle" : "circle.fill").font(.system(size: 7)).foregroundStyle(Paper.accent)
          .accessibilityLabel(draft ? words("草稿", "Draft") : words("已整理", "Organized"))
      }
      SwiftUI.Text(start.clock).font(startFont).foregroundStyle(Paper.ink)
    }
  }

  private var time: some View {
    HStack(alignment: .firstTextBaseline, spacing: showsDate ? 6 : 3) {
      startTime
      if let stop {
        SwiftUI.Text("–").font(endFont).accessibilityHidden(true)
        SwiftUI.Text(stop).font(endFont)
      }
    }
  }
}
