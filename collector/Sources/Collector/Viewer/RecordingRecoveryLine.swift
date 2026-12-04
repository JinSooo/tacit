import AVFoundation
import AudioStore
import CollectorCore
import SwiftUI

struct RecordingRecoveryLine: View {
  let audio: AudioCoordinator
  let day: Date
  let refresh: Int
  let changed: () -> Void
  @State private var found: AudioCoordinator.RecoveryDay?
  @State private var expanded = false
  @State private var selected: [String: Set<String>] = [:]
  private struct Confirmation {
    let recording: RecoverableRecording
    let request: RecordingRecoveryRequest
    let day: AudioCoordinator.RecoveryDay
  }
  @State private var confirmation: Confirmation?
  @State private var working: String?
  @State private var loadingClip = false
  @State private var player: AVAudioPlayer?
  @State private var feedback: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let found, !found.recordings.isEmpty {
        DisclosureGroup(isExpanded: $expanded) {
          VStack(alignment: .leading, spacing: 12) {
            ForEach(found.recordings) { recording in
              VStack(alignment: .leading, spacing: 6) {
                Text("\(date(recording.start)) – \(date(recording.end))")
                  .fontWeight(.medium)
                Text(recording.reason == .skipped ? text("未认出你的声音", "Your voice wasn’t recognized") : text("转写多次失败", "Transcription failed after several attempts"))
                  .foregroundStyle(Palette.muted)
                ForEach(recording.clips) { clip in
                  HStack {
                    Toggle(clipLabel(clip), isOn: selection(recording.id, clip: clip.id))
                      .toggleStyle(.checkbox).disabled(working != nil)
                    Button(text("试听", "Play")) { Task { await play(clip, recording: recording, day: found) } }
                      .disabled(working != nil || loadingClip)
                  }
                }
                Button(working == recording.id ? text("正在补转…", "Transcribing…") : text("补转所选片段…", "Transcribe selected clips…")) {
                  let clips = recording.clips.filter { selected[recording.id, default: []].contains($0.id) }
                  confirmation = .init(recording: recording, request: recording.request(for: clips), day: found)
                }
                  .disabled(working != nil || loadingClip || selected[recording.id, default: []].isEmpty)
              }
            }
            if player != nil {
              Button(text("停止试听", "Stop playback")) { stop() }
            }
          }
          .font(.system(size: TextSize.body))
          .foregroundStyle(Palette.ink)
          .padding(.top, 6)
        } label: {
          Text(text("本机有可补转的录音", "Recordings available to transcribe on this Mac"))
            .font(.system(size: TextSize.caption))
            .foregroundStyle(Palette.muted)
        }
        .padding(.top, 8)
      }
      if let feedback {
        Text(feedback)
          .font(.system(size: TextSize.caption))
          .foregroundStyle(Palette.muted)
          .padding(.top, found?.recordings.isEmpty == false ? 0 : 8)
      }
    }
    .font(.system(size: TextSize.body))
    .task(id: refresh) {
      repeat {
        if working == nil && confirmation == nil && !loadingClip { await reload() }
        await WindowVisibility.pause(.seconds(30))
      } while !Task.isCancelled
    }
    .onChange(of: expanded) { _, value in if !value { stop() } }
    .onDisappear { stop() }
    .confirmationDialog(text("补转录音", "Transcribe recording"), isPresented: Binding(
      get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
    ), titleVisibility: .visible, presenting: confirmation) { confirmed in
      Button(text("补转所选", "Transcribe selection")) {
        guard working == nil, !loadingClip, !confirmed.request.clips.isEmpty else { return }
        working = confirmed.recording.id
        Task { await retry(confirmed.request, day: confirmed.day) }
      }
      Button(text("取消", "Cancel"), role: .cancel) {}
    } message: { _ in
      Text(text("每场录音只保存一条原文，请一次选好片段。首次补转需下载约 574 MB 的 Whisper 模型。音频留在这台 Mac，文字保存到当前后台。", "Choose all the clips you want to save as one record. The first transcription downloads a Whisper model of about 574 MB. Audio stays on this Mac and the text is saved to the current background service."))
    }
  }

  private func text(_ zh: String, _ en: String) -> String { L10n.text(zh: zh, en: en) }

  private func date(_ raw: String) -> String {
    AudioPolicy.date(raw)?.formatted(.dateTime.month().day().hour().minute().second()) ?? raw
  }

  private func clipLabel(_ clip: RecoverableRecording.Clip) -> String {
    let track = clip.segment.track == .mic ? text("麦克风", "Microphone") : text("会议系统声音", "Meeting audio")
    return "\(date(clip.segment.t_start)) – \(date(clip.segment.t_end)) · \(track)"
  }

  private func selection(_ id: String, clip: String) -> Binding<Bool> {
    Binding(get: { selected[id, default: []].contains(clip) }, set: { on in
      if on { selected[id, default: []].insert(clip) }
      else { selected[id, default: []].remove(clip) }
    })
  }

  @MainActor private func reload() async {
    guard let interval = Calendar.current.dateInterval(of: .day, for: day) else { return }
    do {
      let latest = try await audio.recoverableRecordings(from: interval.start, to: interval.end)
      guard !Task.isCancelled else { return }
      if latest.route != found?.route || latest.recordings.map(\.version) != found?.recordings.map(\.version) ||
          latest.recordings.map({ $0.clips.map(\.fingerprint) }) != found?.recordings.map({ $0.clips.map(\.fingerprint) }) {
        selected = [:]
        stop()
      }
      found = latest
    } catch AudioError.busy {} catch {
      if !Task.isCancelled { found = nil }
    }
  }

  @MainActor private func play(_ clip: RecoverableRecording.Clip, recording: RecoverableRecording,
                               day found: AudioCoordinator.RecoveryDay) async {
    guard !loadingClip, working == nil else { return }
    loadingClip = true; feedback = nil; stop()
    defer { loadingClip = false }
    let attempt = playbackGeneration
    do {
      let bytes = try await audio.playRecovery(recording.request(for: [clip]), on: found.route)
      guard playbackGeneration == attempt else { return }
      let next = try AVAudioPlayer(data: bytes)
      guard next.play() else { throw RecordingRecoveryError.unavailable }
      player = next
    } catch {
      guard playbackGeneration == attempt else { return }
      feedback = message(error)
      if case RecordingRecoveryError.expired = error { await reload() }
    }
  }

  @MainActor private func retry(_ request: RecordingRecoveryRequest, day found: AudioCoordinator.RecoveryDay) async {
    feedback = nil; stop()
    defer { working = nil }
    do {
      try await audio.retryRecording(request, on: found.route)
      feedback = text("已处理所选片段。", "The selected clips were processed.")
      changed()
    } catch { feedback = message(error) }
    await reload()
  }

  @State private var playbackGeneration = UUID()
  private func stop() { playbackGeneration = UUID(); player?.stop(); player = nil }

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
