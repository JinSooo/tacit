import SwiftUI

/// Keep the confirmation on a stable host. A Menu item leaves the hierarchy
/// as soon as it is selected.
struct TranscriptRetention: ViewModifier {
  @Environment(Phone.self) private var phone
  let talk: Conversation
  @Binding var confirming: Bool

  func body(content: Content) -> some View {
    content
      .confirmationDialog(words("撤下这段？", "Remove this conversation from summaries?"),
                          isPresented: $confirming, titleVisibility: .visible) {
        Button(words("撤下", "Remove from summaries"), role: .destructive) {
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
