import SwiftUI
import CollectorCore

/// 阅读页的文字大小：设置 › 通用一行，显示菜单 ⌘+ / ⌘− / ⌘0（docs/rules/settings-ui.md）。
/// macOS 不支持动态字体，系统里的文字大小调不动 Tacit，所以自己给。只放大阅读页，
/// 设置、侧栏、工具栏、菜单栏面板和弹窗保持原样。
enum ReadingTextSize: String, CaseIterable {
  static let preferenceKey = "viewer.textSize"
  case standard, large, larger, largest

  /// 这一档的阅读正文字号；阅读页的其他字号按同一比例放大。
  var readingSize: CGFloat {
    switch self {
    case .standard: 15
    case .large: 17
    case .larger: 19
    case .largest: 21
    }
  }

  var scale: CGFloat { readingSize / TextSize.reading }

  var title: String {
    switch self {
    case .standard: L10n.text(zh: "标准", en: "Default")
    case .large: L10n.text(zh: "大", en: "Large")
    case .larger: L10n.text(zh: "更大", en: "Larger")
    case .largest: L10n.text(zh: "特大", en: "Largest")
    }
  }

  var larger: ReadingTextSize? { Self.allCases.firstIndex(of: self).flatMap { Self.allCases.indices.contains($0 + 1) ? Self.allCases[$0 + 1] : nil } }
  var smaller: ReadingTextSize? { Self.allCases.firstIndex(of: self).flatMap { $0 > 0 ? Self.allCases[$0 - 1] : nil } }

  init(preference: String?) { self = preference.flatMap(Self.init(rawValue:)) ?? .standard }
}

private struct ReadingScaleKey: EnvironmentKey {
  static let defaultValue: CGFloat = 1
}

extension EnvironmentValues {
  /// 阅读页字号的放大倍数。只有阅读页的字号和跟着字号走的宽度乘它。
  var readingScale: CGFloat {
    get { self[ReadingScaleKey.self] }
    set { self[ReadingScaleKey.self] = newValue }
  }
}

extension TextSize {
  /// 阅读页按文字大小放大后的字号或宽度，取整到整点，笔画清楚。
  static func scaled(_ size: CGFloat, _ scale: CGFloat) -> CGFloat {
    scale == 1 ? size : (size * scale).rounded()
  }
}

/// 设置 › 通用的文字大小一行：四个小方块里的“文”就是那一档正文的实际大小，选中的外圈一道主题色细环。
struct TextSizeSettingsRow: View {
  @Environment(\.viewerAccent) private var accent
  @AppStorage(ReadingTextSize.preferenceKey) private var size = ReadingTextSize.standard

  var body: some View {
    SettingsRow(L10n.Settings.textSize, alignment: .top) {
      HStack(alignment: .top, spacing: 16) {
        ForEach(ReadingTextSize.allCases, id: \.self) { option in
          Button { size = option } label: { tile(option, selected: size == option) }
            .buttonStyle(.plain)
            .accessibilityLabel(option.title)
            .accessibilityAddTraits(size == option ? .isSelected : [])
        }
      }
    }
  }

  private func tile(_ option: ReadingTextSize, selected: Bool) -> some View {
    VStack(spacing: 8) {
      Text(L10n.text(zh: "文", en: "Aa"))
        .font(.system(size: option.readingSize))
        .foregroundStyle(Palette.readingBody)
        .frame(width: 44, height: 44)
        .background(Palette.paper, in: .rect(cornerRadius: Radius.control))
        .overlay { RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Palette.ink.opacity(0.16), lineWidth: 0.5) }
        .padding(4)
        .overlay { RoundedRectangle(cornerRadius: Radius.control + 4).strokeBorder(selected ? accent : .clear, lineWidth: 2) }
        .accessibilityHidden(true)
      Text(option.title)
        .font(.system(size: TextSize.caption, weight: selected ? .semibold : .regular))
        .foregroundStyle(selected ? Palette.ink : Palette.muted)
    }
    .contentShape(Rectangle())
  }
}
