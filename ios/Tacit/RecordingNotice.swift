import AVFoundation
import SwiftUI

struct RecordingNotice: View {
  @Environment(Phone.self) private var phone
  @Environment(\.openURL) private var openURL
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
  @Binding var welcome: Bool
  @State private var recorded = false
  @State private var announceStop = false
  let hasHistory: Bool

  private var first: Bool {
    !recorded && !hasHistory && phone.status == .off && !showingWatch && phone.connection.name == nil &&
      phone.queuedRecordingEnd == nil && !phone.restoringAudio && !phone.processingError &&
      (phone.speechSetup == .idle || phone.speechSetup == .ready)
  }

  var body: some View {
    let idle = phone.status == .off && !first && !showingWatch && !reserving &&
      !phone.canStopRecording && !phone.restoringAudio && receipt == nil
    let consent = words("开始录音前，请征得在场人员同意。", "Get everyone’s consent before recording.")
    VStack(alignment: .leading, spacing: hasHistory ? 5 : 8) {
      if showingWatch && !reserving {
        ZStack(alignment: .topLeading) {
          if typeSize < .xxxLarge && !phone.relay.needsWatchCheck {
            handoffFootprint.hidden().allowsHitTesting(false).accessibilityHidden(true)
          }
          WatchRecordingControl(source: phone.relay.offer)
        }
      } else if first {
        FirstRecording(welcome: welcome)
      } else if live || reserving {
        liveControls
      } else if idle {
        RecordingPrompt(title: recorded ? stopped : phone.recordingTitle, consent: consent) {
          phone.setRecording(true)
        }
      } else {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            heading.fixedSize()
            Spacer(minLength: 0)
            HStack(spacing: 10) { controls }.fixedSize()
          }
          if phone.status == .off && !phone.canStopRecording {
            HStack(spacing: 0) {
              heading.fixedSize()
              Spacer(minLength: 8)
              controls.labelStyle(.titleOnly).fixedSize()
            }
            HStack(spacing: 0) {
              heading.fixedSize()
              Spacer(minLength: 8)
              startButton(compact: true).labelStyle(.titleOnly).fixedSize()
            }
          }
          VStack(alignment: .leading, spacing: 8) {
            heading
            ViewThatFits(in: .horizontal) {
              HStack(spacing: 10) { controls }.fixedSize()
              VStack(alignment: .leading, spacing: 8) { controls }
            }
          }
        }
      }
      if phone.status == .off && !first && (!showingWatch || phone.relay.needsWatchCheck) {
        if !idle {
          SwiftUI.Text(consent).font(hasHistory || recorded ? .footnote : Paper.body)
            .foregroundStyle(Paper.text).fixedSize(horizontal: false, vertical: true)
        }
        if let notice = phone.downloadNotice {
          SwiftUI.Text(notice).font(.footnote).foregroundStyle(Paper.muted)
            .fixedSize(horizontal: false, vertical: true)
        }
      } else if phone.relay.phase == .unconfirmed && phone.status == .recording && phone.recordingProgress == nil {
        PreferenceNote(watchReminder)
      } else if !first, let message = phone.recordingGuidance {
        PreferenceNote(message)
      }
      if phone.speechSetup == .preparing || phone.speechSetup == .waiting {
        SpeechSetupNote(saved: phone.status == .off ? phone.queuedRecordingEnd : nil,
                        savedInHeading: receipt != nil)
      }
      if phone.processingError {
        Button(words("录音处理失败，重新处理", "Processing failed. Retry")) { phone.schedule() }
          .foregroundStyle(Paper.warning).frame(minHeight: 44)
      }
    }
    .font(Paper.body)
    .multilineTextAlignment(.leading)
    .onChange(of: phone.status, initial: true) { previous, current in
      // The first samples can be saved well before the first transcript.
      // A late watch reply must not put onboarding back under a user's tap.
      if phone.status == .recording { recorded = true }
      if phone.status != .off, welcome { welcome = false }
      guard current != previous else { return }
      if (current == .saving && !phone.enabled) || (current == .off && previous == .recording) {
        announceStop = voiceOver
      } else if current != .off && current != .storage { announceStop = false }
    }
    .task(id: spokenStop) {
      guard let spokenStop else { return }
      // Coalesce a quick save into one result. Do not announce every
      // checkpoint, or repeat the last receipt when reopening the page.
      do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
      guard !Task.isCancelled, voiceOver else { return }
      UIAccessibility.post(notification: .announcement, argument: spokenStop)
      if phone.status != .saving { announceStop = false }
    }
    .onDisappear { if welcome { welcome = false } }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var live: Bool {
    phone.enabled && (phone.status == .starting || phone.status == .recording)
  }

  // The user sees one cancellable handoff while we reserve the watch and
  // start the microphone. Opting into a future handoff stays on the watch row.
  private var reserving: Bool {
    phone.status == .off && phone.relay.phase == .checking(armOnly: false)
  }

  private var handoff: Bool {
    switch phone.relay.phase {
    case .checking(armOnly: false), .starting, .confirming, .unconfirmed, .phone: true
    default: false
    }
  }

  private var showingWatch: Bool {
    phone.status == .off && !phone.restoringAudio &&
      (phone.relay.offer != nil || phone.relay.armed != nil || phone.relay.needsWatchCheck)
  }

  private var receipt: Date? {
    guard phone.status == .off, !showingWatch, !phone.restoringAudio, !reserving else { return nil }
    return phone.queuedRecordingEnd
  }

  private var stopped: String { words("录音已停止", "Recording stopped") }
  private var saving: String { words("正在保存到本机", "Saving to iPhone") }

  private var spokenStop: String? {
    guard announceStop else { return nil }
    if phone.status == .storage { return phone.status.message }
    if phone.status == .saving { return stopped + " " + saving }
    if let receipt { return stopped + " " + savedRecordingLabel(receipt) }
    return phone.status == .off ? stopped : nil
  }

  // On a narrow phone the saved time needs its own line. Measure it before
  // the first tap, using the same fonts, clock and action as the live row.
  // There is no second button or microphone action in this sizing view.
  private var handoffFootprint: some View {
    HStack(spacing: 8) {
      RecordingMark(status: .off, reduceMotion: true)
      VStack(alignment: .leading, spacing: 3) {
        SwiftUI.Text(words("iPhone 录音中", "Recording here")).font(.headline)
        handoffProgress(RecordingProgress(end: .now, input: .builtInMic))
      }
      .frame(maxWidth: .infinity)
      compactHandoffLabel.recordControlSize().fixedSize()
    }
  }

  /// Waiting and recording share one layout and one stop target. Neither an
  /// input name nor a wider clock may reflow the button under a user's finger.
  @ViewBuilder private var liveControls: some View {
    let title = ZStack(alignment: .leading) {
      if handoff {
        SwiftUI.Text(words("iPhone 录音中", "Recording here")).hidden().accessibilityHidden(true)
      } else {
        SwiftUI.Text(Phone.waitingTitle).hidden().accessibilityHidden(true)
        SwiftUI.Text(MicrophoneStatus.recording.message).hidden().accessibilityHidden(true)
      }
      ViewThatFits(in: .horizontal) {
        SwiftUI.Text(phone.recordingTitle).fixedSize()
        SwiftUI.Text(phone.compactRecordingTitle)
      }
      .accessibilityLabel(phone.recordingTitle)
    }
    .font(.headline).foregroundStyle(Paper.ink)
    .fixedSize(horizontal: false, vertical: true)
    if typeSize >= .xxxLarge {
      HStack(spacing: 8) { RecordingSignal(status: reserving ? .starting : phone.status); title }
      controls
      if let progress = phone.recordingProgress { progressLabel(progress) }
    } else {
      HStack(alignment: .top, spacing: 8) {
        RecordingSignal(status: reserving ? .starting : phone.status)
        VStack(alignment: .leading, spacing: 3) {
          title
          if let progress = phone.recordingProgress {
            progressLabel(progress)
          } else if handoff {
            // Reserve the actual localized layout without claiming a save
            // while iOS is still waiting for its first input.
            handoffProgress(RecordingProgress(end: .now, input: .builtInMic))
              .hidden().accessibilityHidden(true)
          } else {
            SwiftUI.Text(" ").font(.footnote).hidden().accessibilityHidden(true)
          }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
        controls.fixedSize()
      }
    }
  }

  @ViewBuilder private func progressLabel(_ progress: RecordingProgress) -> some View {
    switch phone.relay.phase {
    case .starting, .confirming, .unconfirmed, .phone:
      handoffProgress(progress)
    default:
      localProgress(progress)
    }
  }

  private var watchActivity: String? {
    switch phone.relay.liveWatchState {
    case .interrupted: words("手表录音中断", "Watch paused")
    case .recording, .charging: words("手表也在录音", "Both recording")
    case nil: nil
    }
  }

  private var watchReminder: String {
    watchActivity ?? words("请在手表上确认是否已停录。", "Check whether your watch stopped recording.")
  }

  private func handoffProgress(_ progress: RecordingProgress) -> some View {
    let verify = phone.relay.phase == .unconfirmed
    let source = progress.source ?? "iPhone"
    let activity = verify ? watchActivity : nil
    let check = activity ?? words("请确认手表已停录", "Check watch status")
    let compact = activity ?? words("请查手表", "Check watch")
    let shortTime = words("已录到 \(progress.end.sentenceClock)", "Saved \(progress.end.sentenceClock)")
    // Choose a layout that fits *both* states, but typeset each line as a
    // whole. A short input name must not leave a hole before the separator.
    func slot(_ normal: String, _ warning: String) -> some View {
      ZStack(alignment: .leading) {
        SwiftUI.Text(normal).hidden().accessibilityHidden(true)
        SwiftUI.Text(warning).hidden().accessibilityHidden(true)
        SwiftUI.Text(verify ? warning : normal).foregroundStyle(verify ? Paper.text : Paper.muted)
      }
    }
    return ViewThatFits(in: .horizontal) {
      slot("\(source) · \(progress.saved)", "\(check) · \(progress.saved)").fixedSize()
      if progress.input == .builtInMic {
        slot(words("本机 · \(shortTime)", "Mic · \(shortTime)"),
             words("\(compact) · \(shortTime)", "\(compact) · \(progress.end.sentenceClock)")).fixedSize()
      }
      VStack(alignment: .leading, spacing: 2) {
        slot(source, check)
        ViewThatFits(in: .horizontal) {
          SwiftUI.Text(progress.saved).fixedSize()
          SwiftUI.Text(shortTime).fixedSize()
          SwiftUI.Text(progress.end.sentenceClock)
        }
      }.fixedSize(horizontal: false, vertical: true)
    }
    .font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
    .contentTransition(.identity)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(verify ? progress.label + ". " + watchReminder : progress.label)
  }

  private func localProgress(_ progress: RecordingProgress) -> some View {
    ViewThatFits(in: .horizontal) {
      SwiftUI.Text(progress.label).fixedSize()
      if progress.input == .builtInMic {
        SwiftUI.Text(words("本机 · \(progress.saved)", "Mic · \(progress.saved)")).fixedSize()
      }
      VStack(alignment: .leading, spacing: 2) {
        if let source = progress.source { SwiftUI.Text(source) }
        SwiftUI.Text(progress.saved)
      }.fixedSize(horizontal: false, vertical: true)
    }
    .font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
    .contentTransition(.identity)
    .accessibilityElement(children: .ignore).accessibilityLabel(progress.label)
  }

  private var heading: some View {
    HStack(spacing: 8) {
      if phone.status != .off { RecordingSignal(status: phone.status) }
      if (phone.status == .saving && !phone.enabled) || receipt != nil {
        VStack(alignment: .leading, spacing: 3) {
          SwiftUI.Text(stopped).font(.headline).foregroundStyle(Paper.ink)
          if let receipt {
            let time = savedRecordingTime(receipt)
            SwiftUI.Text(words("本机已存至 \(time)", "Saved here · \(time)"))
              .accessibilityLabel(savedRecordingLabel(receipt))
          } else { SwiftUI.Text(saving) }
        }
        .font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
      } else {
        SwiftUI.Text(recorded && phone.status == .off && !phone.restoringAudio ? stopped : phone.recordingTitle)
          .font(.headline)
          .foregroundStyle(phone.status.needsAttention ? Paper.warning : Paper.ink)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .frame(minHeight: 44)
  }

  private func startButton(compact: Bool) -> some View {
    let title = words("开始录音", "Start recording")
    return Button { phone.setRecording(true) } label: {
      Label(compact ? words("开始", "Start") : title, systemImage: "mic.fill")
    }
    .buttonStyle(RecordControl(kind: .primary))
    .accessibilityLabel(title)
    .disabled(phone.restoringAudio)
  }

  private var compactHandoffLabel: some View {
    let stopHere = words("停止本机", "Stop here")
    let phase = phone.handoffPresentation
    let localOnly = phase == .unconfirmed || phase == .confirming
    // Keep the tap target fixed as approval and the receipt arrive.
    return ZStack {
      SwiftUI.Text(stopHere).hidden().accessibilityHidden(true)
      Label(words("停止录音", "Stop"), systemImage: "stop.fill").hidden().accessibilityHidden(true)
      if reserving || phase == .starting {
        SwiftUI.Text(words("取消接力", "Cancel"))
      } else if localOnly, Bundle.main.preferredLocalizations.first?.hasPrefix("zh") != true {
        SwiftUI.Text(stopHere)
      } else {
        Label(localOnly ? stopHere : words("停止录音", "Stop"), systemImage: "stop.fill")
      }
    }
  }

  @ViewBuilder private var controls: some View {
    if phone.status == .off {
      if !reserving { startButton(compact: false) }
    } else if phone.status == .denied {
      Button(words("去设置", "Open Settings")) {
        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
      }.buttonStyle(RecordControl(kind: .tinted))
    } else if phone.status.needsRetry {
      Button(phone.recoveryLabel) { phone.resume() }.buttonStyle(RecordControl(kind: .tinted))
    } else if phone.status == .listening {
      Button(words("停止回听", "Stop playback")) { phone.stopPlayback() }.buttonStyle(RecordControl(kind: .secondary))
    }
    if phone.canStopRecording || reserving {
      let phase = phone.handoffPresentation
      let takingOver = reserving || phase == .starting
      let localOnly = phase == .unconfirmed || phase == .confirming
      let label = takingOver ? words("取消接力", "Cancel handoff")
        : localOnly ? words("停止 iPhone 录音", "Stop recording on iPhone")
        : phone.enabled ? words("停止录音", "Stop recording") : words("取消", "Cancel")
      let compact = (live || reserving) && typeSize < .xxxLarge
      Button {
        if reserving { phone.relay.cancel() }
        else { phone.setRecording(false) }
      } label: {
        if handoff && compact {
          compactHandoffLabel
        } else if takingOver {
          Label(label, systemImage: "xmark")
        } else if localOnly {
          Label(label, systemImage: "stop.fill")
        } else if live {
          Label(compact ? words("停止录音", "Stop") : label, systemImage: "stop.fill")
        } else {
          SwiftUI.Text(label)
        }
      }.buttonStyle(RecordControl(kind: .secondary)).accessibilityLabel(label)
    }
  }
}

/// A paired watch has one place in the existing recording row. The action
/// applies to the offer on screen, even if a newer message arrives mid-tap.
private struct WatchRecordingControl: View {
  let source: WristOffer?
  private struct Choice {
    let source: WristOffer?
    let armed: UUID?
  }
  @Environment(Phone.self) private var phone
  @State private var choosing = false
  @State private var presented: Choice?
  private var relay: PhoneRelay { phone.relay }
  private var armed: Bool { relay.armed != nil && relay.armed == source?.session }
  private var checking: Bool { relay.phase == .checking(armOnly: true) }
  private var interruption: WristOffer? {
    guard let source, source.state == .interrupted, !relay.awaitingRecovery, !checking else { return nil }
    return source
  }
  private var consent: String { words("请先征得在场人员同意。", "Get everyone’s consent first. ") }
  private var title: String {
    if checking || relay.checkingWatchStatus { return words("正在连接手表", "Checking watch") }
    if relay.needsWatchCheck { return words("手表状态未知", "Check watch") }
    guard let source else { return words("手表未连接", "Watch offline") }
    if source.state == .interrupted { return words("手表录音中断", "Watch paused") }
    return words("手表录音中", "Watch recording")
  }

  private var heading: some View {
    HStack(spacing: 8) {
      if relay.checkingWatchStatus {
        RecordingSignal(status: .starting)
      } else if let source {
        RecordingSignal(status: source.state == .interrupted ? .paused : .recording)
      } else {
        RecordingMark(status: .off, reduceMotion: true,
                      statusSymbol: relay.needsWatchCheck ? "questionmark.circle" : "applewatch.slash")
      }
      VStack(alignment: .leading, spacing: 3) {
        SwiftUI.Text(title).font(.headline).foregroundStyle(Paper.ink)
        if relay.needsWatchCheck && !relay.checkingWatchStatus {
          SwiftUI.Text(words("请在手表上查看", "Status unknown"))
            .font(.footnote).foregroundStyle(Paper.muted)
        } else if source == nil && !relay.checkingWatchStatus {
          SwiftUI.Text(words("录音状态未知", "Status unknown"))
            .font(.footnote).foregroundStyle(Paper.muted)
        } else if relay.awaitingRecovery {
          SwiftUI.Text(words("若未恢复，手机将接力", "Auto handoff pending"))
            .font(.footnote).foregroundStyle(Paper.muted)
            .accessibilityLabel(words("若手表未恢复录音，iPhone 将自动接力", "iPhone will take over unless the watch resumes recording"))
        } else if source?.state == .charging {
          Label(words("正在充电", "Charging"), systemImage: "bolt.fill")
            .font(.footnote).foregroundStyle(Paper.muted)
        } else if armed && source?.state == .recording {
          SwiftUI.Text(words("本次自动接力", "Auto handoff on"))
            .font(.footnote).foregroundStyle(Paper.muted)
        }
      }.fixedSize(horizontal: false, vertical: true)
    }.accessibilityElement(children: .combine)
  }

  @ViewBuilder private var action: some View {
    if let interruption {
      Button { relay.take(interruption) } label: {
        ViewThatFits(in: .horizontal) {
          SwiftUI.Text(words("用 iPhone 继续", "Continue on iPhone")).fixedSize()
          SwiftUI.Text(words("用手机继续", "Continue here"))
        }
      }
      .buttonStyle(RecordControl(kind: .primary))
      .disabled(!relay.canContinueOnPhone(interruption))
      .accessibilityLabel(words("用 iPhone 继续录音", "Continue recording on iPhone"))
      .accessibilityIdentifier("recording.handoff")
    } else {
      options
    }
  }

  private var options: some View {
    Button {
      if checking || relay.awaitingRecovery { relay.cancel() }
      else {
        presented = Choice(source: source, armed: relay.armed)
        choosing = true
      }
    } label: {
      if relay.awaitingRecovery {
        SwiftUI.Text(words("取消接力", "Cancel"))
      } else if checking {
        SwiftUI.Text(words("取消", "Cancel"))
      } else if source == nil {
        Label(words("选项", "Options"), systemImage: "ellipsis.circle")
      } else {
        Label(words("接力", "Handoff"), systemImage: "iphone")
      }
    }
    .buttonStyle(RecordControl(kind: .secondary))
    .accessibilityLabel(relay.awaitingRecovery ? words("取消本次自动接力", "Cancel automatic handoff")
      : checking ? words("取消", "Cancel") : source == nil
      ? (relay.needsWatchCheck ? words("录音选项", "Recording options")
         : words("录音和自动接力选项", "Recording and auto handoff options"))
      : words("用 iPhone 接力录音", "Hand off recording to iPhone"))
    .accessibilityIdentifier("recording.handoff")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { heading.fixedSize(); Spacer(minLength: 0); action.fixedSize() }
        HStack(spacing: 0) { heading.fixedSize(); Spacer(minLength: 4); action.labelStyle(.titleOnly).fixedSize() }
        VStack(alignment: .leading, spacing: 8) { heading; action }
      }
      if let interruption {
        SwiftUI.Text(consent + words("开启云端转写后，只会上传符合条件的 iPhone 录音。",
                                      "Cloud transcription, if enabled, only uploads eligible iPhone audio."))
          .font(.footnote).foregroundStyle(Paper.text).fixedSize(horizontal: false, vertical: true)
        if armed {
          Button(words("取消本次自动接力", "Stop auto handoff")) {
            if relay.offer == interruption, relay.armed == interruption.session, relay.phase == .idle { relay.cancel() }
          }
          .buttonStyle(RecordControl(kind: .secondary))
          .accessibilityLabel(words("取消本次自动接力", "Turn off auto handoff for this recording"))
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .onChange(of: source) { choosing = false }
    .onChange(of: relay.armed) { choosing = false }
    .confirmationDialog(words("接力录音", "Recording handoff"), isPresented: $choosing,
                        titleVisibility: .visible, presenting: presented) { choice in
      if let target = choice.source {
        Button(words("现在换到 iPhone", "Switch to iPhone now")) { relay.take(target) }
        if choice.armed == nil && target.state == .recording {
          Button(words("本次允许自动接力", "Allow auto handoff this time")) { relay.arm(target) }
        }
        if target.state != .interrupted {
          Button(words("两台分别录音", "Record on both devices")) {
            if relay.offer == target && relay.phase == .idle && phone.canAcceptWatch { phone.setRecording(true) }
          }
        }
      } else {
        Button(words("在 iPhone 单独录音", "Record separately on iPhone")) {
          if relay.offer == nil && relay.armed == choice.armed && relay.phase == .idle && phone.canAcceptWatch {
            phone.setRecording(true)
          }
        }
      }
      if let permission = choice.armed {
        Button(words("取消本次自动接力", "Turn off auto handoff")) {
          if relay.armed == permission && relay.phase == .idle { relay.cancel() }
        }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { choice in
      let automatic = choice.source == nil && choice.armed == nil
        ? words("单独用 iPhone 录音不会停止手表。", "Recording on iPhone won’t stop your watch. ")
        : choice.source == nil
        ? words("暂时无法确认手表是否在录音。用 iPhone 单独录音会取消本次自动接力，不会停止手表。",
                "Watch status is unknown. Recording separately turns off auto handoff and leaves the watch alone. ")
        : choice.source?.state == .recording
        ? words("自动接力仅限本次。手表开始充电或录音中断时，iPhone 须已解锁、打开 Tacit 并连上手表。",
                "Auto handoff applies once. When the watch starts charging or recording is interrupted, iPhone must already be unlocked, connected and showing Tacit. ")
        : ""
      let privacy = words("若已开启云端转写，符合条件的 iPhone 录音会上传。手表录音不使用云端转写。",
                          "Cloud transcription can upload eligible iPhone recordings. It never receives watch audio.")
      SwiftUI.Text(consent + automatic + privacy)
    }
  }
}

private extension View {
  func recordControlSize() -> some View {
    font(.subheadline.weight(.semibold))
      .padding(.horizontal, 13).padding(.vertical, 7)
      .frame(minHeight: MobileLayout.button)
  }
}

/// Leave the timeline at the reading margin. Only the action carries a symbol.
private struct RecordingPrompt: View {
  let title: String
  let consent: String
  let start: () -> Void
  @ScaledMetric(relativeTo: .subheadline) private var iconSize = MobileLayout.recordIcon - 2

  private var message: some View {
    VStack(alignment: .leading, spacing: 3) {
      SwiftUI.Text(title).font(.headline).foregroundStyle(Paper.ink)
      SwiftUI.Text(consent).font(.footnote).foregroundStyle(Paper.muted)
    }.fixedSize(horizontal: false, vertical: true)
  }

  private var action: some View {
    Button(action: start) {
      HStack(spacing: 6) {
        Image(systemName: "mic.fill").font(.system(size: min(25, iconSize))).accessibilityHidden(true)
        SwiftUI.Text(words("开始录音", "Start recording"))
      }
    }.buttonStyle(RecordControl(kind: .tinted))
  }

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 0) {
        message.fixedSize()
        Spacer(minLength: MobileLayout.recordGap)
        action.fixedSize()
      }
      VStack(alignment: .leading, spacing: 10) { message; action }
    }
  }
}

private struct RecordControl: ButtonStyle {
  enum Kind { case primary, tinted, secondary }
  let kind: Kind
  private var foreground: Color {
    switch kind {
    case .primary: Paper.onAccent
    case .tinted: Paper.accent
    case .secondary: Paper.ink
    }
  }
  private var fill: Color {
    switch kind {
    case .primary: Paper.accent
    case .tinted: Paper.playback
    case .secondary: Paper.ink.opacity(0.065)
    }
  }
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .recordControlSize()
      .foregroundStyle(foreground)
      .background {
        Capsule().fill(fill)
          .scaleEffect(x: !reduceMotion && configuration.isPressed ? 0.97 : 1,
                       y: !reduceMotion && configuration.isPressed ? 0.92 : 1)
          .animation(configuration.isPressed || reduceMotion ? nil : PaperMotion.release, value: configuration.isPressed)
      }
      .contentShape(Capsule())
      .opacity(!enabled ? 0.42 : configuration.isPressed ? 0.78 : 1)
  }
}

private struct FirstRecording: View {
  @Environment(Phone.self) private var phone
  @Environment(\.verticalSizeClass) private var height
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var arrived = false
  let welcome: Bool

  var body: some View {
    let compact = height == .compact || typeSize.isAccessibilitySize
    VStack(spacing: 14) {
      if !compact {
        Image(decorative: "FirstDay").resizable().scaledToFit()
          .frame(maxWidth: 278)
          .mask(alignment: .leading) {
            Rectangle().scaleEffect(x: arrived || !welcome || reduceMotion ? 1 : 0, y: 1, anchor: .leading)
          }
          .onAppear { withAnimation(reduceMotion ? nil : PaperMotion.unfold) { arrived = true } }
      }
      let title = words("记得一句话，就能搜回那段录音。", "Find a recording by a phrase you remember.")
      ViewThatFits(in: .horizontal) {
        SwiftUI.Text(title).fixedSize()
        SwiftUI.Text(words("记得一句话，\n就能搜回那段录音。", title))
          .fixedSize(horizontal: false, vertical: true)
      }
      .font(Paper.pageType(.title3, size: 20))
      .foregroundStyle(Paper.ink)
      .accessibilityLabel(title)
      if let notice = phone.downloadNotice {
        SwiftUI.Text(notice).font(.footnote).foregroundStyle(Paper.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      Button { phone.setRecording(true) } label: {
        Label(words("开始录音", "Start recording"), systemImage: "mic.fill")
          .font(.headline).frame(maxWidth: 330, minHeight: 38)
      }
      .buttonStyle(RecordControl(kind: .primary)).padding(.top, compact ? 0 : 14)
      SwiftUI.Text(words("开始录音前，请征得在场人员同意。", "Get everyone’s consent before recording."))
        .font(.footnote).foregroundStyle(Paper.text).fixedSize(horizontal: false, vertical: true)
    }
    .frame(maxWidth: .infinity)
    .multilineTextAlignment(.center)
    .padding(.top, compact ? 0 : 12)
  }
}

private func savedRecordingTime(_ date: Date) -> String {
  Calendar.current.isDateInToday(date) ? date.sentenceClock :
    date.calendarLabel(month: .abbreviated) + " " + date.sentenceClock
}

private func savedRecordingLabel(_ date: Date) -> String {
  let time = savedRecordingTime(date)
  return words("录音已在本机保存至 \(time)", "Saved on iPhone through \(time)")
}

struct SpeechSetupNote: View {
  @Environment(Phone.self) private var phone
  var saved: Date? = nil
  var savedInHeading = false
  var awaitingText = false

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      if let saved, !savedInHeading {
        Label(savedRecordingLabel(saved), systemImage: "checkmark.circle")
          .font(.footnote.monospacedDigit()).foregroundStyle(Paper.text)
          .fixedSize(horizontal: false, vertical: true)
      }
      if phone.speechSetup == .preparing {
        PaperLoading(words("正在准备语音模型，稍后自动处理录音。", "Preparing speech models. Saved audio will be processed automatically."))
      } else if phone.speechSetup == .waiting {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 12) { note; Spacer(minLength: 0); retry }
          VStack(alignment: .leading, spacing: 0) { note; retry }
        }
      }
    }
  }

  private var note: some View {
    let text = if awaitingText {
      words("语音模型下载完成后会继续转写。", "Transcription will resume when the speech models are ready.")
    } else if saved != nil {
      words("转写需先下载语音模型。", "Speech model not ready.")
    } else {
      words("语音模型下载未完成，录音可离线保存。", "Speech models haven’t finished downloading. You can record offline.")
    }
    return SwiftUI.Text(text).font(.footnote).foregroundStyle(Paper.muted).fixedSize(horizontal: false, vertical: true)
  }

  private var retry: some View {
    Button(words("重试下载", "Retry download")) { phone.retrySpeechSetup() }
      .font(Paper.body.weight(.medium)).foregroundStyle(Paper.accent)
      .frame(minHeight: 44).contentShape(Rectangle())
      .accessibilityLabel(words("重试下载语音模型", "Retry speech model download"))
  }
}

extension Phone {
  static var waitingTitle: String { words("等待声音", "Waiting for audio") }

  // The writer reports the first saved sample before the relay's next check.
  // Present it together with "Stop here" even in that brief interval.
  fileprivate var handoffPresentation: PhoneRelay.Phase {
    if relay.phase == .starting, status == .recording, recordingProgress != nil { return .confirming }
    return relay.phase
  }

  var compactRecordingTitle: String {
    guard status == .recording else { return recordingTitle }
    switch handoffPresentation {
    case .confirming: return words("正在交接", "Handing off")
    case .unconfirmed: return words("本机录音中", "Recording here")
    default: return recordingTitle
    }
  }

  var recordingTitle: String {
    let phase = handoffPresentation
    return switch status {
    case .off where phase == .checking(armOnly: false),
         .starting where phase == .starting, .recording where phase == .starting:
      words("正在接力", "Taking over")
    case .recording where phase == .phone: words("接力录音中", "Handoff active")
    case .recording where phase == .unconfirmed: words("iPhone 录音中", "Recording on iPhone")
    case .recording where phase == .confirming: words("正在交接录音", "Finishing handoff")
    case .off: restoringAudio ? words("正在恢复原声", "Restoring audio") : words("录音未开启", "Recording is off")
    case .starting: enabled ? Self.waitingTitle : words("等待麦克风授权", "Waiting for microphone access")
    case .listening: enabled ? words("回听中，录音已暂停", "Recording paused for playback") : words("正在回听", "Playing audio")
    default: status.message
    }
  }

  var recoveryLabel: String {
    switch status {
    case .paused: words("继续录音", "Resume recording")
    case .storage: words("重试保存", "Retry saving")
    default: words("重试", "Retry")
    }
  }

  var recordingGuidance: String? {
    switch status {
    case .speaker: words("外放结束后会尝试恢复录音。", "Tacit will try to resume after speaker audio stops.")
    case .interrupted: words("通话等中断结束后，系统允许时会尝试恢复。", "Tacit will try to resume when the interruption ends and iOS allows it.")
    case .paused: words("系统中断了录音，需手动继续。", "iOS interrupted recording. Resume when you’re ready.")
    case .silent: words("请检查麦克风或拔下外接设备。", "Check the microphone or disconnect the audio accessory.")
    case .storage: words("请检查剩余空间。重试成功前，请勿退出 Tacit。", "Check free space. Keep Tacit open until saving succeeds.")
    case .failed: words("请检查麦克风。Tacit 会自动重试。", "Check your microphone. Tacit will retry automatically.")
    case .denied where enabled: words("在系统设置中允许麦克风后会尝试恢复录音。", "Tacit will try to resume when you allow microphone access in Settings.")
    default: nil
    }
  }
}

extension RecordingProgress {
  var source: String? {
    switch input {
    case .builtInMic: words("内置麦克风", "iPhone mic")
    case .headsetMic: words("耳机麦克风", "Headset mic")
    case .bluetoothHFP, .bluetoothLE: words("蓝牙麦克风", "Bluetooth mic")
    case .usbAudio: words("USB 输入", "USB input")
    case .lineIn: words("线路输入", "Line in")
    case .some: words("外接输入", "External input")
    case nil: nil
    }
  }

  var saved: String { words("已录到 \(end.sentenceClock)", "Saved to \(end.sentenceClock)") }
  var label: String { [source, saved].compactMap { $0 }.joined(separator: " · ") }
}

extension MicrophoneStatus {
  var needsRetry: Bool {
    switch self {
    case .paused, .interrupted, .silent, .storage, .failed: true
    default: false
    }
  }

  var needsAttention: Bool {
    switch self {
    case .denied, .silent, .storage, .failed: true
    default: false
    }
  }

  var message: String {
    switch self {
    case .off: words("未开启", "Off")
    case .starting: words("正在开启", "Starting")
    case .recording: words("正在录音", "Recording")
    case .saving: words("正在保存录音", "Saving recording")
    case .denied: words("麦克风未授权", "Microphone access is off")
    case .paused: words("录音已暂停", "Recording paused")
    case .speaker: words("手机外放，录音已暂停", "Paused for speaker audio")
    case .listening: words("正在回听", "Playing audio")
    case .interrupted: words("麦克风暂不可用", "Microphone unavailable")
    case .failed: words("录音中断", "Recording interrupted")
    case .storage: words("录音未能保存", "Couldn’t save audio")
    case .silent: words("没有收到声音", "No audio input")
    }
  }
}

/// Only the first durable block gets the active waveform. It is not a level meter.
struct RecordingSignal: View {
  let status: MicrophoneStatus
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    RecordingMark(status: status, reduceMotion: reduceMotion)
  }
}

struct RecordingMark: View {
  let status: MicrophoneStatus
  let reduceMotion: Bool
  var statusSymbol: String?

  private var symbol: String {
    switch status {
    case .off: "mic"
    case .denied: "mic.slash"
    case .starting, .saving: "ellipsis"
    case .recording: "waveform"
    case .listening: "speaker.wave.2.fill"
    case .speaker, .interrupted, .paused: "pause.fill"
    case .silent, .failed, .storage: "exclamationmark"
    }
  }

  var body: some View {
    let active = status == .recording
    Image(systemName: statusSymbol ?? symbol)
      .font(.system(size: 18, weight: .medium))
      .contentTransition(.identity)
      .foregroundStyle(active ? Paper.accent : status.needsAttention ? Paper.warning : Paper.muted)
      .animation(active && !reduceMotion ? PaperMotion.quick : nil, value: active)
      .frame(width: MobileLayout.statusMark, height: MobileLayout.statusMark)
      .accessibilityHidden(true)
  }
}
