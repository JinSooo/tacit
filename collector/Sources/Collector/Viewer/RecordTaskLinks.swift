import SwiftUI
import CollectorCore

/// The hub selects the record's own assignment. An adjacent segment or a shared
/// directory does not establish membership. A missing or offline link stays hidden.
struct RecordTaskLinks: View {
  let record: String
  @Environment(ViewerStore.self) private var store
  @Environment(\.readingScale) private var scale
  @State private var link: (key: ViewerStore.ContentKey, thread: String)?

  var body: some View {
    HStack(spacing: 0) {
      if let link, link.key == store.contentKey, store.canReadLiveProjectEvidence {
        HStack(spacing: 16) {
          Button(L10n.taskHistory) { store.path.append(.threadStory(link.thread)) }
          Button(L10n.text(zh: "决定与依据", en: "Decisions and evidence")) { store.path.append(.thread(link.thread)) }
        }
        .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, scale)))
      }
    }
    .task(id: store.contentKey) {
      let key = store.contentKey
      guard store.canReadLiveProjectEvidence else { link = nil; return }
      let result = try? await store.whileCurrent { try await store.dataSource.timelineLocation(record: record) }
      guard !Task.isCancelled, key == store.contentKey else { return }
      link = result?.threadId.map { (key, $0) }
    }
  }
}

enum RecordFollowUp {
  /// Show material to check, never interpret an activity or an open task as a delivery.
  static func after(supporting ids: [String], among rows: [Evidence]) -> [Evidence] {
    let required = Set(ids)
    let support = rows.filter { required.contains($0.id) && $0.start != nil }
    guard Set(support.map(\.id)) == required, let since = support.compactMap(\.start).max() else { return [] }
    let candidates = rows.filter { !required.contains($0.id) && ($0.start ?? .distantPast) > since }
    return Array(candidates.sorted { ($0.start ?? .distantPast) > ($1.start ?? .distantPast) }.prefix(3))
  }
}
