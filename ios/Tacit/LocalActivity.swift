import SwiftUI

// A grouped row can contain several originals, even at the same instant.
// Keep the identity behind the confirmation, not the row's current position.
struct ConversationRemoval {
  let id: UUID
  let message: String

  init(_ talk: Conversation, connected: Bool) {
    id = talk.id
    let watch = talk.watchRecording != nil
    let source = watch ? "Apple Watch" : "iPhone"
    let start = talk.start.sentenceClock(includingDate: true)
    let identity: String
    if Calendar.current.isDate(talk.start, inSameDayAs: talk.end) {
      identity = source + " · " + start
    } else {
      let end = talk.end.sentenceClock(includingDate: true)
      identity = source + "\n" + words("从 \(start)\n至 \(end)", "From \(start)\nto \(end)")
    }
    let local = talk.lines.contains(where: \.hasAudio)
      ? words("本机的原声和文字将永久删除。", "Audio and text on this iPhone will be permanently deleted.")
      : words("本机的文字将永久删除。", "Text on this iPhone will be permanently deleted.")
    let sync = connected ? words("同步后，电脑上对应的文字也会删除。",
                                 "Sync will also delete the matching text on your computer.") : nil
    let other = watch ? words("若手表仍有副本，请在表上另行删除。",
                              "If a copy remains on the watch, delete it there separately.") : nil
    let linked = talk.linkedMedia?.isEmpty == false ?
      words("已关联的资料仍保留在时间线。", "Linked media will remain on the timeline.") : nil
    message = [identity, local, linked, sync, other].compactMap { $0 }.joined(separator: "\n")
  }
}

extension View {
  func confirmConversationRemoval(_ selection: Binding<ConversationRemoval?>,
                                  delete: @escaping (UUID) -> Void) -> some View {
    // Compact popovers can omit the cancel action and leave only Delete.
    alert(words("删除这场对话？", "Delete this conversation?"),
          isPresented: Binding(get: { selection.wrappedValue != nil },
                               set: { if !$0 { selection.wrappedValue = nil } }),
          presenting: selection.wrappedValue) { item in
      Button(words("取消", "Cancel"), role: .cancel) {}
      Button(words("删除", "Delete"), role: .destructive) { delete(item.id) }
    } message: { item in
      SwiftUI.Text(item.message)
    }
  }
}

extension Library {
  func updateActivity(_ observed: Conversation, description: String?, pinned: Bool) throws {
    guard let i = talks.firstIndex(where: { $0.id == observed.id }) else { throw LocalError.changed }
    var current = talks[i]
    try SegmentLedger.requireUnlocked(Set(current.lines.map(\.id)), vault: vault)
    guard current.lines.map(\.id) == observed.lines.map(\.id),
          current.intelligenceVersion == observed.intelligenceVersion,
          current.activityDescription == observed.activityDescription, current.pinned == observed.pinned,
          current.lines.contains(where: { $0.hasPublishedText(admitted: current.admitted) }) else { throw LocalError.changed }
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
  @State private var deletion: ConversationRemoval?

  func body(content: Content) -> some View {
    content
      .contextMenu {
        if talk.lines.contains(where: { $0.hasPublishedText(admitted: talk.admitted) }) {
          Button {
            draft = talk.activityDescription ?? phone.intelligenceSummary(talk)?.summary ?? talk.excerpt ?? ""
            editing = true
          } label: { Label(words("改写描述", "Edit description"), systemImage: "pencil") }
          Button { save(talk.activityDescription, pinned: talk.pinned != true) } label: {
            Label(talk.pinned == true ? words("取消重点", "Remove highlight") : words("标为重点", "Highlight"),
                  systemImage: talk.pinned == true ? "star.slash" : "star")
          }
        }
        Button(role: .destructive) {
          deletion = ConversationRemoval(talk, connected: phone.connection.name != nil)
        } label: {
          Label(words("删除这场对话…", "Delete conversation…"), systemImage: "trash")
        }
      } preview: {
        ReaderMenuPreview(text: talk.activityDescription ?? phone.intelligenceSummary(talk)?.title ??
          talk.excerpt ?? talk.preview ?? talk.timeSpan)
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
      .confirmConversationRemoval($deletion) { id in
        Task { _ = await phone.delete(.conversation(id)) }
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
