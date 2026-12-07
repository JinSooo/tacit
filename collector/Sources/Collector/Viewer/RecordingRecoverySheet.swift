import AVFoundation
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

@MainActor @Observable final class RecordingRecoveryDay {
  private(set) var found: AudioCoordinator.RecoveryDay? {
    didSet {
      let all = found?.recordings ?? []
      recordings = all.filter { $0.speechSeconds >= Self.minimumSpeech }
      briefCount = all.count - recordings.count
    }
  }
  /// 读到过一次之后才知道有没有；读不到（录音正在处理）时沿用上一次的。
  private(set) var loaded = false

  /// 只有一两秒声音的（关门、咳嗽、一声“嗯”）不值得转写，不列出来，只在列表底下说一句有几段。
  static let minimumSpeech: TimeInterval = 3
  private(set) var recordings: [RecoverableRecording] = []
  private(set) var briefCount = 0
  var failedCount: Int { recordings.filter { $0.reason == .failed }.count }

  func reload(_ audio: any RecordingRecoveryService, day: Date) async {
    guard let interval = Calendar.current.dateInterval(of: .day, for: day) else { return }
    do {
      let latest = try await audio.recoverableRecordings(from: interval.start, to: interval.end)
      guard !Task.isCancelled else { return }
      if found?.route != latest.route || found?.recordings.map(\.version) != latest.recordings.map(\.version)
          || found?.recordings.map({ $0.clips.map(\.fingerprint) }) != latest.recordings.map({ $0.clips.map(\.fingerprint) }) {
        found = latest
      }
      loaded = true
    } catch AudioError.busy {
    } catch {
      guard !Task.isCancelled else { return }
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
  let failed: Int
  let open: () -> Void

  var body: some View {
    Button(action: open) {
      HStack(spacing: 8) {
        PhIcon("microphone", size: 14)
        Text(L10n.count(failed, one: "%@ recording couldn’t be transcribed", other: "%@ recordings couldn’t be transcribed",
                        zh: "\(failed) 段录音没能转写"))
          .rollingNumber(failed)
        Spacer()
        DisclosureChevron(expanded: false, sideways: true)
      }
      .padding(.vertical, 4)
      .contentShape(Rectangle())
    }
    .buttonStyle(.accentLink)
    .font(.system(size: TextSize.body))
  }
}

struct RecordingRecoverySheet: View {
  let audio: any RecordingRecoveryService
  let day: Date
  let state: RecordingRecoveryDay
  let changed: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var expanded: String?
  @State private var excluded: [String: Set<String>] = [:]
  @State private var confirmation: Confirmation?
  @State private var working: String?
  @State private var player = RecoveryPlayback()
  @State private var feedback: String?
  @State private var transcribed: Set<String> = []

  private struct Confirmation: Identifiable {
    let recording: RecoverableRecording
    let request: RecordingRecoveryRequest
    let route: HubBinding.Route
    var id: String { recording.id }
  }

  private var rows: [RecoverableRecording] {
    state.recordings.filter { !transcribed.contains($0.id) }.sorted { ($0.startDate ?? .distantPast) > ($1.startDate ?? .distantPast) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      VStack(alignment: .leading, spacing: 6) {
        Text(text("没转写的录音", "Recordings not transcribed")).font(.system(size: TextSize.title, weight: .semibold))
        Text(text("没认出你的声音，或转写没成功。原声只在这台 Mac 上，到保留期会自动删除。",
                  "Your voice wasn’t recognized, or transcription didn’t succeed. The audio stays on this Mac and is deleted when its retention period ends."))
          .font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(.horizontal, 24).padding(.top, 22).padding(.bottom, 12)

      if rows.isEmpty {
        Text(state.loaded ? text("这一天没有要处理的录音。", "Nothing left to transcribe for this day.") : L10n.loading)
          .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
          .frame(maxWidth: .infinity, minHeight: 160)
      } else {
        // 一天可能有上百场，用惰性列表；片段只在展开那一场时才列出来。
        List {
          ForEach(rows) { recording in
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
        if feedback == nil, state.briefCount > 0 {
          Text(L10n.count(state.briefCount, one: "%@ more with only a few seconds of sound isn’t listed.",
                          other: "%@ more with only a few seconds of sound aren’t listed.",
                          zh: "另有 \(state.briefCount) 段只有几秒的声音，没有列出。"))
            .font(.system(size: TextSize.meta)).foregroundStyle(Palette.faint)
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
    .onChange(of: rows.map(\.id)) { _, ids in
      if let playing = player.recording, !ids.contains(playing) { player.stop() }
    }
    .task(id: day) {
      player.stop()
      expanded = nil
      excluded = [:]
      transcribed = []
      await state.reload(audio, day: day)
    }
    .confirmationDialog(text("转写这段录音？", "Transcribe this recording?"), isPresented: Binding(
      get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
    ), titleVisibility: .visible, presenting: confirmation) { confirmed in
      Button(text("转写", "Transcribe")) {
        guard working == nil, !confirmed.request.clips.isEmpty else { return }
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
    let playing = player.recording == recording.id
    return VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        Button {
          Motion.animate { expanded = open ? nil : recording.id }
        } label: {
          HStack(alignment: .firstTextBaseline, spacing: 10) {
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
          guard let route = state.found?.route else { return }
          confirmation = .init(recording: recording, request: recording.request(for: chosen), route: route)
        }
        .buttonStyle(.accentLink).font(.system(size: TextSize.body))
        .disabled(working != nil || chosen.isEmpty)
        .frame(width: Self.actionWidth, alignment: .trailing)
      }
    }
    .padding(.vertical, 6)
  }

  /// 片段行的试听按钮和整场的对齐：右边让出“转写…”那一列。
  private static let actionWidth: CGFloat = 76

  private func clipRow(_ clip: RecoverableRecording.Clip, of recording: RecoverableRecording) -> some View {
    let current = player.recording == recording.id && player.clip == clip.id
    return HStack(spacing: 12) {
      Toggle(isOn: include(clip, in: recording)) {
        Text(clipLabel(clip)).font(.system(size: TextSize.meta)).monospacedDigit()
      }
      .toggleStyle(.checkbox).disabled(working != nil)
      Spacer(minLength: 8)
      Button {
        if current { player.stop() } else { play([clip], of: recording) }
      } label: { PhIcon(current ? "pause" : "play", fill: true, size: 10).frame(width: 24, height: 18).contentShape(Rectangle()) }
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
    player.play(clips, of: recording.id) { clip in
      try await fetch(clip, of: recording)
    } skipped: { skipped, total, error in
      // 一段都放不了时说原因；放了一部分时说跳过了几段，免得以为整场就这么短。
      feedback = skipped == total ? message(error ?? RecordingRecoveryError.unavailable)
        : L10n.count(skipped, one: "%@ clip couldn’t be played and was skipped.", other: "%@ clips couldn’t be played and were skipped.",
                     zh: "有 \(skipped) 段放不了，跳过了。")
    }
  }

  private func fetch(_ clip: RecoverableRecording.Clip, of recording: RecoverableRecording) async throws -> Data {
    guard let route = state.found?.route else { throw RecordingRecoveryError.expired }
    return try await audio.playRecovery(recording.request(for: [clip]), on: route)
  }

  private func retry(_ confirmed: Confirmation) async {
    feedback = nil
    player.stop()
    defer { working = nil }
    do {
      try await audio.retryRecording(confirmed.request, on: confirmed.route)
      Motion.animate { _ = transcribed.insert(confirmed.recording.id) }
      feedback = text("转写好了，已加进这一天的记录。", "Transcribed and added to this day.")
      changed()
    } catch {
      feedback = message(error)
    }
    await state.reload(audio, day: day)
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

/// 试听一整场：片段一段接一段放；点别的或关掉列表就停。
@MainActor @Observable final class RecoveryPlayback: NSObject, AVAudioPlayerDelegate {
  private(set) var recording: String?
  private(set) var clip: String?
  @ObservationIgnored private var player: AVAudioPlayer?
  @ObservationIgnored private var queue: [RecoverableRecording.Clip] = []
  @ObservationIgnored private var fetch: ((RecoverableRecording.Clip) async throws -> Data)?
  @ObservationIgnored private var generation = UUID()
  @ObservationIgnored private var total = 0
  @ObservationIgnored private var skipped = 0
  @ObservationIgnored private var lastError: Error?
  @ObservationIgnored private var report: ((_ skipped: Int, _ total: Int, _ error: Error?) -> Void)?

  /// 放不了的片段跳过、接着放下一段；放完后有跳过的才回报。
  func play(_ clips: [RecoverableRecording.Clip], of recording: String,
            fetch: @escaping (RecoverableRecording.Clip) async throws -> Data,
            skipped report: @escaping (_ skipped: Int, _ total: Int, _ error: Error?) -> Void) {
    stop()
    self.recording = recording
    self.fetch = fetch
    self.report = report
    total = clips.count
    queue = clips
    next()
  }

  func stop() {
    generation = UUID()
    player?.stop()
    player = nil
    queue = []
    recording = nil
    clip = nil
    fetch = nil
    report = nil
    skipped = 0
    lastError = nil
  }

  private func finish() {
    let (skipped, total, error, report) = (skipped, total, lastError, report)
    stop()
    if skipped > 0 { report?(skipped, total, error) }
  }

  private func next() {
    guard !queue.isEmpty, let fetch else { finish(); return }
    let current = queue.removeFirst()
    clip = current.id
    let attempt = generation
    Task {
      do {
        let bytes = try await fetch(current)
        guard attempt == generation else { return }
        let next = try AVAudioPlayer(data: bytes)
        next.delegate = self
        guard next.play() else { throw RecordingRecoveryError.unavailable }
        player = next
      } catch {
        // 放不了的片段（已过期、正在处理）跳过，接着放下一段。
        guard attempt == generation else { return }
        skipped += 1
        lastError = error
        self.next()
      }
    }
  }

  nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    Task { @MainActor in
      guard self.player === player else { return }
      self.next()
    }
  }
}
