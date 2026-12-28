import SwiftUI
import CollectorCore

/// The hub selects the record's own assignment. An adjacent segment or a shared
/// directory does not establish membership. A missing or offline link stays hidden.
struct RecordTaskLinks: View {
  let record: String
  var project: String? = nil
  @Environment(ViewerStore.self) private var store
  @Environment(\.readingScale) private var scale
  @State private var link: (key: ViewerStore.ContentKey, thread: String)?

  var body: some View {
    HStack(spacing: 0) {
      if let link, link.key == store.contentKey, store.canReadLiveProjectEvidence {
        FlowLayout(spacing: 16, lineSpacing: 4) {
          Button { store.path.append(.threadStory(link.thread)) } label: {
            HStack(spacing: 6) {
              PhIcon("clock-counter-clockwise", size: TextSize.scaled(14, scale)).accessibilityHidden(true)
              Text(L10n.taskHistory)
            }
          }
          Button {
            store.path.append(.thread(link.thread, anchor: .init(record: record, project: project)))
          } label: {
            HStack(spacing: 6) {
              PhIcon("list-bullets", size: TextSize.scaled(14, scale)).accessibilityHidden(true)
              Text(L10n.text(zh: "决定与依据", en: "Decisions and evidence"))
            }
          }
        }
        .buttonStyle(.accentLink).font(.system(size: TextSize.scaled(TextSize.meta, scale)))
      }
    }
    .task(id: store.canReadLiveProjectEvidence ? store.contentKey : nil) {
      let key = store.contentKey
      link = nil
      while !Task.isCancelled, store.canReadLiveProjectEvidence {
        let result = try? await store.whileCurrent { try await store.dataSource.timelineLocation(record: record) }
        guard !Task.isCancelled, key == store.contentKey else { return }
        link = result?.threadId.flatMap { $0.isEmpty ? nil : (key, $0) }
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }
}

extension Evidence {
  var readableInTask: Bool { !id.isEmpty && sensitivity != "private" && syncPreview != true }
}

struct DecisionAnchor: Hashable {
  let record: String
  var project: String? = nil

  struct Target: Equatable {
    let id: String
    let previous: Bool
  }

  /// 原文要同时在可读索引和这件事的明确依据里。相同的标题、同项目或只参加过活动都不算。
  func target(thread: String, projectId: String?, live: [Fact], index: EntityDetail, history: Set<String>) -> Target? {
    guard !thread.isEmpty, index.id == thread, index.projectId == projectId, project == nil || project == projectId,
          index.records?.contains(where: { $0.id == record && $0.readableInTask }) == true else { return nil }
    func owned(_ fact: Fact) -> Bool { fact.threadId == thread && fact.projectId == projectId }
    let facts = (index.facts ?? []).filter(owned)
    let decisions = live.filter { owned($0) && $0.kind == "decision" && $0.isLive }
    let visible = Set(decisions.map(\.id))
    let current = facts.filter { $0.isLive && $0.kind == "decision" && visible.contains($0.id) }
    let confirmed = Set(current.map(\.id))
    let previous = facts.filter { old in
      guard let next = old.supersededBy, next != old.id, confirmed.contains(next) else { return false }
      return old.invalidAt != nil && ["decision", "rejected"].contains(old.kind)
    }
    let matches = (current + previous).filter { $0.evidence.contains(record) }
    guard matches.count == 1, let match = matches.first else { return nil }
    if let next = match.supersededBy {
      guard history.contains(next), previous.filter({ $0.supersededBy == next }).count == 1 else { return nil }
      return .init(id: next, previous: true)
    }
    guard decisions.contains(where: { $0.id == match.id && $0.evidence.contains(record) }) else { return nil }
    return .init(id: match.id, previous: false)
  }
}

enum RecordFollowUp {
  /// Show material to check, never interpret an activity or an open task as a delivery.
  static func after(supporting ids: [String], among rows: [Evidence]) -> [Evidence]? {
    let required = Set(ids)
    let visible = rows.filter(\.readableInTask)
    let support = visible.filter { required.contains($0.id) }
    guard !required.isEmpty, support.count == required.count, Set(support.map(\.id)) == required else { return nil }
    var since = Date.distantPast
    for row in support {
      guard let at = row.start else { return nil }
      since = max(since, at)
    }
    return visible.compactMap { row -> (Date, Evidence)? in
      guard let at = row.start, at > since else { return nil }
      return (at, row)
    }.sorted { ($0.0, $0.1.id) > ($1.0, $1.1.id) }.map(\.1)
  }
}
