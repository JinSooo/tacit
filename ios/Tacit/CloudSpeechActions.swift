import SwiftUI

struct CloudSpeechActions: View {
  @Environment(Phone.self) private var phone
  let talk: Conversation
  let finding: Bool
  @State private var confirmation: CloudSpeechRework?
  @State private var operation: Task<Void, Never>?
  @State private var message: String?
  @State private var failed = false
  @State private var removingSummary = false

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if operation != nil {
        HStack {
          ProgressView()
          SwiftUI.Text(words("正在重新转写…", "Transcribing again…")).foregroundStyle(Paper.muted)
          Spacer()
          Button { operation?.cancel() } label: {
            SwiftUI.Text(words("取消", "Cancel")).frame(minHeight: 48).contentShape(Rectangle())
          }
        }
      } else if !finding {
        let redo = talk.lines.contains(where: talk.mayRedoSpeech)
        let restore = talk.lines.contains(where: { talk.speechReadingText(for: $0) != nil })
        let removable = talk.isPrivate != true && talk.excludedFromSummary != true
        if redo || restore || removable {
          Menu {
            if redo {
              Button(action: prepare) { Label(words("重新转写…", "Transcribe again…"), systemImage: "waveform") }
            }
            if restore {
              Button(action: undo) { Label(words("恢复转写原稿", "Restore original transcript"), systemImage: "arrow.uturn.backward") }
            }
            if removable {
              if redo || restore { Divider() }
              Button(role: .destructive) { removingSummary = true } label: {
                Label(words("撤下这段…", "Remove from summaries…"), systemImage: "text.badge.minus")
              }
            }
          } label: {
            ActionIcon(name: "ellipsis.circle", label: words("更多对话操作", "More conversation actions")).foregroundStyle(Paper.text)
          }
          .accessibilityLabel(words("更多对话操作", "More conversation actions"))
        }
      }
      if let message {
        SwiftUI.Text(message).foregroundStyle(failed ? Paper.warning : Paper.muted)
      }
    }
    .font(.footnote)
    .layoutValue(key: TrailingTranscriptMenu.self, value: message == nil && operation == nil && !finding)
    .modifier(TranscriptRetention(talk: talk, confirming: $removingSummary))
    .confirmationDialog(words("重新转写这场对话？", "Transcribe this conversation again?"),
                        isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }),
                        titleVisibility: .visible, presenting: confirmation) { plan in
      Button(words("在本机重新转写", "Transcribe on this iPhone")) { start(plan, cloud: false) }
      if let provider = plan.provider {
        Button(words("上传至\(provider.label)转写", "Upload to \(provider.label)")) { start(plan, cloud: true) }
      }
      Button(words("取消", "Cancel"), role: .cancel) {}
    } message: { plan in
      let explanation = plan.provider != nil && plan.cloudLines.count < plan.lines.count
        ? words("云端只转写可上传的句子。要一起转写轻声片段，请选「在本机重新转写」。",
                "Cloud transcription skips quiet clips. Choose “Transcribe on this iPhone” to include them.")
        : words("有原声且未手改的句子会重新转写，结果用于可读版。",
                "Unedited sentences with original audio will be transcribed again for the reading view.")
      SwiftUI.Text([explanation, phone.downloadNotice].compactMap { $0 }.joined(separator: "\n"))
    }
  }

  private func prepare() {
    guard let library = phone.library else { return }
    message = nil
    let selected = talk
    Task {
      do { confirmation = try await library.prepareSpeechRework(selected) }
      catch { report(error) }
    }
  }

  private func start(_ plan: CloudSpeechRework, cloud: Bool) {
    guard operation == nil, let library = phone.library else { return }
    message = nil
    operation = Task {
      defer { operation = nil }
      do {
        if !cloud {
          do { try await phone.prepareSpeech() }
          catch {
            failed = true
            message = words("语音模型还没下载完成。请检查网络与剩余空间后重试，原稿已保留。",
                            "Speech models are incomplete. Check your connection and free space, then try again. The original was kept.")
            return
          }
          try Task.checkCancellation()
        }
        let count = try await library.reworkSpeech(plan, cloud: cloud)
        await phone.refresh()
        failed = false
        message = count == 0 ? words("转写结果没有变化。", "The transcript is unchanged.")
          : words("已更新可读版。", "The reading view was updated.")
      } catch is CancellationError {
        failed = false
        message = words("已取消重新转写。", "Transcription canceled.")
      } catch { report(error) }
    }
  }

  private func undo() {
    guard let library = phone.library else { return }
    let observed = talk
    Task {
      do {
        try await library.undoSpeechRework(observed)
        message = nil
        await phone.refresh()
      } catch { report(error) }
    }
  }

  private func report(_ error: Error) {
    failed = true
    if case LocalError.changed = error {
      message = words("这场对话或转写设置已变化，请重新确认。", "The conversation or transcription settings changed. Review them again.")
    } else {
      message = (error as? CloudSpeechFailure)?.message ??
        words("未能重新转写，已保留原稿。", "Couldn’t transcribe again. The original was kept.")
    }
  }
}
