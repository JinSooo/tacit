import AppKit

/// 一笔圆相。宽面向右翻折，细尾留出开口。100 单位画布，y 向下。
/// 首行是落点，后续每行依次给出一段三次曲线的两个控制点和终点。
enum Enso {
  enum Style { case standard, compact, status }
  static let viewBox = CGRect(x: 8, y: 7.5, width: 84, height: 84)
  // 先落在宽端，沿笔身中线走。圆笔尖必须覆盖加粗的小尺寸轮廓。
  static let nib: CGFloat = 26
  static let spine = [
    [35, 78],
    [25, 74, 18, 63, 18, 51],
    [18, 33, 32, 20, 50, 20],
    [68, 20, 82, 32, 82, 52],
    [82, 70, 69, 83, 52, 89],
  ]
  static let landing = CGPoint(x: spine[0][0], y: spine[0][1])

  static func curves(_ style: Style) -> [[Int]] {
    switch style {
    case .standard:
      return [
        [40, 81],
        [40, 86, 36, 89, 31, 86],
        [19, 82, 10, 66, 10, 49],
        [10, 27, 28, 10, 50, 10],
        [72, 10, 90, 27, 90, 49],
        [90, 71, 73, 88, 52, 89],
        [64, 83, 75, 71, 75, 56],
        [75, 40, 63, 29, 50, 29],
        [36, 29, 25, 40, 25, 53],
        [25, 63, 31, 70, 36, 74],
        [39, 76, 40, 78, 40, 81],
      ]
    case .compact:
      // 收短尾尖并加粗窄处，16 px 也能辨认开口。
      return [
        [40, 80],
        [40, 87, 36, 89, 30, 85],
        [18, 78, 10, 65, 10, 49],
        [10, 27, 28, 10, 50, 10],
        [72, 10, 90, 27, 90, 49],
        [90, 71, 73, 89, 53, 89],
        [53, 88, 53, 86, 55, 85],
        [64, 78, 71, 69, 71, 55],
        [71, 41, 62, 31, 50, 31],
        [37, 31, 28, 40, 28, 52],
        [28, 62, 32, 68, 37, 72],
        [40, 75, 40, 78, 40, 80],
      ]
    case .status:
      // 上弧加厚以容纳声纹，内圈仍给暂停、告警与三行写入标记留空。
      return [
        [41, 81],
        [41, 89, 33, 90, 24, 82], [14, 73, 10, 62, 10, 49],
        [10, 27, 28, 10, 51, 10], [73, 10, 90, 27, 90, 49],
        [90, 70, 73, 89, 55, 89], [52, 89, 51, 83, 56, 80],
        [68, 73, 75, 64, 75, 51], [75, 37, 64, 28, 50, 28],
        [36, 28, 26, 38, 26, 51], [26, 66, 41, 70, 41, 81],
      ]
    }
  }

  static func path(_ style: Style = .standard) -> CGPath {
    path(commands: curves(style))
  }

  static func path(commands: [[Int]], closed: Bool = true) -> CGPath {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: commands[0][0], y: commands[0][1]))
    for c in commands.dropFirst() {
      p.addCurve(to: CGPoint(x: c[4], y: c[5]), control1: CGPoint(x: c[0], y: c[1]), control2: CGPoint(x: c[2], y: c[3]))
    }
    if closed { p.closeSubpath() }
    return p
  }

  static func svgPath(_ style: Style = .standard) -> String {
    svgPath(curves(style))
  }

  static func svgPath(_ commands: [[Int]]) -> String {
    commands.enumerated().map { i, command in
      (i == 0 ? "M" : "C") + command.map(String.init).joined(separator: " ")
    }.joined() + "Z"
  }
}

/// 录音带绕一圈，侧面、折面、正面共用一条外轮廓。正面刻一段短声纹。
/// 系统图标与位图从同一份曲线和色标生成。Apple 负责图标遮罩、光照和染色。
enum AppIconArt {
  static let coverage: CGFloat = 0.685
  static let compactCoverage: CGFloat = 0.72
  static let background: UInt32 = 0xF7F7FA
  static let darkBackground: UInt32 = 0x1A1B1F
  static let plate: [UInt32] = [0xFFFFFF, 0xF8F9FB, 0xECEEF2]

  /// Gradient endpoints are fractions of each facet's bounds, as in SVG.
  struct Facet {
    let name: String
    let curves: [[Int]]
    let colors: [UInt32]
    let start, end: CGPoint
  }

  static func facets(compact: Bool) -> [Facet] {
    let path = Enso.curves(compact ? .compact : .standard)
    let outer = Facet(
      name: "outer", curves: path, colors: [0xFF9261, 0xFF450C, 0xD61C0A, 0xEF1906],
      start: CGPoint(x: 0.67, y: 1), end: CGPoint(x: 0.91, y: 0.32))
    let fold = Facet(
      name: "fold", curves: [
        [10, 49], path[3], path[4],
        [84, 28, 71, 21, 51, 22], [32, 25, 16, 33, 10, 49],
      ], colors: [0xFFC862, 0xFF7739, 0xFF4530],
      start: CGPoint(x: 0.48, y: 0), end: CGPoint(x: 0.5, y: 1))
    // Join the exact inner and outer Béziers so there is no seam at small sizes.
    let face = [[10, 49], [10, 29, 25, 13, 43, 13], compact ? [62, 13, 73, 32, 71, 55] : [65, 13, 77, 32, 75, 56]]
    let front = Facet(
      name: "front", curves: face + path.suffix(4) + path[1...2],
      colors: [0xDE101A, 0xFF3608, 0xFF5312, 0xFFAA40],
      start: CGPoint(x: 0.19, y: 0.67), end: CGPoint(x: 0.92, y: 0.1))
    return [outer, fold, front]
  }

  /// Keep the rhythm visible below 32 px. More, thinner marks merge into a
  /// single dash when the system reduces the icon to a toolbar or favicon.
  static func etching(_ style: Enso.Style) -> (width: CGFloat, bars: [(CGPoint, CGPoint)]) {
    let lengths: [CGFloat], radius: CGFloat, spread: CGFloat, width: CGFloat
    switch style {
    case .standard: (lengths, radius, spread, width) = ([1.23, 5.1, 9.25, 4.1, 0.95], 30.55, 1.036, 3.28)
    case .compact: (lengths, radius, spread, width) = ([2.45, 9.4, 4.15], 29.75, 0.62, 4.4)
    case .status: (lengths, radius, spread, width) = ([2, 6, 3], 31.5, 0.7, 6)
    }
    // Center the cuts between pixel edges in the 18 px status template.
    let angle: CGFloat = style == .status ? -2.02 : -2.07
    let bars = lengths.enumerated().map { i, length in
      let a = angle + spread * (CGFloat(i) / CGFloat(lengths.count - 1) - 0.5)
      func at(_ r: CGFloat) -> CGPoint { CGPoint(x: 50 + r * cos(a), y: 50 + r * sin(a)) }
      return (at(radius - length / 2), at(radius + length / 2))
    }
    return (width, bars)
  }

  /// A tintable silhouette. Use even-odd fill so the waveform stays transparent on any surface.
  static func inkPath(_ style: Enso.Style) -> CGPath {
    let marks = etching(style)
    let bars = CGMutablePath()
    for (a, b) in marks.bars {
      bars.move(to: a)
      bars.addLine(to: b)
    }
    let ring = Enso.path(style).mutableCopy()!
    ring.addPath(bars.copy(strokingWithWidth: marks.width, lineCap: .round, lineJoin: .round, miterLimit: 1))
    return ring
  }

  static func image(size: CGFloat) -> NSImage {
    NSImage(size: NSSize(width: size, height: size), flipped: false) { rect in
      draw(in: rect, compact: size <= 32)
      return true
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
    let radius = tile.width * 0.235
    let shape = NSBezierPath(roundedRect: tile, xRadius: radius, yRadius: radius)

    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = .black.withAlphaComponent(0.19)
    shadow.shadowBlurRadius = s * 0.018
    shadow.shadowOffset = NSSize(width: 0, height: -s * 0.009)
    shadow.set()
    rgb(background).setFill()
    shape.fill()
    NSGraphicsContext.restoreGraphicsState()

    NSGraphicsContext.saveGraphicsState()
    shape.addClip()
    drawBackground(in: tile)
    rgb(0x25252B, 0.13).setStroke()
    shape.lineWidth = max(0.9, s * 0.0035)
    shape.stroke()
    drawMark(in: tile, compact: compact)
    NSGraphicsContext.restoreGraphicsState()
  }

  private static func gradient(_ colors: [UInt32]) -> CGGradient {
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    return CGGradient(colorsSpace: space, colors: colors.map { rgb($0).cgColor } as CFArray, locations: nil)!
  }

  static func drawBackground(in rect: CGRect) {
    guard let ctx = NSGraphicsContext.current?.cgContext else { return }
    ctx.saveGState()
    ctx.clip(to: rect)
    ctx.drawLinearGradient(gradient(plate), start: CGPoint(x: rect.midX, y: rect.maxY),
                           end: CGPoint(x: rect.midX, y: rect.minY), options: [])
    ctx.restoreGState()
  }

  /// Drawing coordinates have a top-left origin. A themed Android launcher
  /// uses alpha alone, so the waveform must be cut through the monochrome ring.
  static func drawMark(in tile: CGRect, monochrome: Bool = false, compact: Bool = false) {
    guard let ctx = NSGraphicsContext.current?.cgContext else { return }
    let scale = min(tile.width, tile.height) * (compact ? compactCoverage : coverage) / 80
    ctx.saveGState()
    defer { ctx.restoreGState() }
    ctx.translateBy(x: tile.midX, y: tile.midY)
    ctx.scaleBy(x: scale, y: -scale)
    ctx.translateBy(x: -50, y: -49.5)
    let shape = Enso.path(compact ? .compact : .standard)
    if monochrome {
      ctx.beginTransparencyLayer(auxiliaryInfo: nil)
      ctx.addPath(shape)
      ctx.setFillColor(NSColor.white.cgColor)
      ctx.fillPath()
      ctx.setBlendMode(.clear)
      drawEtching(in: ctx, compact: compact)
      ctx.endTransparencyLayer()
      return
    }

    if !compact {
      ctx.setShadow(offset: CGSize(width: 0, height: -scale * 0.88), blur: scale * 1.5,
                    color: rgb(0x732009, 0.17).cgColor)
    }
    ctx.beginTransparencyLayer(auxiliaryInfo: nil)
    for facet in facets(compact: compact) {
      let path = Enso.path(commands: facet.curves)
      let bounds = path.boundingBoxOfPath
      ctx.saveGState()
      ctx.addPath(path)
      ctx.clip()
      ctx.translateBy(x: bounds.minX, y: bounds.minY)
      ctx.scaleBy(x: bounds.width, y: bounds.height)
      ctx.drawLinearGradient(gradient(facet.colors), start: facet.start, end: facet.end,
                             options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
      ctx.restoreGState()
    }
    if !compact {
      ctx.addPath(shape)
      ctx.clip()
      ctx.addPath(shape)
      ctx.setLineWidth(1.65)
      ctx.setStrokeColor(rgb(0xFFFFFF, 0.25).cgColor)
      ctx.strokePath()
    }
    drawEtching(in: ctx, compact: compact)
    ctx.endTransparencyLayer()
  }

  private static func drawEtching(in ctx: CGContext, compact: Bool) {
    let marks = etching(compact ? .compact : .standard)
    ctx.setLineWidth(marks.width)
    ctx.setLineCap(.round)
    ctx.setStrokeColor(NSColor.white.cgColor)
    for (a, b) in marks.bars {
      ctx.move(to: a)
      ctx.addLine(to: b)
    }
    ctx.strokePath()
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

/// 菜单栏、托盘和通知使用同一个镂空声环，状态标记只占内圈。
enum StatusIconArt {
  enum State { case recording, paused, warning }

  private static let outline = AppIconArt.inkPath(.status)

  private static func ring(in rect: CGRect) -> NSBezierPath {
    let scale = min(rect.width, rect.height) / 80
    var transform = CGAffineTransform(a: scale, b: 0, c: 0, d: -scale,
                                      tx: rect.midX - 50 * scale, ty: rect.midY + 49.5 * scale)
    let path = NSBezierPath(cgPath: outline.copy(using: &transform)!)
    path.windingRule = .evenOdd
    return path
  }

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
      ring.fill()
      NSColor.black.withAlphaComponent(opacity).setStroke()
      for (index, width) in [CGFloat(4.65), 5.15, 3.24].enumerated() {
        let t = min(1, lines - CGFloat(index))
        guard t > 0 else { break }
        let p = CGPoint(x: 9 - 2.35, y: 9 + CGFloat(1 - index) * 2.38)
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

  private static let menuRing = ring(in: CGRect(x: 0.9, y: 0.9, width: 16.2, height: 16.2))

  static func draw(_ state: State, in rect: CGRect) {
    NSColor.black.setFill()
    ring(in: rect).fill()
    let s = rect.width, c = CGPoint(x: rect.midX, y: rect.midY)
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
