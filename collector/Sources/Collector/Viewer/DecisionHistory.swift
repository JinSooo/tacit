import CollectorCore
import SwiftUI

struct DecisionHistoryRequest: Sendable {
  let thread: String
  var fact: String?
  var record: String?
  var offset: Int?
}

struct DecisionHistoryResponse: Decodable, Sendable {
  struct Evidence: Decodable, Sendable {
    let kind: String
    let id: String?
    let text: String
    let nextOffset: Int?

    var label: String {
      switch kind {
      case "proposal": L10n.text(zh: "原提议", en: "Original proposal")
      case "confirmation": L10n.text(zh: "确认原话", en: "Original confirmation")
      case "quote": L10n.text(zh: "决定原话", en: "Original words")
      default: L10n.text(zh: "依据原文", en: "Supporting record")
      }
    }
  }

  struct OriginalPage: Decodable, Sendable {
    let text: String
    let nextOffset: Int?
  }

  struct Side: Decodable, Sendable {
    let text: String?
    let at: String
    let evidence: [Evidence]
  }

  struct History: Decodable, Sendable {
    let previous: Side
    let current: Side
    let reason: String?
  }

  let factIds: [String]?
  let history: History?
  let record: OriginalPage?
}

struct DecisionHistoryDisclosure: View {
  @Environment(\.readingScale) private var readingScale
  let thread: String
  let fact: String
  let checkedAt: Date
  var revealPrevious = false
  @State private var choice: Bool?
  private var expanded: Bool { choice ?? revealPrevious }
  @State private var unavailable = false

  var body: some View {
    Group {
      if !unavailable {
        DisclosureGroup(isExpanded: Binding(get: { expanded }, set: { choice = $0 })) {
          if expanded {
            DecisionHistoryContent(thread: thread, fact: fact) {
              choice = false
              unavailable = true
            }
          }
        } label: {
          Text(L10n.text(zh: "此前怎么定的", en: "Previous decision"))
        }
        .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        .padding(.top, 4)
      }
    }
    .onChange(of: checkedAt) { _, _ in unavailable = false }
  }
}

private struct DecisionHistoryContent: View {
  @Environment(\.readingScale) private var readingScale
  let thread: String
  let fact: String
  let withdraw: () -> Void
  @Environment(ViewerStore.self) private var store
  @State private var loaded: (revision: Int, history: DecisionHistoryResponse.History)?

  var body: some View {
    Group {
      if let loaded, loaded.revision == store.revision, store.canReadLiveProjectEvidence {
        VStack(alignment: .leading, spacing: 12) {
          side(loaded.history.previous, label: L10n.text(zh: "上一次决定", en: "Previous decision"))
          side(loaded.history.current, label: L10n.text(zh: "当前决定", en: "Current decision"))
          if let reason = loaded.history.reason {
            Text(L10n.text(zh: "变更原因", en: "Reason for the change")).foregroundStyle(Palette.muted)
            Text(reason).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          }
        }
        .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
        .padding(.vertical, 8)
      } else {
        ProgressView().controlSize(.small).padding(.vertical, 8)
      }
    }
    .task(id: store.revision) {
      let revision = store.revision
      while !Task.isCancelled, store.canReadLiveProjectEvidence {
        let history = try? await store.dataSource.decisionHistory(.init(thread: thread, fact: fact)).history
        guard !Task.isCancelled, revision == store.revision, store.canReadLiveProjectEvidence else { return }
        guard let history else { withdraw(); return }
        loaded = (revision, history)
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }

  private func side(_ side: DecisionHistoryResponse.Side, label: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      if let at = ViewerTime.parse(side.at) {
        Text("\(label) · \(ViewerFormat.dayTitle(at)) \(ViewerFormat.clock(at))").foregroundStyle(Palette.muted)
      } else {
        Text(label).foregroundStyle(Palette.muted)
      }
      if let text = side.text {
        Text(text).font(.system(size: TextSize.scaled(TextSize.body, readingScale))).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      }
      ForEach(Array(side.evidence.enumerated()), id: \.offset) { _, evidence in
        DecisionHistoryOriginal(thread: thread, fact: fact, evidence: evidence, withdraw: withdraw)
          .id(evidence.id)
      }
    }
  }
}

private struct DecisionHistoryOriginal: View {
  let thread: String
  let fact: String
  let evidence: DecisionHistoryResponse.Evidence
  let withdraw: () -> Void
  @Environment(ViewerStore.self) private var store
  @State private var extra = ""
  @State private var nextOffset: Int?
  @State private var loading = false
  @State private var finished = false

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(evidence.label).foregroundStyle(Palette.muted)
      Text(evidence.text + extra).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      if !finished, let record = evidence.id, let offset = nextOffset ?? evidence.nextOffset {
        Button(L10n.text(zh: "继续读原文", en: "Read more")) { load(record, offset: offset) }
          .buttonStyle(.accentLink).disabled(loading)
      }
    }
    .padding(.leading, 12)
    .overlay(alignment: .leading) { Rectangle().fill(Palette.hairline).frame(width: 2) }
  }

  private func load(_ record: String, offset: Int) {
    let revision = store.revision
    loading = true
    Task {
      defer { loading = false }
      let result = try? await store.dataSource.decisionHistory(.init(thread: thread, fact: fact, record: record, offset: offset)).record
      guard revision == store.revision, store.canReadLiveProjectEvidence else { return }
      guard let result else { withdraw(); return }
      extra += result.text
      nextOffset = result.nextOffset
      finished = result.nextOffset == nil
    }
  }
}
