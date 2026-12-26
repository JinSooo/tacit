import SwiftUI

struct TranscriptRetention: View {
  @Environment(Phone.self) private var phone
  let talk: Conversation
  @State private var confirming = false

  var body: some View {
    if talk.excludedFromSummary == true {
      SwiftUI.Text(words("已退出整理", "Excluded from summaries")).font(.footnote).foregroundStyle(Paper.muted)
    } else if talk.isPrivate != true {
      Button(words("退出整理…", "Exclude from summaries…")) { confirming = true }
        .confirmationDialog(words("让这场对话退出整理？", "Exclude this conversation?"),
                            isPresented: $confirming, titleVisibility: .visible) {
          Button(words("退出整理", "Exclude"), role: .destructive) {
            Task {
              guard let library = phone.library else { return }
              do {
                try await library.excludeFromSummary(talk.id)
                await phone.refresh()
                await phone.connection.sync(phone, retry: true)
              } catch { phone.report(error) }
            }
          }
          Button(words("取消", "Cancel"), role: .cancel) {}
        } message: {
          SwiftUI.Text(words("原声和原文保留，撤下已有总结，以后不再整理。已连接的电脑也会收到这个变更。此操作无法撤销。",
                           "Audio and transcripts remain. Summaries are withdrawn and won’t be regenerated. This also applies to the paired computer. This can’t be undone."))
        }
    }
  }
}
