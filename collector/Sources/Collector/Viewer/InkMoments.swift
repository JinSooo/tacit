import AppKit
import SwiftUI

enum InkMoments {
  static let briefFade = 0.15
  static let titleDelay = 0.12
  static let descriptionDelay = 0.19
  static let textInDuration = 0.48
  static let polishTextDuration = descriptionDelay + textInDuration
  static let polishDuration = 2.2
  static let settle = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.2, y: 0.7),
                                      endControlPoint: UnitPoint(x: 0.2, y: 1))

  static func shouldPolish(wasDraft: Bool, isDraft: Bool, sameDay: Bool, visible: Bool) -> Bool {
    wasDraft && !isDraft && sameDay && visible
  }

  static func progress(_ elapsed: Double, after delay: Double = 0, over duration: Double,
                       curve: UnitCurve) -> Double {
    curve.value(at: min(1, max(0, (elapsed - delay) / duration)))
  }
}

struct InkMoment: Equatable {
  let start = Date.now
  let reduced: Bool

  func elapsed(at date: Date) -> Double { max(0, date.timeIntervalSince(start)) }
}

extension View {
  /// Lazy stacks can have mounted rows just outside the viewport. Observe only crossings of its edge.
  func onInkVisibilityChange(_ action: @escaping (Bool) -> Void) -> some View {
    onGeometryChange(for: Bool.self) { proxy in
      guard let viewport = proxy.bounds(of: .scrollView) else { return true }
      let frame = proxy.frame(in: .scrollView)
      return frame.maxY > 0 && frame.minY < viewport.height
    } action: { visible in
      action(visible)
    }
  }

  /// Subscribe only while drawing a moment so reopening a window cannot resume it mid-animation.
  func onInkWindowHide(_ action: @escaping () -> Void) -> some View {
    let notifications = NotificationCenter.default
    return onReceive(notifications.publisher(for: NSWindow.willCloseNotification)) { event in
      guard (event.object as? NSWindow)?.delegate is ViewerWindow else { return }
      action()
    }
    .onReceive(notifications.publisher(for: NSWindow.didChangeOcclusionStateNotification)) { event in
      guard let window = event.object as? NSWindow, window.delegate is ViewerWindow,
            !window.occlusionState.contains(.visible) else { return }
      action()
    }
  }
}

struct InkDot: View {
  let isDraft: Bool
  let color: Color
  let accent: Color
  let moment: InkMoment?

  static let diameter: CGFloat = 7
  private static let solidDiameter: CGFloat = 5
  private static let fill = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.25, y: 0.7),
                                            endControlPoint: UnitPoint(x: 0.3, y: 1))
  private static let spread = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.15, y: 0.6),
                                              endControlPoint: UnitPoint(x: 0.3, y: 1))

  var body: some View {
    Color.clear.frame(width: Self.diameter, height: Self.diameter)
      .overlay {
        if let moment {
          TimelineView(.animation) { frame in
            let elapsed = moment.elapsed(at: frame.date)
            if moment.reduced {
              let progress = InkMoments.progress(elapsed, over: InkMoments.briefFade, curve: .easeOut)
              ring.opacity(1 - progress)
                .overlay { solid(color).opacity(progress) }
            } else {
              wetDot(elapsed)
            }
          }
        } else if isDraft {
          ring
        } else {
          solid(color)
        }
      }
      .accessibilityHidden(true).allowsHitTesting(false)
  }

  private var ring: some View {
    Circle().fill(Palette.paper)
      .overlay { Circle().strokeBorder(color, lineWidth: 1) }
      .frame(width: Self.diameter, height: Self.diameter)
  }

  private func solid(_ color: Color, diameter: CGFloat = Self.solidDiameter) -> some View {
    Circle().fill(color).frame(width: diameter, height: diameter)
  }

  private func wetDot(_ elapsed: Double) -> some View {
    let fill = InkMoments.progress(elapsed, over: 0.44, curve: Self.fill)
    let shrink = InkMoments.progress(elapsed, after: 0.44, over: 0.30, curve: Self.fill)
    let dryDelay = 0.75
    let dry = InkMoments.progress(elapsed, after: dryDelay, over: InkMoments.polishDuration - dryDelay, curve: Self.fill)
    let eraseRing = InkMoments.progress(elapsed, after: 0.26, over: 0.26, curve: InkMoments.settle)
    let ripple = InkMoments.progress(elapsed, after: 0.06, over: 0.9, curve: Self.spread)
    let scale = fill * (1 - shrink * (1 - Self.solidDiameter / Self.diameter))
    return ring.opacity(1 - eraseRing)
      .overlay {
        if elapsed >= 0.06 && ripple < 1 {
          Circle().strokeBorder(accent, lineWidth: 1)
            .frame(width: 7 + 18 * ripple, height: 7 + 18 * ripple)
            .opacity(0.55 * (1 - ripple))
        }
      }
      .overlay {
        solid(color, diameter: Self.diameter)
          .overlay { solid(accent, diameter: Self.diameter).opacity(1 - dry) }
          .scaleEffect(scale)
      }
  }
}

/// The new label reserves its final space. The old label is drawn over it without changing the row's layout.
struct InkCrossfadeText<Label: View>: View {
  let current: Label
  let previous: Label?
  let moment: InkMoment?
  let delay: Double

  var body: some View {
    current.opacity(moment == nil ? 1 : 0)
      .overlay(alignment: .topLeading) {
        if let moment {
          TimelineView(.animation) { frame in
            let elapsed = moment.elapsed(at: frame.date)
            let outgoing = InkMoments.progress(elapsed, over: moment.reduced ? InkMoments.briefFade : 0.14,
                                               curve: moment.reduced ? .easeOut : .easeIn)
            let incoming = InkMoments.progress(elapsed, after: moment.reduced ? 0 : delay,
                                               over: moment.reduced ? InkMoments.briefFade : InkMoments.textInDuration,
                                               curve: moment.reduced ? .easeOut : InkMoments.settle)
            ZStack(alignment: .topLeading) {
              if outgoing < 1 {
                previous?.opacity(1 - outgoing).blur(radius: moment.reduced ? 0 : 2 * outgoing)
              }
              current.opacity(incoming).blur(radius: moment.reduced ? 0 : 3 * (1 - incoming))
            }
          }
          .allowsHitTesting(false).accessibilityHidden(true)
        }
      }
  }
}
