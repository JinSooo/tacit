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

  static func saved(in preferences: UserDefaults) -> Self {
    preferences.string(forKey: preferenceKey).flatMap(Self.init(rawValue:)) ?? .system
  }

  var windowAppearance: NSAppearance? {
    switch self {
    case .system: nil
    case .light: NSAppearance(named: .aqua)
    case .dark: NSAppearance(named: .darkAqua)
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
}

private struct ViewerAccentKey: EnvironmentKey {
  static let defaultValue = Palette.accent
}

private struct ViewerAccentContainerKey: EnvironmentKey {
  static let defaultValue = ViewerTheme.ultramarine.container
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
  @AppStorage(ViewerTheme.preferenceKey) private var theme = ViewerTheme.ultramarine
  @AppStorage(ReadingTextSize.preferenceKey) private var textSize = ReadingTextSize.standard
  @Environment(\.accessibilityReduceMotion) private var reduced
  @Environment(\.accessibilityReduceTransparency) private var opaque
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.colorScheme) private var scheme
  @ViewBuilder var content: () -> Content

  var body: some View {
    let animate = !reduced && !opaque && contrast == .standard && !Motion.keyboardInput && WindowVisibility.visible
    let mode = appearance.colorScheme ?? scheme
    content()
      .monospacedDigit()
      .environment(\.viewerAccent, theme.accent)
      .environment(\.viewerAccentContainer, theme.container)
      .environment(\.readingScale, textSize.scale)
      .modifier(PaperLight(night: mode == .dark ? 1 : 0))
      .animation(animate ? Motion.mirror : nil, value: mode)
  }
}

private extension EnvironmentValues {
  @Entry var sampleCaptionBrightness: Double = 0
}

/// Change the lighting on the live view, never capture the window. At the
/// crossover swap the ink and keep both backgrounds at the same luminance.
private struct PaperLight: ViewModifier, Animatable {
  var night: Double
  var animatableData: Double {
    get { night }
    set { night = newValue }
  }

  func body(content: Content) -> some View {
    let dark = night >= 0.56
    let gray = dark ? 0.46 * (1 - night) / 0.44 : 1 - 0.54 * night / 0.56
    content
      .transaction { if night > 0 && night < 1 { $0.animation = nil } }
      .environment(\.colorScheme, dark ? .dark : .light)
      // Move caption ink with the paper so the muted labels stay legible at mid-gray.
      .environment(\.sampleCaptionBrightness, dark ? gray : gray - 1)
      .overlayPreferenceValue(SampleBounds.self) { samples in
        if night > 0 && night < 1 {
          GeometryReader { proxy in
            Path { path in
              path.addRect(CGRect(origin: .zero, size: proxy.size))
              for sample in samples {
                path.addRoundedRect(in: proxy[sample], cornerSize: CGSize(width: Radius.control, height: Radius.control))
              }
            }
            .fill(Color(white: gray), style: FillStyle(eoFill: true))
            .blendMode(dark ? .lighten : .darken)
          }
          .ignoresSafeArea().transition(.identity).allowsHitTesting(false).accessibilityHidden(true)
        }
      }
  }
}

/// Reflect light along the selected outline. Each sample keeps its own
/// palette throughout the change, even when the user immediately reverses it.
private struct SampleMirror: View {
  @State private var open = false

  var body: some View {
    GeometryReader { geometry in
      let half = geometry.size.width / 2
      let edge = LinearGradient(colors: [.clear, .white.opacity(0.88), .clear],
                                startPoint: .leading, endPoint: .trailing)
        .frame(width: half)
        .offset(x: open ? half : -half)
      HStack(spacing: 0) {
        edge.scaleEffect(x: -1).clipped()
        edge.clipped()
      }
    }
    .mask { RoundedRectangle(cornerRadius: Radius.control + 4, style: .continuous).strokeBorder(lineWidth: 2) }
    .transition(.identity)
    .onAppear { withAnimation(Motion.mirror) { open = true } }
    .accessibilityHidden(true).allowsHitTesting(false)
  }
}

/// 设置 › 通用的外观一行：右侧三张缩小的时间线，选中的外圈一道主题色细环、名字加粗（docs/rules/settings-ui.md）。
/// 点下去整个窗口立刻换色，窗口本身就是预览，所以不再另开一页。
struct AppearanceSettingsRow: View {
  @Environment(\.viewerAccent) private var accent
  @AppStorage(ViewerAppearance.preferenceKey) private var appearance = ViewerAppearance.system
  @AppStorage(ViewerTheme.preferenceKey) private var theme = ViewerTheme.ultramarine
  @Environment(\.accessibilityReduceMotion) private var reduced
  @Environment(\.colorScheme) private var scheme
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.sampleCaptionBrightness) private var captionBrightness
  @State private var lastScheme: ColorScheme?

  var body: some View {
    SettingsRow(L10n.Settings.appearance, icon: "sun-horizon", alignment: .top) {
      HStack(alignment: .top, spacing: 16) {
        ForEach(ViewerAppearance.allCases, id: \.self) { mode in
          Button {
            guard appearance != mode else { return }
            lastScheme = !reduced && !Motion.keyboardInput && contrast == .standard ? scheme : nil
            appearance = mode
          } label: { tile(mode, selected: appearance == mode) }
            .buttonStyle(.plain)
            .accessibilityLabel(mode.title)
            .accessibilityAddTraits(appearance == mode ? .isSelected : [])
        }
      }
    }
    .task(id: appearance) {
      guard lastScheme != nil else { return }
      do { try await Task.sleep(for: .seconds(Motion.mirrorDuration + 0.15)) } catch { return }
      lastScheme = nil
    }
  }

  private func tile(_ mode: ViewerAppearance, selected: Bool) -> some View {
    VStack(spacing: 8) {
      AppearanceThumbnail(mode: mode, theme: theme)
        .transaction { $0.animation = nil }
        .frame(width: 68, height: 44)
        .clipShape(.rect(cornerRadius: Radius.control))
        .anchorPreference(key: SampleBounds.self, value: .bounds) { [$0] }
        .overlay { RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Palette.ink.opacity(0.16), lineWidth: 0.5) }
        // 细环和缩略图之间留 2pt：内层圆角 = 外层 − 间距（docs/ui.md 第 4 节）。
        .padding(4)
        .overlay {
          if selected {
            RoundedRectangle(cornerRadius: Radius.control + 4, style: .continuous)
              .strokeBorder(accent, lineWidth: 2)
              .overlay {
                if !reduced, contrast == .standard, let lastScheme, lastScheme != scheme {
                  SampleMirror().id(mode)
                }
              }
              .transition(.opacity)
              .allowsHitTesting(false)
          }
        }
      // “Follow system” is wider when selected. Reserve its bold width so
      // changing the caption weight never moves the sample or its hit area.
      ZStack {
        Text(mode.title).fontWeight(.semibold).hidden().accessibilityHidden(true)
        Text(mode.title)
          .fontWeight(selected ? .semibold : .regular)
          .foregroundStyle(selected ? Palette.ink : Palette.muted)
      }
      .font(.system(size: TextSize.caption))
      .brightness(captionBrightness)
      .fixedSize()
    }
    // Keep the outline and caption on the same sample, even when skipping over the middle one.
    .animation(reduced || Motion.keyboardInput ? nil : Motion.quick, value: selected)
    .contentShape(Rectangle())
  }
}

/// 外观缩略图：跟随系统是左浅右深，和系统设置里的“自动”一样。
struct AppearanceThumbnail: View {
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

/// 外观示意图只取时间线正文，日期、刻线和两段文字共用左边缘。
/// 时间线改版时这里跟着改，不然缩略图会和真实界面对不上。
private struct MiniTimeline: View {
  let accent: Color
  private static let hatching: [CGFloat] = [
    3, 5, 6, 4, 2, 0, 0, 2, 4, 3, 0, 0, 0, 3, 5, 4, 6, 3, 4, 2, 0, 0, 2, 5, 4, 2,
  ]

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      Capsule().fill(Palette.ink).frame(width: 20, height: 3)
      HStack(spacing: 1) {
        ForEach(Self.hatching.indices, id: \.self) { index in
          Rectangle().fill(accent).frame(width: 1, height: Self.hatching[index])
        }
      }
      segment(width: 40)
      segment(width: 31)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Palette.paper)
  }

  private func segment(width: CGFloat) -> some View {
    HStack(alignment: .top, spacing: 4) {
      Capsule().fill(Palette.muted).frame(width: 8, height: 1.5)
      VStack(alignment: .leading, spacing: 1.5) {
        Capsule().fill(Palette.ink.opacity(0.7)).frame(width: width, height: 2)
        Capsule().fill(Palette.faint).frame(width: width - 8, height: 1.5)
      }
    }
  }
}

/// The user compares these swatches while the surrounding page changes.
/// Resolve their positions at drawing time, including scrolling and large text.
private struct SampleBounds: PreferenceKey {
  static var defaultValue: [Anchor<CGRect>] { [] }
  static func reduce(value: inout [Anchor<CGRect>], nextValue: () -> [Anchor<CGRect>]) {
    value.append(contentsOf: nextValue())
  }
}
