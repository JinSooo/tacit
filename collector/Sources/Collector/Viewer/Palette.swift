import AppKit
import SwiftUI

/// 主窗口、菜单栏和小组件共用中性底色。朱橙用于定位和操作，胭脂色留给提醒。
enum Palette {
  static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
    Color(nsColor: NSColor(name: nil) { a in
      let v = a.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
      return NSColor(srgbRed: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
    })
  }

  static let accent = dynamic(0xB8350B, 0xFF8C5D)
  /// Sidebar selection is stationary. A word mark stays legible inside a selected or playing row.
  static let sidebarSelection = dynamic(0xE6E6EA, 0x303036)
  static let searchMark = dynamic(0xFFDAA8, 0x66371E)
  static let onAccent = dynamic(0xFFFFFF, 0x111114)
  /// 错误、缺权限、录音中：只染文字和小图标，不铺大面积底色。
  static let attention = dynamic(0xB11B48, 0xFF889F)
  static let readingBody = dynamic(0x38383E, 0xD4D4DA)
  static let ink = dynamic(0x121215, 0xF5F5F6)
  /// 次要文字，对比度 ≥ 4.5。
  static let muted = dynamic(0x616169, 0xACACB5)
  /// 只用于图形和分隔，不用于文字。
  static let faint = dynamic(0x888890, 0x898992)
  static let paper = dynamic(0xFAFAFA, 0x111114)
  static let paperRaised = dynamic(0xFFFFFF, 0x1D1D21)
  static let hairline = dynamic(0xE1E1E5, 0x323237)
  /// 时间轴轨道、输入框、悬停。
  static let fill = dynamic(0xF0F0F2, 0x1D1D21)
  // 来源、项目、事实类型不再各配一种颜色：时间轴每行写了来源名，项目和事实类型有文字和图标。
}

/// 用户选的主题色。桌面小组件也编译这份文件，按主程序发布的主题名上色。
enum ViewerTheme: String {
  case ultramarine, jade, blue, plum

  // 缺省值只在读取时生效。显式选过的铜绿和旧蓝色都保留原色。
  init(preference: String?) { self = preference.flatMap(Self.init(rawValue:)) ?? .ultramarine }

  var accent: Color {
    switch self {
    case .ultramarine: Palette.accent
    case .jade: Palette.dynamic(0x3B7468, 0x7DB8A9)
    case .blue: Palette.dynamic(0x42658B, 0x91B2D8)
    case .plum: Palette.dynamic(0x80536E, 0xD0A1C0)
    }
  }

  /// 当前选项、播放键和聚焦原话的浅底。
  var container: Color {
    switch self {
    case .ultramarine: Palette.dynamic(0xFFECE3, 0x41271F)
    case .jade: Palette.dynamic(0xE5EFEB, 0x21433D)
    case .blue: Palette.dynamic(0xE4ECF4, 0x2B415D)
    case .plum: Palette.dynamic(0xF3E7EF, 0x543A4B)
    }
  }
}

/// 设置和面板用 caption、body。阅读页的日期、导语和正文随用户字号一起缩放。
enum TextSize {
  static let caption: CGFloat = 12
  /// 阅读页的时刻、日期旁的星期、出处和页脚。
  static let meta: CGFloat = 12
  static let body: CGFloat = 13
  /// 阅读正文：段的描述、原文、对话。中文 15pt 配约 1.8 倍行高，一行约 40 字最好读。
  static let reading: CGFloat = 15
  static let title: CGFloat = 17
  static let overview: CGFloat = 18
  static let heading: CGFloat = 22
  static let display: CGFloat = 34

  /// 行距：正文行高约 1.5，宋体摘要约 1.6（系统默认行高之外再加的部分）。
  static func lineSpacing(_ size: CGFloat) -> CGFloat { (size * 0.3).rounded() }
  static func serifLineSpacing(_ size: CGFloat) -> CGFloat { (size * 0.35).rounded() }
  /// 阅读正文的行距。系统字体的行高按西文算，只有字号的 1.2 倍左右，汉字借用苹方也不会撑高；
  /// 再加 0.5 倍，合起来约 1.75 倍，15pt 时两行基线相距约 26pt。
  static func readingLineSpacing(_ size: CGFloat = reading) -> CGFloat { (size * 0.5).rounded() }
}

/// 菜单栏和小组件的时间列。英文也可能用 24 小时制，只有实际显示上下午标记时才留宽。
struct RecentClock: View {
  let value: String
  let latest: Bool
  let accent: Color

  var body: some View {
    Text(value)
      .font(.system(size: TextSize.caption, weight: latest ? .semibold : .regular, design: .serif).monospacedDigit())
      .foregroundStyle(latest ? accent : Palette.muted)
      .fixedSize()
      .frame(minWidth: value.contains(where: \.isLetter) ? 66 : 38, alignment: .leading)
  }
}

/// 共享给主窗口、菜单栏和小组件。横坐标只由区间决定，刻痕的深浅和长短只表达版画肌理。
struct ActivityEngraving: View {
  let range: ClosedRange<Date>
  let intervals: [DateInterval]
  var lightIntervals: [DateInterval] = []
  let accent: Color
  @Environment(\.displayScale) private var scale
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    Canvas { context, size in
      let baseline = CGRect(x: 0, y: (size.height * Self.horizon * scale).rounded() / scale,
                            width: size.width, height: 1 / scale)
      context.fill(Path(baseline), with: .color(Palette.hairline))
      for (spans, strength) in [(lightIntervals, 0.44), (intervals, 1.0)] where !spans.isEmpty {
        var wash = Path(), ink = Path()
        for span in spans {
          Self.cuts(span, in: range, size: size, scale: scale) { outer, inner in
            wash.addRect(outer)
            ink.addRect(inner)
          }
        }
        context.fill(wash, with: .color(accent.opacity(strength * (contrast == .increased ? 0.65 : 0.34))))
        context.fill(ink, with: .color(accent.opacity(strength)))
      }
    }
    .accessibilityHidden(true)
  }

  private static let horizon: CGFloat = 0.62

  /// 每个区间单独排刀。短于一个步长也留一刀，笔画边缘不越过起止时刻。
  static func cuts(_ span: DateInterval, in range: ClosedRange<Date>, size: CGSize, scale: CGFloat,
                   draw: (CGRect, CGRect) -> Void) {
    let duration = range.upperBound.timeIntervalSince(range.lowerBound)
    guard duration > 0, size.width.isFinite, size.width > 0, size.height > 0, scale > 0 else { return }
    let left = size.width * max(0, span.start.timeIntervalSince(range.lowerBound) / duration)
    let right = size.width * min(1, span.end.timeIntervalSince(range.lowerBound) / duration)
    guard right > left else { return }
    let count = max(1, Int(((right - left) / 3).rounded()))
    let step = (right - left) / CGFloat(count)
    let center = size.height * horizon
    for index in 0..<count {
      let x = left + step * (CGFloat(index) + 0.5)
      let width = min(step, scale >= 2 && index % 3 != 1 ? 1.5 : 1)
      let origin = min(right - width, max(left, ((x - width / 2) * scale).rounded() / scale))
      // 上沿连成缓坡，下沿只留薄墨。固定相位使同一版面重绘时纹理不变。
      let taper = min(1, min((x - left) / 9, (right - x) / 15))
      let ridge = 0.64 + 0.18 * sin(x * 0.075) + 0.11 * sin(x * 0.24) + 0.07 * cos(x * 0.83)
      let top = center * (0.36 + taper * (ridge - 0.16) * 0.76)
      let bottom = (size.height - center) * (0.25 + taper * (0.37 + 0.13 * sin(x * 0.16) + 0.12 * cos(x * 0.82)))
      let core = 0.7 + 0.18 * sin(x * 0.46)
      draw(CGRect(x: origin, y: center - top, width: width, height: top + bottom),
           CGRect(x: origin, y: center - top * core, width: width, height: top * core + bottom * 0.44))
    }
  }
}
