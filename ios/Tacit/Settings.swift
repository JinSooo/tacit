import SwiftUI

struct PreferenceLabel: View {
  let text: String
  let symbol: String
  @ScaledMetric(relativeTo: .body) private var iconWidth: CGFloat = 22

  init(_ text: String, _ symbol: String) {
    self.text = text
    self.symbol = symbol
  }

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      Image(systemName: symbol)
        .font(.body.weight(.regular))
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .foregroundStyle(Paper.text).frame(width: min(iconWidth, 34))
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
  @State private var recent = false
  @State private var minutes = 15

  var body: some View {
    Form {
      Section {
        Toggle(isOn: Binding(get: { phone.canStopRecording }, set: phone.setRecording)) {
          HStack(spacing: 8) {
            if !typeSize.isAccessibilitySize { RecordingSignal(status: phone.status) }
            VStack(alignment: .leading, spacing: 4) {
              SwiftUI.Text(words("录音", "Recording")).foregroundStyle(Paper.ink)
              if phone.canStopRecording || phone.status.needsAttention {
                SwiftUI.Text(phone.status.message).font(.footnote)
                  .foregroundStyle(phone.status.needsAttention ? Paper.warning : Paper.muted)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
          }
        }.disabled(!phone.ready || phone.restoringAudio)
        if phone.status == .denied {
          Button(words("在系统设置中允许麦克风", "Allow microphone in Settings")) {
            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
          }
        }
      } footer: {
        VStack(alignment: .leading, spacing: 4) {
          PreferenceNote(phone.canStopRecording
            ? words("锁屏时仍会录音。通话等中断会暂停录音，重新打开 Tacit 时会尝试恢复。",
                    "Recording continues while locked. Calls can interrupt it. Reopen Tacit to try resuming.")
            : words("开始录音前，请征得在场人员同意。", "Get everyone’s consent before recording."))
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
          PreferenceLabel(words("微信导入", "Import from WeChat"), "bubble.left.and.bubble.right")
        }
      }

      Section {
        NavigationLink { CloudSpeechPage() } label: {
          PreferenceLabel(words("转写方式", "Transcription service"), "waveform")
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
        Button(words("删除最近录音…", "Delete recent recordings…")) { recent = true }
          .foregroundStyle(Paper.warning)
      }
    }
    .font(Paper.body).scrollContentBackground(.hidden).page(words("设置", "Settings"))
    .onDisappear { phone.stopPlayback() }
    .confirmationDialog(words("撤销声音确认？", "Forget your voice?"), isPresented: $forget, titleVisibility: .visible) {
      Button(words("撤销确认", "Forget voice"), role: .destructive) { phone.forget() }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: {
      SwiftUI.Text(words("保留原声和已存文字，未入库的短句会消失。", "Saved transcripts and audio remain. Unpublished previews disappear."))
    }
    .sheet(isPresented: $recent) {
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          SwiftUI.Text(words("删除最近录音", "Delete recent recordings")).font(.headline)
          Picker(words("范围", "Time range"), selection: $minutes) {
            ForEach([15, 60, 180], id: \.self) { value in
              SwiftUI.Text(words("\(value) 分钟", "\(value) min")).tag(value)
            }
          }.pickerStyle(.segmented)
          SwiftUI.Text(words("删除本机最近 \(minutes) 分钟内的录音和文字，包括正在录的部分和跨过起点的整句，无法恢复。",
                     "Permanently delete audio and text from the last \(minutes) minutes, including ongoing recording and phrases crossing the start time."))
            .foregroundStyle(Paper.text).font(Paper.body)
          if phone.connection.name != nil {
            SwiftUI.Text(words("同步后也会删除电脑上的对应文字。", "The matching text on the computer will be deleted when synced."))
              .foregroundStyle(Paper.warning).font(.footnote)
          }
          HStack {
            Button(words("取消", "Cancel")) { recent = false }
            Spacer()
            Button(words("删除录音和文字", "Delete audio and text"), role: .destructive) {
              let cutoff = Date().addingTimeInterval(-Double(minutes * 60))
              Task { if await phone.delete(.since(cutoff)) { recent = false } }
            }.tint(Paper.warning)
          }.frame(minHeight: 48)
        }.padding(24)
      }.presentationDetents([.medium, .large])
    }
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
    let count: Int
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
        PreferenceNote(words("到期会清除原声，包括还没转写的录音。已保存的文字会保留。",
                             "Audio expires even if it hasn’t been transcribed. Saved text stays on this iPhone."))
      }
      if days >= 0 && days != phone.book.days {
        Button(words("保存", "Save")) {
          let date = Date(), proposed = days
          Task {
            do {
              let count = try await phone.impact(days: proposed, at: date)
              if count == 0 { phone.retain(days: proposed, at: date, approved: 0) }
              else { preview = RemovalPreview(count: count, date: date, days: proposed) }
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
        phone.retain(days: value.days, at: value.date, approved: value.count)
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { value in
      SwiftUI.Text(words("会删除 \(value.count) 段原声，包括未转写的录音，已保存的文字会保留。", "\(value.count) audio clips will be deleted, including untranscribed audio. Saved text remains."))
    }
  }
}
