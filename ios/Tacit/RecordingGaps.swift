import SwiftUI

extension CaptureGap {
  // Keep the half-open interval: resuming exactly at midnight leaves the new
  // day intact. A gap which is still open also belongs to the current day.
  func covers(_ day: Date, now: Date, calendar: Calendar = .current) -> Bool {
    guard let range = calendar.dateInterval(of: .day, for: day), start < range.end else { return false }
    return end.map { $0 > range.start } ?? (now >= range.start)
  }

  func lastDay(now: Date, calendar: Calendar = .current) -> Date {
    let last = max(start, end ?? now)
    let day = calendar.startOfDay(for: last)
    guard end != nil, day == last, start < last else { return day }
    return calendar.date(byAdding: .day, value: -1, to: day) ?? day
  }

  var displayTime: String {
    let spansDays = start.day != (end ?? Date()).day
    func clock(_ time: Date) -> String {
      time.sentenceClock(includingDate: spansDays)
    }
    guard let end else { return words("从 \(clock(start)) 起", "Since \(clock(start))") }
    return end.timeIntervalSince(start) < 1 ? clock(start) : clock(start) + " – " + clock(end)
  }

  var explanation: String {
    guard let end else { return words("未录音", "No audio recorded") }
    let seconds = end.timeIntervalSince(start)
    let duration = seconds < 1 ? words("不到 1 秒", "less than 1 sec") :
      Duration.seconds(seconds.rounded()).formatted(.units(allowed: [.hours, .minutes, .seconds],
                                                           width: .abbreviated, maximumUnitCount: 2))
    switch reason {
    case .watch: return words("手表录音中断 \(duration)", "Watch recording gap · \(duration)")
    case .handoff: return seconds < 1 ? words("接力间隔不到 1 秒", "Handoff gap under 1 sec") :
      words("接力间隔约 \(duration)", "Handoff gap of about \(duration)")
    case .interrupted: return words("有\(duration)未录音", "Recording gap lasted \(duration)")
    case .lost: return words("录音中断了 \(duration)", "Recording was interrupted for \(duration)")
    case .route: return words("切换设备时有\(duration)未录音", "Device change interrupted recording for \(duration)")
    case .silent: return words("有\(duration)没收到声音", "No input was received for \(duration)")
    case .storage: return words("有\(duration)录音未能保存", "Couldn’t save \(duration) of audio")
    }
  }
}

struct RecordingGaps: View {
  let gaps: [CaptureGap]
  @State private var expanded = false

  var body: some View {
    if gaps.count > 1 {
      DisclosureGroup(isExpanded: $expanded) {
        LazyVStack(alignment: .leading, spacing: 14) {
          ForEach(gaps.reversed()) { gap in interval(gap) }
        }.padding(.vertical, 8)
      } label: {
        Label(words("\(gaps.count) 处录音中断", "\(gaps.count) recording gaps"), systemImage: "clock.arrow.circlepath")
          .font(Paper.body).foregroundStyle(Paper.muted)
      }
      .disclosureGroupStyle(PaperDisclosureStyle(itemCount: gaps.count))
    } else if let gap = gaps.first {
      interval(gap)
    }
  }

  @ViewBuilder private func interval(_ gap: CaptureGap) -> some View {
    if gap.reason == .watch || gap.reason == .handoff {
      let title = SwiftUI.Text(gap.explanation).fontWeight(.medium).foregroundStyle(Paper.text)
      let time = SwiftUI.Text(gap.displayTime).foregroundStyle(Paper.muted)
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: "waveform.slash").foregroundStyle(Paper.warning).accessibilityHidden(true)
        ViewThatFits(in: .horizontal) {
          HStack(alignment: .firstTextBaseline, spacing: 8) { title; time }.fixedSize()
          VStack(alignment: .leading, spacing: 3) { title; time }
        }
      }
      .font(.footnote.monospacedDigit())
      .accessibilityElement(children: .combine)
    } else {
      phoneInterval(gap)
    }
  }

  private func phoneInterval(_ gap: CaptureGap) -> some View {
    let expected = gap.reason == .interrupted || gap.reason == .route
    return Label {
      SwiftUI.Text(gap.displayTime + " · " + gap.explanation)
        .fixedSize(horizontal: false, vertical: true)
    } icon: {
      Image(systemName: expected ? (gap.end == nil ? "pause.circle" : "clock") : "exclamationmark.circle")
    }
    .font(.footnote.monospacedDigit())
    .foregroundStyle(expected ? Paper.muted : Paper.warning)
    .accessibilityElement(children: .combine)
  }
}
