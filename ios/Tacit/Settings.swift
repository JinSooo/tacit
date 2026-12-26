import SwiftUI

struct SettingsPage: View {
  @Environment(Phone.self) private var phone
  @Environment(\.openURL) private var openURL
  @AppStorage("appearance") private var appearance = PhoneAppearance.system
  @State private var forget = false
  @State private var recent = false
  @State private var minutes = 15

  var body: some View {
    Form {
      Section {
        Toggle(isOn: Binding(get: { phone.canStopRecording }, set: phone.setRecording)) {
          VStack(alignment: .leading, spacing: 4) {
            SwiftUI.Text(words("录音", "Recording"))
            if phone.canStopRecording {
              SwiftUI.Text(phone.status.message).font(.footnote)
                .foregroundStyle(phone.status == .recording ? Paper.accent : Paper.warning)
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
          SwiftUI.Text(phone.canStopRecording ? words("允许锁屏录音。电话等中断期间会暂停，重新打开应用时会尝试恢复。", "Allows recording while locked. Calls may interrupt recording. Reopening the app retries it.")
               : words("开始录音前，请征得在场人员同意。", "Get everyone’s consent before recording."))
          if !phone.canStopRecording, let notice = phone.downloadNotice { SwiftUI.Text(notice) }
        }.foregroundStyle(Paper.muted)
      }

      Section {
        NavigationLink {
          ConnectionPage()
        } label: {
          LabeledContent(words("连接电脑", "Connect computer"), value: phone.connection.name ?? words("未连接", "Not connected"))
        }
        NavigationLink(words("手机对话总结", "Conversation summaries")) { IntelligenceSettingsPage() }
        NavigationLink(words("微信导入", "Import from WeChat")) { WeChatImportPage() }
      }

      Section(words("语音转写", "Transcription")) {
        NavigationLink(words("转写方式", "Transcription service")) { CloudSpeechPage() }
        if phone.book.confirmed {
          Button(words("撤销“我”的声音确认…", "Forget my voice…")) { forget = true }
            .foregroundStyle(Paper.warning)
        } else if let candidate = phone.book.candidate {
          ConfirmVoice(voice: candidate)
        } else {
          SwiftUI.Text(words("等录到足够的发言，再请你确认自己的声音。", "You’ll be asked to confirm your voice after enough speech is recorded."))
            .foregroundStyle(Paper.muted)
        }
      }

      Section {
        NavigationLink {
          RetentionPage(days: phone.book.days)
        } label: {
          LabeledContent(words("原始音频保留", "Keep original audio"), value: duration(phone.book.days))
        }
      } header: { SwiftUI.Text(words("本机数据", "On this iPhone")) }
      footer: {
        SwiftUI.Text(words("原声到期后，已保存的转写文字仍会保留。", "Saved transcripts remain after the audio expires."))
          .foregroundStyle(Paper.muted)
      }

      StorageSettingsSections()

      Section {
        Picker(words("外观", "Appearance"), selection: $appearance) {
          ForEach(PhoneAppearance.allCases, id: \.self) { value in
            SwiftUI.Text(value.label).tag(value)
          }
        }
        NavigationLink(words("运行状况", "App health")) { PhoneDiagnostics() }
        NavigationLink(words("隐私政策", "Privacy policy")) { PrivacyPage() }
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
              if days == value { Image(systemName: "checkmark") }
            }
          }
        }
        TextField(words("自定义天数", "Custom number of days"), text: $entry)
          .keyboardType(.numberPad)
          .onChange(of: entry) { _, text in
            if !text.isEmpty || days != 0 { days = Int(text).flatMap { (1...36500).contains($0) ? $0 : nil } ?? -1 }
          }
      } footer: {
        SwiftUI.Text(words("到期会清除原声，包括还没转写的录音。", "Expired audio is removed, including untranscribed recordings."))
          .foregroundStyle(Paper.muted)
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
