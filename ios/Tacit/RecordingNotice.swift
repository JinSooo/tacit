import SwiftUI

struct RecordingNotice: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.openURL) private var openURL
  @Binding var welcome: Bool
  let hasHistory: Bool

  var body: some View {
    let compact = hasHistory && phone.status == .off
    VStack(alignment: .leading, spacing: 8) {
      if compact {
        let note = VStack(alignment: .leading, spacing: 3) {
          heading
          consent.font(.footnote)
        }
        if typeSize >= .xxLarge {
          VStack(alignment: .leading, spacing: 12) { note; controls }
        } else {
          HStack(spacing: 12) {
            note.fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            controls.fixedSize()
          }
        }
      } else {
        HStack(alignment: .top, spacing: 8) {
          if welcome && phone.status == .off {
            InkSeal(paired: false)
          } else {
            RecordingSignal(status: phone.status)
          }
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
              heading.fixedSize().frame(minHeight: 44)
              Spacer(minLength: 0)
              controls.fixedSize()
            }
            VStack(alignment: .leading, spacing: 8) {
              heading.frame(minHeight: 44)
              controls
            }
          }
        }
        if phone.status == .off { consent }
      }
      if phone.status == .off, let notice = phone.downloadNotice {
        PreferenceNote(notice)
      }
      if phone.status == .denied {
        Button(words("请在系统设置中允许使用麦克风", "Allow microphone access in Settings")) {
          if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
        }.frame(minHeight: 44)
      } else if phone.status.needsRetry {
        Button(words("重试", "Retry")) { phone.resume() }.buttonStyle(PaperActionStyle())
      }
      if phone.speechSetup == .preparing {
        PaperLoading(words("正在准备语音模型，完成后会自动处理录音。",
                           "Preparing speech models. Saved audio will be processed automatically."))
      } else if phone.speechSetup == .waiting {
        Button(words("语音模型下载未完成，重试", "Speech model download incomplete. Retry")) { phone.retrySpeechSetup() }
          .foregroundStyle(Paper.warning).frame(minHeight: 44)
      }
      if phone.processingError {
        Button(words("录音处理失败，重新处理", "Processing failed. Retry")) { phone.schedule() }
          .foregroundStyle(Paper.warning).frame(minHeight: 44)
      }
    }
    .font(Paper.body)
    .multilineTextAlignment(.leading)
    .onChange(of: phone.status) { if welcome { welcome = false } }
    .onDisappear { if welcome { welcome = false } }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var consent: some View {
    SwiftUI.Text(words("开始录音前，请征得在场人员同意。", "Get everyone’s consent before recording."))
      .foregroundStyle(Paper.text).fixedSize(horizontal: false, vertical: true)
  }

  private var heading: some View {
    SwiftUI.Text(title).font(.headline)
      .foregroundStyle(phone.status.needsAttention ? Paper.warning : Paper.ink)
      .fixedSize(horizontal: false, vertical: true)
  }

  private var title: String {
    switch phone.status {
    case .off:
      phone.restoringAudio ? words("正在恢复原声", "Restoring audio") : words("录音没有开启", "Recording is off")
    case .starting: words("正在开启录音…", "Starting recording…")
    default: phone.status.message
    }
  }

  @ViewBuilder private var controls: some View {
    if phone.status == .off {
      Button(words("开启", "Enable")) { phone.setRecording(true) }
        .buttonStyle(PaperActionStyle(primary: true))
        .disabled(phone.restoringAudio)
    }
    if phone.status == .recording || phone.canStopRecording {
      Button(words("停止录音", "Stop recording")) { phone.setRecording(false) }
        .buttonStyle(PaperActionStyle())
    }
  }
}

extension MicrophoneStatus {
  var needsRetry: Bool {
    switch self {
    case .interrupted, .silent, .storage, .failed: true
    default: false
    }
  }

  var needsAttention: Bool { needsRetry || self == .denied }
}

/// The microphone reports discrete states, not levels. Only the shape changes;
/// a live meter here would invent information the recorder never supplied.
struct RecordingSignal: View {
  let status: MicrophoneStatus
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var mark: (symbol: String, width: CGFloat) {
    switch status {
    case .off: ("mic.slash", 28)
    case .starting: ("ellipsis", 36)
    case .recording: ("mic.fill", 44)
    case .listening, .speaker, .interrupted: ("pause.fill", 32)
    case .denied: ("mic.slash", 28)
    case .silent, .failed, .storage: ("exclamationmark", 28)
    }
  }

  var body: some View {
    let active = status == .recording
    ZStack {
      Capsule().fill(active ? Paper.accent : Paper.ink.opacity(0.07))
        .frame(width: mark.width, height: 28)
        .animation(reduceMotion || status.needsAttention ? nil : PaperMotion.unfold, value: status)
      Image(systemName: mark.symbol).font(.system(size: 14, weight: .semibold))
        .foregroundStyle(active ? Paper.onAccent : status.needsAttention ? Paper.warning : Paper.muted)
    }
    .frame(width: 44, height: 44)
    .accessibilityHidden(true)
  }
}
