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

  /// 满底的方图（Apple touch、maskable、商店图）：和 Mac 图标同一比例，圆相约占 68.5%。
  static func fullBleed(_ rect: CGRect) {
    AppIconArt.drawBackground(in: rect)
    AppIconArt.drawMark(in: rect)
  }

  /// The launcher crops 108 dp to 72 dp. Keep the optical center and
  /// proportions identical whether the mask is round or square.
  static func androidMark(_ layer: CGRect, monochrome: Bool = false) {
    let tile = layer.insetBy(dx: layer.width / 6, dy: layer.height / 6)
    AppIconArt.drawMark(in: tile, monochrome: monochrome)
  }

  static func svg(_ body: String, size: Int = 1024) -> String {
    "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"\(size)\" height=\"\(size)\" viewBox=\"0 0 1024 1024\">\(body)</svg>\n"
  }

  static func ramp(_ id: String, _ colors: [UInt32], _ start: CGPoint, _ end: CGPoint) -> String {
    let stops = colors.enumerated().map { index, color in
      let at = Double(index) / Double(colors.count - 1)
      return "<stop offset=\"\(at)\" stop-color=\"\(hex(color))\"/>"
    }.joined()
    return "<linearGradient id=\"\(id)\" x1=\"\(start.x)\" y1=\"\(start.y)\" x2=\"\(end.x)\" y2=\"\(end.y)\">\(stops)</linearGradient>"
  }

  enum MarkLayer { case all, ring, etching }

  static func tileMark(compact: Bool = false, withPlate: Bool = false, fitTile: Bool = true,
                       dark: Bool = false, layer: MarkLayer = .all) -> String {
    let scale = (compact ? AppIconArt.compactCoverage : AppIconArt.coverage) * 1024 / 80
    let facets = AppIconArt.facets(compact: compact)
    var defs = facets.map { ramp($0.name, $0.colors, $0.start, $0.end) }.joined()
    var body = ""
    if withPlate {
      let colors: [UInt32] = dark ? [0x3D3E45, 0x27282D, AppIconArt.darkBackground] : AppIconArt.plate
      let edge = dark ? "#5A5B62" : "#CACBD1"
      defs += ramp("plate", colors, .zero, CGPoint(x: 0, y: 1))
      body = "<rect x=\"1\" y=\"1\" width=\"1022\" height=\"1022\" rx=\"240\" stroke=\"\(edge)\" stroke-width=\"2\" fill=\"url(#plate)\"/>"
    }
    let group = fitTile ? "<g transform=\"translate(512 512) scale(\(scale)) translate(-50 -49.5)\">" : "<g>"
    func point(_ p: CGPoint) -> String { String(format: "%.3f %.3f", p.x, p.y) }
    let marks = AppIconArt.etching(compact ? .compact : .standard)
    let lines = marks.bars.map { "M\(point($0.0))L\(point($0.1))" }.joined()
    let etching = "<path d=\"\(lines)\" stroke=\"#fff\" stroke-width=\"\(marks.width)\" stroke-linecap=\"round\" fill=\"none\"/>"
    if layer == .etching { return group + etching + "</g>" }
    body += group
    for facet in facets {
      body += "<path fill=\"url(#\(facet.name))\" d=\"\(Enso.svgPath(facet.curves))\"/>"
    }
    if layer == .all { body += etching }
    return "<defs>\(defs)</defs>\(body)</g>"
  }

  static func hex(_ color: UInt32) -> String { String(format: "#%06X", color) }

  /// Closed subpaths for even-odd fills in Compose, SVG and forced-colors mode.
  /// Cut through the finished silhouette so the writing animation reveals the bars in place.
  static func cutouts(_ style: Enso.Style) -> String {
    let marks = AppIconArt.etching(style)
    let radius = marks.width / 2
    let cap = "A\(radius) \(radius) 0 0 1 "
    return marks.bars.map { a, b in
      let length = hypot(b.x - a.x, b.y - a.y)
      let dx = radius * (b.y - a.y) / length, dy = radius * (a.x - b.x) / length
      func point(_ p: CGPoint, _ side: CGFloat) -> String {
        String(format: "%.3f %.3f", p.x + dx * side, p.y + dy * side)
      }
      return "M\(point(a, 1))L\(point(b, 1))\(cap)\(point(b, -1))L\(point(a, -1))\(cap)\(point(a, 1))Z"
    }.joined()
  }

  static func status(_ state: StatusIconArt.State, in rect: CGRect, white: Bool = false) {
    StatusIconArt.draw(state, in: rect.insetBy(dx: rect.width * 0.05, dy: rect.height * 0.05))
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

  /// Keep the logo and signal within the central band. NSIS crops the bleed for each dialog font.
  static func installerSidebar() throws -> Data {
    let pixels = try png(nil, size: 164, height: 400) { rect in
      let paper: [UInt32] = [0xFBFBFC, 0xF5F4F7, 0xE4E3E8]
      NSGradient(colors: paper.map { AppIconArt.rgb($0) })!.draw(in: rect, angle: -84)
      let offset = NSAffineTransform()
      offset.translateX(by: 0, yBy: (rect.height - 314) / 2)
      offset.concat()
      AppIconArt.drawMark(in: CGRect(x: 18, y: 145, width: 128, height: 128))

      func stroke(_ a: CGPoint, _ b: CGPoint, _ c: CGPoint, _ d: CGPoint,
                  _ color: UInt32, _ alpha: CGFloat) {
        let path = NSBezierPath()
        path.move(to: a)
        path.curve(to: d, controlPoint1: b, controlPoint2: c)
        path.lineWidth = 0.7
        AppIconArt.rgb(color, alpha).setStroke()
        path.stroke()
      }
      for i in 0...25 {
        let t = CGFloat(i) / 25
        stroke(CGPoint(x: -6, y: 70 + 57*t), CGPoint(x: 58, y: 64 + 92*t),
               CGPoint(x: 75, y: -3 - 12*t), CGPoint(x: 174, y: 30 + 103*t), 0x7D7481, 0.18)
      }
      for front in [false, true] {
        for i in 0...25 {
          let t = CGFloat(i) / 25
          stroke(CGPoint(x: -6, y: 87 - (front ? 65 : 18)*t), CGPoint(x: 60, y: 153 - 90*t),
                 CGPoint(x: 62, y: 11 + 35*t), CGPoint(x: 175, y: 30 + (front ? 21 : 89)*t),
                 front ? 0xE82912 : 0xFF5319, 0.44 + 0.42*t)
        }
      }
    }
    // AppKit's top-down, 32-bit BMP is rejected by makensis (warning 5040).
    // Write a bottom-up, uncompressed 24-bit Windows DIB with padded BGR rows.
    guard let image = NSBitmapImageRep(data: pixels) else { throw failure("无法生成 Windows 安装图") }
    let width = image.pixelsWide, height = image.pixelsHigh
    let stride = (width * 3 + 3) & ~3
    var bmp = Data("BM".utf8)
    func word(_ n: Int) {
      var v = UInt32(n).littleEndian
      withUnsafeBytes(of: &v) { bmp.append(contentsOf: $0) }
    }
    word(54 + stride * height); word(0); word(54)
    word(40); word(width); word(height); word(1 | (24 << 16))
    word(0); word(stride * height); word(0); word(0); word(0); word(0)
    var rgba = [Int](repeating: 0, count: 4)
    for y in (0..<height).reversed() {
      for x in 0..<width {
        image.getPixel(&rgba, atX: x, y: y)
        bmp.append(UInt8(rgba[2])); bmp.append(UInt8(rgba[1])); bmp.append(UInt8(rgba[0]))
      }
      bmp.append(Data(count: stride - width * 3))
    }
    return bmp
  }

  // Windows doesn't tint template icons. Keep the ring legible on both taskbar themes.
  static func trayIcon(_ image: NSImage, in rect: CGRect) {
    let tile = NSBezierPath(roundedRect: rect.insetBy(dx: 1, dy: 1), xRadius: 6, yRadius: 6)
    AppIconArt.rgb(AppIconArt.background).setFill()
    tile.fill()
    AppIconArt.rgb(0x46474F).setStroke()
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
    let box = Enso.viewBox
    let viewBox = "\(box.minX) \(box.minY) \(box.width) \(box.height)"
    try text("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"\(viewBox)\">\(tileMark(fitTile: false))</svg>\n",
             "windows/src/assets/tacit.svg")
    let wave = cutouts(.standard)
    try text("""
    {
      "standard": "\(wave)",
      "compact": "\(cutouts(.compact))"
    }

    """, "windows/src/assets/tacit-etch.json")
    try text("""
    <resources>
      <string name="tacit_etch" translatable="false">\(wave)</string>
    </resources>

    """, "\(base)/android/res/values/tacit_etch.xml")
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
    try write(installerSidebar(), "\(windows)/welcome.bmp")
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
      try png("\(dir)/drawable-\(density)/ic_stat_tacit.png", size: Int(24 * scale)) { status(.recording, in: $0, white: true) }
    }
    try text("""
    <?xml version="1.0" encoding="utf-8"?>
    <shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
      <gradient android:angle="270" android:startColor="#FFFFFF" android:centerColor="\(hex(AppIconArt.background))" android:endColor="#ECEEF2" />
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

    // A single tint fill would merge the waveform with the ring. Keep the two
    // layers in the same glass group, with the etching in front (first).
    func srgb(_ v: UInt32) -> String {
      String(format: "srgb:%.5f,%.5f,%.5f,1.00000", Double((v >> 16) & 0xff) / 255, Double((v >> 8) & 0xff) / 255, Double(v & 0xff) / 255)
    }
    for (icon, platform) in [("collector/Resources/AppIcon.icon", "macOS"), ("ios/Tacit/AppIcon.icon", "iOS")] {
      try text(svg(tileMark(layer: .ring)), "\(icon)/Assets/enso.svg")
      try text(svg(tileMark(layer: .etching)), "\(icon)/Assets/etch.svg")
      try text("""
      {
        "fill-specializations" : [
          { "value" : { "solid" : "\(srgb(AppIconArt.background))" } },
          { "appearance" : "dark", "value" : { "solid" : "\(srgb(AppIconArt.darkBackground))" } }
        ],
        "groups" : [
          {
            "layers" : [
              { "fill-specializations" : [ { "appearance" : "tinted", "value" : { "solid" : "\(srgb(0x1A1A1A))" } } ], "glass" : false, "image-name" : "etch.svg", "name" : "etch" },
              { "fill-specializations" : [ { "appearance" : "tinted", "value" : { "solid" : "\(srgb(0xFFFFFF))" } } ], "glass" : true, "image-name" : "enso.svg", "name" : "enso" }
            ],
            "shadow" : { "kind" : "neutral", "opacity" : 0.28 },
            "specular" : true,
            "translucency" : { "enabled" : false, "value" : 0 }
          }
        ],
        "supported-platforms" : { "squares" : [ "\(platform)" ] }
      }

      """, "\(icon)/icon.json")
    }

    // 官网：标志、favicon 和 Apple touch 图标与应用图标同源。
    let site = "site/src/assets"
    let signal = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"84\" height=\"84\" viewBox=\"8 7.5 84 84\">\(tileMark(fitTile: false))</svg>\n"
    try text(signal, "ios/Tacit/Art.xcassets/Signal.imageset/Signal.svg")
    try text(signal, "\(site)/signal.svg")
    try text(svg(tileMark(withPlate: true), size: 120), "\(site)/mark.svg")
    try text(svg(tileMark(withPlate: true, dark: true), size: 120), "\(site)/mark-dark.svg")
    try text(svg(tileMark(compact: true, withPlate: true), size: 120), "\(site)/mark-compact.svg")
    let glyph = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"9 8.5 82 82\">"
      + "<path fill=\"currentColor\" fill-rule=\"evenodd\" d=\"\(Enso.svgPath())\(wave)\"/></svg>\n"
    try text(glyph, "\(site)/enso.svg")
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
      AppIconArt.rgb(0xF6F6F8).setFill(); rect.fill()
      AppIconArt.draw(in: CGRect(x: 30, y: 100, width: 500, height: 500))
      func label(_ text: String, _ x: CGFloat, _ y: CGFloat, size: CGFloat = 18) {
        (text as NSString).draw(at: NSPoint(x: x, y: y), withAttributes: [
          .font: NSFont.systemFont(ofSize: size), .foregroundColor: AppIconArt.rgb(0x131316)])
      }
      label("Tacit", 80, 595, size: 30)
      label("Tacit   /   声环", 80, 66)
      label("Web / favicon", 80, 25, size: 14)
      for (i, size) in [16, 32, 48].enumerated() {
        NSImage(contentsOf: root.appendingPathComponent("web/public/icons/favicon-\(size).png"))?
          .draw(in: CGRect(x: 220 + i * 80, y: 20, width: size, height: size))
      }
      label("macOS  ·  Windows  ·  Web", 590, 590)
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
      label("Status", 915, 230, size: 14)
      status(.recording, in: CGRect(x: 987, y: 229, width: 24, height: 24))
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
