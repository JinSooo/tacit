import SwiftUI

/// Move the selection across the three fixed miniature timelines.
struct PhoneAppearancePicker: View {
  @AppStorage("appearance") private var appearance = PhoneAppearance.system
  @Environment(\.colorScheme) private var scheme
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.accessibilityReduceMotion) private var reduced
  @Environment(\.dynamicTypeSize) private var typeSize
  @Namespace private var ring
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
              .anchorPreference(key: SampleBounds.self, value: .bounds) { [$0] }
              .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(Paper.ink.opacity(0.18), lineWidth: 0.5) }
              .padding(4)
              .overlay {
                if selected {
                  RoundedRectangle(cornerRadius: 10).strokeBorder(Paper.accent, lineWidth: 2)
                    .overlay {
                      if animate, let previous, previous != scheme {
                        MirrorEdges().id(mode)
                      }
                    }
                    .matchedGeometryEffect(id: "choice", in: ring)
                }
              }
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
    .animation(animate ? PaperMotion.unfold : nil, value: appearance)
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

/// The live page changes brightness as one surface, including navigation.
struct PhonePaperLight: ViewModifier {
  let appearance: PhoneAppearance
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduced
  @Environment(\.accessibilityReduceTransparency) private var opaque
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.scenePhase) private var phase

  func body(content: Content) -> some View {
    let enabled = !reduced && !opaque && contrast == .standard && phase == .active
    let mode = appearance.scheme ?? scheme
    content
      .modifier(Lighting(night: mode == .dark ? 1 : 0))
      .animation(enabled ? .timingCurve(0.28, 0.11, 0.72, 0.89, duration: 0.28) : nil, value: mode)
  }

  private struct Lighting: ViewModifier, Animatable {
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
        .overlayPreferenceValue(SampleBounds.self) { samples in
          if night > 0 && night < 1 {
            GeometryReader { proxy in
              Path { path in
                path.addRect(CGRect(origin: .zero, size: proxy.size))
                for sample in samples {
                  path.addRoundedRect(in: proxy[sample], cornerSize: CGSize(width: 6, height: 6))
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
}

/// The user compares these swatches while the surrounding page changes.
/// Resolve their positions at drawing time, including scrolling and large text.
private struct SampleBounds: PreferenceKey {
  static var defaultValue: [Anchor<CGRect>] { [] }
  static func reduce(value: inout [Anchor<CGRect>], nextValue: () -> [Anchor<CGRect>]) {
    value.append(contentsOf: nextValue())
  }
}
