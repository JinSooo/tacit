import SwiftUI

/// A fixed-size ink mark. The complete outline sets the frame throughout the stroke.
struct EnsoMark: View {
  let size: CGFloat
  var duration: Double? = nil
  var delay = 0.0
  var gathersInk = false
  @Environment(\.viewerAccent) private var accent
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var time = 0.0

  var body: some View {
    let animated = duration != nil && !reduceMotion && !Motion.reduced
    let artwork = size <= 32 ? Self.small : Self.standard
    let box = Enso.viewBox
    let origin = UnitPoint(x: (Enso.landing.x - box.minX) / box.width, y: (Enso.landing.y - box.minY) / box.height)
    ZStack {
      let seal = stamp(artwork)
      if animated {
        if gathersInk {
          // Match the starting tip before the pen takes over from the drops.
          InkFusion(time: time, origin: origin)
            .fill(LinearGradient(colors: [Color(nsColor: AppIconArt.rgb(0xFF8035)), Color(nsColor: AppIconArt.rgb(0xE51E10))],
                                 startPoint: .center, endPoint: origin))
        }
        seal.clipShape(Writing(time: time, gather: gathersInk))
      } else {
        seal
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

  @ViewBuilder private func stamp(_ artwork: Seal) -> some View {
    if gathersInk {
      Image(nsImage: Self.ribbon).resizable()
    } else {
      artwork.fill(accent, style: FillStyle(eoFill: true))
    }
  }

  private static let ribbon = NSImage(size: Enso.viewBox.size, flipped: false) { rect in
    let margin = (80 / AppIconArt.coverage - rect.width) / 2
    AppIconArt.drawMark(in: rect.insetBy(dx: -margin, dy: -margin))
    return true
  }
  private static let small = Seal(path: Path(AppIconArt.inkPath(.compact)))
  private static let standard = Seal(path: Path(AppIconArt.inkPath(.standard)))

  private struct Seal: Shape {
    let path: Path
    func path(in rect: CGRect) -> Path {
      let box = Enso.viewBox
      let k = min(rect.width, rect.height) / box.width
      return path.applying(CGAffineTransform(a: k, b: 0, c: 0, d: k,
                                             tx: rect.midX - box.midX * k, ty: rect.midY - box.midY * k))
    }
  }

  /// Paint only inside the final outline. An expanding, round tip takes over from the joined drops.
  private struct Writing: Shape {
    var time: Double
    let gather: Bool
    var animatableData: Double {
      get { time }
      set { time = newValue }
    }

    func path(in rect: CGRect) -> Path {
      let writing = gather ? (time - InkFusion.join) / (1 - InkFusion.join) : time
      guard writing > 0 else { return Path() }
      guard writing < 1 else { return Path(rect) }
      let k = min(rect.width, rect.height) / Enso.viewBox.width
      let offset = CGAffineTransform(a: k, b: 0, c: 0, d: k, tx: rect.midX - Enso.viewBox.midX * k,
                                     ty: rect.midY - Enso.viewBox.midY * k)
      return EnsoPen.mask(Motion.brush(writing)).applying(offset)
    }
  }
}

enum EnsoPen {
  private static let spine = Path(Enso.path(commands: Enso.spine, closed: false))

  static func mask(_ progress: CGFloat) -> Path {
    guard progress > 0 else { return Path() }
    let width = Enso.nib * min(1, sqrt(progress / 0.08))
    return spine.trimmedPath(from: 0, to: progress)
      .strokedPath(StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
  }
}

/// Echo of the recorded strip on the site. One static trace keeps the mark's
/// writing gesture legible and never implies that recording has begun.
struct WelcomeSignal: View {
  @Environment(\.viewerAccent) private var accent

  var body: some View {
    Canvas { context, size in
      context.scaleBy(x: size.width / 320, y: size.height / 68)
      var trace = Path()
      for i in 0...100 {
        let t = CGFloat(i) / 100
        let point = Self.sample(t)
        trace.move(to: CGPoint(x: point.x, y: point.y - point.height))
        trace.addLine(to: CGPoint(x: point.x, y: point.y + point.height))
      }
      let tone = GraphicsContext.Shading.linearGradient(
        Gradient(colors: [accent.opacity(0), accent.opacity(0.32), accent.opacity(0.7), accent, accent.opacity(0.44)]),
        startPoint: .zero, endPoint: CGPoint(x: 320, y: 0))
      context.stroke(trace, with: tone, style: StrokeStyle(lineWidth: 1.7, lineCap: .round))
    }
    .frame(height: 68)
    .accessibilityHidden(true)
    .allowsHitTesting(false)
  }

  private static func sample(_ t: CGFloat) -> (x: CGFloat, y: CGFloat, height: CGFloat) {
    func bell(_ center: CGFloat, _ radius: CGFloat) -> CGFloat {
      let d = (t - center) / radius
      return exp(-d * d)
    }
    let level = 9 * bell(0.23, 0.075) + 15 * bell(0.47, 0.074) + 7 * bell(0.58, 0.046)
      + 25 * bell(0.78, 0.084) + 12 * bell(0.94, 0.032)
    let gain = 0.68 + 0.18 * sin(t * 157) + 0.14 * cos(t * 71)
    return (t * 320, 34 + sin(10 * t - 1.6) * 3, 1.1 + level * gain)
  }
}

/// The two beads meet exactly at the first point of the brush. The neck is a pair of
/// curves in the line between their centres, so this needs no blur or offscreen surface.
struct InkFusion: Shape {
  static let join = 0.30
  var time: Double
  let origin: UnitPoint

  var animatableData: Double {
    get { time }
    set { time = newValue }
  }

  func path(in rect: CGRect) -> Path {
    guard time > 0, time < 0.49 else { return Path() }
    let width = min(rect.width, rect.height)
    let t = min(1, time / Self.join)
    let travel = 0.43 * width * (1 - t * t * (3 - 2 * t))
    // Keep the drop touching the lower tip until the sweep covers that part of the stroke.
    let growth = min(1, time / 0.07, (0.49 - time) / 0.10)
    let large = width * (0.068 + 0.018 * t) * growth
    let small = width * 0.054 * growth
    var ink = Path()
    ink.addEllipse(in: CGRect(x: -large, y: -large, width: 2 * large, height: 2 * large))
    if travel > large - small {
      ink.addEllipse(in: CGRect(x: travel - small, y: -small, width: 2 * small, height: 2 * small))
      let neck = min(1, max(0, 2 - travel / (large + small)))
      if neck > 0 {
        let a = large * neck, b = small * neck
        let span = travel * 0.46
        ink.move(to: CGPoint(x: 0, y: -a))
        ink.addCurve(to: CGPoint(x: travel, y: -b), control1: CGPoint(x: span, y: -a * neck),
                     control2: CGPoint(x: travel - span, y: -b * neck))
        ink.addLine(to: CGPoint(x: travel, y: b))
        ink.addCurve(to: CGPoint(x: 0, y: a), control1: CGPoint(x: travel - span, y: b * neck),
                     control2: CGPoint(x: span, y: a * neck))
        ink.closeSubpath()
      }
    }
    let point = CGPoint(x: rect.minX + origin.x * rect.width, y: rect.minY + origin.y * rect.height)
    let transform = CGAffineTransform(translationX: point.x + travel * 0.08, y: point.y - travel * 0.62)
    return ink.applying(transform.rotated(by: -0.24 + 0.48 * t))
  }
}

/// A stationary background for the first decision. Don't display projects,
/// activity or capture status before the user starts recording or restores.
struct WelcomeSurface: View {
  @Environment(\.accessibilityDifferentiateWithoutColor) private var differentiate
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    Canvas { context, size in
      guard !differentiate, contrast == .standard else { return }
      let scale = min(size.width / 1340, size.height / 600)
      context.translateBy(x: 0, y: size.height / 2 - 320 * scale)
      context.scaleBy(x: size.width / 1340, y: scale)
      let light = GraphicsContext.Shading.linearGradient(
        Gradient(stops: [
          .init(color: Color(red: 1, green: 0.58, blue: 0.16).opacity(0.18), location: 0),
          .init(color: Color(red: 1, green: 0.37, blue: 0.15).opacity(0.75), location: 0.14),
          .init(color: Color(red: 0.95, green: 0.18, blue: 0.08).opacity(0.16), location: 0.41),
          .init(color: Color(red: 1, green: 0.17, blue: 0).opacity(0.13), location: 0.6),
          .init(color: Color(red: 1, green: 0.33, blue: 0.11).opacity(0.79), location: 0.85),
          .init(color: Color(red: 1, green: 0.51, blue: 0.21).opacity(0.31), location: 1),
        ]), startPoint: .zero, endPoint: CGPoint(x: 1340, y: 0))
      for index in 0...38 {
        let t = CGFloat(index) / 38
        var line = Path()
        line.move(to: CGPoint(x: 0, y: 290 - 56 * t))
        line.addCurve(to: CGPoint(x: 302, y: 282 + 42 * t), control1: CGPoint(x: 112, y: 460 - 320 * t),
                      control2: CGPoint(x: 178, y: 394 - 56 * t))
        line.addCurve(to: CGPoint(x: 964, y: 316 + 24 * t), control1: CGPoint(x: 566, y: 104 + 211 * t),
                      control2: CGPoint(x: 743, y: 504 - 111 * t))
        line.addCurve(to: CGPoint(x: 1340, y: 342 + 148 * t), control1: CGPoint(x: 1120, y: 178 + 128 * t),
                      control2: CGPoint(x: 1204, y: 261 + 306 * t))
        context.stroke(line, with: light, lineWidth: 0.96)
      }
    }
    .background(Palette.paper)
    .accessibilityHidden(true)
    .allowsHitTesting(false)
  }
}
