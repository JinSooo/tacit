import AppKit

/// 只编译 IconArt.swift，不启动采集端、不读取用户数据或申请权限。
@main
struct ExportIcons {
  static var root: URL!
  static var pngCount = 0

  static func write(_ data: Data, _ path: String) throws {
    let url = root.appendingPathComponent(path)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try data.write(to: url)
  }

  static func text(_ content: String, _ path: String) throws {
    try write(Data(content.utf8), path)
  }

  @discardableResult
  static func png(_ path: String?, size: Int, height: Int? = nil, draw: (CGRect) -> Void) throws -> Data {
    let label = path ?? "ICO \(size)px"
    let height = height ?? size
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: height,
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
      let context = NSGraphicsContext(bitmapImageRep: rep) else { throw failure("无法创建位图: \(label)") }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    context.cgContext.clear(CGRect(x: 0, y: 0, width: size, height: height))
    draw(CGRect(x: 0, y: 0, width: size, height: height))
    NSGraphicsContext.restoreGraphicsState()
    guard let data = rep.representation(using: .png, properties: [:]),
      let decoded = NSBitmapImageRep(data: data), decoded.pixelsWide == size,
      decoded.pixelsHigh == height else { throw failure("PNG 编码验证失败: \(label)") }
    if let path {
      try write(data, path)
      pngCount += 1
    }
    return data
  }

  static func failure(_ message: String) -> NSError {
    NSError(domain: "IconExport", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
  }

  /// 满底的方图（Apple touch、maskable、商店图）：和 Mac 图标同一比例，圆相约占 65%。
  static func fullBleed(_ rect: CGRect) {
    AppIconArt.drawBackground(in: rect)
    AppIconArt.drawMark(in: rect)
  }

  static func androidMark(_ layer: CGRect, monochrome: Bool = false) {
    // 108dp 图层裁到桌面可见的 72dp 后，圆相约占 66%（约 47dp），落在 66dp 安全圆里；按外形边界居中。
    (monochrome ? NSColor.white : AppIconArt.rgb(AppIconArt.ink)).setFill()
    Enso.fit(in: layer, fraction: 0.44).path.fill()
  }

  /// 官网和 macOS 26 图标用的 SVG：同一组圆相参数。
  static func svg(_ body: String, size: Int = 1024) -> String {
    "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"\(size)\" height=\"\(size)\" viewBox=\"0 0 1024 1024\">\(body)</svg>\n"
  }

  /// 官网正文里内联的单色圆相：fill 跟着 currentColor（网页深浅色切换时一起变），
  /// viewBox 是包住笔画的正方形，轮廓按 Douglas–Peucker 抽稀，不到 2 KB。
  static func glyph(_ style: Enso.Style, tolerance: CGFloat = 0.5) -> String {
    let shapes = Enso.outlines(style)
    let all = shapes.flatMap { $0 }
    let minX = all.map(\.x).min()!, maxX = all.map(\.x).max()!, minY = all.map(\.y).min()!, maxY = all.map(\.y).max()!
    let side = (max(maxX - minX, maxY - minY) + 8).rounded(.up)
    let x = ((minX + maxX - side) / 2).rounded(.down), y = ((minY + maxY - side) / 2).rounded(.down)
    let d = shapes.map { shape in
      "M" + simplify(shape, tolerance: tolerance).map { String(format: "%.0f %.0f", $0.x, $0.y) }.joined(separator: "L") + "Z"
    }.joined()
    return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"\(Int(x)) \(Int(y)) \(Int(side)) \(Int(side))\">"
      + "<path fill=\"currentColor\" fill-rule=\"evenodd\" d=\"\(d)\"/></svg>\n"
  }

  /// 只留离弦超过 tolerance 的点。首尾重合（闭合轮廓）时按到起点的距离算。
  static func simplify(_ points: [CGPoint], tolerance: CGFloat) -> [CGPoint] {
    guard points.count > 2 else { return points }
    var keep = [Bool](repeating: false, count: points.count)
    keep[0] = true
    keep[points.count - 1] = true
    var spans = [(0, points.count - 1)]
    while let (a, b) = spans.popLast() {
      guard b > a + 1 else { continue }
      let p = points[a], q = points[b]
      let dx = q.x - p.x, dy = q.y - p.y, length = hypot(dx, dy)
      var worst: CGFloat = 0, index = a
      for i in (a + 1)..<b {
        let d = length < 1e-6 ? hypot(points[i].x - p.x, points[i].y - p.y)
          : abs((points[i].x - p.x) * dy - (points[i].y - p.y) * dx) / length
        if d > worst { worst = d; index = i }
      }
      if worst > tolerance {
        keep[index] = true
        spans.append((a, index))
        spans.append((index, b))
      }
    }
    return points.indices.filter { keep[$0] }.map { points[$0] }
  }

  static func status(_ state: StatusIconArt.State, in rect: CGRect, white: Bool = false, radiusRatio: CGFloat = 0.27) {
    StatusIconArt.draw(state, in: rect.insetBy(dx: rect.width * 0.05, dy: rect.height * 0.05), radiusRatio: radiusRatio)
    if white {
      NSColor.white.setFill()
      NSGraphicsContext.current!.cgContext.setBlendMode(.sourceIn)
      rect.fill()
      NSGraphicsContext.current!.cgContext.setBlendMode(.normal)
    }
  }

  static func ico(_ images: [(Int, Data)]) -> Data {
    var data = Data()
    func u16(_ n: Int) { data.append(UInt8(n & 255)); data.append(UInt8((n >> 8) & 255)) }
    func u32(_ n: Int) { for shift in stride(from: 0, to: 32, by: 8) { data.append(UInt8((n >> shift) & 255)) } }
    u16(0); u16(1); u16(images.count)
    var offset = 6 + 16 * images.count
    for (size, png) in images {
      data.append(UInt8(size == 256 ? 0 : size)); data.append(UInt8(size == 256 ? 0 : size))
      data.append(0); data.append(0); u16(1); u16(32); u32(png.count); u32(offset)
      offset += png.count
    }
    for (_, png) in images { data.append(png) }
    return data
  }

  // Windows doesn't tint template icons. Keep the ring legible on both taskbar themes.
  static func trayIcon(_ image: NSImage, in rect: CGRect) {
    let tile = NSBezierPath(roundedRect: rect.insetBy(dx: 1, dy: 1), xRadius: 6, yRadius: 6)
    AppIconArt.rgb(0xF7F5F1).setFill()
    tile.fill()
    AppIconArt.rgb(0x5A5550).setStroke()
    tile.lineWidth = 1
    tile.stroke()
    image.draw(in: rect.insetBy(dx: 3, dy: 3), from: .zero, operation: .sourceOver, fraction: 1)
  }

  static func main() throws {
    guard CommandLine.arguments.count == 2 else { throw failure("需要输出根目录") }
    root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let base = "assets/icons/generated"
    try png("\(base)/master-1024.png", size: 1024, draw: AppIconArt.draw)
    for size in [16, 32, 128, 256, 512] {
      for scale in [1, 2] {
        let suffix = scale == 2 ? "@2x" : ""
        try png("\(base)/macos/AppIcon.iconset/icon_\(size)x\(size)\(suffix).png", size: size * scale) { rect in
          AppIconArt.draw(in: rect, compact: size <= 32)
        }
      }
    }
    let windows = "windows/src-tauri/icons"
    let traySize = 32
    var appIcons: [(Int, Data)] = []
    for size in [16, 24, 32, 48, 64, 96, 128, 256, 512] {
      let name = [32: "32x32", 128: "128x128", 256: "128x128@2x", 512: "icon"][size]
      let data = try png(name.map { "\(windows)/\($0).png" }, size: size) { rect in
        AppIconArt.draw(in: rect, compact: size <= 32)
      }
      if size <= 256 { appIcons.append((size, data)) }
    }
    try write(ico(appIcons), "\(windows)/icon.ico")
    for (name, state) in [("recording", StatusIconArt.State.recording), ("paused", .paused), ("warning", .warning)] {
      for size in [18, 36, 54] {
        try png("\(base)/menubar/\(name)-\(size).png", size: size) { status(state, in: $0) }
      }
      try png("\(windows)/tray-\(name).png", size: traySize) { trayIcon(StatusIconArt.image(state), in: $0) }
    }

    // One strip keeps the common ring compressed across the 30 Windows tray frames.
    try png("\(windows)/tray-summary.png", size: traySize, height: traySize * 30) { _ in
      for frame in 0..<30 {
        let lines = frame < 21 ? CGFloat(frame + 1) / 7 : 3
        let opacity = frame < 21 ? 1 : 1 - CGFloat(frame - 20) / 10
        let rect = CGRect(x: 0, y: (29 - frame) * traySize, width: traySize, height: traySize)
        trayIcon(StatusIconArt.summaryImage(lines: lines, opacity: opacity), in: rect)
      }
    }

    var favicons: [(Int, Data)] = []
    for size in [16, 32, 48] {
      let data = try png("web/public/icons/favicon-\(size).png", size: size) { rect in
        AppIconArt.drawBackground(in: rect)
        AppIconArt.drawMark(in: rect, compact: true)
      }
      favicons.append((size, data))
    }
    try write(ico(favicons), "web/public/favicon.ico")
    try png("web/public/icons/apple-touch-icon.png", size: 180, draw: fullBleed)
    for size in [192, 512] {
      try png("web/public/icons/icon-\(size).png", size: size, draw: AppIconArt.draw)
      try png("web/public/icons/maskable-\(size).png", size: size, draw: fullBleed)
    }

    // 108dp 图层，标志外径约 49dp，不能把 66dp 安全圆当作目标填满尺寸。
    let densities: [(String, Double)] = [("mdpi", 1), ("hdpi", 1.5), ("xhdpi", 2), ("xxhdpi", 3), ("xxxhdpi", 4)]
    for (density, scale) in densities {
      let dir = "\(base)/android/res"
      try png("\(dir)/mipmap-\(density)/ic_launcher.png", size: Int(48 * scale), draw: AppIconArt.draw)
      try png("\(dir)/mipmap-\(density)/ic_launcher_round.png", size: Int(48 * scale)) { rect in
        NSBezierPath(ovalIn: rect).addClip(); fullBleed(rect)
      }
      for mono in [false, true] {
        let name = mono ? "ic_launcher_monochrome" : "ic_launcher_foreground"
        try png("\(dir)/drawable-\(density)/\(name).png", size: Int(108 * scale)) { rect in
          androidMark(rect, monochrome: mono)
        }
      }
      try png("\(dir)/drawable-\(density)/ic_stat_tacit.png", size: Int(24 * scale)) { status(.recording, in: $0, white: true, radiusRatio: 0.32) }
    }
    try text("""
    <?xml version="1.0" encoding="utf-8"?>
    <shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
      <solid android:color="#F6F3EC" />
    </shape>
    """, "\(base)/android/res/drawable/ic_launcher_background.xml")
    for version in [26, 33] {
      let mono = version == 33 ? "\n  <monochrome android:drawable=\"@drawable/ic_launcher_monochrome\" />" : ""
      for name in ["ic_launcher", "ic_launcher_round"] {
        try text("""
        <?xml version="1.0" encoding="utf-8"?>
        <adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
          <background android:drawable="@drawable/ic_launcher_background" />
          <foreground android:drawable="@drawable/ic_launcher_foreground" />\(mono)
        </adaptive-icon>
        """, "\(base)/android/res/mipmap-anydpi-v\(version)/\(name).xml")
      }
    }
    try png("\(base)/android/play-store-512.png", size: 512, draw: fullBleed)

    // macOS 26 起的应用图标（Icon Composer 格式）：浅色纸底墨笔，深色炭底象牙白笔；系统负责光泽、染色和透明样式。
    func srgb(_ v: UInt32) -> String {
      String(format: "srgb:%.5f,%.5f,%.5f,1.00000", Double((v >> 16) & 0xff) / 255, Double((v >> 8) & 0xff) / 255, Double(v & 0xff) / 255)
    }
    func fill(_ light: UInt32, _ dark: UInt32, tinted: UInt32? = nil) -> String {
      let tint = tinted.map { ", { \"appearance\" : \"tinted\", \"value\" : { \"solid\" : \"\(srgb($0))\" } }" } ?? ""
      return "[ { \"value\" : { \"solid\" : \"\(srgb(light))\" } }, { \"appearance\" : \"dark\", \"value\" : { \"solid\" : \"\(srgb(dark))\" } }\(tint) ]"
    }
    let icon = "collector/Resources/AppIcon.icon"
    try text(svg("<path fill=\"#000000\" fill-rule=\"evenodd\" d=\"\(Enso.svgPath())\"/>"), "\(icon)/Assets/enso.svg")
    try text("""
    {
      "fill-specializations" : \(fill(AppIconArt.background, AppIconArt.darkBackground)),
      "groups" : [
        {
          "layers" : [
            { "fill-specializations" : \(fill(AppIconArt.ink, AppIconArt.darkInk, tinted: 0xFFFFFF)), "glass" : true, "image-name" : "enso.svg", "name" : "enso" }
          ],
          "shadow" : { "kind" : "neutral", "opacity" : 0.35 },
          "specular" : true,
          "translucency" : { "enabled" : false, "value" : 0 }
        }
      ],
      "supported-platforms" : { "squares" : [ "macOS" ] }
    }

    """, "\(icon)/icon.json")

    // 官网：标志、favicon 和 Apple touch 图标与应用图标同源。
    let site = "site/src/assets"
    let mark = { (style: Enso.Style) in
      svg("<rect width=\"1024\" height=\"1024\" rx=\"230\" fill=\"#F6F3EC\"/><path fill=\"#1C1B1A\" fill-rule=\"evenodd\" d=\"\(Enso.svgPath(style))\"/>", size: 120)
    }
    try text(mark(.init()), "\(site)/mark.svg")
    try text(mark(.init(weight: 1.45, tailFloor: 0.3, dryBrush: false)), "\(site)/mark-compact.svg")
    // 页面里的标志（顶栏、页脚、首屏、结尾）：和应用图标同一笔，含飞白，不带底色，跟着网页深浅色走。
    try text(glyph(.init()), "\(site)/enso.svg")
    var siteFavicons: [(Int, Data)] = []
    for size in [16, 32, 48] {
      let data = try png(size == 32 ? "\(site)/favicon-32.png" : "\(base)/site/favicon-\(size).png", size: size) { rect in
        AppIconArt.drawBackground(in: rect)
        AppIconArt.drawMark(in: rect, compact: true)
      }
      siteFavicons.append((size, data))
    }
    try write(ico(siteFavicons), "\(site)/favicon.ico")
    try png("\(site)/apple-touch-icon.png", size: 180, draw: fullBleed)
    try png("\(site)/icon-192.png", size: 192, draw: AppIconArt.draw)

    // 预览由同一绘图源产生，不使用生图稿；菜单栏按实际像素显示。
    try png("\(base)/preview.png", size: 1200, height: 670) { rect in
      AppIconArt.rgb(0xFBFAF7).setFill(); rect.fill()
      AppIconArt.draw(in: CGRect(x: 30, y: 100, width: 500, height: 500))
      func label(_ text: String, _ x: CGFloat, _ y: CGFloat, size: CGFloat = 18) {
        (text as NSString).draw(at: NSPoint(x: x, y: y), withAttributes: [
          .font: NSFont.systemFont(ofSize: size), .foregroundColor: AppIconArt.rgb(0x1C1B1A)])
      }
      label("Tacit", 80, 595, size: 30)
      label("Continuing context", 80, 66)
      label("Web / favicon", 80, 25, size: 14)
      for (i, size) in [16, 32, 48].enumerated() {
        NSImage(contentsOf: root.appendingPathComponent("web/public/icons/favicon-\(size).png"))?
          .draw(in: CGRect(x: 220 + i * 80, y: 20, width: size, height: size))
      }
      label("macOS / Web", 590, 590)
      for (i, size) in [128, 64, 32, 16].enumerated() {
        AppIconArt.draw(in: CGRect(x: 580 + i * 145, y: 420, width: size, height: size), compact: size <= 32)
        label("\(size) px", CGFloat(590 + i * 145), 390, size: 14)
      }
      label("Menu bar / 18 px", 590, 330)
      AppIconArt.rgb(0x2A2A2C).setFill()
      CGRect(x: 825, y: 275, width: 220, height: 38).fill()
      for (i, state) in [StatusIconArt.State.recording, .paused, .warning].enumerated() {
        status(state, in: CGRect(x: 590 + i * 70, y: 285, width: 18, height: 18))
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current!.cgContext.clip(to: CGRect(x: 840 + i * 70, y: 285, width: 18, height: 18))
        NSGraphicsContext.current!.cgContext.beginTransparencyLayer(auxiliaryInfo: nil)
        status(state, in: CGRect(x: 840 + i * 70, y: 285, width: 18, height: 18), white: true)
        NSGraphicsContext.current!.cgContext.endTransparencyLayer()
        NSGraphicsContext.restoreGraphicsState()
      }
      label("Android / adaptive masks", 590, 230)
      for i in 0..<3 {
        let tile = CGRect(x: 590 + i * 170, y: 70, width: 120, height: 120)
        NSGraphicsContext.saveGraphicsState()
        let mask = i == 0 ? NSBezierPath(ovalIn: tile) : NSBezierPath(roundedRect: tile, xRadius: i == 1 ? 28 : 8, yRadius: i == 1 ? 28 : 8)
        mask.addClip()
        // 单色层由系统着色，预览放在深色底上看轮廓。
        if i == 2 { AppIconArt.rgb(0x2A2A2C).setFill(); tile.fill() } else { AppIconArt.drawBackground(in: tile) }
        // Launcher 的可见窗口是 72dp，原始前景图层 108dp。
        let layer = tile.insetBy(dx: -30, dy: -30)
        androidMark(layer, monochrome: i == 2)
        NSGraphicsContext.restoreGraphicsState()
      }
    }
    print("已导出并解码验证 \(pngCount) 个 PNG，以及 ICO 和 Android XML。")
  }
}
