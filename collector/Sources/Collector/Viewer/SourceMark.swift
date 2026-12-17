import AppKit
import CoreText
import SwiftUI
import CollectorCore

/// 没有应用图标时画的无框来源图标（docs/rules/reading-ui.md「来源图标」）：不加底色方块与外框，
/// 按来源类别用 Tacit 同色系的低饱和矿物色，手机录音、钢笔和窗口顶栏里的细节采用透明镂空。
/// 自绘图形按 24 格建模，替身直接用 Phosphor Fill 实心字形。两端同一份对照表：schema/fixtures/source-marks.json。
enum SourceMarkFamily: String {
  case recording, written
  case standIn = "stand-in"
}

enum SourceMarkTone: String {
  case accent, ochre, plum, blue, jade, neutral
}

enum SourceMarks {
  /// 来源对应的图形：自己画的用短名，其余是 Phosphor 名（替身）。
  static func glyph(source: String, symbol: String) -> String {
    switch source {
    case "mac.audio", "windows.audio": return "wave"
    case "android.audio": return "phone-wave"
    case "manual.note", "manual.agent": return "pen"
    case "manual.correction": return "fix"
    default: return symbol == "circle-dashed" ? "squares-four" : symbol
    }
  }

  static func family(_ glyph: String) -> SourceMarkFamily {
    switch glyph {
    case "wave", "phone-wave": .recording
    case "pen", "fix": .written
    default: .standIn
    }
  }

  static func tone(_ glyph: String) -> SourceMarkTone {
    switch glyph {
    case "wave", "phone-wave": .accent
    case "pen", "fix": .ochre
    case "sparkle", "asterisk", "open-ai-logo": .plum
    case "app-window", "globe", "terminal-window", "device-mobile", "file-text": .blue
    case "chats-circle", "chat-circle-dots": .jade
    default: .neutral
    }
  }

  static let ochre = Palette.dynamic(0xA46434, 0xD99F6C)
  static let plum = Palette.dynamic(0x80536E, 0xC99BC1)
  static let blue = Palette.dynamic(0x42658B, 0x8EB2D9)
  static let jade = Palette.dynamic(0x3B7468, 0x7DB8A9)

  static func color(for tone: SourceMarkTone, accent: Color) -> Color {
    switch tone {
    case .accent: accent
    case .ochre: ochre
    case .plum: plum
    case .blue: blue
    case .jade: jade
    case .neutral: Palette.readingBody
    }
  }
}

/// 一枚无框来源图标：保留 size × size 外框以对齐文字和真实应用图标，内部图形舒展至约 88%。
struct SourceMark: View {
  let glyph: String
  let size: CGFloat
  @Environment(\.viewerAccent) private var accent

  var body: some View {
    let color = SourceMarks.color(for: SourceMarks.tone(glyph), accent: accent)
    let inner = size * (SourceMarkGlyph.drawn[glyph] != nil ? 0.88 : 0.90)
    SourceMarkGlyph(glyph: glyph, color: color)
      .frame(width: inner, height: inner)
      .frame(width: size, height: size)
      .accessibilityHidden(true)
  }
}

/// 来源图标里的图形，画在边长为 size 的方框里。自绘图形按 24 格分层填色/镂空；替身取 Phosphor Fill 字形。
struct SourceMarkGlyph: View {
  let glyph: String
  let color: Color

  var body: some View {
    Canvas { ctx, size in
      let unit = size.width / 24
      if let layers = Self.drawn[glyph] {
        let scale = CGAffineTransform(scaleX: unit, y: unit)
        for layer in layers {
          switch layer {
          case .fill(let path, let opacity, let eoFill):
            ctx.fill(path.applying(scale), with: .color(color.opacity(opacity)), style: FillStyle(eoFill: eoFill))
          case .stroke(let path, let width, let opacity):
            ctx.stroke(path.applying(scale), with: .color(color.opacity(opacity)),
                       style: StrokeStyle(lineWidth: width * unit, lineCap: .round, lineJoin: .round))
          }
        }
        return
      }
      let font = CTFontCreateWithName(Phosphor.fill as CFString, size.width, nil)
      guard let outline = PhosphorGlyphs.path(glyph, font: font) else { return }
      // 字形的 y 轴朝上，画布朝下。
      let path = Path(outline).applying(CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: size.height))
      ctx.fill(path, with: .color(color))
    }
  }

  enum Layer {
    case fill(Path, opacity: Double = 1, eoFill: Bool = false)
    case stroke(Path, width: CGFloat, opacity: Double = 1)
  }

  /// 和 Android 的 res/drawable/src_*.xml 同一组 24×24 坐标。
  static let drawn: [String: [Layer]] = [
    "wave": [
      .fill(pill(x: 2.4, y: 9.2, width: 2.8, height: 5.6), opacity: 0.54),
      .fill(pill(x: 6.5, y: 5.8, width: 2.8, height: 12.4), opacity: 0.80),
      .fill(pill(x: 10.6, y: 3.0, width: 2.8, height: 18.0), opacity: 1.0),
      .fill(pill(x: 14.7, y: 7.0, width: 2.8, height: 10.0), opacity: 0.80),
      .fill(pill(x: 18.8, y: 9.6, width: 2.8, height: 4.8), opacity: 0.54),
    ],
    "phone-wave": [
      .fill(Path { p in
        p.addRoundedRect(in: CGRect(x: 4.52, y: 1.0, width: 14.96, height: 22.0), cornerSize: CGSize(width: 3.96, height: 3.96))
        p.addRoundedRect(in: CGRect(x: 8.15, y: 9.69, width: 1.925, height: 4.62), cornerSize: CGSize(width: 0.9625, height: 0.9625))
        p.addRoundedRect(in: CGRect(x: 11.0375, y: 6.94, width: 1.925, height: 10.12), cornerSize: CGSize(width: 0.9625, height: 0.9625))
        p.addRoundedRect(in: CGRect(x: 13.925, y: 9.69, width: 1.925, height: 4.62), cornerSize: CGSize(width: 0.9625, height: 0.9625))
      }, eoFill: true),
    ],
    "pen": [
      // 笔杆与笔尖（斜缝下方）
      .fill(Path { p in
        p.move(to: CGPoint(x: 12.85, y: 7.45))
        p.addLine(to: CGPoint(x: 16.55, y: 11.15))
        p.addLine(to: CGPoint(x: 9.2, y: 18.5))
        p.addQuadCurve(to: CGPoint(x: 8.2, y: 19.05), control: CGPoint(x: 8.75, y: 18.92))
        p.addLine(to: CGPoint(x: 4.45, y: 19.98))
        p.addQuadCurve(to: CGPoint(x: 3.62, y: 19.15), control: CGPoint(x: 3.55, y: 20.15))
        p.addLine(to: CGPoint(x: 4.55, y: 15.4))
        p.addQuadCurve(to: CGPoint(x: 5.1, y: 14.4), control: CGPoint(x: 4.68, y: 14.85))
        p.closeSubpath()
      }),
      // 笔帽（留一道真正的透明斜缝）
      .fill(Path { p in
        p.move(to: CGPoint(x: 14.05, y: 6.25))
        p.addLine(to: CGPoint(x: 16.0, y: 4.3))
        p.addQuadCurve(to: CGPoint(x: 19.7, y: 4.3), control: CGPoint(x: 17.85, y: 2.45))
        p.addQuadCurve(to: CGPoint(x: 19.7, y: 8.0), control: CGPoint(x: 21.55, y: 6.15))
        p.addLine(to: CGPoint(x: 17.75, y: 9.95))
        p.closeSubpath()
      }),
      .fill(pill(x: 12.2, y: 18.6, width: 7.6, height: 2.1), opacity: 0.45),
    ],
    "fix": [
      .fill(pill(x: 3.2, y: 5.0, width: 10.8, height: 2.3), opacity: 0.46),
      .fill(pill(x: 3.2, y: 9.9, width: 7.4, height: 2.3), opacity: 0.46),
      .fill(Path { p in
        p.move(to: CGPoint(x: 17.1, y: 9.1))
        p.addQuadCurve(to: CGPoint(x: 19.9, y: 9.1), control: CGPoint(x: 18.5, y: 7.7))
        p.addQuadCurve(to: CGPoint(x: 19.9, y: 11.9), control: CGPoint(x: 21.3, y: 10.5))
        p.addLine(to: CGPoint(x: 13.4, y: 18.4))
        p.addQuadCurve(to: CGPoint(x: 12.6, y: 18.85), control: CGPoint(x: 13.05, y: 18.75))
        p.addLine(to: CGPoint(x: 9.8, y: 19.55))
        p.addQuadCurve(to: CGPoint(x: 9.15, y: 18.9), control: CGPoint(x: 9.05, y: 19.7))
        p.addLine(to: CGPoint(x: 9.85, y: 16.1))
        p.addQuadCurve(to: CGPoint(x: 10.3, y: 15.3), control: CGPoint(x: 9.95, y: 15.65))
        p.closeSubpath()
      }),
    ],
    "sparkle": [
      .fill(Path { p in
        p.move(to: CGPoint(x: 11.6, y: 2.6))
        p.addQuadCurve(to: CGPoint(x: 13.45, y: 8.65), control: CGPoint(x: 12.35, y: 6.95))
        p.addQuadCurve(to: CGPoint(x: 19.5, y: 10.5), control: CGPoint(x: 15.15, y: 9.75))
        p.addQuadCurve(to: CGPoint(x: 13.45, y: 12.35), control: CGPoint(x: 15.15, y: 11.25))
        p.addQuadCurve(to: CGPoint(x: 11.6, y: 18.4), control: CGPoint(x: 12.35, y: 14.05))
        p.addQuadCurve(to: CGPoint(x: 9.75, y: 12.35), control: CGPoint(x: 10.85, y: 14.05))
        p.addQuadCurve(to: CGPoint(x: 3.7, y: 10.5), control: CGPoint(x: 8.05, y: 11.25))
        p.addQuadCurve(to: CGPoint(x: 9.75, y: 8.65), control: CGPoint(x: 8.05, y: 9.75))
        p.addQuadCurve(to: CGPoint(x: 11.6, y: 2.6), control: CGPoint(x: 10.85, y: 6.95))
        p.closeSubpath()
      }),
      .fill(Path(ellipseIn: CGRect(x: 16.5, y: 16.3, width: 4.4, height: 4.4)), opacity: 0.56),
    ],
    "app-window": [
      .fill(Path(roundedRect: CGRect(x: 2.6, y: 4.0, width: 18.8, height: 16.0), cornerRadius: 3.2), opacity: 0.16),
      // 顶栏实体 + 两颗真正透明的圆点镂空
      .fill(Path { p in
        p.move(to: CGPoint(x: 2.6, y: 7.2))
        p.addQuadCurve(to: CGPoint(x: 5.8, y: 4.0), control: CGPoint(x: 2.6, y: 4.0))
        p.addLine(to: CGPoint(x: 18.2, y: 4.0))
        p.addQuadCurve(to: CGPoint(x: 21.4, y: 7.2), control: CGPoint(x: 21.4, y: 4.0))
        p.addLine(to: CGPoint(x: 21.4, y: 9.6))
        p.addLine(to: CGPoint(x: 2.6, y: 9.6))
        p.closeSubpath()
        p.addEllipse(in: CGRect(x: 5.45, y: 5.95, width: 1.9, height: 1.9))
        p.addEllipse(in: CGRect(x: 8.65, y: 5.95, width: 1.9, height: 1.9))
      }, eoFill: true),
      .stroke(Path(roundedRect: CGRect(x: 2.6, y: 4.0, width: 18.8, height: 16.0), cornerRadius: 3.2), width: 1.9),
    ],
    "globe": [
      .fill(Path(ellipseIn: CGRect(x: 3.2, y: 3.2, width: 17.6, height: 17.6)), opacity: 0.15),
      .stroke(Path(ellipseIn: CGRect(x: 3.2, y: 3.2, width: 17.6, height: 17.6)), width: 2.0),
      .stroke(Path { p in
        p.addEllipse(in: CGRect(x: 7.9, y: 3.2, width: 8.2, height: 17.6))
        p.move(to: CGPoint(x: 3.5, y: 12.0)); p.addLine(to: CGPoint(x: 20.5, y: 12.0))
      }, width: 1.75),
    ],
    "squares-four": [
      .fill(Path(roundedRect: CGRect(x: 3.4, y: 3.4, width: 7.4, height: 7.4), cornerRadius: 2.0), opacity: 1.0),
      .fill(Path(roundedRect: CGRect(x: 13.2, y: 3.4, width: 7.4, height: 7.4), cornerRadius: 2.0), opacity: 0.52),
      .fill(Path(roundedRect: CGRect(x: 3.4, y: 13.2, width: 7.4, height: 7.4), cornerRadius: 2.0), opacity: 0.52),
      .fill(Path(roundedRect: CGRect(x: 13.2, y: 13.2, width: 7.4, height: 7.4), cornerRadius: 2.0), opacity: 1.0),
    ],
  ]

  private static func pill(x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat) -> Path {
    let r = min(width, height) / 2
    return Path(roundedRect: CGRect(x: x, y: y, width: width, height: height), cornerRadius: r)
  }
}

/// 菜单栏面板“正在记录”前的录音标记（docs/ui.md 第 4 节「在听」）：无框直接绘制五根胶囊声波，
/// 面板开着、有人说话时跟着响度起伏，安静下来 0.4 秒内停回原样；减少动态效果时一直静止。
struct ListeningMark: View {
  var size: CGFloat = 16
  @Environment(\.viewerAccent) private var accent
  @State private var bars = ListeningBars()

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: Motion.reduced)) { context in
      Canvas { ctx, box in
        let unit = box.width / 24
        let heights = bars.heights(at: context.date, loudness: Motion.reduced ? 0 : LiveAudioLevel.shared.current(at: context.date))
        let w = 2.8 * unit
        for i in 0..<5 {
          let h = heights[i] * unit
          let rect = CGRect(x: (ListeningBars.xs[i] - 1.4) * unit, y: (12 - heights[i] / 2) * unit, width: w, height: h)
          ctx.fill(Path(roundedRect: rect, cornerRadius: w / 2), with: .color(accent.opacity(ListeningBars.opacities[i])))
        }
      }
      .frame(width: size * 0.88, height: size * 0.88)
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// 声波五根竖条的高度：安静时就是录音标记的样子（SourceMarkGlyph 的 "wave"）；有人说话时每根按响度和各自的节拍
/// 在 4 到 18 之间起落，变长快、回落稍慢，像跟着字音走而不是在跳；停下约 0.4 秒内回到静止的样子。
final class ListeningBars {
  static let xs: [CGFloat] = [3.8, 7.9, 12.0, 16.1, 20.2]
  static let rest: [Double] = [5.6, 12.4, 18.0, 10.0, 4.8]
  static let opacities: [Double] = [0.54, 0.80, 1.0, 0.80, 0.54]
  private var levels = [Double](repeating: 0, count: 5)
  private var presence = 0.0
  private let phase = (0..<5).map { _ in Double.random(in: 0...6) }
  private let rate = [5.1, 6.3, 4.4, 7.0, 5.7]

  func heights(at date: Date, loudness: Double) -> [CGFloat] {
    let t = date.timeIntervalSinceReferenceDate
    presence += ((loudness > 0 ? 1 : 0) - presence) * (loudness > 0 ? 0.3 : 0.22)
    return (0..<5).map { i in
      let syllable = max(0, sin(t * rate[i] + phase[i])) * 0.75 + 0.25 * abs(sin(t * 2.3 + Double(i)))
      let target = loudness * syllable
      levels[i] += (target - levels[i]) * (target > levels[i] ? 0.45 : 0.25)
      let speaking = 4 + 14 * levels[i]
      return CGFloat(Self.rest[i] + (speaking - Self.rest[i]) * presence)
    }
  }
}
