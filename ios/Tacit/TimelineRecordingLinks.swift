import SwiftUI

extension ComputerDaySection {
  /// Only the mixed day list receives a timeline recording. Search hits
  /// and the untranscribed section always use the single original link.
  struct TalkLink: View {
    let talk: TimelineEntry.Recording
    var repeatedExcerpt = false
    @State private var expanded = false

    var body: some View {
      switch talk {
      case .original(let original): Tacit.TalkLink(talk: original, repeatedExcerpt: repeatedExcerpt)
      case .pair(let pair): TimelineRecordingDisclosure(pair: pair, expanded: $expanded)
      }
    }
  }
}

struct TimelineRecordingDisclosure: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let pair: TimelineRecordingPair
  @Binding var expanded: Bool

  var body: some View {
    let title = pair.sharedTitle
    let headline = title ?? pair.excerpt
    let originals = pair.originals
    DisclosureGroup(isExpanded: $expanded) {
      ForEach(Array(originals.enumerated()), id: \.element.id) { index, talk in
        let count = pair.parts.count
        let part = index > 0 && count > 1
          ? words("第 \(index) 段，共 \(count) 段", "part \(index) of \(count)") : nil
        TimelineRecordingOriginal(talk: talk, pair: pair, headline: headline, part: part)
      }
    } label: {
      TimelineReadingRow(start: pair.start, end: pair.end) {
        HStack(spacing: 4) {
          if originals.contains(where: { $0.pinned == true }) {
            RecordingHighlight().opacity(expanded ? 0 : 1).accessibilityHidden(expanded)
          }
          Label("iPhone", systemImage: "iphone")
          Label("Apple Watch", systemImage: "applewatch")
          RecordingChevron(expanded: expanded).frame(width: 28, height: 20).padding(.leading, 4)
        }.imageScale(.small)
      } headline: {
        SwiftUI.Text(headline)
          .font(title == nil ? .body : .headline)
          .lineSpacing(4).foregroundStyle(Paper.ink)
          .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
      } detail: {
        EmptyView()
      }
      .multilineTextAlignment(.leading)
      .accessibilityElement(children: .combine)
      .accessibilityHint(expanded ? words("收起原录音", "Hide original recordings") :
        words("展开查看 \(originals.count) 段原录音", "Show \(originals.count) original recordings"))
    }
    .disclosureGroupStyle(TimelineRecordingFold(inline: true))
  }
}

private struct RecordingChevron: View {
  let expanded: Bool

  var body: some View {
    Image(systemName: "chevron.down").font(.footnote.weight(.semibold))
      .dynamicTypeSize(...DynamicTypeSize.accessibility1)
      .foregroundStyle(Paper.accent).rotationEffect(.degrees(expanded ? 180 : 0)).accessibilityHidden(true)
  }
}

/// Keep the day row and its neighbours on the ordinary disclosure curve.
/// Fade only the moving lower edge, so a glyph can't be bisected by the
/// incoming row. The fully opened mask is opaque, even at large type.
struct TimelineRecordingFold: DisclosureGroupStyle {
  var inline = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        withAnimation(reduceMotion ? nil : PaperMotion.unfold) { configuration.isExpanded.toggle() }
      } label: {
        HStack(spacing: 12) {
          configuration.label.frame(maxWidth: .infinity, alignment: .leading)
          if !inline { RecordingChevron(expanded: configuration.isExpanded).frame(width: 36, height: 32) }
        }
        .frame(minHeight: 48).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityValue(configuration.isExpanded ? words("已展开", "Expanded") : words("已收起", "Collapsed"))
      VStack(spacing: 0) {
        if configuration.isExpanded {
          configuration.content.transition(reduceMotion ? .identity : .opacity)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .mask(alignment: .bottom) {
        Edge(progress: reduceMotion || configuration.isExpanded ? 1 : 0)
      }
      .clipped()
    }
  }

  private struct Edge: View, Animatable {
    @ScaledMetric(relativeTo: .subheadline) private var length: CGFloat = 28
    var progress: CGFloat
    var animatableData: CGFloat {
      get { progress }
      set { progress = newValue }
    }

    var body: some View {
      VStack(spacing: 0) {
        Color.white
        LinearGradient(stops: [.init(color: .white, location: 0), .init(color: .clear, location: 0.8),
                               .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom)
          .frame(height: length * min(1, max(0, (1 - progress) * 10)))
      }
    }
  }
}

/// Only a single source owns this link, its menu and its playback.
private struct TimelineRecordingOriginal: View {
  @Environment(Phone.self) private var phone
  @Environment(\.displayScale) private var scale
  @Environment(\.dynamicTypeSize) private var typeSize
  var spine = TimelineSpine()
  let talk: Conversation
  let pair: TimelineRecordingPair
  let headline: String
  let part: String?

  var body: some View {
    let watch = talk.watchRecording != nil
    let name = watch ? "Apple Watch" : "iPhone"
    let source = part.map { "\(name), \($0)" } ?? name
    let summary = talk.activityDescription == nil ? phone.intelligenceSummary(talk) : nil
    let description = (talk.activityDescription ?? summary?.title).flatMap { $0 == headline || $0.isEmpty ? nil : $0 }
    let title = description ?? pair.additionalExcerpt(for: talk)
    let label = title ?? (pair.repeatsPlayableLine(talk, days: phone.book.days, now: Date())
      ? words("同一句 · 可回听", "Same line with audio") : words("查看原文", "View transcript"))
    let start = talk.start.clock, stop = talk.end.clock
    let sameDay = Calendar.current.isDate(talk.start, inSameDayAs: talk.end)
    let end = sameDay ? stop : talk.end.calendarLabel(month: .abbreviated) + " " + stop
    let length = start == end ? start : words("\(start) 到 \(end)", "\(start) to \(end)")
    let device = Image(systemName: watch ? "applewatch" : "iphone")
      .font(.footnote).foregroundStyle(Paper.muted).imageScale(.small)
      .dynamicTypeSize(...DynamicTypeSize.xxxLarge).accessibilityHidden(true)
    let text = VStack(alignment: .leading, spacing: 4) {
      SwiftUI.Text(label)
        .font(title == nil ? .footnote : .subheadline)
        .fontWeight(description == nil ? .regular : .medium)
        .foregroundStyle(title == nil ? Paper.muted : description == nil ? Paper.text : Paper.ink)
        .accessibilityLabel("\(source), \(length), \(label)")
      if let detail = summary?.summary, !detail.isEmpty, detail != label, detail != headline {
        SwiftUI.Text(detail).font(.subheadline).foregroundStyle(Paper.text)
          .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
      }
    }
    .lineSpacing(4).fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, alignment: .leading)
    return NavigationLink {
      ConversationPage(id: talk.id, target: nil, query: "")
    } label: {
      Group {
        if spine.visible(start: talk.start, end: talk.end) {
          let width = spine.width(start)
          HStack(alignment: .firstTextBaseline, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
              SwiftUI.Text(start)
              if start != end { SwiftUI.Text(end) }
            }
            .font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
            .lineLimit(1).frame(width: width, alignment: .leading).accessibilityHidden(true)
            device.frame(width: 24).padding(.vertical, 3)
              .background { Paper.canvas.frame(width: 2) }
            text
            marks.padding(.leading, 8)
          }
          .padding(.vertical, 8).frame(minHeight: 48)
          .background(alignment: .leading) { spine.rule(width: width) }
        } else {
          // When the parent's clock already names the whole range, don't
          // repeat it as a second large heading. VoiceOver still gets it.
          let sameRange = start == pair.start.clock && end == pair.end.clock && sameDay &&
            Calendar.current.isDate(pair.start, inSameDayAs: pair.end)
          VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              device
              SwiftUI.Text(sameRange ? name : compactTime(start: start, end: end, sameDay: sameDay))
                .font(.caption.monospacedDigit()).foregroundStyle(Paper.muted)
                .fixedSize(horizontal: false, vertical: true).accessibilityHidden(true)
              Spacer(minLength: 0)
              marks
            }
            text
          }
          .padding(.vertical, 10).padding(.leading, 14)
          .background(alignment: .leading) {
            Rectangle().fill(Paper.muted.opacity(0.32)).frame(width: 1 / scale)
          }
        }
      }
      .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
      .multilineTextAlignment(.leading)
      .contentShape(Rectangle())
      .accessibilityElement(children: .combine)
      .accessibilityHint(words("打开这段录音", "Open this recording"))
    }
    .buttonStyle(.plain)
    .modifier(ActivityControls(talk: talk))
  }

  private var marks: some View {
    HStack(spacing: 8) {
      if talk.pinned == true { RecordingHighlight().font(.footnote) }
      Image(systemName: "chevron.forward").font(.caption2.weight(.semibold))
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .foregroundStyle(Paper.muted).accessibilityHidden(true)
    }.fixedSize()
  }

  private func compactTime(start: String, end: String, sameDay: Bool) -> String {
    if start == end { return start }
    if sameDay, talk.start < talk.end, Bundle.main.preferredLocalizations.first?.hasPrefix("zh") != true {
      return (talk.start..<talk.end).formatted(.interval.hour().minute())
    }
    return "\(start) – \(end)"
  }
}

private struct RecordingHighlight: View {
  var body: some View {
    Image(systemName: "star.fill").foregroundStyle(Paper.accent)
      .dynamicTypeSize(...DynamicTypeSize.xxxLarge).accessibilityLabel(words("重点", "Highlight"))
  }
}
