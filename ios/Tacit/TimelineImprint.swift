import SwiftUI

/// Only draw activity that can be placed on the clock. The time between two lines is unknown.
enum TimelineActivity {
  static func intervals(on date: Date, talks: [Conversation], segments: [ComputerSegment],
                        calendar: Calendar = .current) -> [DateInterval] {
    guard let day = calendar.dateInterval(of: .day, for: date) else { return [] }
    var ranges: [DateInterval] = []
    func add(_ start: Date, _ end: Date) {
      let from = max(day.start, start), to = min(day.end, end)
      if from < to { ranges.append(DateInterval(start: from, end: to)) }
    }
    for talk in talks {
      for line in talk.transcript { add(line.start, line.end) }
    }
    for segment in segments {
      guard let seconds = segment.activeSeconds, seconds > 0 else { continue }
      if let spans = segment.activeIntervals {
        for span in spans {
          if let from = span.start?.date, let to = span.end?.date { add(from, to) }
        }
      } else if let to = segment.tEnd?.date, abs(to.timeIntervalSince(segment.tStart.date) - seconds) < 0.001 {
        // Legacy reads can have a total with no positions. Only a full span is unambiguous.
        add(segment.tStart.date, to)
      }
    }
    ranges.sort { $0.start < $1.start }
    var result: [DateInterval] = []
    for range in ranges {
      // Two adjacent sample boundaries can differ by a Date rounding error.
      if let last = result.last, range.start.timeIntervalSince(last.end) < 0.000001 {
        result[result.count - 1] = DateInterval(start: last.start, end: max(last.end, range.end))
      } else {
        result.append(range)
      }
    }
    return result
  }

  /// Keep even the shortest mark inside its interval. Adjacent intervals may be less than a point apart.
  static func cuts(width: CGFloat) -> (count: Int, pitch: CGFloat, thickness: CGFloat) {
    let count = max(1, Int((width / 3).rounded()))
    let pitch = width / CGFloat(count)
    return (count, pitch, min(1.5, pitch))
  }
}

struct TimelineImprint: View {
  let date: Date
  let talks: [Conversation]
  var segments: [ComputerSegment] = []

  var body: some View {
    let ranges = TimelineActivity.intervals(on: date, talks: talks, segments: segments)
    if let start = ranges.first?.start, let end = ranges.last?.end {
      VStack(spacing: 4) {
        Canvas { context, size in
          let scale = size.width / end.timeIntervalSince(start)
          let middle = size.height * 0.62
          var rule = Path()
          rule.move(to: CGPoint(x: 0, y: middle))
          rule.addLine(to: CGPoint(x: size.width, y: middle))
          context.stroke(rule, with: .color(Paper.muted.opacity(0.23)), lineWidth: 0.5)
          var wash = Path(), ink = Path()
          for range in ranges {
            let left = range.start.timeIntervalSince(start) * scale
            let (count, pitch, thickness) = TimelineActivity.cuts(width: range.duration * scale)
            for index in 0..<count {
              let x = left + (CGFloat(index) + 0.5) * pitch
              let edge = min(1, CGFloat(min(index + 1, count - index)) / 4)
              let ridge = 0.64 + 0.18 * sin(x * 0.075) + 0.11 * sin(x * 0.24) + 0.07 * cos(x * 0.83)
              let top = middle * (0.36 + edge * (ridge - 0.16) * 0.76)
              let bottom = (size.height - middle) * (0.25 + edge * (0.37 + 0.13 * sin(x * 0.16)))
              let core = top * (0.7 + 0.18 * sin(x * 0.46))
              let origin = x - thickness / 2
              wash.addRect(CGRect(x: origin, y: middle - top, width: thickness, height: top + bottom))
              ink.addRect(CGRect(x: origin, y: middle - core, width: thickness, height: core + bottom * 0.44))
            }
          }
          context.fill(wash, with: .color(Paper.accent.opacity(0.32)))
          context.fill(ink, with: .color(Paper.accent))
        }.frame(height: 32)
        HStack {
          SwiftUI.Text(start.clock)
          Spacer()
          if end.clock != start.clock { SwiftUI.Text(end.clock) }
        }.font(.caption.monospacedDigit()).foregroundStyle(Paper.muted)
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(words("有记录的时段", "Recorded intervals"))
      .accessibilityValue(words("\(start.clock) 到 \(end.clock) 之间共 \(ranges.count) 段",
                                "\(ranges.count) intervals between \(start.clock) and \(end.clock)"))
    }
  }
}

struct TimelineByline<Source: View>: View {
  let start: Date
  let end: Date?
  var draft: Bool? = nil
  var showsDate = false
  @ViewBuilder var source: () -> Source

  // The undated rows belong to a single day. Dated search and detail metadata stay compact.
  private var startFont: Font { (showsDate ? Font.footnote : .body.bold()).monospacedDigit() }
  private var endFont: Font { (showsDate ? Font.footnote : .subheadline.weight(.medium)).monospacedDigit() }

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) {
        if showsDate { SwiftUI.Text(start.calendarLabel).fixedSize() }
        time.fixedSize()
        Spacer(minLength: 0)
        source().fixedSize()
      }
      VStack(alignment: .leading, spacing: 4) {
        if showsDate { SwiftUI.Text(start.calendarLabel) }
        ViewThatFits(in: .horizontal) {
          time.fixedSize()
          VStack(alignment: .leading, spacing: 4) {
            startTime
            if let stop {
              SwiftUI.Text(words("至 \(stop)", "to \(stop)")).font(endFont)
            }
          }
        }
        source()
      }
    }
    .font(.footnote).foregroundStyle(Paper.muted)
  }

  private var stop: String? {
    guard let end, end > start, end.clock != start.clock else { return nil }
    return end.clock
  }

  private var startTime: some View {
    HStack(spacing: 6) {
      if let draft {
        Image(systemName: draft ? "circle" : "circle.fill").font(.system(size: 7)).foregroundStyle(Paper.accent)
          .accessibilityLabel(draft ? words("草稿", "Draft") : words("已整理", "Organized"))
      }
      SwiftUI.Text(start.clock).font(startFont).foregroundStyle(Paper.ink)
    }
  }

  private var time: some View {
    HStack(alignment: .firstTextBaseline, spacing: showsDate ? 6 : 3) {
      startTime
      if let stop {
        SwiftUI.Text("–").font(endFont).accessibilityHidden(true)
        SwiftUI.Text(stop).font(endFont)
      }
    }
  }
}
