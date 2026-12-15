import AppKit

/// 圆相：一笔画成、留一道开口的墨圈（禅宗“以心传心”，不说出口也懂，就是 Tacit 的意思）。
/// 参数都在 1024×1024、y 向下的画布上，和 assets/icons/AppIcon.icon 里的 SVG 是同一组数字。
enum Enso {
  struct Style {
    /// 笔画粗细倍数。小图标和菜单栏加粗，免得细处糊掉。
    var weight: CGFloat = 1
    /// 收笔最细处不低于最粗处的这个比例；0 表示收成尖。
    var tailFloor: CGFloat = 0
    /// 收笔处的几道飞白，只在大图上看得见。
    var dryBrush = true
  }

  static let center = CGPoint(x: 520, y: 514)
  static let radius: CGFloat = 276
  static let startAngle: CGFloat = 124
  static let sweep: CGFloat = 344
  static let tilt: CGFloat = -9
  static let squash: CGFloat = 0.958
  /// 起笔最重，往上越写越轻，到右下收笔。
  static let widths: [(CGFloat, CGFloat)] = [(0, 114), (0.05, 118), (0.16, 108), (0.3, 92), (0.42, 78), (0.55, 82),
                                             (0.68, 76), (0.8, 58), (0.9, 36), (1, 0)]
  /// 半径微微起伏，收笔往里收一点，从起笔里侧擦过去。
  static let drift: [(CGFloat, CGFloat)] = [(0, 4), (0.3, 10), (0.6, 4), (0.85, -14), (1, -40)]
  static let dryStreaks: [(at: CGFloat, from: CGFloat, to: CGFloat, width: CGFloat)] = [
    (0.44, 0.72, 0.975, 0.07), (0.74, 0.80, 1.0, 0.055), (0.22, 0.86, 0.985, 0.04)]

  static func smooth(_ stops: [(CGFloat, CGFloat)], _ t: CGFloat) -> CGFloat {
    for (a, b) in zip(stops, stops.dropFirst()) where t >= a.0 && t <= b.0 {
      var u = b.0 > a.0 ? (t - a.0) / (b.0 - a.0) : 0
      u = u * u * (3 - 2 * u)
      return a.1 + (b.1 - a.1) * u
    }
    return stops.last?.1 ?? 0
  }

  /// 轮廓的点，画布坐标（y 向下）。第一组是笔画外形，其余是要挖空的飞白。
  static func outlines(_ style: Style = .init(), progress: CGFloat = 1) -> [[CGPoint]] {
    let p = min(1, max(0, progress))
    guard p > 0 else { return [] }
    let ct = cos(tilt * .pi / 180), st = sin(tilt * .pi / 180)
    let heaviest = widths.map(\.1).max() ?? 1
    func point(_ t: CGFloat, _ offset: CGFloat) -> CGPoint {
      let angle = (startAngle + sweep * t) * .pi / 180
      let r = radius + smooth(drift, t) + offset + sin(t * .pi * 5 + 0.7) * (1 - t)
      let x = r * cos(angle), y = r * sin(angle) * squash
      return CGPoint(x: center.x + x * ct - y * st, y: center.y + x * st + y * ct)
    }
    let length = sweep * .pi / 180 * radius
    func base(_ t: CGFloat) -> CGFloat { max(smooth(widths, t), heaviest * style.tailFloor) * style.weight }
    // 起笔是斜切的圆头：外沿先落笔，里沿晚一点。
    func half(_ t: CGFloat, outer: Bool) -> CGFloat {
      var w = base(t) / 2
      let reach = base(0) / 2 / length * (outer ? 0.9 : 1.7)
      if t < reach { w *= (max(0, 1 - pow((reach - t) / reach, 2))).squareRoot() }
      return w
    }
    // 保留成品的采样点；动效在小尺寸上用较少的点。
    let steps = p == 1 ? 1100 : max(3, Int(ceil(420 * p)))
    let ts = (0...steps).map { p * CGFloat($0) / CGFloat(steps) }
    let outer = ts.map { point($0, half($0, outer: true)) }
    let inner = ts.map { point($0, -half($0, outer: false)) }
    var tip: [CGPoint] = []
    if p < 1, let outside = outer.last, let inside = inner.last {
      let ho = half(p, outer: true), hi = half(p, outer: false)
      let mid = (ho - hi) / 2, r = (ho + hi) / 2
      let c = point(p, mid), ahead = point(min(1, p + 0.003), mid)
      let nx = outside.x - inside.x, ny = outside.y - inside.y
      let fx = ahead.x - c.x, fy = ahead.y - c.y
      let normal = hypot(nx, ny), forward = hypot(fx, fy)
      if normal > 0, forward > 0 {
        for j in 1...13 {
          let angle = CGFloat(j) * .pi / 14
          let across = r * cos(angle) / normal
          let along = 0.55 * r * sin(angle) / forward
          tip.append(CGPoint(x: c.x + nx * across + fx * along, y: c.y + ny * across + fy * along))
        }
      }
    }
    var shapes = [outer + tip + inner.reversed()]
    if style.dryBrush {
      for streak in dryStreaks where streak.from < p {
        let end = min(streak.to, p)
        let steps = p == 1 ? 220 : 90
        var a: [CGPoint] = [], b: [CGPoint] = []
        for i in 0...steps {
          let fraction = CGFloat(i) / CGFloat(steps)
          let t = streak.from + (end - streak.from) * fraction
          let u = end == streak.to ? fraction : (t - streak.from) / (streak.to - streak.from)
          let profile = streak.to < 1 ? pow(sin(.pi * u), 0.9) : pow(min(1, u * 2.2), 0.9)
          let inner = half(t, outer: false), w = half(t, outer: true) + inner
          let h = streak.width * w * profile / 2
          a.append(point(t, -inner + w * streak.at + h)); b.append(point(t, -inner + w * streak.at - h))
        }
        shapes.append(a + b.reversed())
      }
    }
    return shapes
  }

  /// 放进 tile：画布的 1024 对应 tile 的宽，y 翻成向上。
  static func path(in tile: CGRect, style: Style = .init()) -> NSBezierPath {
    let k = tile.width / 1024
    return polygon(outlines(style).map { $0.map { CGPoint(x: tile.minX + $0.x * k, y: tile.maxY - $0.y * k) } })
  }

  /// 按外形的边界居中、缩放到 rect 的 fraction；同时给出圆心的位置，供菜单栏在圈里加符号。
  static func fit(in rect: CGRect, fraction: CGFloat, style: Style = .init()) -> (path: NSBezierPath, center: CGPoint) {
    let shapes = outlines(style)
    let all = shapes[0]
    let minX = all.map(\.x).min()!, maxX = all.map(\.x).max()!, minY = all.map(\.y).min()!, maxY = all.map(\.y).max()!
    let k = min(rect.width, rect.height) * fraction / max(maxX - minX, maxY - minY)
    let ox = rect.midX - (minX + maxX) / 2 * k, oy = rect.midY + (minY + maxY) / 2 * k
    func map(_ p: CGPoint) -> CGPoint { CGPoint(x: ox + p.x * k, y: oy - p.y * k) }
    return (polygon(shapes.map { $0.map(map) }), map(center))
  }

  /// SVG 路径（画布坐标），给 AppIcon.icon 和官网用。
  static func svgPath(_ style: Style = .init()) -> String {
    outlines(style).map { shape in
      "M" + shape.map { String(format: "%.1f %.1f", $0.x, $0.y) }.joined(separator: "L") + "Z"
    }.joined()
  }

  private static func polygon(_ shapes: [[CGPoint]]) -> NSBezierPath {
    let path = NSBezierPath()
    path.windingRule = .evenOdd
    for shape in shapes {
      guard let first = shape.first else { continue }
      path.move(to: first)
      for p in shape.dropFirst() { path.line(to: p) }
      path.close()
    }
    return path
  }
}

/// 应用图标：纸色底上一笔墨色圆相，全是纯色，不用渐变。
/// macOS 26 起系统读 assets/icons/AppIcon.icon（另有深色外观）；这里画的是更早系统用的 icns、网页和 Android 图标。
enum AppIconArt {
  static let background: UInt32 = 0xF6F3EC
  static let ink: UInt32 = 0x1C1B1A
  static let darkBackground: UInt32 = 0x1E1D1B
  static let darkInk: UInt32 = 0xECE7DE

  static func image(size: CGFloat) -> NSImage {
    NSImage(size: NSSize(width: size, height: size), flipped: false) { rect in
      draw(in: rect, compact: size <= 32); return true
    }
  }

  static func rgb(_ v: UInt32, _ a: CGFloat = 1) -> NSColor {
    NSColor(
      srgbRed: CGFloat((v >> 16) & 0xff) / 255,
      green: CGFloat((v >> 8) & 0xff) / 255,
      blue: CGFloat(v & 0xff) / 255,
      alpha: a
    )
  }

  static func draw(in rect: CGRect) {
    draw(in: rect, compact: false)
  }

  static func draw(in rect: CGRect, compact: Bool) {
    let s = rect.width
    let tile = rect.insetBy(dx: s * 0.1, dy: s * 0.1)
    let radius = tile.width * 0.225
    let shape = NSBezierPath(roundedRect: tile, xRadius: radius, yRadius: radius)

    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = .black.withAlphaComponent(0.16)
    shadow.shadowBlurRadius = s * 0.016
    shadow.shadowOffset = NSSize(width: 0, height: -s * 0.006)
    shadow.set()
    rgb(background).setFill()
    shape.fill()
    NSGraphicsContext.restoreGraphicsState()

    NSGraphicsContext.saveGraphicsState()
    shape.addClip()
    drawMark(in: tile, compact: compact)
    NSGraphicsContext.restoreGraphicsState()
  }

  static func drawBackground(in rect: CGRect) {
    rgb(background).setFill()
    rect.fill()
  }

  /// tile 是图标底板的范围。小尺寸加粗、不画飞白；单色版用白色，由系统着色。
  static func drawMark(in tile: CGRect, monochrome: Bool = false, compact: Bool = false) {
    (monochrome ? NSColor.white : rgb(ink)).setFill()
    Enso.path(in: tile, style: compact ? .init(weight: 1.45, tailFloor: 0.3, dryBrush: false) : .init()).fill()
  }

  /// 构建脚本调用：把各尺寸 PNG 写进 iconset 目录，再由 iconutil 打包。
  static func writeIconset(to dir: URL) throws {
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    for base in [16, 32, 128, 256, 512] {
      for scale in [1, 2] {
        let px = base * scale
        guard let rep = NSBitmapImageRep(
          bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
          hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ) else { continue }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        draw(in: CGRect(x: 0, y: 0, width: px, height: px), compact: base <= 32)
        NSGraphicsContext.restoreGraphicsState()
        let name = scale == 1 ? "icon_\(base)x\(base).png" : "icon_\(base)x\(base)@2x.png"
        try rep.representation(using: .png, properties: [:])?.write(to: dir.appendingPathComponent(name))
      }
    }
  }
}

/// 菜单栏与通知的单色模板图：正常是圆相；暂停在圈里加两道竖线，缺权限加一个感叹号。
enum StatusIconArt {
  enum State { case recording, paused, warning }

  /// 菜单栏的笔画比应用图标重一档，收笔不收成尖，18pt 下也不糊。
  static let style = Enso.Style(weight: 1.3, tailFloor: 0.42, dryBrush: false)

  static func image(_ state: State, size: CGFloat = 18) -> NSImage {
    let image = NSImage(size: NSSize(width: size, height: size), flipped: false) { rect in
      draw(state, in: rect.insetBy(dx: size * 0.05, dy: size * 0.05)); return true
    }
    image.isTemplate = true
    return image
  }

  /// Reuse one 18 pt outline for the entire animation. Only the three lines change.
  static func summaryImage(lines: CGFloat, opacity: CGFloat = 1) -> NSImage {
    let ring = menuRing
    let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
      NSColor.black.setFill()
      ring.path.fill()
      NSColor.black.withAlphaComponent(opacity).setStroke()
      for (index, width) in [CGFloat(4.65), 5.15, 3.24].enumerated() {
        let t = min(1, lines - CGFloat(index))
        guard t > 0 else { break }
        let p = CGPoint(x: ring.center.x - 2.35, y: ring.center.y + CGFloat(1 - index) * 2.38)
        let line = NSBezierPath()
        line.lineWidth = 1.38
        line.lineCapStyle = .round
        line.move(to: p)
        line.line(to: CGPoint(x: p.x + width * t, y: p.y))
        line.stroke()
      }
      return true
    }
    image.isTemplate = true
    return image
  }

  private static let menuRing = Enso.fit(in: CGRect(x: 0.9, y: 0.9, width: 16.2, height: 16.2),
                                         fraction: 1, style: style)

  static func draw(_ state: State, in rect: CGRect, radiusRatio: CGFloat = 0.27) {
    _ = radiusRatio
    NSColor.black.setFill()
    let ring = Enso.fit(in: rect, fraction: 1, style: style)
    ring.path.fill()
    let s = rect.width, c = ring.center
    switch state {
    case .recording:
      break
    case .paused:
      let w = max(1, s * 0.105), h = s * 0.3
      for dx: CGFloat in [-1, 1] {
        let bar = CGRect(x: c.x + dx * s * 0.085 - w / 2, y: c.y - h / 2, width: w, height: h)
        NSBezierPath(roundedRect: bar, xRadius: w / 2, yRadius: w / 2).fill()
      }
    case .warning:
      // 竖线和点之间至少留一个像素，18pt 下不粘成一根。
      let w = max(1, s * 0.11), dot = w * 1.15
      NSBezierPath(roundedRect: CGRect(x: c.x - w / 2, y: c.y + s * 0.02, width: w, height: s * 0.2), xRadius: w / 2, yRadius: w / 2).fill()
      NSBezierPath(ovalIn: CGRect(x: c.x - dot / 2, y: c.y - s * 0.06 - dot, width: dot, height: dot)).fill()
    }
  }
}
