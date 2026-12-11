import AppKit
import CoreText
import SwiftUI
import CollectorCore

/// 没有应用图标时画的来源标记（docs/rules/reading-ui.md「来源图标」）。按“这条是谁留下的”分三类：
/// Tacit 录的（录音、手机录音）用主题色淡底和主题色图形，你或 AI 写进来的（手记、修正）用白纸签，
/// 没装的应用的替身用暖灰底。录音、手记、修正和“其他”的图形自己画（24 格、圆头圆角），
/// 替身用 Phosphor 字形描粗一圈，和自己画的线一样粗。两端同一份对照表：schema/fixtures/source-marks.json。
enum SourceMarkFamily: String {
  case recording, written
  case standIn = "stand-in"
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

  static let slip = Palette.dynamic(0xFFFFFF, 0x3A3733)
  static let standIn = Palette.dynamic(0xEEEAE3, 0x262422)
  /// 极淡的一圈边，淡底放在纸色上也不会化开。
  static let edge = Color(nsColor: NSColor(name: nil) { a in
    a.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
      ? NSColor(srgbRed: 0xF2 / 255, green: 0xEF / 255, blue: 0xEA / 255, alpha: 0.08)
      : NSColor(srgbRed: 0x1C / 255, green: 0x1B / 255, blue: 0x1A / 255, alpha: 0.09)
  })
}

/// 一枚来源标记：连续圆角方块，图形占七成。尺寸和真实应用图标露出来的方块一样大。
struct SourceMark: View {
  let glyph: String
  let size: CGFloat
  @Environment(\.viewerAccent) private var accent
  @Environment(\.viewerAccentContainer) private var container

  var body: some View {
    let family = SourceMarks.family(glyph)
    let tile = RoundedRectangle(cornerRadius: size * 0.224, style: .continuous)
    tile.fill(fill(family))
      .overlay(tile.strokeBorder(SourceMarks.edge, lineWidth: 0.5))
      .overlay(SourceMarkGlyph(glyph: glyph, color: ink(family)).frame(width: size * 0.7, height: size * 0.7))
      .frame(width: size, height: size)
      .accessibilityHidden(true)
  }

  private func fill(_ family: SourceMarkFamily) -> Color {
    switch family {
    case .recording: container
    case .written: SourceMarks.slip
    case .standIn: SourceMarks.standIn
    }
  }

  private func ink(_ family: SourceMarkFamily) -> Color {
    switch family {
    case .recording: accent
    case .written: Palette.ink
    case .standIn: Palette.readingBody
    }
  }
}

/// 标记里的图形，画在边长为 size 的方框里。自己画的按 24 格描线；替身取 Phosphor 常规字形，
/// 填满后再沿轮廓描一圈 8/256 em，笔画从 16/256 加到 24/256，正好是 Phosphor 粗体的粗细。
struct SourceMarkGlyph: View {
  let glyph: String
  let color: Color

  var body: some View {
    Canvas { ctx, size in
      let unit = size.width / 24
      if let strokes = Self.drawn[glyph] {
        for stroke in strokes {
          ctx.stroke(stroke.path.applying(CGAffineTransform(scaleX: unit, y: unit)), with: .color(color),
                     style: StrokeStyle(lineWidth: stroke.width * unit, lineCap: .round, lineJoin: .round))
        }
        return
      }
      let font = CTFontCreateWithName(Phosphor.regular as CFString, size.width, nil)
      guard let outline = PhosphorGlyphs.path(glyph, font: font) else { return }
      // 字形的 y 轴朝上，画布朝下。
      let path = Path(outline).applying(CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: size.height))
      ctx.fill(path, with: .color(color))
      ctx.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: size.width * 8 / 256, lineCap: .round, lineJoin: .round))
    }
  }

  struct Stroke { let path: Path; let width: CGFloat }

  /// 和 Android 的 res/drawable/src_*.xml 同一组坐标。
  static let drawn: [String: [Stroke]] = [
    "wave": [Stroke(path: bars([(4, 10, 14), (8, 6.5, 17.5), (12, 4, 20), (16, 8.5, 15.5), (20, 10.5, 13.5)]), width: 2.2)],
    "phone-wave": [
      Stroke(path: Path(roundedRect: CGRect(x: 6, y: 2.25, width: 12, height: 19.5), cornerRadius: 3), width: 1.9),
      Stroke(path: bars([(9.25, 10.25, 13.75), (12, 8.25, 15.75), (14.75, 10.25, 13.75)]), width: 1.9),
    ],
    "pen": [
      Stroke(path: Path { p in
        p.move(to: CGPoint(x: 4.75, y: 19.25)); p.addLine(to: CGPoint(x: 4.75, y: 15.75)); p.addLine(to: CGPoint(x: 15, y: 5.5))
        p.addQuadCurve(to: CGPoint(x: 17.5, y: 5.5), control: CGPoint(x: 16.25, y: 4.47))
        p.addLine(to: CGPoint(x: 18.5, y: 6.5))
        p.addQuadCurve(to: CGPoint(x: 18.5, y: 9), control: CGPoint(x: 19.53, y: 7.75))
        p.addLine(to: CGPoint(x: 8.25, y: 19.25)); p.closeSubpath()
        p.move(to: CGPoint(x: 13, y: 7.5)); p.addLine(to: CGPoint(x: 16.5, y: 11))
        p.move(to: CGPoint(x: 12.5, y: 19.25)); p.addLine(to: CGPoint(x: 19.25, y: 19.25))
      }, width: 2),
    ],
    "fix": [
      Stroke(path: Path { p in
        p.move(to: CGPoint(x: 4, y: 6.5)); p.addLine(to: CGPoint(x: 14, y: 6.5))
        p.move(to: CGPoint(x: 4, y: 11)); p.addLine(to: CGPoint(x: 10, y: 11))
        p.move(to: CGPoint(x: 11.5, y: 19.5)); p.addLine(to: CGPoint(x: 11.5, y: 16.75)); p.addLine(to: CGPoint(x: 18, y: 10.25))
        p.addQuadCurve(to: CGPoint(x: 20.1, y: 10.25), control: CGPoint(x: 19.05, y: 9.39))
        p.addLine(to: CGPoint(x: 20.75, y: 10.9))
        p.addQuadCurve(to: CGPoint(x: 20.75, y: 13), control: CGPoint(x: 21.61, y: 11.95))
        p.addLine(to: CGPoint(x: 14.25, y: 19.5)); p.closeSubpath()
      }, width: 2),
    ],
    "squares-four": [Stroke(path: Path { p in
      for (x, y) in [(4.5, 4.5), (13.5, 4.5), (4.5, 13.5), (13.5, 13.5)] {
        p.addRoundedRect(in: CGRect(x: x, y: y, width: 6, height: 6), cornerSize: CGSize(width: 1.25, height: 1.25))
      }
    }, width: 2)],
  ]

  private static func bars(_ bars: [(CGFloat, CGFloat, CGFloat)]) -> Path {
    Path { p in
      for (x, top, bottom) in bars { p.move(to: CGPoint(x: x, y: top)); p.addLine(to: CGPoint(x: x, y: bottom)) }
    }
  }
}

/// 菜单栏面板“正在记录”前的录音标记（docs/ui.md 第 4 节「在听」）：面板开着、有人说话时，五根竖条跟着响度起伏，
/// 安静下来 0.4 秒内停回原样；减少动态效果时一直静止。侧栏和时间线里的录音标记不动。
struct ListeningMark: View {
  var size: CGFloat = 16
  @Environment(\.viewerAccent) private var accent
  @Environment(\.viewerAccentContainer) private var container
  @State private var bars = ListeningBars()

  var body: some View {
    let tile = RoundedRectangle(cornerRadius: size * 0.224, style: .continuous)
    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: Motion.reduced)) { context in
      Canvas { ctx, box in
        let unit = box.width / 24
        let heights = bars.heights(at: context.date, loudness: Motion.reduced ? 0 : LiveAudioLevel.shared.current(at: context.date))
        var path = Path()
        for (x, height) in zip(ListeningBars.xs, heights) {
          path.move(to: CGPoint(x: x * unit, y: (12 - height / 2) * unit))
          path.addLine(to: CGPoint(x: x * unit, y: (12 + height / 2) * unit))
        }
        ctx.stroke(path, with: .color(accent), style: StrokeStyle(lineWidth: 2.2 * unit, lineCap: .round))
      }
      .frame(width: size * 0.7, height: size * 0.7)
    }
    .frame(width: size, height: size)
    .background(tile.fill(container))
    .overlay(tile.strokeBorder(SourceMarks.edge, lineWidth: 0.5))
    .accessibilityHidden(true)
  }
}

/// 声波五根竖条的高度：安静时就是录音标记的样子（SourceMarkGlyph 的 "wave"）；有人说话时每根按响度和各自的节拍
/// 在 3 到 16 之间起落，变长快、回落稍慢，像跟着字音走而不是在跳；停下约 0.4 秒内回到静止的样子。
final class ListeningBars {
  static let xs: [CGFloat] = [4, 8, 12, 16, 20]
  static let rest: [Double] = [4, 11, 16, 7, 3]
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
      let speaking = 3 + 13 * levels[i]
      return CGFloat(Self.rest[i] + (speaking - Self.rest[i]) * presence)
    }
  }
}
