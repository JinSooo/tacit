import SwiftUI

/// The pen moves along the shared centreline inside a fixed silhouette.
enum InkEnso {
  static let viewBox = CGRect(x: 8, y: 7.5, width: 84, height: 84)
  static let nib: CGFloat = 26
  static let spine = [
    [35, 78],
    [25, 74, 18, 63, 18, 51],
    [18, 33, 32, 20, 50, 20],
    [68, 20, 82, 32, 82, 52],
    [82, 70, 69, 83, 52, 89],
  ]
  static let landing = CGPoint(x: spine[0][0], y: spine[0][1])
  static let curves = [
    [40, 81],
    [40, 86, 36, 89, 31, 86],
    [19, 82, 10, 66, 10, 49],
    [10, 27, 28, 10, 50, 10],
    [72, 10, 90, 27, 90, 49],
    [90, 71, 73, 88, 52, 89],
    [64, 83, 75, 71, 75, 56],
    [75, 40, 63, 29, 50, 29],
    [36, 29, 25, 40, 25, 53],
    [25, 63, 31, 70, 36, 74],
    [39, 76, 40, 78, 40, 81],
  ]
  static let seal = path(curves, closed: true)
  private static let guide = path(spine, closed: false)

  private static func path(_ curves: [[Int]], closed: Bool) -> Path {
    var path = Path()
    path.move(to: CGPoint(x: curves[0][0], y: curves[0][1]))
    for c in curves.dropFirst() {
      path.addCurve(to: CGPoint(x: c[4], y: c[5]), control1: CGPoint(x: c[0], y: c[1]), control2: CGPoint(x: c[2], y: c[3]))
    }
    if closed { path.closeSubpath() }
    return path
  }

  static func sweep(_ progress: CGFloat) -> Path {
    guard progress > 0 else { return Path() }
    let width = nib * min(1, sqrt(progress / 0.08))
    return guide.trimmedPath(from: 0, to: progress)
      .strokedPath(StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
  }
}

struct InkSeal: View {
  let paired: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var progress: CGFloat = 0

  var body: some View {
    Brush(progress: reduceMotion ? 1 : progress, paired: paired)
      .frame(width: 44, height: 44)
      .accessibilityHidden(true).allowsHitTesting(false)
      .onAppear {
        withAnimation(reduceMotion ? nil : PaperMotion.signature) { progress = 1 }
      }
      .onDisappear { progress = 1 }
  }

  private struct Brush: View, Animatable {
    var progress: CGFloat
    let paired: Bool
    var animatableData: CGFloat {
      get { progress }
      set { progress = newValue }
    }

    var body: some View {
      Canvas { context, size in
        let scale = min(size.width, size.height) / InkEnso.viewBox.width
        context.translateBy(x: size.width / 2, y: size.height / 2)
        context.scaleBy(x: scale, y: scale)
        context.translateBy(x: -InkEnso.viewBox.midX, y: -InkEnso.viewBox.midY)
        let sweep = min(1, max(0, (progress - 0.19) / 0.76))
        let stroke = 1 - pow(1 - sweep, 1.6)
        if stroke > 0 {
          var pen = context
          if stroke < 1 { pen.clip(to: InkEnso.sweep(stroke)) }
          pen.draw(Image(decorative: "Signal").renderingMode(.original), in: InkEnso.viewBox)
        }
        if progress < 0.34 {
          let join = min(1, progress / 0.23)
          let fade = min(1, (0.34 - progress) / 0.11)
          let origin = InkEnso.landing
          let x = origin.x + (1 - join) * 9.6, y = origin.y - (1 - join) * 11.2
          // Blur and threshold the two drops in isolation to form the liquid neck.
          context.drawLayer { drops in
            let color = Color(red: 1 - 0.1 * join, green: 0.50 - 0.38 * join, blue: 0.20 - 0.14 * join)
            drops.addFilter(.alphaThreshold(min: 0.43, color: color))
            drops.addFilter(.blur(radius: 0.95))
            drops.drawLayer { ink in
              ink.fill(dot(origin.x, origin.y, (4.1 + 1.8 * join) * fade), with: .color(.black))
              ink.fill(dot(x, y, 3.3 * fade), with: .color(.black))
            }
          }
        }
        if paired, progress > 0.55, progress < 1 {
          let flight = (progress - 0.55) / 0.45
          let alpha = Double(1 - flight)
          for (dx, dy, radius) in [(11.1, -6.0, 2.1), (4.2, -13, 1.7), (8.9, -11.7, 1.2), (13.7, -0.9, 1.3)] {
            context.fill(dot(71 + dx * flight, 32 + dy * flight, radius * (1 - flight)),
                         with: .color(Paper.accent.opacity(alpha)))
          }
        }
      }
    }

    private func dot(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat) -> Path {
      Path(ellipseIn: CGRect(x: x - radius, y: y - radius, width: 2 * radius, height: 2 * radius))
    }
  }
}
