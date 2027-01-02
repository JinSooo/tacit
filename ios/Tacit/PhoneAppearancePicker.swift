import SwiftUI

/// Move the selection across the three fixed miniature timelines.
struct PhoneAppearancePicker: View {
  @AppStorage("appearance") private var appearance = PhoneAppearance.system
  @Environment(\.colorScheme) private var scheme
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.accessibilityReduceMotion) private var reduced
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var previous: ColorScheme?

  private var animate: Bool { !reduced && contrast == .standard }

  var body: some View {
    let vertical = typeSize.isAccessibilitySize
    let row = vertical ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
                       : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
    let tile = vertical ? AnyLayout(HStackLayout(spacing: 12)) : AnyLayout(VStackLayout(spacing: 6))
    row {
      ForEach(PhoneAppearance.allCases, id: \.self) { mode in
        let selected = appearance == mode
        Button {
          guard !selected else { return }
          previous = animate ? scheme : nil
          appearance = mode
        } label: {
          tile {
            PaperSample(mode: mode)
              .transaction { $0.animation = nil }
              .aspectRatio(68 / 44, contentMode: .fit).frame(maxWidth: 78)
              .clipShape(.rect(cornerRadius: 6))
              .anchorPreference(key: SampleBounds.self, value: .bounds) {
                SampleBounds(tiles: [mode: $0], manual: previous != nil)
              }
              .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(Paper.ink.opacity(0.18), lineWidth: 0.5) }
              .padding(4)
            SwiftUI.Text(mode.label).font(.footnote.weight(selected ? .semibold : .regular))
              .foregroundStyle(selected ? Paper.ink : Paper.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
          .frame(maxWidth: .infinity, minHeight: 48, alignment: vertical ? .leading : .center)
          .contentShape(Rectangle())
        }
        .buttonStyle(SampleButtonStyle()).accessibilityLabel(mode.label)
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
    .padding(.vertical, 4)
    // Move a single outline. Rapid taps retarget the in-flight position and
    // cannot leave a second outline or fade the label through the paper.
    .overlayPreferenceValue(SampleBounds.self) { samples in
      GeometryReader { proxy in
        if let selected = samples.tiles[appearance] {
          let bounds = proxy[selected].insetBy(dx: -4, dy: -4)
          RoundedRectangle(cornerRadius: 10).strokeBorder(Paper.accent, lineWidth: 2)
            .overlay {
              if animate, let previous, previous != scheme {
                MirrorEdges().id(appearance)
              }
            }
            .frame(width: bounds.width, height: bounds.height)
            .position(x: bounds.midX, y: bounds.midY)
            .animation(animate ? PaperMotion.unfold : nil, value: appearance)
        }
      }
      .allowsHitTesting(false).accessibilityHidden(true)
    }
    .task(id: appearance) {
      guard previous != nil else { return }
      do { try await Task.sleep(for: .milliseconds(420)) } catch { return }
      previous = nil
    }
    .onDisappear { previous = nil }
  }
}

/// The default press tint changes the very colors being compared.
private struct SampleButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .background(Paper.accent.opacity(configuration.isPressed ? 0.09 : 0), in: .rect(cornerRadius: 12))
  }
}

private struct PaperSample: View {
  let mode: PhoneAppearance

  var body: some View {
    if let scheme = mode.scheme {
      timeline.environment(\.colorScheme, scheme)
    } else {
      timeline.environment(\.colorScheme, .light)
        .overlay {
          timeline.environment(\.colorScheme, .dark)
            .mask { HStack(spacing: 0) { Color.clear; Color.black } }
        }
    }
  }

  private var timeline: some View {
    Canvas { context, size in
      context.scaleBy(x: size.width / 68, y: size.height / 44)
      func bar(_ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat, _ tint: Color) {
        context.fill(Path(roundedRect: CGRect(x: x, y: y, width: width, height: height),
                          cornerRadius: height / 2), with: .color(tint))
      }
      bar(7, 6, 19, 3, Paper.ink)
      bar(7, 15, 54, 1, Paper.muted.opacity(0.24))
      for (start, width) in [(7, 10), (19, 14), (38, 6), (48, 13)] {
        bar(CGFloat(start), 14, CGFloat(width), 3, Paper.accent)
      }
      for y: CGFloat in [23, 31] {
        bar(7, y, 9, 2, Paper.muted)
        bar(20, y, y == 23 ? 31 : 39, 2, Paper.ink.opacity(0.72))
      }
    }.background(Paper.canvas)
  }
}

/// Reflect light along the selected outline. Each sample keeps its own
/// palette throughout the change, even when the user immediately reverses it.
private struct MirrorEdges: View {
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
    .mask { RoundedRectangle(cornerRadius: 10).strokeBorder(lineWidth: 2) }
    .transition(.identity)
    .onAppear { withAnimation(PaperMotion.turn) { open = true } }
    .accessibilityHidden(true).allowsHitTesting(false)
  }
}

struct PhonePaperLight: ViewModifier {
  let appearance: PhoneAppearance
  @Environment(\.colorScheme) private var scheme

  func body(content: Content) -> some View {
    let mode = appearance.scheme ?? scheme
    content
      .environment(\.colorScheme, mode)
      .transaction(value: mode) { $0.animation = nil }
  }
}

/// Only the settings form has swatches. Collecting anchors from the
/// navigation root would also traverse every visible timeline and transcript.
struct SettingsPaperReflection: ViewModifier {
  @Environment(\.colorScheme) private var mode
  @Environment(\.accessibilityReduceMotion) private var reduced
  @Environment(\.accessibilityReduceTransparency) private var opaque
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.scenePhase) private var phase

  func body(content: Content) -> some View {
    let enabled = !reduced && !opaque && contrast == .standard && phase == .active
    content
      .overlayPreferenceValue(SampleBounds.self) { samples in
        let animate = enabled && samples.manual
        Reflection(samples: samples, dark: mode == .dark, night: mode == .dark ? 1 : 0)
          .animation(animate ? .timingCurve(0.27, 0.12, 0.55, 0.94, duration: 0.30) : nil, value: mode)
          .allowsHitTesting(false).accessibilityHidden(true)
      }
  }

  private struct Reflection: View, Animatable {
    let samples: SampleBounds
    let dark: Bool
    var night: Double
    var animatableData: Double {
      get { night }
      set { night = newValue }
    }

    var body: some View {
      if night != (dark ? 1 : 0) && samples.manual {
        GeometryReader { proxy in
          let page = CGRect(origin: .zero, size: proxy.size)
          let ribbon = reflection(in: page)
          let paper = Path { path in
            path.addRect(page)
            for area in samples.tiles.values {
              path.addPath(RoundedRectangle(cornerRadius: 6).path(in: proxy[area]))
            }
          }
          let fill = FillStyle(eoFill: true)
          // Only the moving edges are softened. Leave the text, swatches
          // and system status bar untouched, and preserve the warning hue.
          ZStack {
            ribbon.fill(Color(white: dark ? 1 : 0.92), style: fill).blur(radius: 1.5).blendMode(.exclusion)
            if dark { ribbon.fill(Color(white: 0.08), style: fill).blur(radius: 1.5).blendMode(.plusLighter) }
            ribbon.fill(Paper.accent, style: fill).blendMode(.hue)
            if let warning = samples.warning {
              ribbon.fill(Paper.warning, style: fill).clipShape(Path(proxy[warning])).blendMode(.hue)
            }
          }
          .clipShape(paper, style: fill)
        }
        .transition(.identity)
      }
    }

    private func reflection(in page: CGRect) -> Path {
      let front = page.midY * night
      let curve = sin(night * .pi) * min(page.width * 0.06, 25)
      return Path { path in
        if !dark { path.addRect(page.insetBy(dx: -12, dy: -12)) }
        path.move(to: CGPoint(x: -12, y: front + curve))
        path.addQuadCurve(to: CGPoint(x: page.maxX + 12, y: front + curve),
                          control: CGPoint(x: page.midX, y: front - 2 * curve))
        let bottom = page.height - front
        path.addLine(to: CGPoint(x: page.maxX + 12, y: bottom - curve))
        path.addQuadCurve(to: CGPoint(x: -12, y: bottom - curve),
                          control: CGPoint(x: page.midX, y: bottom + 2 * curve))
        path.closeSubpath()
      }
    }
  }
}

/// The user compares these swatches while the surrounding page changes.
/// Resolve their positions at drawing time, including scrolling and large text.
private struct SampleBounds: PreferenceKey {
  var tiles: [PhoneAppearance: Anchor<CGRect>] = [:]
  var manual = false
  var warning: Anchor<CGRect>?
  static var defaultValue: Self { Self() }
  static func reduce(value: inout Self, nextValue: () -> Self) {
    let next = nextValue()
    value.tiles.merge(next.tiles) { _, new in new }
    value.manual = value.manual || next.manual
    value.warning = next.warning ?? value.warning
  }
}

extension View {
  func preserveWarningHue() -> some View {
    anchorPreference(key: SampleBounds.self, value: .bounds) { SampleBounds(warning: $0) }
  }
}
