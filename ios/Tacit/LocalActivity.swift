import SwiftUI

extension Library {
  func updateActivity(_ observed: Conversation, description: String?, pinned: Bool) throws {
    guard let i = talks.firstIndex(where: { $0.id == observed.id }) else { throw LocalError.changed }
    var current = talks[i]
    try SegmentLedger.requireUnlocked(Set(current.lines.map(\.id)), vault: vault)
    guard current.lines.map(\.id) == observed.lines.map(\.id),
          current.intelligenceVersion == observed.intelligenceVersion,
          current.activityDescription == observed.activityDescription, current.pinned == observed.pinned,
          !current.transcript.isEmpty else { throw LocalError.changed }
    let raw = (description ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard raw.isEmpty || TranscriptEdit.validText(raw) != nil else { throw TranscriptEditError.invalidText }
    current.activityDescription = raw.isEmpty ? nil : StorageLine.redact(raw)
    current.pinned = pinned
    try vault.put(current, current.key)
    talks[i] = current
  }
}

struct ActivityControls: ViewModifier {
  @Environment(Phone.self) private var phone
  let talk: Conversation
  @State private var editing = false
  @State private var draft = ""
  @State private var deletion = false

  func body(content: Content) -> some View {
    content
      .contextMenu {
        if !talk.transcript.isEmpty {
          Button {
            draft = talk.activityDescription ?? phone.intelligenceSummary(talk)?.summary ?? talk.excerpt ?? ""
            editing = true
          } label: { Label(words("改写描述", "Edit description"), systemImage: "pencil") }
          Button { save(talk.activityDescription, pinned: talk.pinned != true) } label: {
            Label(talk.pinned == true ? words("取消重点", "Remove highlight") : words("标为重点", "Highlight"),
                  systemImage: talk.pinned == true ? "star.slash" : "star")
          }
        }
        Button(role: .destructive) { deletion = true } label: {
          Label(words("删除这场对话…", "Delete conversation…"), systemImage: "trash")
        }
      }
      .alert(words("改写本机描述", "Edit local description"), isPresented: $editing) {
        TextField(words("描述", "Description"), text: $draft)
        Button(words("保存", "Save")) { save(draft, pinned: talk.pinned == true) }
          .disabled(TranscriptEdit.validText(draft) == nil)
        if talk.activityDescription != nil {
          Button(words("恢复默认", "Use default")) { save(nil, pinned: talk.pinned == true) }
        }
        Button(words("取消", "Cancel"), role: .cancel) {}
      }
      .confirmationDialog(words("删除整场对话的原声和文字？", "Delete all audio and text in this conversation?"),
                          isPresented: $deletion, titleVisibility: .visible) {
        Button(words("删除", "Delete"), role: .destructive) {
          Task { _ = await phone.delete(.conversation(talk.id)) }
        }
        Button(words("取消", "Cancel"), role: .cancel) {}
      } message: {
        SwiftUI.Text(phone.connection.name == nil ? words("删除后无法恢复。", "This can’t be undone.") :
          words("同步时会一并删除电脑上的对应记录，无法恢复。", "Synced copies on the computer will also be deleted. This can’t be undone."))
      }
  }

  private func save(_ text: String?, pinned: Bool) {
    guard let library = phone.library else { return }
    Task {
      do {
        try await library.updateActivity(talk, description: text, pinned: pinned)
        await phone.refresh()
      } catch { phone.report(error) }
    }
  }
}
