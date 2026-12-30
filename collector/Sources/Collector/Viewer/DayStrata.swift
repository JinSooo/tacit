import SwiftUI
import CollectorCore

/// 详细时间线的章节标记和来源泳道，支持选择记录和筛选。
struct DayStrata: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.viewerAccent) private var accent
  struct Chapter: Identifiable, Hashable {
    let id: Int
    let start: Date
    let end: Date
    let text: String
  }

  static func chapters(from diary: DayDiary?, on day: Date, calendar: Calendar = .current) -> [Chapter] {
    (diary?.detail?.timeline ?? []).enumerated().compactMap { i, chapter in
      guard let start = chapter.startInstant ?? ViewerTime.clockOnDay(chapter.start, day: day, calendar: calendar),
            let end = chapter.endInstant ?? ViewerTime.clockOnDay(chapter.end, day: day, calendar: calendar) else { return nil }
      return Chapter(id: i, start: start, end: end <= start ? ViewerTime.dayBounds(day, calendar: calendar).end : end, text: chapter.text)
    }
  }

  let records: [HistoryRecord]
  let chapters: [Chapter]
  let day: Date
  var now = Date()
  let selected: String?
  @Binding var brush: ClosedRange<Date>?
  @Binding var lane: Lane?
  @Binding var isScrolling: Bool
  /// 对话记录的总结标题（记录 id → 标题），悬停时代替"对话"二字。
  var conversationTitles: [String: String] = [:]
  let onSelect: (HistoryRecord) -> Void

  // 竖向滚动会让图表扫过不动的指针。保留落点供缩放和停稳后使用，滚动途中不做命中查询和提示卡布局。
  @State private var pointer: CGPoint?
  private var hover: CGPoint? { isScrolling && dragStart == nil ? nil : pointer }
  @State private var dragStart: CGFloat?
  @State private var zoom = StrataZoom()
  @State private var cache = StrataLayoutCache()
  @Environment(\.colorScheme) private var colorScheme
  static let axisHeight: CGFloat = 18
  static let chapterHeight: CGFloat = 22

  var labelWidth: CGFloat { AppLanguage.current == .zh ? 60 : 84 }
  var laneHeight: CGFloat { 16 }
  var laneGap: CGFloat { 4 }
  var lanePitch: CGFloat { laneHeight + laneGap }

  /// 每条记录落在哪条泳道只算一次：以前画每条记录都要把整天的泳道重算一遍，一天上千条记录时是平方级（2026-12-07 实测）。
  var layout: StrataLayout { cache.layout(for: records) }
  var lanes: [Lane] { layout.lanes }
  var chapterTop: CGFloat { Self.axisHeight + 4 }
  var lanesTop: CGFloat { chapterTop + (chapters.isEmpty ? 0 : Self.chapterHeight + 8) }
  var height: CGFloat { lanesTop + CGFloat(lanes.count) * lanePitch + 4 }

  /// 时间轴只覆盖有活动的小时，前后各留一点；今天会延伸到此刻。
  var fullDomain: ClosedRange<Date> {
    let bounds = ViewerTime.dayBounds(day)
    let cal = Calendar.current
    var lo = records.map(\.start).min() ?? bounds.start.addingTimeInterval(8 * 3600)
    var hi = records.map { $0.end ?? $0.start }.max() ?? bounds.start.addingTimeInterval(20 * 3600)
    for c in chapters { lo = min(lo, c.start); hi = max(hi, c.end) }
    if cal.isDate(day, inSameDayAs: now) { hi = max(hi, now) }
    lo = max(bounds.start, cal.dateInterval(of: .hour, for: lo)?.start ?? lo)
    hi = min(bounds.end, (cal.dateInterval(of: .hour, for: hi)?.end ?? hi))
    if hi.timeIntervalSince(lo) < 4 * 3600 { hi = min(bounds.end, lo.addingTimeInterval(4 * 3600)); lo = min(lo, hi.addingTimeInterval(-4 * 3600)) }
    return lo...max(hi, lo.addingTimeInterval(3600))
  }

  var body: some View {
    GeometryReader { geo in
      let full = fullDomain
      let d = zoom.visible(full)
      // 泳道右端和上面的统计、下面列表的右边线对齐；最后一个整点标签会自己往里收，不需要另留边。
      let plot = CGRect(x: labelWidth, y: 0, width: max(10, geo.size.width - labelWidth), height: height)
      let _ = { zoom.full = full; zoom.plot = plot }()
      let key = StrataCanvas.Key(layout: ObjectIdentifier(layout), chapters: chapters, plot: plot, domain: d,
                                 selected: selected, brush: brush, lane: lane, accent: accent, scheme: colorScheme,
                                 now: Calendar.current.isDate(day, inSameDayAs: now) ? Int(now.timeIntervalSince1970 / 60) : nil)
      ZStack(alignment: .topLeading) {
        // 缩放不做推拉动画：每一帧都要按新刻度重画整天的记录，实测会连续掉帧；双指缩放和平移本来就跟手。
        // 整天的记录只在数据、选中、筛选或尺寸变了时重画；指针移动只挪上面那条虚线和提示卡。
        StrataCanvas(key: key) { ctx in draw(ctx, plot: plot, domain: d) }.equatable()
        hoverLine(plot: plot)
        laneLabels
      }
      .contentShape(Rectangle())
      .onContinuousHover { phase in
        let next: CGPoint?
        if case .active(let point) = phase { next = point } else { next = nil }
        zoom.hoverX = next?.x
        if !isScrolling && (next == nil) != (pointer == nil) {
          withAnimation(Motion.quick) { pointer = next }
        } else {
          pointer = next
        }
      }
      .gesture(
        DragGesture(minimumDistance: 0)
          .onChanged { g in
            pointer = g.location
            if dragStart == nil { dragStart = g.startLocation.x }
            if abs(g.translation.width) > 4, let s = dragStart, s >= plot.minX {
              let a = time(s, plot, d), b = time(g.location.x, plot, d)
              brush = min(a, b)...max(a, b)
            }
          }
          .onEnded { g in
            defer { dragStart = nil }
            guard abs(g.translation.width) <= 4 else { return }
            click(g.location, plot: plot, domain: d)
          }
      )
      .overlay(alignment: .topLeading) { tooltip(plot: plot, domain: d, width: geo.size.width) }
      .overlay(alignment: .topTrailing) { zoomControls }
    }
    .frame(height: height)
    .animation(Motion.quick, value: lane)
    .onAppear { zoom.install() }
    .onDisappear { zoom.uninstall() }
    .onChange(of: day) { zoom.window = nil }
  }

  // MARK: 交互

  func x(_ t: Date, _ plot: CGRect, _ d: ClosedRange<Date>) -> CGFloat {
    plot.minX + CGFloat(t.timeIntervalSince(d.lowerBound) / d.upperBound.timeIntervalSince(d.lowerBound)) * plot.width
  }
  func time(_ x: CGFloat, _ plot: CGRect, _ d: ClosedRange<Date>) -> Date {
    let f = min(1, max(0, (x - plot.minX) / plot.width))
    return d.lowerBound.addingTimeInterval(Double(f) * d.upperBound.timeIntervalSince(d.lowerBound))
  }

  func laneIndex(at y: CGFloat) -> Int? {
    let offset = y - lanesTop
    let i = Int(offset / lanePitch)
    return offset >= 0 && i < lanes.count ? i : nil
  }

  func hit(_ p: CGPoint, plot: CGRect, domain d: ClosedRange<Date>) -> HistoryRecord? {
    guard let i = laneIndex(at: p.y), p.x >= plot.minX else { return nil }
    var best: (HistoryRecord, CGFloat)?
    for (r, lane) in zip(records, layout.laneIndex) where lane == i {
      let a = x(r.start, plot, d), b = max(a + 2, x(r.end ?? r.start, plot, d))
      let dist: CGFloat = p.x < a ? a - p.x : (p.x > b ? p.x - b : 0)
      if dist <= 4, best == nil || dist < best!.1 || (dist == best!.1 && b - a < 6) { best = (r, dist) }
    }
    return best?.0
  }

  struct ChapterSlot {
    let chapter: Chapter
    let lo: CGFloat
    let hi: CGFloat
    let labelWidth: CGFloat?

    func distance(to x: CGFloat) -> CGFloat { max(lo - x, x - hi, 0) }
  }

  func chapterSlots(plot: CGRect, domain d: ClosedRange<Date>) -> [ChapterSlot] {
    let shown = chapters.filter { c in
      if c.start == c.end { return d.contains(c.start) }
      return c.end > d.lowerBound && c.start < d.upperBound
    }
    let spans = shown.map { c in (lo: x(max(c.start, d.lowerBound), plot, d), hi: x(min(c.end, d.upperBound), plot, d)) }
    // 旧回顾章节可能交叉，全部记录页仍按下一段的起点裁切。
    return ChapterStrip.layout(spans.map { (lo: Double($0.lo), hi: Double($0.hi)) }).map {
      ChapterSlot(chapter: shown[$0.index], lo: CGFloat($0.lo), hi: CGFloat($0.hi), labelWidth: $0.label.map { CGFloat($0) })
    }
  }

  func chapter(at p: CGPoint, plot: CGRect, domain d: ClosedRange<Date>) -> Chapter? {
    guard p.x >= plot.minX, p.x <= plot.maxX, p.y >= chapterTop, p.y <= chapterTop + Self.chapterHeight else { return nil }
    let slots = chapterSlots(plot: plot, domain: d)
    return slots.first { $0.distance(to: p.x) == 0 }?.chapter
  }

  func click(_ p: CGPoint, plot: CGRect, domain d: ClosedRange<Date>) {
    if p.x < plot.minX, let i = laneIndex(at: p.y) {
      lane = lane == lanes[i] ? nil : lanes[i]
    } else if let c = chapter(at: p, plot: plot, domain: d) {
      brush = brush == c.start...c.end ? nil : c.start...c.end
    } else if let r = hit(p, plot: plot, domain: d) {
      onSelect(r)
    } else if brush != nil {
      brush = nil
    }
  }

  /// 有框选时可以放大到选区；放大后可以复位。
  @ViewBuilder var zoomControls: some View {
    let canZoomToBrush = brush.map { b in
      zoom.window.map { b.upperBound.timeIntervalSince(b.lowerBound) < $0.upperBound.timeIntervalSince($0.lowerBound) * 0.9 } ?? true
    } ?? false
    if canZoomToBrush || zoom.window != nil {
      HStack(spacing: 4) {
        if canZoomToBrush, let b = brush {
          Button { zoom.show(b) } label: { PhIcon("magnifying-glass-plus", size: 14).frame(width: 22, height: 20) }
            .help(L10n.zoomToSelection).accessibilityLabel(L10n.zoomToSelection)
        }
        if zoom.window != nil {
          Button { zoom.window = nil } label: { PhIcon("arrows-out", size: 14).frame(width: 22, height: 20) }
            .help(L10n.showWholeDay).accessibilityLabel(L10n.showWholeDay)
        }
      }
      .buttonStyle(.plain)
      .foregroundStyle(Palette.muted)
      .padding(4)
      .background(Palette.paperRaised, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).strokeBorder(Palette.hairline))
      .offset(y: -4)
      .transition(.opacity)
    }
  }

  // MARK: 绘制

  /// 刻度：主刻度标时间，次刻度只画淡线。按可见宽度挑最细的一档。
  static let tickSteps: [TimeInterval] = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 28800, 43200, 86400]
  static func ticks(span: TimeInterval, width: CGFloat, lang: AppLanguage = .current) -> (major: TimeInterval, minor: TimeInterval?) {
    // At the trailing edge the final time moves half a label to the left.
    let spacing = lang == .en ? 104.0 : 72.0
    let major = tickSteps.first { span / $0 <= Double(width) / spacing } ?? tickSteps.last!
    let minor = tickSteps.last { $0 < major && major.truncatingRemainder(dividingBy: $0) == 0 && span / $0 <= Double(width) / 12 }
    return (major, minor)
  }

  var laneLabels: some View {
    let hovered = hover.flatMap { laneIndex(at: $0.y) }.map { lanes[$0] }
    return VStack(alignment: .leading, spacing: laneGap) {
      ForEach(lanes, id: \.self) { l in
        Text(l.name)
          .font(.system(size: TextSize.meta, weight: lane == l || hovered == l ? .semibold : .regular))
          .foregroundStyle(lane == l ? accent : hovered == l ? Palette.ink : Palette.muted)
          .lineLimit(1).fixedSize()
          .frame(width: labelWidth - 8, height: laneHeight, alignment: .leading)
      }
    }
    .padding(.top, lanesTop)
    .allowsHitTesting(false)
  }

  // 名称标识来源，灰阶表示阅读优先级。只给当前选中项和时间指针用主题色。
  private static let laneColors: [Lane: Color] = [
    .screen: Palette.dynamic(0x85858F, 0x92929B),
    .browser: Palette.dynamic(0x71717B, 0xA0A0AB),
    .agent: Palette.readingBody,
    .voice: Palette.dynamic(0x585863, 0xC7C7CF),
  ]

  func draw(_ ctx: GraphicsContext, plot: CGRect, domain d: ClosedRange<Date>) {
    let cal = Calendar.current
    let span = d.upperBound.timeIntervalSince(d.lowerBound)
    let (major, minor) = Self.ticks(span: span, width: plot.width)
    let step = minor ?? major
    let bottom = height - 4
    let dayStart = cal.startOfDay(for: day)
    // 缩放后画在可见范围外的部分要裁掉，泳道标签在左边不受影响。
    let labels = ctx
    var ctx = ctx
    ctx.clip(to: Path(CGRect(x: plot.minX - 4, y: 0, width: plot.width + 8, height: height)))

    // 刻度：按当天零点对齐
    var t = dayStart.addingTimeInterval((d.lowerBound.timeIntervalSince(dayStart) / step).rounded(.up) * step)
    while t <= d.upperBound {
      let px = x(t, plot, d)
      let offset = t.timeIntervalSince(dayStart)
      let isMajor = abs(offset.remainder(dividingBy: major)) < 1
      var line = Path(); line.move(to: CGPoint(x: px, y: Self.axisHeight)); line.addLine(to: CGPoint(x: px, y: bottom))
      ctx.stroke(line, with: .color(Palette.ink.opacity(isMajor ? 0.08 : 0.035)), lineWidth: 1)
      if isMajor {
        let label = major >= 3600 && AppLanguage.current == .zh ? String(format: "%02d", cal.component(.hour, from: t)) : ViewerFormat.clock(t)
        let text = labels.resolve(Text(label).font(.system(size: TextSize.meta)).monospacedDigit().foregroundStyle(Palette.muted))
        let halfWidth = text.measure(in: CGSize(width: 100, height: Self.axisHeight)).width / 2
        let labelX = min(max(px, halfWidth), plot.maxX - halfWidth)
        labels.draw(text, at: CGPoint(x: labelX, y: 8), anchor: .center)
      }
      t = t.addingTimeInterval(step)
    }

    for (i, slot) in chapterSlots(plot: plot, domain: d).enumerated() {
      let c = slot.chapter
      let w = slot.hi - slot.lo
      let inset: CGFloat = w > 2 ? 0.5 : 0
      let full = CGRect(x: min(slot.lo, plot.maxX - w) + inset, y: chapterTop, width: w - 2 * inset, height: Self.chapterHeight)
      let active = brush == c.start...c.end
      let label = slot.labelWidth.flatMap { fitted(c.text, width: $0, ctx: ctx) }
      let rect = label == nil ? CGRect(x: full.minX, y: full.midY - 3, width: full.width, height: 6) : full
      let alpha = label == nil ? 0.16 : (i % 2 == 0 ? 0.08 : 0.05)
      ctx.fill(Path(roundedRect: rect, cornerRadius: min(Radius.control, rect.height / 2)),
               with: .color((active ? accent : Palette.ink).opacity(active ? 0.3 : alpha)))
      if let label { ctx.draw(label, at: CGPoint(x: rect.minX + 6, y: rect.midY), anchor: .leading) }
    }

    // 泳道底色
    for (i, l) in layout.lanes.enumerated() {
      let y = lanesTop + CGFloat(i) * lanePitch
      let dim = lane != nil && lane != l
      ctx.fill(Path(roundedRect: CGRect(x: plot.minX, y: y, width: plot.width, height: laneHeight), cornerRadius: min(Radius.control, laneHeight / 2)),
               with: .color(Palette.ink.opacity(dim ? 0.02 : 0.05)))
    }

    // 活动
    var selectedRect: CGRect?
    let layout = self.layout, lanes = layout.lanes
    for (r, i) in zip(records, layout.laneIndex) {
      let sourceLane = lanes[i]
      let y = lanesTop + CGFloat(i) * lanePitch
      let a = x(r.start, plot, d)
      let recordSelected = r.id == selected
      let color = recordSelected ? accent : Self.laneColors[sourceLane, default: Palette.muted]
      let dim = (lane != nil && lane != sourceLane) || (brush.map { !overlaps(r, $0) } ?? false)
      let alpha = dim ? 0.25 : 0.9
      if r.isSpan, let e = r.end, x(e, plot, d) - a >= 2 {
        let inset: CGFloat = 2
        let rect = CGRect(x: a, y: y + inset, width: x(e, plot, d) - a, height: laneHeight - 2 * inset)
        ctx.fill(Path(roundedRect: rect, cornerRadius: min(Radius.control, rect.height / 2, rect.width / 2)), with: .color(color.opacity(alpha)))
        if recordSelected { selectedRect = rect }
      } else {
        let inset: CGFloat = 3
        let rect = CGRect(x: a - 1, y: y + inset, width: 2, height: laneHeight - 2 * inset)
        ctx.fill(Path(roundedRect: rect, cornerRadius: rect.width / 2), with: .color(color.opacity(alpha)))
        if recordSelected { selectedRect = rect }
      }
    }

    // 框选
    if let b = brush {
      let a = x(max(b.lowerBound, d.lowerBound), plot, d), e = x(min(b.upperBound, d.upperBound), plot, d)
      let rect = CGRect(x: a, y: Self.axisHeight, width: max(2, e - a), height: bottom - Self.axisHeight)
      ctx.fill(Path(roundedRect: rect, cornerRadius: Radius.control), with: .color(accent.opacity(0.08)))
      ctx.stroke(Path(roundedRect: rect, cornerRadius: Radius.control), with: .color(accent.opacity(0.55)), lineWidth: 1)
    }

    // 选中
    if let s = selectedRect {
      let ring = s.insetBy(dx: -3, dy: -3)
      ctx.stroke(Path(roundedRect: ring, cornerRadius: Radius.control), with: .color(accent), lineWidth: 1.5)
    }

    // 此刻（当前位置用强调色）
    if cal.isDate(day, inSameDayAs: now) {
      let px = x(now, plot, d)
      var line = Path(); line.move(to: CGPoint(x: px, y: Self.axisHeight - 2)); line.addLine(to: CGPoint(x: px, y: bottom))
      ctx.stroke(line, with: .color(accent), lineWidth: 1.2)
      ctx.fill(Path(ellipseIn: CGRect(x: px - 3, y: Self.axisHeight - 5, width: 6, height: 6)), with: .color(accent))
    }
  }

  /// 悬停指示线单独一层，指针移动时不重画整天的记录。
  @ViewBuilder func hoverLine(plot: CGRect) -> some View {
    if let h = hover, h.x >= plot.minX, h.x <= plot.maxX {
      Path { line in
        line.move(to: CGPoint(x: h.x, y: Self.axisHeight)); line.addLine(to: CGPoint(x: h.x, y: height - 4))
      }
      .stroke(Palette.ink.opacity(0.25), style: StrokeStyle(lineWidth: 1, dash: [2, 2]))
      .allowsHitTesting(false)
    }
  }

  /// 时间线只放完整标题，全部记录页仍允许旧章节带省略号。
  func fitted(_ text: String, width: CGFloat, ctx: GraphicsContext) -> GraphicsContext.ResolvedText? {
    func resolve(_ s: String) -> GraphicsContext.ResolvedText {
      ctx.resolve(Text(s).font(.system(size: TextSize.meta)).foregroundStyle(Palette.ink))
    }
    let full = resolve(text)
    if full.measure(in: CGSize(width: 10_000, height: 20)).width <= width { return full }
    // 截得只剩两三个字认不出是哪一段，不如只画色条；指着时另有全文。
    guard width >= 4.5 * TextSize.meta else { return nil }
    var chars = Array(text)
    while chars.count > 2 {
      chars.removeLast(max(1, chars.count / 8))
      let r = resolve(String(chars) + "…")
      if r.measure(in: CGSize(width: 10_000, height: 20)).width <= width { return r }
    }
    return nil
  }

  func overlaps(_ r: HistoryRecord, _ b: ClosedRange<Date>) -> Bool {
    r.start <= b.upperBound && (r.end ?? r.start) >= b.lowerBound
  }

  @ViewBuilder func tooltip(plot: CGRect, domain d: ClosedRange<Date>, width: CGFloat) -> some View {
    if let h = hover, dragStart == nil, h.x >= plot.minX, h.x <= plot.maxX {
      let r = hit(h, plot: plot, domain: d)
      let c = r == nil ? chapter(at: h, plot: plot, domain: d) : nil
      let time = ViewerFormat.clock(self.time(h.x, plot, d))
      let titleWidth: CGFloat = r != nil || c != nil ? 300 : 96
      VStack(alignment: .leading, spacing: 4) {
        if let r {
          HStack(spacing: 8) {
            Text(SourceInfo.name(r.source, catalog: store.capture.sources))
            Text(range(r)).monospacedDigit()
          }
          .font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
          Text(conversationTitles[r.id] ?? RecordText.title(r, appShown: false)).font(.system(size: TextSize.body, weight: .medium)).foregroundStyle(Palette.ink).lineLimit(2)
        } else if let c {
          let t = self.time(h.x, plot, d)
          let all = [c] + chapters.filter { $0 != c && $0.start <= t && t <= $0.end }.prefix(2)
          ForEach(all) { c in
            Text("\(ViewerFormat.clock(c.start))–\(ViewerFormat.clock(c.end))").font(.system(size: TextSize.meta)).monospacedDigit()
              .foregroundStyle(Palette.muted)
              .padding(.top, c == all[0] ? 0 : 4)
            Text(c.text).font(.system(size: TextSize.body)).foregroundStyle(Palette.ink)
          }
        } else {
          Text(time).font(.system(size: TextSize.meta, weight: .medium)).monospacedDigit().foregroundStyle(Palette.ink)
        }
      }
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: titleWidth == 300 ? titleWidth : nil, alignment: .leading)
      .padding(.horizontal, 12).padding(.vertical, 8)
      .background(Palette.paperRaised, in: RoundedRectangle(cornerRadius: Radius.group, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: Radius.group, style: .continuous).strokeBorder(Palette.hairline))
      .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
      .offset(x: min(max(0, h.x - 24), max(0, width - titleWidth - 24)), y: height + 8)
      .allowsHitTesting(false)
      .transition(.opacity)
    }
  }

  func range(_ r: HistoryRecord) -> String {
    guard let e = r.end, ViewerFormat.clock(e) != ViewerFormat.clock(r.start) else { return ViewerFormat.clock(r.start) }
    return "\(ViewerFormat.clock(r.start))–\(ViewerFormat.clock(e))"
  }
}



/// 泳道和每条记录所在泳道的序号，跟着记录一起换。
final class StrataLayout {
  let lanes: [Lane]
  let laneIndex: [Int]

  init(_ records: [HistoryRecord]) {
    let of = records.map { Lane.of($0.source) }
    let present = Set(of)
    lanes = Lane.allCases.filter(present.contains)
    let position = Dictionary(uniqueKeysWithValues: lanes.enumerated().map { ($1, $0) })
    laneIndex = of.map { position[$0]! }
  }
}

/// 只在记录变了时重建；同一份数组（没重新读取）直接命中。
final class StrataLayoutCache {
  private var records: [HistoryRecord]?
  private var cached: StrataLayout?

  func layout(for records: [HistoryRecord]) -> StrataLayout {
    if let cached, self.records == records { return cached }
    let next = StrataLayout(records)
    self.records = records
    cached = next
    return next
  }
}

/// 整天记录的那张图。外面的视图因为悬停、滚动重算时，只要 key 没变就沿用上次画好的。
private struct StrataCanvas: View, Equatable {
  struct Key: Equatable {
    let layout: ObjectIdentifier
    let chapters: [DayStrata.Chapter]
    let plot: CGRect
    let domain: ClosedRange<Date>
    let selected: String?
    let brush: ClosedRange<Date>?
    let lane: Lane?
    let accent: Color
    let scheme: ColorScheme
    let now: Int?
  }

  let key: Key
  let draw: (GraphicsContext) -> Void

  static func == (a: Self, b: Self) -> Bool { a.key == b.key }

  var body: some View {
    Canvas { ctx, _ in draw(ctx) }
  }
}
