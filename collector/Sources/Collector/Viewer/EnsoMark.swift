import SwiftUI

/// A fixed-size ink mark. The complete outline sets the frame throughout the stroke.
struct EnsoMark: View {
  let size: CGFloat
  var duration: Double? = nil
  var delay = 0.0
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var time = 0.0

  var body: some View {
    let animated = duration != nil && !reduceMotion && !Motion.reduced
    Group {
      if animated {
        Stroke(time: time, artwork: artwork).fill(Palette.ink, style: FillStyle(eoFill: true))
      } else {
        Stroke(time: 1, artwork: artwork).fill(Palette.ink, style: FillStyle(eoFill: true))
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
    .allowsHitTesting(false)
    .onChange(of: animated, initial: true) { _, animated in
      if !animated { time = 1 }
    }
    .task {
      guard animated, let duration else { return }
      do { try await Task.sleep(for: .seconds(delay)) } catch { return }
      withAnimation(.linear(duration: duration)) { time = 1 }
    }
  }

  private var artwork: Artwork { size <= 32 ? Self.small : Self.standard }
  private static let small = Artwork(style: .init(weight: 1.45, tailFloor: 0.3, dryBrush: false))
  private static let standard = Artwork(style: .init())

  private struct Artwork {
    let style: Enso.Style
    let path: Path
    let bounds: CGRect

    init(style: Enso.Style) {
      self.style = style
      let shapes = Enso.outlines(style)
      path = Self.path(shapes)
      bounds = Self.path(Array(shapes.prefix(1))).boundingRect
    }

    static func path(_ shapes: [[CGPoint]]) -> Path {
      Path { path in
        for shape in shapes {
          path.addLines(shape)
          path.closeSubpath()
        }
      }
    }
  }

  private struct Stroke: Shape {
    var time: Double
    let artwork: Artwork

    var animatableData: Double {
      get { time }
      set { time = newValue }
    }

    func path(in rect: CGRect) -> Path {
      let bounds = artwork.bounds
      let scale = min(rect.width, rect.height) / (1.06 * max(bounds.width, bounds.height))
      let path = time >= 1 ? artwork.path : Artwork.path(Enso.outlines(artwork.style, progress: Motion.brush(time)))
      return path.applying(CGAffineTransform(a: scale, b: 0, c: 0, d: scale,
                                             tx: rect.midX - bounds.midX * scale,
                                             ty: rect.midY - bounds.midY * scale))
    }
  }
}
