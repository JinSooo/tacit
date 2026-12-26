import AudioStore
import Observation
import SwiftUI
import enum CollectorCore.AudioPolicy
import enum CollectorCore.AudioError
import enum CollectorCore.AudioStatus
import enum CollectorCore.L10n
import enum CollectorCore.ViewerFormat
import enum CollectorCore.AppLanguage
import struct CollectorCore.HubBinding

/// 这一天本机上没转写的录音（没认出你的声音，或转写重试用完）。
///
/// 系统自己消化：没认出声音是系统有意跳过，不在时间线上常驻一行催人处理，原声到保留期自动删除；
/// 想找回时从时间线“…”里打开列表。只有转写失败这种真出了问题的，才在时间线顶部提一行（2026-12-07，
/// 起因是用户一天有 98 场被跳过、1616 个片段，原来逐个片段铺成勾选框，打开就卡死，而且一直堆着）。
/// 列表要用的录音服务。应用里是 AudioCoordinator；界面演示时换成只读的版本。
protocol RecordingRecoveryService: AnyObject {
  func recoverableRecordings(from: Date, to: Date) async throws -> AudioCoordinator.RecoveryDay
  func playRecovery(_ request: RecordingRecoveryRequest, on route: HubBinding.Route) async throws -> Data
  func retryRecording(_ request: RecordingRecoveryRequest, on route: HubBinding.Route) async throws
}

extension AudioCoordinator: RecordingRecoveryService {}

extension ViewerStore {
  func canShowRecovery(on route: HubBinding.Route, device: String? = nil) -> Bool {
    if let device, !isOwnDevice(device) { return false }
    guard let backend = remoteBackend else { return route.remote == nil }
    return backend.context.binding.route == route && backend.context.binding.phase != .preparing
      && !backend.frozen && !backend.recovering && !backend.switchingBack
  }
}

/// Opening a reminder fixes the date and the identities, never the audio or permission to use it.
struct RecordingRecoveryTarget: Equatable {
  let day: Date
  let ids: Set<String>
  let deadline: Date

  var title: String {
    let date = Fmt.date(day), due = Fmt.dateTime(deadline)
    return L10n.count(ids.count,
                      one: "%@ recording from \(date) couldn’t be transcribed. Audio expires \(due).",
                      other: "%@ recordings from \(date) couldn’t be transcribed. Audio starts expiring \(due).",
                      zh: "\(date) 有 %@ 段录音没能转写，原声\(ids.count == 1 ? "将" : "最早")于 \(due) 到期")
  }
}

struct RecordingRecoverySelection: Identifiable {
  let id = UUID()
  let day: Date
  let route: HubBinding.Route
  let target: RecordingRecoveryTarget?
}

/// Local to this reading session. Don't persist recording identifiers or acknowledge a mere refresh.
struct ViewedFailures {
  private var today: Date?
  private var route: HubBinding.Route?
  private var ids = Set<String>()

  mutating func note(_ viewed: Set<String>, today: Date, route: HubBinding.Route) {
    if self.today != today || self.route != route { ids.removeAll() }
    self.today = today
    self.route = route
    ids.formUnion(viewed)
  }

  func seen(today: Date, route: HubBinding.Route) -> Set<String> {
    self.today == today && self.route == route ? ids : []
  }
}

@MainActor @Observable final class RecordingRecoveryDay {
  private(set) var found: AudioCoordinator.RecoveryDay? {
    didSet {
      let all = found?.recordings ?? []
      recordings = all.filter { $0.speechSeconds >= Self.minimumSpeech }
      briefCount = all.count - recordings.count
      expiring = (found?.expiring ?? []).filter { item in
        item.recording.reason == .failed && item.recording.speechSeconds >= Self.minimumSpeech
      }
    }
  }
  /// 读到过一次之后才知道有没有；读不到（录音正在处理）时沿用上一次的。
  private(set) var loaded = false

  /// 只有一两秒声音的（关门、咳嗽、一声“嗯”）不值得转写，不列出来，只在列表底下说一句有几段。
  static let minimumSpeech: TimeInterval = 3
  private(set) var recordings: [RecoverableRecording] = []
  private(set) var expiring: [ExpiringRecording] = []
  private(set) var briefCount = 0
  var failedCount: Int { recordings.filter { $0.reason == .failed }.count }
  @ObservationIgnored private var request = 0
  @ObservationIgnored private var applied = 0

  func expire(at now: Date) { expiring.removeAll { $0.deadline <= now } }

  func notice(today: Date, now: Date, viewed: ViewedFailures, meetings: [MeetingProgress],
              calendar: Calendar = .current) -> RecordingRecoveryTarget? {
    guard !expiring.isEmpty, let route = found?.route, route.remote == nil,
          calendar.isDate(now, inSameDayAs: today) else { return nil }
    var shown = viewed.seen(today: today, route: route)
    shown.formUnion(recordings.map(\.id))
    shown.formUnion(meetings.filter { $0.visible(on: today, now: now, saved: [], calendar: calendar) }.map(\.id))
    let due = expiring.filter { $0.deadline > now && !shown.contains($0.recording.id)
      && ($0.recording.startDate ?? .distantFuture) < today }
    guard let first = due.first, let start = first.recording.startDate else { return nil }
    let date = calendar.startOfDay(for: start)
    let ids = Set(due.compactMap { item in
      item.recording.startDate.map { calendar.isDate($0, inSameDayAs: date) } == true ? item.recording.id : nil
    })
    return .init(day: date, ids: ids, deadline: first.deadline)
  }

  func rows(for selection: RecordingRecoverySelection, now: Date = Date(), calendar: Calendar = .current) -> [RecoverableRecording] {
    guard selection.route == found?.route else { return [] }
    guard let target = selection.target else { return recordings }
    guard selection.route.remote == nil, calendar.isDate(now, inSameDayAs: selection.day) else { return [] }
    return expiring.compactMap { item in
      guard item.deadline > now, target.ids.contains(item.recording.id), let start = item.recording.startDate,
            calendar.isDate(start, inSameDayAs: target.day) else { return nil }
      return item.recording
    }
  }

  func reload(_ audio: any RecordingRecoveryService, day: Date) async {
    guard let interval = Calendar.current.dateInterval(of: .day, for: day) else { return }
    request += 1
    let mine = request
    do {
      let latest = try await audio.recoverableRecordings(from: interval.start, to: interval.end)
      guard !Task.isCancelled, mine > applied else { return }
      applied = mine
      if found?.route != latest.route || found?.recordings != latest.recordings || found?.expiring != latest.expiring {
        found = latest
      }
      loaded = true
    } catch AudioError.busy {
    } catch {
      guard !Task.isCancelled, mine > applied else { return }
      applied = mine
      found = nil
      loaded = true
    }
  }
}

extension RecoverableRecording {
  var startDate: Date? { AudioPolicy.date(start) }
  var endDate: Date? { AudioPolicy.date(end) }

  /// 片段都是检出人声的部分，合起来就是这场里有人说话的时长。
  /// 麦克风和会议声音常常同时在录，重叠的时间只算一次。
  var speechSeconds: TimeInterval {
    let spans = clips.compactMap { clip -> (start: Date, end: Date)? in
      guard let a = AudioPolicy.date(clip.segment.t_start), let b = AudioPolicy.date(clip.segment.t_end), b > a else { return nil }
      return (a, b)
    }
    .sorted { $0.start < $1.start }
    var total: TimeInterval = 0
    var open: (start: Date, end: Date)?
    for span in spans {
      if let current = open, span.start <= current.end {
        open = (current.start, max(current.end, span.end))
      } else {
        if let current = open { total += current.end.timeIntervalSince(current.start) }
        open = span
      }
    }
    if let current = open { total += current.end.timeIntervalSince(current.start) }
    return total
  }
}

/// 时间线顶部：只有转写失败时才出现，点开是同一个列表。
struct RecordingRecoveryNotice: View {
  let report: () -> IssueReportRequest
  let failed: Int
  var target: RecordingRecoveryTarget? = nil
  let open: () -> Void

  var body: some View {
    HStack(spacing: 12) {
      Button(action: open) {
        HStack(spacing: 8) {
          PhIcon("microphone", size: 14)
          Text(target?.title ?? L10n.count(failed, one: "%@ recording couldn’t be transcribed", other: "%@ recordings couldn’t be transcribed",
                          zh: "\(failed) 段录音没能转写"))
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .rollingNumber(failed)
          Spacer(minLength: 0)
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
      }
      .buttonStyle(.accentLink)
      IssueReportButton(request: report)
      Button(action: open) {
        DisclosureChevron(expanded: false, sideways: true)
          .padding(.vertical, 4)
      }
      .buttonStyle(.accentLink)
      .focusable(false)
      .accessibilityHidden(true)
    }
    .font(.system(size: TextSize.body))
  }
}

struct RecordingRecoverySheet: View {
  let audio: any RecordingRecoveryService
  let selection: RecordingRecoverySelection
  let state: RecordingRecoveryDay
  let changed: () -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(ViewerStore.self) private var store
  @State private var expanded: String?
  @State private var excluded: [String: Set<String>] = [:]
  @State private var confirmation: Confirmation?
  @State private var working: String?
  @State private var player = LocalAudioPlayback<String, RecoverableRecording.Clip>()
  @State private var feedback: String?
  @State private var transcribed: Set<String> = []

  private struct Confirmation: Identifiable {
    let recording: RecoverableRecording
    let request: RecordingRecoveryRequest
    var id: String { recording.id }
  }

  private var rows: [RecoverableRecording] {
    let visible = state.rows(for: selection).filter { !transcribed.contains($0.id) }
    return selection.target != nil ? visible : visible.sorted { ($0.startDate ?? .distantPast) > ($1.startDate ?? .distantPast) }
  }

  private var about: String {
    if selection.target != nil {
      return text("这些录音没能转写。原声只在这台 Mac 上，到期后会自动删除。",
                  "Transcription failed. The audio stays on this Mac and is deleted when it expires.")
    }
    return text("没认出你的声音，或转写没成功。原声只在这台 Mac 上，到保留期会自动删除。",
                "Your voice wasn’t recognized, or transcription didn’t succeed. The audio stays on this Mac and is deleted when its retention period ends.")
  }

  var body: some View {
    let visibleRows = rows
    VStack(alignment: .leading, spacing: 0) {
      VStack(alignment: .leading, spacing: 8) {
        Text(text("没转写的录音", "Recordings not transcribed") + (selection.target.map { " · " + Fmt.date($0.day) } ?? ""))
          .font(.system(size: TextSize.title, weight: .semibold))
        Text(about)
          .font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(.horizontal, 24).padding(.top, 24).padding(.bottom, 12)

      if visibleRows.isEmpty {
        Text(state.loaded ? text("这一天没有要处理的录音。", "Nothing left to transcribe for this day.") : L10n.loading)
          .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
          .frame(maxWidth: .infinity, minHeight: 160)
      } else {
        // 一天可能有上百场，用惰性列表；片段只在展开那一场时才列出来。
        List {
          ForEach(visibleRows) { recording in
            row(recording)
              .listRowSeparator(.hidden)
              .listRowInsets(EdgeInsets(top: 2, leading: 16, bottom: 2, trailing: 16))
            // 片段各占一行：一场可能有几百段，展开时也只画看得见的那些。
            if expanded == recording.id {
              ForEach(recording.clips) { clip in
                clipRow(clip, of: recording)
                  .listRowSeparator(.hidden)
                  .listRowInsets(EdgeInsets(top: 0, leading: 38, bottom: 0, trailing: 16))
              }
            }
          }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
      }

      HStack(spacing: 12) {
        if feedback == nil, selection.target == nil, state.briefCount > 0 {
          Text(L10n.count(state.briefCount, one: "%@ more with only a few seconds of sound isn’t listed.",
                          other: "%@ more with only a few seconds of sound aren’t listed.",
                          zh: "另有 \(state.briefCount) 段只有几秒的声音，没有列出。"))
            .font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
        }
        if let feedback {
          Text(feedback).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted).lineLimit(2)
            .transition(.notice)
        }
        Spacer()
        Button(text("完成", "Done")) { dismiss() }.keyboardShortcut(.defaultAction)
          .disabled(working != nil)
      }
      .padding(.horizontal, 24).padding(.vertical, 16)
      .animation(Motion.standard, value: feedback)
    }
    .frame(width: 560, height: 520)
    .background(Palette.paper)
    .interactiveDismissDisabled(working != nil)
    .onDisappear { player.stop() }
    // 正在放的那场转写好了、过期删了，或者换了一天，就停下，不让声音对不上列表。
    .onChange(of: visibleRows) { previous, current in
      if let playing = player.selection, let old = previous.first(where: { $0.id == playing }),
         !current.contains(old) { player.stop() }
      if let confirmation, !current.contains(confirmation.recording) { self.confirmation = nil }
    }
    .task(id: selection.id) {
      player.stop()
      expanded = nil
      excluded = [:]
      transcribed = []
      await state.reload(audio, day: selection.day)
    }
    .confirmationDialog(text("转写这段录音？", "Transcribe this recording?"), isPresented: Binding(
      get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
    ), titleVisibility: .visible, presenting: confirmation) { confirmed in
      Button(text("转写", "Transcribe")) {
        guard working == nil, !confirmed.request.clips.isEmpty,
              store.canShowRecovery(on: selection.route), rows.contains(confirmed.recording) else { return }
        store.noteDiagnosticButton(.retry)
        working = confirmed.recording.id
        Task { await retry(confirmed) }
      }
      Button(L10n.cancel, role: .cancel) {}
    } message: { _ in
      Text(text("一场录音只保存一次，选好的片段一起转写。第一次转写要下载约 574 MB 的模型。音频留在这台 Mac，文字存到当前后台。",
                "Each recording is saved once, with the clips you chose. The first time downloads a model of about 574 MB. Audio stays on this Mac; the text is saved to the current background service."))
    }
  }

  private func row(_ recording: RecoverableRecording) -> some View {
    let open = expanded == recording.id
    let chosen = recording.clips.filter { !excluded[recording.id, default: []].contains($0.id) }
    let playing = player.selection == recording.id
    return VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        Button {
          Motion.animate { expanded = open ? nil : recording.id }
        } label: {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            DisclosureChevron(expanded: open, sideways: true).frame(width: 12)
            Text(range(recording)).font(.system(size: TextSize.body, weight: .medium)).monospacedDigit()
              .foregroundStyle(Palette.ink)
              .frame(minWidth: 96, alignment: .leading)
            Text(detail(recording)).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted).lineLimit(1)
            Spacer(minLength: 8)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? L10n.expanded : L10n.collapsed)
        Button {
          if playing { player.stop() } else { play(recording.clips, of: recording) }
        } label: {
          PhIcon(playing ? "pause" : "play", fill: true, size: 12).frame(width: 24, height: 22).contentShape(Rectangle())
        }
        .buttonStyle(.plain).foregroundStyle(Palette.muted)
        .help(playing ? text("停止试听", "Stop") : text("试听", "Play"))
        .accessibilityLabel(playing ? text("停止试听", "Stop") : text("试听", "Play"))
        .disabled(working != nil)
        Button(working == recording.id ? text("正在转写…", "Transcribing…") : text("转写…", "Transcribe…")) {
          guard store.canShowRecovery(on: selection.route) else { return }
          confirmation = .init(recording: recording, request: recording.request(for: chosen))
        }
        .buttonStyle(.accentLink).font(.system(size: TextSize.body))
        .disabled(working != nil || chosen.isEmpty)
        .frame(width: Self.actionWidth, alignment: .trailing)
      }
    }
    .padding(.vertical, 8)
  }

  /// 片段行的试听按钮和整场的对齐：右边让出“转写…”那一列。
  private static let actionWidth: CGFloat = 76

  private func clipRow(_ clip: RecoverableRecording.Clip, of recording: RecoverableRecording) -> some View {
    let current = player.selection == recording.id && player.clip == clip.id
    return HStack(spacing: 12) {
      Toggle(isOn: include(clip, in: recording)) {
        Text(clipLabel(clip)).font(.system(size: TextSize.meta)).monospacedDigit()
      }
      .toggleStyle(.checkbox).disabled(working != nil)
      Spacer(minLength: 8)
      Button {
        if current { player.stop() } else { play([clip], of: recording) }
      } label: { PhIcon(current ? "pause" : "play", fill: true, size: 12).frame(width: 24, height: 18).contentShape(Rectangle()) }
        .buttonStyle(.plain).foregroundStyle(Palette.muted)
        .disabled(working != nil)
        .help(current ? text("停止试听", "Stop") : text("试听", "Play"))
        .accessibilityLabel(current ? text("停止试听", "Stop") : text("试听", "Play"))
      Color.clear.frame(width: Self.actionWidth, height: 1)
    }
  }

  private func include(_ clip: RecoverableRecording.Clip, in recording: RecoverableRecording) -> Binding<Bool> {
    Binding(get: { !excluded[recording.id, default: []].contains(clip.id) }, set: { on in
      if on { excluded[recording.id, default: []].remove(clip.id) } else { excluded[recording.id, default: []].insert(clip.id) }
    })
  }

  private func play(_ clips: [RecoverableRecording.Clip], of recording: RecoverableRecording) {
    feedback = nil
    player.play(clips, selection: recording.id) { clip in
      try await fetch(clip, of: recording)
    } skipped: { skipped, total, error in
      // 一段都放不了时说原因；放了一部分时说跳过了几段，免得以为整场就这么短。
      feedback = skipped == total ? message(error ?? RecordingRecoveryError.unavailable)
        : L10n.count(skipped, one: "%@ clip couldn’t be played and was skipped.", other: "%@ clips couldn’t be played and were skipped.",
                     zh: "有 \(skipped) 段放不了，跳过了。")
    }
  }

  private func fetch(_ clip: RecoverableRecording.Clip, of recording: RecoverableRecording) async throws -> Data {
    guard store.canShowRecovery(on: selection.route), selection.route == state.found?.route else {
      throw RecordingRecoveryError.expired
    }
    return try await audio.playRecovery(recording.request(for: [clip]), on: selection.route)
  }

  private func retry(_ confirmed: Confirmation) async {
    feedback = nil
    player.stop()
    defer { working = nil }
    do {
      try await audio.retryRecording(confirmed.request, on: selection.route)
      Motion.animate { _ = transcribed.insert(confirmed.recording.id) }
      feedback = text("转写好了，已加进这一天的记录。", "Transcribed and added to this day.")
      changed()
    } catch {
      feedback = message(error)
    }
    await state.reload(audio, day: selection.day)
  }

  private func text(_ zh: String, _ en: String) -> String { L10n.text(zh: zh, en: en) }

  private func range(_ recording: RecoverableRecording) -> String {
    guard let start = recording.startDate else { return recording.start }
    let a = ViewerFormat.clock(start)
    guard let end = recording.endDate, ViewerFormat.clock(end) != a else { return a }
    return a + "–" + ViewerFormat.clock(end)
  }

  private func detail(_ recording: RecoverableRecording) -> String {
    let speech = text("说话 ", "Speech ") + Fmt.speech(recording.speechSeconds)
    let reason = recording.reason == .failed ? text("转写没成功", "Transcription failed") : text("没认出你的声音", "Voice not recognized")
    return [speech, reason].joined(separator: L10n.comma)
  }

  private func clipLabel(_ clip: RecoverableRecording.Clip) -> String {
    let start = AudioPolicy.date(clip.segment.t_start).map { $0.formatted(Date.FormatStyle(date: .omitted, time: .standard, locale: AppLanguage.current.locale())) } ?? clip.segment.t_start
    let seconds = AudioPolicy.date(clip.segment.t_end).flatMap { end in AudioPolicy.date(clip.segment.t_start).map { end.timeIntervalSince($0) } } ?? 0
    let track = clip.segment.track == .mic ? text("麦克风", "Microphone") : text("会议声音", "Meeting audio")
    return "\(start) · \(Fmt.speech(seconds)) · \(track)"
  }

  private func message(_ error: Error) -> String {
    switch error {
    case let download as RecoveryModelDownloadError: return download.localizedDescription
    case RecordingRecoveryError.expired: return text("录音已过期或片段已变化。", "This recording expired or its clips changed.")
    case RecordingRecoveryError.noSpeech: return text("所选片段没有可保存的文字。", "No transcript could be saved from the selection.")
    case RecordingRecoveryError.pending: return text("文字已排队，后台尚未确认。", "The transcript is waiting for confirmation from the background service.")
    case RecordingRecoveryError.unconfirmedSelection: return text("后台已处理过这场录音。请到当天的原文里核对保存了哪些片段。", "The background service has already handled this recording. Check the original records for that day to see which clips were saved.")
    case AudioError.busy: return text("录音正在处理，请稍后再试。", "A recording is being processed. Try again shortly.")
    default: return text("暂时无法处理录音，请稍后再试。", "The recording couldn’t be processed. Try again shortly.")
    }
  }
}
