// 安装盘背景。底部声纹避开 Finder 的图标和文件名，让箭头引导拖放。
// 用法：swift scripts/dmg-background.swift <输出目录>，输出 background.png 和 background@2x.png（dmgbuild 自动合成高清版）。
// 尺寸和图标位置与 scripts/dmg-settings.py 一致。
import AppKit

let size = NSSize(width: 640, height: 400)
let paper = NSColor(srgbRed: 0xFA / 255, green: 0xFA / 255, blue: 0xFC / 255, alpha: 1)
let signal = NSColor(srgbRed: 0xD5 / 255, green: 0x3D / 255, blue: 0x0B / 255, alpha: 1)

func drawRibbon() {
  let ember = NSColor(srgbRed: 1, green: 0.36, blue: 0.12, alpha: 1)
  for i in 0...28 {
    let t = CGFloat(i) / 28
    for front in [false, true] {
      let line = NSBezierPath()
      line.move(to: NSPoint(x: -5, y: 102 - (front ? 104 : 48)*t))
      line.curve(to: NSPoint(x: 645, y: 18 + (front ? 48 : 81)*t),
                 controlPoint1: NSPoint(x: 223, y: 119 - 165*t),
                 controlPoint2: NSPoint(x: 365, y: -64 + 165*t))
      (front ? signal : ember).withAlphaComponent(0.13 + 0.35*t).setStroke()
      line.lineWidth = 0.85
      line.stroke()
    }
  }
}

func render(scale: CGFloat) -> Data {
  let pixels = NSSize(width: size.width * scale, height: size.height * scale)
  guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(pixels.width), pixelsHigh: Int(pixels.height),
                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                   colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { fatalError("无法创建位图") }
  rep.size = size
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  paper.setFill()
  NSRect(origin: .zero, size: size).fill()
  drawRibbon()
  // 图标中心在 (160, 190) 和 (480, 190)（Finder 坐标从左上角量），箭头画在两者之间。
  let y = size.height - 190
  let shaft = NSBezierPath()
  shaft.move(to: NSPoint(x: 262, y: y))
  shaft.line(to: NSPoint(x: 376, y: y))
  shaft.lineWidth = 3
  shaft.lineCapStyle = .round
  signal.setStroke()
  shaft.stroke()
  let head = NSBezierPath()
  head.move(to: NSPoint(x: 362, y: y + 12))
  head.line(to: NSPoint(x: 378, y: y))
  head.line(to: NSPoint(x: 362, y: y - 12))
  head.lineWidth = 3
  head.lineCapStyle = .round
  head.lineJoinStyle = .round
  head.stroke()
  NSGraphicsContext.restoreGraphicsState()
  guard let data = rep.representation(using: .png, properties: [:]) else { fatalError("无法编码 PNG") }
  return data
}

let out = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? ".")
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
try render(scale: 1).write(to: out.appendingPathComponent("background.png"))
try render(scale: 2).write(to: out.appendingPathComponent("background@2x.png"))
print(out.appendingPathComponent("background.png").path)
