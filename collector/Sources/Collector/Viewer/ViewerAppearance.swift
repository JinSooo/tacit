import SwiftUI
import CollectorCore

enum ViewerAppearance: String, CaseIterable {
  static let preferenceKey = "viewer.appearance"
  case system, light, dark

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

enum ViewerTheme: String, CaseIterable {
  static let preferenceKey = "viewer.theme"
  case jade, blue, plum

  var accent: Color {
    switch self {
    case .jade: Palette.accent
    case .blue: Palette.dynamic(0x42658B, 0x91B2D8)
    case .plum: Palette.dynamic(0x80536E, 0xD0A1C0)
    }
  }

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

extension EnvironmentValues {
  var viewerAccent: Color {
    get { self[ViewerAccentKey.self] }
    set { self[ViewerAccentKey.self] = newValue }
  }
}

struct ViewerAppearanceScope<Content: View>: View {
  @AppStorage(ViewerAppearance.preferenceKey) private var appearance = ViewerAppearance.system
  @AppStorage(ViewerTheme.preferenceKey) private var theme = ViewerTheme.jade
  @ViewBuilder var content: () -> Content

  var body: some View {
    content()
      .environment(\.viewerAccent, theme.accent)
      .preferredColorScheme(appearance.colorScheme)
  }
}

struct AppearanceSettingsSection: View {
  @Environment(\.viewerAccent) private var accent
  @AppStorage(ViewerAppearance.preferenceKey) private var appearance = ViewerAppearance.system
  @AppStorage(ViewerTheme.preferenceKey) private var theme = ViewerTheme.jade

  var body: some View {
    // 所在的下一级页面标题已经是“外观”，这里不再写一遍。
    Section {
      HStack(spacing: 10) {
        ForEach(ViewerAppearance.allCases, id: \.self) { mode in
          appearanceButton(mode)
        }
      }
      SettingsRow(L10n.Settings.themeColor) {
        HStack(spacing: 10) {
          Text(theme.title).foregroundStyle(Palette.muted)
          ForEach(ViewerTheme.allCases, id: \.self) { option in
            Button { theme = option } label: {
              Circle().fill(option.accent)
                .overlay {
                  if theme == option {
                    PhIcon("check", size: 13).foregroundStyle(Palette.onAccent)
                  }
                }
                .frame(width: 22, height: 22)
                .padding(3)
                .overlay {
                  if theme == option { Circle().strokeBorder(option.accent, lineWidth: 1) }
                }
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

  private func appearanceButton(_ mode: ViewerAppearance) -> some View {
    Button { appearance = mode } label: {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 0) {
          if mode == .system { preview(dark: false) }
          preview(dark: mode != .light)
        }
        .frame(height: 46)
        .clipShape(.rect(cornerRadius: 5))
        HStack {
          Text(mode.title)
          Spacer()
          if appearance == mode { PhIcon("check", size: 13).foregroundStyle(accent) }
        }
      }
      .padding(8)
      .frame(maxWidth: .infinity)
      .background(Palette.paperRaised, in: .rect(cornerRadius: Radius.control))
      .overlay {
        RoundedRectangle(cornerRadius: Radius.control)
          .strokeBorder(appearance == mode ? accent : Palette.hairline, lineWidth: 1)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(mode.title)
    .accessibilityAddTraits(appearance == mode ? .isSelected : [])
  }

  private func preview(dark: Bool) -> some View {
    let paper = Color(white: dark ? 0.12 : 0.97)
    let ink = Color(white: dark ? 0.68 : 0.36)
    return HStack(spacing: 6) {
      Rectangle().fill(ink.opacity(0.18)).frame(width: 14)
      VStack(alignment: .leading, spacing: 4) {
        Capsule().fill(ink).frame(width: 22, height: 3)
        Capsule().fill(ink.opacity(0.4)).frame(height: 2).padding(.trailing, 8)
        Capsule().fill(ink.opacity(0.4)).frame(height: 2).padding(.trailing, 16)
      }
    }
    .background(paper)
    .accessibilityHidden(true)
  }
}
