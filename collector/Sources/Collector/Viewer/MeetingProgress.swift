import SwiftUI
import CollectorCore

/// Only the existence and timing of saved local speech are needed before a transcript arrives.
struct MeetingProgress: Identifiable, Equatable {
  enum Phase { case recording, pending, retry, failed }
  let id: String
  let start: Date
  let end: Date?
  let bundleID: String?
  let phase: Phase

  init?(_ meta: AudioMetadata) {
    switch meta.status {
    case .open: phase = .recording
    case .closed, .waiting_me: phase = .pending
    case .failed: phase = (meta.attempts ?? 0) >= 3 ? .failed : .retry
    case .done, .skipped: return nil
    }
    guard meta.removing_original_audio != true, !meta.segments.isEmpty,
          meta.hasMeetingContext, let date = AudioPolicy.date(meta.t_start) else { return nil }
    id = meta.id
    start = date
    end = meta.t_end.flatMap(AudioPolicy.date)
    // Older recordings may cover multiple apps. Avoid attributing them to just one.
    let apps = Set(meta.meeting_apps.filter { !$0.isEmpty })
    bundleID = apps.count == 1 ? apps.first : nil
  }

  func visible(on day: Date, now: Date, saved: Set<String>, calendar: Calendar = .current) -> Bool {
    guard !saved.contains(id), let interval = calendar.dateInterval(of: .day, for: day) else { return false }
    return start < interval.end && (end ?? now) >= interval.start
  }

  @MainActor var label: String {
    let name = AppIcons.name(bundleID) ?? L10n.text(zh: "会议", en: "Meeting")
    let status: String
    switch phase {
    case .recording: status = L10n.text(zh: "正在录音", en: "Recording")
    case .pending: status = L10n.text(zh: "已录音，等待转写完成", en: "Recorded, awaiting transcript")
    case .retry: status = L10n.text(zh: "转写失败，等待重试", en: "Transcription failed, retry pending")
    case .failed: status = L10n.text(zh: "转写失败", en: "Transcription failed")
    }
    return name + " · " + status
  }
}

struct MeetingProgressLines: View {
  @Environment(ViewerStore.self) private var store
  let reading: ReviewDayReading

  var body: some View {
    let now = Date()
    let meetings = store.displayedMeetings
    let saved = meetings.isEmpty ? Set<String>() : Set((reading.records.value ?? []).lazy
      .filter { $0.source == "mac.audio" }.compactMap(\.sourceRef))
    ForEach(meetings.filter { $0.visible(on: reading.day, now: now, saved: saved) }) { meeting in
      HStack(spacing: 8) {
        PhIcon("microphone", size: 14)
        Text(ViewerFormat.clock(meeting.start) + (meeting.end.map { "–" + ViewerFormat.clock($0) } ?? ""))
          .monospacedDigit()
        Text(meeting.label)
      }
      .foregroundStyle(Palette.muted)
    }
    // A worker can finish between two day reads. Re-read once when a pending
    // meeting leaves the local inventory, even if the user is viewing yesterday.
    .onChange(of: meetings) { before, after in
      if before.contains(where: { old in old.visible(on: reading.day, now: now, saved: saved) && !after.contains { $0.id == old.id } }) {
        reading.refresh += 1
      }
    }
  }
}
