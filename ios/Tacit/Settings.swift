import SwiftUI

struct PreferenceLabel: View {
  let text: String
  let icon: Image
  private let artwork: Bool
  @ScaledMetric(relativeTo: .body) private var iconWidth: CGFloat = 22

  init(_ text: String, _ symbol: String) {
    self.text = text
    self.icon = Image(systemName: symbol)
    self.artwork = false
  }

  init(_ text: String, artwork: String) {
    self.text = text
    self.icon = Image(artwork).resizable()
    self.artwork = true
  }

  var body: some View {
    let size = min(iconWidth, 34)
    HStack(alignment: artwork ? .center : .firstTextBaseline, spacing: 12) {
      icon
        .font(.body.weight(.regular))
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .foregroundStyle(Paper.text).frame(width: size, height: artwork ? size : nil)
        .accessibilityHidden(true)
      SwiftUI.Text(text).foregroundStyle(Paper.ink).fixedSize(horizontal: false, vertical: true)
    }
  }
}

struct PreferenceNote: View {
  let text: String
  init(_ text: String) { self.text = text }
  var body: some View {
    SwiftUI.Text(text).font(.footnote).foregroundStyle(Paper.muted)
      .lineSpacing(3).fixedSize(horizontal: false, vertical: true)
  }
}

/// Use a readable placeholder on the same surfaces as the preference notes.
/// Keep the native editing, autofill and secure-input behaviour.
struct PreferenceInput: View {
  let label: String
  @Binding var text: String
  let secure: Bool

  init(_ label: String, text: Binding<String>, secure: Bool = false) {
    self.label = label
    _text = text
    self.secure = secure
  }

  var body: some View {
    let prompt = SwiftUI.Text(label).foregroundColor(Paper.muted)
    if secure {
      SecureField(label, text: $text, prompt: prompt)
    } else {
      TextField(label, text: $text, prompt: prompt)
    }
  }
}

struct SettingsPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.openURL) private var openURL
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var forget = false
  @State private var recent: RemovalScope?

  private struct RemovalScope: Identifiable {
    let id = UUID()
    let mentionWatch: Bool
  }

  private var recordingDetail: String {
    switch phone.status {
    case .paused: words("已暂停", "Paused")
    case .recording: phone.recordingProgress?.saved ?? words("录音中", "Active")
    default: phone.recordingTitle
    }
  }

  var body: some View {
    Form {
      Section {
        Toggle(isOn: Binding(get: { phone.canStopRecording }, set: phone.setRecording)) {
          HStack(spacing: 8) {
            if !typeSize.isAccessibilitySize { RecordingSignal(status: phone.status) }
            VStack(alignment: .leading, spacing: 4) {
              SwiftUI.Text(words("录音", "Recording")).foregroundStyle(Paper.ink)
              if phone.canStopRecording || phone.status.needsAttention || phone.status == .saving {
                SwiftUI.Text(recordingDetail).font(.footnote.monospacedDigit())
                  .foregroundStyle(phone.status.needsAttention ? Paper.warning : Paper.muted)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
          }
        }.disabled(!phone.canStopRecording && (!phone.ready || phone.restoringAudio || phone.status == .saving))
        if phone.status == .denied {
          Button(words("在系统设置中允许麦克风", "Allow microphone in Settings")) {
            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
          }
        } else if phone.status.needsRetry {
          Button(phone.recoveryLabel) { phone.resume() }
        }
      } footer: {
        VStack(alignment: .leading, spacing: 4) {
          if let guidance = phone.recordingGuidance {
            PreferenceNote(guidance)
          } else if phone.canStopRecording {
            PreferenceNote(words("录音时可以锁屏。通话可能中断录音，Tacit 无法获取通话双方的声音。",
                                 "You can lock your iPhone while recording. Calls can interrupt recording. Tacit can’t capture call audio."))
          } else {
            PreferenceNote(words("开始录音前，请征得在场人员同意。", "Get everyone’s consent before recording."))
          }
          if !phone.canStopRecording, let notice = phone.downloadNotice { PreferenceNote(notice) }
        }
      }

      Section {
        NavigationLink {
          ConnectionPage()
        } label: {
          LabeledContent {
            SwiftUI.Text(phone.connection.name ?? words("未连接", "Not connected")).foregroundStyle(Paper.muted)
          } label: { PreferenceLabel(words("连接电脑", "Connect computer"), "desktopcomputer") }
        }
        NavigationLink { IntelligenceSettingsPage() } label: {
          PreferenceLabel(words("手机对话总结", "Conversation summaries"), "text.alignleft")
        }
        NavigationLink { WeChatImportPage() } label: {
          PreferenceLabel(words("微信记录", "WeChat history"), artwork: "WeChatSource")
        }
      }

      Section {
        NavigationLink { CloudSpeechPage() } label: {
          PreferenceLabel(words("转写方式", "Transcription service"), "waveform")
        }
        NavigationLink { RememberedVoicesPage() } label: {
          PreferenceLabel(words("熟人声纹", "Saved voices"), "person.wave.2")
        }
        if phone.book.confirmed {
          Button(words("撤销“我”的声音确认…", "Forget my voice…")) { forget = true }
            .foregroundStyle(Paper.warning)
        } else if let candidate = phone.book.candidate {
          ConfirmVoice(voice: candidate)
        }
      } header: { SwiftUI.Text(words("语音转写", "Transcription")) }
      footer: {
        if !phone.book.confirmed && phone.book.candidate == nil {
          PreferenceNote(words("录到足够的语音后，可在这里确认自己的声音。", "Once there’s enough speech, you can identify your voice here."))
        }
      }

      Section {
        NavigationLink {
          RetentionPage(days: phone.book.days)
        } label: {
          LabeledContent {
            SwiftUI.Text(duration(phone.book.days)).monospacedDigit().foregroundStyle(Paper.muted)
          } label: { PreferenceLabel(words("原始音频保留", "Keep original audio"), "clock.arrow.circlepath") }
        }
      } header: { SwiftUI.Text(words("本机数据", "On this iPhone")) }
      footer: {
        PreferenceNote(words("原声到期后，已保存的文字仍可查看。", "Saved transcripts remain after the audio expires."))
      }

      StorageSettingsSections()

      Section(words("外观", "Appearance")) { PhoneAppearancePicker() }

      Section {
        NavigationLink { PhoneDiagnostics() } label: {
          PreferenceLabel(words("运行状况", "App health"), "waveform.path.ecg")
        }
        NavigationLink { PrivacyPage() } label: {
          PreferenceLabel(words("隐私政策", "Privacy policy"), "hand.raised")
        }
      }

      Section {
        Button(words("删除最近录音…", "Delete recent recordings…")) {
          Task {
            let localWatchAudio = await phone.library?.hasLocalWatchRecordings() == true
            recent = RemovalScope(mentionWatch: localWatchAudio || WatchReceiver.shared.hasCompanion)
          }
        }.foregroundStyle(Paper.warning).preserveWarningHue()
      }
    }
    .font(Paper.body).scrollContentBackground(.hidden).page(words("设置", "Settings"))
    .modifier(SettingsPaperReflection())
    .onDisappear { phone.stopPlayback() }
    .confirmationDialog(words("撤销声音确认？", "Forget your voice?"), isPresented: $forget, titleVisibility: .visible) {
      Button(words("撤销确认", "Forget voice"), role: .destructive) { phone.forget() }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(words("保留原声和已存文字，未入库的短句会消失。", "Saved transcripts and audio remain. Unpublished previews disappear."))
    }
    .sheet(item: $recent) { scope in
      RecentRecordingRemoval(mentionWatch: scope.mentionWatch)
    }
  }
}

struct RecentRecordingRemoval: View {
  @Environment(Phone.self) private var phone
  @Environment(\.dynamicTypeSize) private var type
  @Environment(\.dismiss) private var dismiss
  let mentionWatch: Bool
  // Always open at the shortest interval, even after cancelling a longer one.
  @State private var minutes = 15
  @State private var deleting = false
  @State private var issue: String?
  @State private var sheetHeight: CGFloat = 350

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        SwiftUI.Text(words("删除最近录音", "Delete recent recordings"))
          .font(.title3.weight(.semibold)).foregroundStyle(Paper.ink).accessibilityAddTraits(.isHeader)
        Group {
          if type.isAccessibilitySize { range.pickerStyle(.menu) }
          else { range.pickerStyle(.segmented) }
        }
        .disabled(deleting)
        .onChange(of: minutes) { issue = nil }
        SwiftUI.Text(words("将永久删除确认前 \(minutes) 分钟的本机录音和对应文字，包括正在录的部分。跨过起点的句子和手机暂存片段会整段删除。",
                           "Permanently delete the last \(minutes) minutes of audio and transcripts on this iPhone, including ongoing audio up to confirmation. Sentences and buffered iPhone clips crossing the start are deleted in full."))
          .foregroundStyle(Paper.text).font(Paper.body).lineSpacing(4)
          .fixedSize(horizontal: false, vertical: true)
        if mentionWatch {
          PreferenceNote(words("手表录音只删除已到达这台 iPhone 的部分，传输中的仍可能送达。iPhone 确认已保存后，手表会自动移除本地副本。尚未确认的原件需在手表上删除。",
                               "For Apple Watch recordings, only files already received by this iPhone are affected. Others may still arrive. The watch removes its copy once this iPhone confirms it was saved. To remove a pending copy, delete it on the watch."))
        }
        if phone.connection.name != nil {
          SwiftUI.Text(words("同步后也会删除电脑上的对应文字。", "Sync will also delete the matching text on the computer."))
            .foregroundStyle(Paper.warning).font(.footnote)
        }
        if let issue {
          SwiftUI.Text(issue).font(.subheadline).foregroundStyle(Paper.warning)
            .fixedSize(horizontal: false, vertical: true)
        }
        if deleting {
          HStack(spacing: 10) {
            ProgressView()
            SwiftUI.Text(words("正在删除…", "Deleting…")).font(Paper.body).foregroundStyle(Paper.muted)
          }.frame(minHeight: 48).accessibilityElement(children: .combine)
        } else {
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { cancel; Spacer(minLength: 0); confirm }
            VStack(alignment: .leading, spacing: 6) { cancel; confirm }
          }
        }
      }
      .padding(.horizontal, 24).padding(.top, 32).padding(.bottom, 18)
      .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { measured in
        if measured > 0 { sheetHeight = measured }
      }
    }
    .scrollBounceBehavior(.basedOnSize)
    .interactiveDismissDisabled(deleting)
    .presentationDetents(type.isAccessibilitySize ? [.large] : [.height(sheetHeight), .large])
    .presentationDragIndicator(deleting ? .hidden : .visible)
    .presentationBackground(Paper.canvas)
  }

  private var range: some View {
    Picker(words("范围", "Time range"), selection: $minutes) {
      ForEach([15, 60, 180], id: \.self) { value in
        SwiftUI.Text(words("\(value) 分钟", "\(value) min")).tag(value)
      }
    }
  }

  private var cancel: some View {
    Button(role: .cancel) { dismiss() } label: {
      SwiftUI.Text(words("取消", "Cancel")).frame(minWidth: 48, minHeight: 48).contentShape(Rectangle())
    }
    .foregroundStyle(Paper.ink)
  }

  private var confirm: some View {
    Button(role: .destructive) {
      guard !deleting else { return }
      deleting = true
      issue = nil
      let confirmed = Date()
      let cutoff = confirmed.addingTimeInterval(-Double(minutes * 60))
      Task {
        let removed = await phone.delete(.since(cutoff), through: confirmed, onFailure: { issue = $0 })
        deleting = false
        if removed { dismiss() }
      }
    } label: {
      SwiftUI.Text(words("删除录音和文字", "Delete audio and text"))
        .font(.body.weight(.medium)).frame(minHeight: 48).contentShape(Rectangle())
    }
    .foregroundStyle(Paper.warning)
  }
}

private func duration(_ days: Int) -> String {
  days == 0 ? words("不自动清除", "Never delete") : words("\(days) 天", days == 1 ? "1 day" : "\(days) days")
}

struct RetentionPage: View {
  @Environment(Phone.self) private var phone
  @State private var days: Int
  @State private var entry: String
  @State private var preview: RemovalPreview?
  private struct RemovalPreview {
    let impact: RetentionImpact
    let date: Date
    let days: Int
  }

  init(days: Int) {
    _days = State(initialValue: days)
    _entry = State(initialValue: days > 0 ? "\(days)" : "")
  }

  var body: some View {
    Form {
      Section {
        ForEach([1, 7, 30, 0], id: \.self) { value in
          Button {
            days = value
            entry = value > 0 ? "\(value)" : ""
          } label: {
            HStack {
              SwiftUI.Text(duration(value)).foregroundStyle(Paper.ink)
              Spacer()
              if days == value { Image(systemName: "checkmark").accessibilityHidden(true) }
            }
          }
          .accessibilityAddTraits(days == value ? .isSelected : [])
        }
        LabeledContent(words("自定义天数", "Custom days")) {
          TextField(words("天数", "Days"), text: $entry)
            .keyboardType(.numberPad).multilineTextAlignment(.trailing)
            .monospacedDigit().frame(minWidth: 64, maxWidth: 140)
        }
        .onChange(of: entry) { _, text in
          if !text.isEmpty || days != 0 { days = Int(text).flatMap { (1...36500).contains($0) ? $0 : nil } ?? -1 }
        }
      } footer: {
        PreferenceNote(words("原声到期后清除，已保存的文字和主动记住的熟人声纹会保留。快到期的未转写录音可单独多留 7 天。已延期的片段按较晚的日期清除。",
                             "Saved text and voices you chose to remember remain when audio expires. You can keep untranscribed audio 7 more days when it’s about to expire. For extended clips, the later date applies."))
      }
      if days >= 0 && days != phone.book.days {
        Button(words("保存", "Save")) {
          let date = Date(), proposed = days
          Task {
            do {
              let impact = try await phone.impact(days: proposed, at: date)
              guard days == proposed else { return }
              if impact.count == 0 { phone.retain(days: proposed, at: date, approved: impact) }
              else { preview = RemovalPreview(impact: impact, date: date, days: proposed) }
            } catch { phone.report(error) }
          }
        }
      }
    }
    .scrollContentBackground(.hidden).page(words("原始音频保留", "Keep original audio"))
    .confirmationDialog(words("缩短原声保留时间？", "Shorten audio retention?"),
                        isPresented: Binding(get: { preview != nil }, set: { if !$0 { preview = nil } }),
                        titleVisibility: .visible, presenting: preview) { value in
      Button(words("清除并保存", "Delete and save"), role: .destructive) {
        phone.retain(days: value.days, at: value.date, approved: value.impact)
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { value in
      let total = value.impact.count
      let pending = value.impact.withoutText
      let deleted = total == 1 ? "1 audio clip will be deleted." : "\(total) audio clips will be deleted."
      if pending > 0 {
        let warning = pending == 1 ? "1 has no saved transcript." : "\(pending) have no saved transcript."
        SwiftUI.Text(words("会删除 \(total) 段原声，其中 \(pending) 段还没有保存文字。主动记住的熟人声纹会保留。",
                           "\(deleted) \(warning) Voices you chose to remember will stay."))
      } else {
        SwiftUI.Text(words("会删除 \(total) 段原声，已保存的文字和主动记住的熟人声纹会保留。",
                           "\(deleted) Transcripts and voices you chose to remember will stay."))
      }
    }
  }
}
