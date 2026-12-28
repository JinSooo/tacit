import CollectorCore
import SwiftUI

/// Only the selected visible text may leave this view. Never include IDs, titles,
/// timestamps, raw revisions, participants' hidden labels or local audio files.
struct ConversationShare {
  let brief: String
  let hasSummary: Bool
  let readable: String

  init?(_ detail: ConversationDetail) {
    guard !["private", "excluded"].contains(detail.state) else { return nil }
    let summary = detail.state == "ready" ? detail.summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" : ""
    let turns = detail.turns.compactMap { turn -> (String, String)? in
      let words = ConversationReading.readable(AttributedString(turn.text), turn: turn)
      let text = String(words.characters).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { return nil }
      return (turn.displaySpeaker().name, text)
    }
    guard let preview = summary.isEmpty ? turns.first?.1 : summary else { return nil }
    brief = preview
    hasSummary = !summary.isEmpty
    readable = turns.map { name, text in
      name.isEmpty ? text : name + L10n.text(zh: "：", en: ": ") + text
    }.joined(separator: "\n\n")
  }
}

struct ConversationSharePreview: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  let recordID: String
  let detail: ConversationDetail
  @State private var share: ConversationShare?
  @State private var failed = false
  @State private var whole = false

  var body: some View {
    VStack(alignment: .leading, spacing: 20) {
      Text(L10n.text(zh: "分享预览", en: "Share preview")).font(.system(size: TextSize.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
      if let share {
        let payload = whole ? share.readable : share.brief
        if !share.readable.isEmpty {
          Picker(L10n.text(zh: "分享内容", en: "Content"), selection: $whole) {
            Text(share.hasSummary ? L10n.text(zh: "仅摘要", en: "Summary") : L10n.text(zh: "仅第一段", en: "First paragraph")).tag(false)
            Text(L10n.text(zh: "整场对话", en: "Full conversation")).tag(true)
          }.viewerSegments().labelsHidden()
        }
        ScrollView {
          Text(verbatim: payload)
            .readingText().textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minHeight: 90, maxHeight: 300)
        HStack {
          Spacer()
          close
          ShareLink(item: payload) { Text(L10n.text(zh: "分享…", en: "Share…")) }
            .buttonStyle(.accent)
        }
      } else {
        if failed {
          Text(L10n.text(zh: "对话已变化或暂时无法核对，请重新打开。", en: "The conversation changed or couldn't be verified. Reopen it to try again."))
        } else {
          DelayedProgress()
        }
        HStack { Spacer(); close }
      }
    }
    .padding(24)
    .frame(width: 520)
    .task {
      // Re-read the current revisions and permissions instead of sharing a stale
      // reading cache. Never expand the preview if the record changes while open.
      let binding = store.api.currentBinding
      guard binding != nil, store.canReadLiveProjectEvidence,
            let live = try? await store.dataSource.conversation(recordID),
            live == detail, let content = ConversationShare(live),
            binding == store.api.currentBinding, !Task.isCancelled else { failed = true; return }
      share = content
    }
    .onChange(of: store.contentKey) { dismiss() }
    .onChange(of: detail) { dismiss() }
  }

  private var close: some View {
    Button(L10n.cancel) { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(.neutral)
  }
}
