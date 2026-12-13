import SwiftUI
import CollectorCore

/// 阅读页的文字大小：显示菜单 ⌘+ / ⌘− / ⌘0（docs/rules/settings-ui.md）。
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
