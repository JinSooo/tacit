import SwiftUI
import CollectorCore

enum ViewerAppearance: String, CaseIterable {
  static let preferenceKey = "viewer.appearance"
  case system, light, dark

  static func initial(saved: String?, existing: Bool) -> Self {
    if let saved { return Self(rawValue: saved) ?? .system }
    return existing ? .system : .light
  }

  var colorScheme: ColorScheme? {
    switch self {
    case .system: nil
    case .light: .light
    case .dark: .dark
    }
  }

  var title: String {
    switch self {
    case .system: L10n.text(zh: "跟随系统", en: "Follow system")
    case .light: L10n.text(zh: "浅色", en: "Light")
    case .dark: L10n.text(zh: "深色", en: "Dark")
    }
  }
}

extension ViewerTheme {
  static let preferenceKey = "viewer.theme"

  var title: String {
    switch self {
    case .jade: L10n.text(zh: "铜绿", en: "Jade")
    case .blue: L10n.text(zh: "雾蓝", en: "Mist blue")
    case .plum: L10n.text(zh: "梅紫", en: "Plum")
    }
  }
}

private struct ViewerAccentKey: EnvironmentKey {
  static let defaultValue = Palette.accent
}

private struct ViewerAccentContainerKey: EnvironmentKey {
  static let defaultValue = ViewerTheme.jade.container
}

extension EnvironmentValues {
  var viewerAccent: Color {
    get { self[ViewerAccentKey.self] }
    set { self[ViewerAccentKey.self] = newValue }
  }
  var viewerAccentContainer: Color {
    get { self[ViewerAccentContainerKey.self] }
    set { self[ViewerAccentContainerKey.self] = newValue }
  }
}

struct ViewerAppearanceScope<Content: View>: View {
  @AppStorage(ViewerAppearance.preferenceKey) private var appearance = ViewerAppearance.system
  @AppStorage(ViewerTheme.preferenceKey) private var theme = ViewerTheme.jade
  @AppStorage(ReadingTextSize.preferenceKey) private var textSize = ReadingTextSize.standard
  @ViewBuilder var content: () -> Content

  var body: some View {
    content()
      .monospacedDigit()
      .environment(\.viewerAccent, theme.accent)
      .environment(\.viewerAccentContainer, theme.container)
      .environment(\.readingScale, textSize.scale)
      .preferredColorScheme(appearance.colorScheme)
  }
}

/// 设置 › 通用的外观一行：右侧三张缩小的时间线，选中的外圈一道主题色细环、名字加粗（docs/rules/settings-ui.md）。
/// 点下去整个窗口立刻换色，窗口本身就是预览，所以不再另开一页。
struct AppearanceSettingsRow: View {
  @Environment(\.viewerAccent) private var accent
  @AppStorage(ViewerAppearance.preferenceKey) private var appearance = ViewerAppearance.system
  @AppStorage(ViewerTheme.preferenceKey) private var theme = ViewerTheme.jade

  var body: some View {
    SettingsRow(L10n.Settings.appearance, alignment: .top) {
      HStack(alignment: .top, spacing: 16) {
        ForEach(ViewerAppearance.allCases, id: \.self) { mode in
          Button { appearance = mode } label: { tile(mode, selected: appearance == mode) }
            .buttonStyle(.plain)
            .accessibilityLabel(mode.title)
            .accessibilityAddTraits(appearance == mode ? .isSelected : [])
        }
      }
    }
  }

  private func tile(_ mode: ViewerAppearance, selected: Bool) -> some View {
    VStack(spacing: 8) {
      AppearanceThumbnail(mode: mode, theme: theme)
        .frame(width: 68, height: 44)
        .clipShape(.rect(cornerRadius: Radius.control))
        .overlay { RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Palette.ink.opacity(0.16), lineWidth: 0.5) }
        // 细环和缩略图之间留 2pt：内层圆角 = 外层 − 间距（docs/ui.md 第 4 节）。
        .padding(4)
        .overlay { RoundedRectangle(cornerRadius: Radius.control + 4).strokeBorder(selected ? accent : .clear, lineWidth: 2) }
      Text(mode.title)
        .font(.system(size: TextSize.caption, weight: selected ? .semibold : .regular))
        .foregroundStyle(selected ? Palette.ink : Palette.muted)
    }
    .contentShape(Rectangle())
  }
}

/// 设置 › 通用的主题色一行：三枚色点，选中的外圈一道同色细环；名字只在悬停提示和旁白里。
struct ThemeColorSettingsRow: View {
  @AppStorage(ViewerTheme.preferenceKey) private var theme = ViewerTheme.jade

  var body: some View {
    SettingsRow(L10n.Settings.themeColor) {
      HStack(spacing: 8) {
        ForEach(ViewerTheme.allCases, id: \.self) { option in
          Button { theme = option } label: {
            Circle().fill(option.accent).frame(width: 18, height: 18)
              .padding(4)
              .overlay { Circle().strokeBorder(theme == option ? option.accent : .clear, lineWidth: 2) }
              .contentShape(Circle())
          }
          .buttonStyle(.plain)
          .help(option.title)
          .accessibilityLabel(option.title)
          .accessibilityAddTraits(theme == option ? .isSelected : [])
        }
      }
    }
  }
}

/// 外观缩略图：跟随系统是左浅右深，和系统设置里的“自动”一样。
private struct AppearanceThumbnail: View {
  let mode: ViewerAppearance
  let theme: ViewerTheme

  var body: some View {
    switch mode {
    case .light: page(.light)
    case .dark: page(.dark)
    case .system:
      page(.light).overlay {
        page(.dark).mask(alignment: .trailing) {
          GeometryReader { geo in Rectangle().frame(width: geo.size.width / 2).offset(x: geo.size.width / 2) }
        }
      }
    }
  }

  private func page(_ scheme: ColorScheme) -> some View {
    MiniTimeline(accent: theme.accent).environment(\.colorScheme, scheme).accessibilityHidden(true)
  }
}

/// 缩小的时间线：侧栏、日期、当天活动条，细轴上两段，最新一段是主题色空心环。
/// 时间线改版时这里跟着改，不然缩略图会和真实界面对不上。
private struct MiniTimeline: View {
  let accent: Color

  var body: some View {
    HStack(spacing: 0) {
      Palette.fill.frame(width: 13)
      VStack(alignment: .leading, spacing: 4) {
        Capsule().fill(Palette.ink).frame(width: 20, height: 3)
        HStack(spacing: 4) {
          Capsule().fill(accent).frame(width: 9, height: 2)
          Capsule().fill(accent).frame(width: 5, height: 2)
          Capsule().fill(accent).frame(width: 13, height: 2)
        }
        segment(dot: Circle().strokeBorder(accent, lineWidth: 1.3), width: 28)
        segment(dot: Circle().fill(Palette.faint), width: 22)
      }
      .padding(.leading, 8)
      .padding(.top, 8)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background(Palette.paper)
    }
  }

  private func segment(dot: some View, width: CGFloat) -> some View {
    HStack(alignment: .top, spacing: 4) {
      dot.frame(width: 5, height: 5)
      VStack(alignment: .leading, spacing: 4) {
        Capsule().fill(Palette.ink.opacity(0.7)).frame(width: width, height: 2)
        Capsule().fill(Palette.faint).frame(width: width - 8, height: 1.5)
      }
    }
  }
}
