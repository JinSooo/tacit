import AppKit
import SwiftUI

enum InkMoments {
  static let briefFade = 0.15
  static let titleDelay = 0.12
  static let descriptionDelay = 0.19
  static let textInDuration = 0.48
  static let polishTextDuration = descriptionDelay + textInDuration
  static let polishDuration = 1.24
  static let overviewExitDuration = 0.12
  static let overviewFadeDuration = 0.26
  static let glyphDuration = 0.36
  static let glyphLineDelay = 0.17
  static let glyphSweep = 0.43
  static let settle = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.2, y: 0.7),
                                      endControlPoint: UnitPoint(x: 0.2, y: 1))

  static func shouldPolish(wasDraft: Bool, isDraft: Bool, sameDay: Bool, visible: Bool) -> Bool {
    wasDraft && !isDraft && sameDay && visible
  }

  static func progress(_ elapsed: Double, after delay: Double = 0, over duration: Double,
                       curve: UnitCurve) -> Double {
    curve.value(at: min(1, max(0, (elapsed - delay) / duration)))
  }

  static func glyphDelay(line: Int, left: CGFloat, lineLeft: CGFloat, lineWidth: CGFloat) -> Double {
    let fraction = lineWidth > 0 ? min(1, max(0, (left - lineLeft) / lineWidth)) : 0
    return Double(line) * glyphLineDelay + Double(fraction) * glyphSweep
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
  let accent: Color
  let moment: InkMoment?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  static let diameter: CGFloat = 7
  private static let solidDiameter: CGFloat = 5
  private static let fill = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.25, y: 0.7),
                                            endControlPoint: UnitPoint(x: 0.3, y: 1))
  private static let spread = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.15, y: 0.6),
                                              endControlPoint: UnitPoint(x: 0.3, y: 1))

  var body: some View {
    Color.clear.frame(width: Self.diameter, height: Self.diameter)
      .overlay {
        if let moment, !reduceMotion {
          TimelineView(.animation) { frame in
            let elapsed = moment.elapsed(at: frame.date)
            if moment.reduced {
              let progress = InkMoments.progress(elapsed, over: InkMoments.briefFade, curve: .easeOut)
              ring.opacity(1 - progress)
            } else {
              wetDot(elapsed)
            }
          }
        } else if moment == nil {
          ring
        }
      }
      .accessibilityHidden(true).allowsHitTesting(false)
  }

  private var ring: some View {
    Circle().strokeBorder(accent, lineWidth: 1.25)
      .frame(width: Self.diameter, height: Self.diameter)
  }

  private func wetDot(_ elapsed: Double) -> some View {
    let fill = InkMoments.progress(elapsed, over: 0.44, curve: Self.fill)
    let shrink = InkMoments.progress(elapsed, after: 0.44, over: 0.30, curve: Self.fill)
    let dryDelay = 0.75
    let dry = InkMoments.progress(elapsed, after: dryDelay, over: InkMoments.polishDuration - dryDelay, curve: Self.fill)
    let eraseRing = InkMoments.progress(elapsed, after: 0.26, over: 0.26, curve: InkMoments.settle)
    let ripple = InkMoments.progress(elapsed, after: 0.06, over: 0.9, curve: Self.spread)
    let disperse = InkMoments.progress(elapsed, after: 0.24, over: 0.76, curve: .linear)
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
        Circle().fill(accent).frame(width: Self.diameter, height: Self.diameter)
          .scaleEffect(scale).opacity(1 - dry)
      }
      .overlay {
        if disperse > 0 && disperse < 1 {
          InkSpecks(progress: disperse).fill(accent.opacity(0.8)).frame(width: 28, height: 28)
        }
      }
  }
}

/// Small enough to stay in the gutter. Stable paths keep redraws at the same
/// instant identical, including when the window is resized during a polish.
struct InkSpecks: Shape {
  var progress: Double

  var animatableData: Double {
    get { progress }
    set { progress = newValue }
  }

  func path(in rect: CGRect) -> Path {
    var ink = Path()
    guard progress > 0, progress < 1 else { return ink }
    let scale = min(rect.width, rect.height) / 28
    for i in 0..<8 {
      let delay = Double(i % 3) * 0.07
      let p = (progress - delay) / (1 - delay)
      guard p > 0 else { continue }
      let radius = (i.isMultiple(of: 3) ? 1.28 : 0.87) * scale * min(1, p * 7) * (1 - p * p)
      let angle = Double(i) * 2.4 + 0.3
      let distance = (3.4 + (6 + Double(i % 4)) * (1 - pow(1 - p, 3))) * scale
      let x = rect.midX + cos(angle) * distance
      let y = rect.midY + sin(angle) * distance - scale * p
      ink.addEllipse(in: CGRect(x: x - radius, y: y - radius, width: 2 * radius, height: 2 * radius))
    }
    return ink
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

struct InkOverviewSnapshot: Equatable {
  let day: Date
  let text: String?
  let unfiltered: Bool
  let loaded: Bool

  func shouldWrite(after previous: Self, visible: Bool) -> Bool {
    visible && day == previous.day && loaded && previous.loaded && unfiltered && previous.unfiltered
      && text != nil && text != previous.text
  }
}

struct InkOverview<Placeholder: View>: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let snapshot: InkOverviewSnapshot
  /// 概述和写入动效保持相同的折行宽度。
  var maxWidth: CGFloat = TimelineReadingLayout.headlineWidth
  @ViewBuilder let placeholder: () -> Placeholder
  @State private var onScreen = false
  @State private var writing: Writing?
  @State private var lineCount: Int?

  private struct Writing {
    let previous: String?
    let text: String
    let moment: InkMoment

    var leadIn: Double { previous != nil && !moment.reduced ? InkMoments.overviewExitDuration : 0 }

    func end(visibleLines: Int?) -> Date {
      let duration: Double
      if moment.reduced {
        duration = InkMoments.briefFade
      } else if #available(macOS 15, *) {
        // The layout preference normally supplies the line count. A line per character is an upper bound until then.
        let lastLine = max(0, (visibleLines ?? text.count) - 1)
        duration = Double(lastLine) * InkMoments.glyphLineDelay + InkMoments.glyphSweep + InkMoments.glyphDuration
      } else {
        duration = InkMoments.overviewFadeDuration
      }
      return moment.start.addingTimeInterval(leadIn + duration)
    }
  }

  var body: some View {
    let end = writing?.end(visibleLines: lineCount)
    Group {
      if snapshot.unfiltered, let text = snapshot.text {
        let active = writing.flatMap { $0.text == text ? $0 : nil }
        label(text)
          .textSelection(.enabled).accessibilityAddTraits(.isHeader)
          // Both layers wrap at the reading column's edge, even when the newer line is shorter.
          .frame(maxWidth: maxWidth, alignment: .leading)
          .opacity(active == nil ? 1 : 0)
          .onPreferenceChange(Text.LayoutKey.self) { lineCount = $0.first?.layout.count }
          .overlay(alignment: .topLeading) {
            if let active {
              TimelineView(.animation) { frame in
                layers(active, elapsed: active.moment.elapsed(at: frame.date))
              }
              .allowsHitTesting(false).accessibilityHidden(true)
              .onInkWindowHide { writing = nil }
            }
          }
      } else {
        placeholder()
      }
    }
    .onChange(of: reduceMotion) { if reduceMotion { writing = nil } }
    .onInkVisibilityChange { visible in
      onScreen = visible
      if !visible { writing = nil }
    }
    .onChange(of: snapshot) { old, new in
      if let text = new.text, new.shouldWrite(after: old, visible: onScreen && WindowVisibility.visible) {
        writing = Writing(previous: old.text, text: text, moment: InkMoment(reduced: reduceMotion || Motion.reduced))
      } else {
        writing = nil
      }
    }
    .onDisappear { writing = nil }
    .task(id: end) {
      guard let end else { return }
      do { try await Task.sleep(for: .seconds(max(0, end.timeIntervalSinceNow))) } catch { return }
      if writing?.end(visibleLines: lineCount) == end { writing = nil }
    }
  }

  private func label(_ text: String) -> some View {
    ReviewHeadline(text: text, size: TextSize.overview)
      .foregroundStyle(Palette.ink)
      .fixedSize(horizontal: false, vertical: true)
  }

  private func layers(_ writing: Writing, elapsed: Double) -> some View {
    let reduced = writing.moment.reduced
    let outgoing = reduced ? InkMoments.briefFade : InkMoments.overviewExitDuration
    let incomingTime = elapsed - writing.leadIn
    return ZStack(alignment: .topLeading) {
      if let old = writing.previous, elapsed < outgoing {
        label(old).opacity(1 - InkMoments.progress(elapsed, over: outgoing, curve: .easeOut))
      }
      if incomingTime >= 0 {
        if #available(macOS 15, *), !reduced {
          label(writing.text).textRenderer(InkOverviewRenderer(elapsed: incomingTime))
        } else {
          let duration = reduced ? InkMoments.briefFade : InkMoments.overviewFadeDuration
          label(writing.text).opacity(InkMoments.progress(incomingTime, over: duration, curve: .easeOut))
        }
      }
    }
  }
}

@available(macOS 15, *)
struct InkOverviewRenderer: TextRenderer {
  let elapsed: Double
  var displayPadding: EdgeInsets { EdgeInsets(top: 3, leading: 3, bottom: 3, trailing: 3) }

  func draw(layout: Text.Layout, in context: inout GraphicsContext) {
    for (index, line) in layout.enumerated() {
      let time = elapsed - Double(index) * InkMoments.glyphLineDelay
      guard time > 0 else { break }
      if time >= InkMoments.glyphSweep + InkMoments.glyphDuration {
        context.draw(line)
        continue
      }

      let lineBounds = line.typographicBounds.rect
      for run in line {
        for glyph in run {
          let delay = InkMoments.glyphDelay(line: index, left: glyph.typographicBounds.rect.minX,
                                           lineLeft: lineBounds.minX, lineWidth: lineBounds.width)
          let time = elapsed - delay
          guard time > 0 else { continue }
          if time >= InkMoments.glyphDuration {
            context.draw(glyph)
          } else {
            let progress = InkMoments.progress(time, over: InkMoments.glyphDuration, curve: .easeOut)
            var ink = context
            ink.opacity *= progress
            ink.addFilter(.blur(radius: 2.5 * (1 - progress)))
            ink.draw(glyph)
          }
        }
      }
    }
  }
}
