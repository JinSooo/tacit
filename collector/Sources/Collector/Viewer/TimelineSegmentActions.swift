import SwiftUI
import CollectorCore

/// The backend uses its own day and the whole segment, even when the viewer
/// shows only one local day or has yet to load the original records.
struct SegmentActionTarget: Equatable {
  let date: String
  let item: DayDiary.Item
  let recordIDs: [String]
  let binding: HubBinding.Route

  init?(_ item: DayDiary.Item, on day: String, binding: HubBinding.Route) {
    guard item.start != nil, let ids = item.recordIds, !ids.isEmpty,
          Set(ids).count == ids.count else { return nil }
    self.date = item.canonicalDate ?? day
    self.item = item
    self.recordIDs = ids
    self.binding = binding
  }

  var path: String { "/v1/days/\(date)/segments/\(item.id)" }
  var body: [String: Any] { ["t_start": item.tStart, "record_ids": recordIDs] }
  func operation(_ name: String) -> HubAPI.DeviceOperation {
    .init(name, ["date": .string(date), "id": .string(item.id)])
  }

  func updated(in diary: DayDiary?) -> Self? {
    guard let diary, diary.date == date else { return nil }
    let drafts = (diary.drafts ?? []).map(\.item)
    let draftIDs = Set(drafts.map(\.id))
    let formal = (diary.detail?.items ?? []).filter { !draftIDs.contains($0.id) }
    let originals = Set(recordIDs)
    let related = (drafts + formal).filter { !originals.isDisjoint(with: $0.recordIds ?? []) }
    guard related.count == 1, let current = related.first,
          current.id == item.id || originals.isSubset(of: current.recordIds ?? []),
          let next = Self(current, on: date, binding: binding),
          current.id != item.id || current.start != item.start || Set(next.recordIDs) != originals else { return nil }
    return next
  }
}

struct SegmentActionRequest: Identifiable {
  enum Action {
    case rewrite, delete

    var openEvent: DiagnosticButton { self == .rewrite ? .openSegmentRewrite : .openSegmentDeletion }
    var confirmEvent: DiagnosticButton { self == .rewrite ? .confirmSegmentRewrite : .confirmSegmentDeletion }
  }

  let id = UUID()
  let action: Action
  let target: SegmentActionTarget
}

extension ViewerStore {
  var segmentActionBinding: HubBinding.Route? {
    canManageBackend ? recentDeletionBinding : nil
  }

  func openSegmentAction(_ action: SegmentActionRequest.Action, item: DayDiary.Item, on day: Date) {
    guard segmentActionRequest == nil, let binding = segmentActionBinding,
          let target = SegmentActionTarget(item, on: TimelineDay.key(day), binding: binding) else { return }
    noteDiagnosticButton(action.openEvent)
    segmentActionRequest = .init(action: action, target: target)
  }

  func closeSegmentAction(notice: String? = nil) {
    guard segmentActionRequest != nil else { return }
    segmentActionNotice = notice
    segmentActionRequest = nil
  }

  func reloadSegmentDay(_ target: SegmentActionTarget) async throws -> DayDiary? {
    if let adaptive = dataSource as? AdaptiveViewerDataSource {
      return try await adaptive.reloadSegmentDay(target.date, on: target.binding)
    }
    return try await api.canonicalDiary(target.date, on: target.binding)
  }
}

/// Both entry points present the same sheet. Its snapshot survives row reloads,
/// including when organizing gives the activity a different row identity.
struct SegmentActionSheet: View {
  let request: SegmentActionRequest
  @Environment(ViewerStore.self) private var store
  @State private var target: SegmentActionTarget
  @State private var text: String
  @State private var busy = false
  @State private var changed = false
  @State private var needsReload = false
  @State private var error: String?

  init(request: SegmentActionRequest) {
    self.request = request
    _target = State(initialValue: request.target)
    _text = State(initialValue: request.target.item.description)
  }

  private var isRewrite: Bool { request.action == .rewrite }
  private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var current: Bool { store.segmentActionRequest?.id == request.id }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(isRewrite ? L10n.rewriteSegment : L10n.deleteThisActivitysRecords)
        .font(.system(size: TextSize.title, weight: .semibold))
      if changed {
        Text(L10n.segmentChanged).foregroundStyle(Palette.muted)
      }
      Text(target.item.title).fontWeight(.medium)
      if !isRewrite || changed, !target.item.description.isEmpty {
        Text(target.item.description).foregroundStyle(Palette.muted)
      }
      if isRewrite {
        TextEditor(text: $text)
          .font(.system(size: TextSize.body))
          .scrollContentBackground(.hidden).padding(8).card(Radius.control).frame(height: 121)
          .accessibilityLabel(L10n.activityDescription).disabled(busy)
      } else {
        Text(L10n.deletingActivityRecords(target.recordIDs.count))
      }
      if let error {
        Text(error).foregroundStyle(Palette.attention)
      }
      HStack {
        Spacer()
        Button(L10n.cancel) { store.closeSegmentAction() }.keyboardShortcut(.cancelAction).disabled(busy)
        if needsReload {
          Button(L10n.retry) {
            busy = true
            error = nil
            Task {
              await reload(target)
              busy = false
            }
          }.disabled(busy)
        } else if isRewrite {
          Button(busy ? L10n.saving : L10n.save, action: confirm)
            .buttonStyle(.accent).keyboardShortcut(.defaultAction)
            .disabled(busy || trimmed.isEmpty || trimmed == target.item.description)
        } else {
          Button(L10n.delete, role: .destructive, action: confirm)
            .tint(Palette.attention).disabled(busy)
        }
      }
    }
    .font(.system(size: TextSize.body))
    .padding(24).frame(width: 480)
    .interactiveDismissDisabled(busy)
  }

  private func confirm() {
    guard current, !busy else { return }
    guard target.binding == store.api.currentBinding else {
      store.closeSegmentAction(notice: L10n.segmentConnectionChanged)
      return
    }
    guard store.segmentActionBinding == target.binding else {
      error = L10n.segmentAccessDenied
      return
    }
    store.noteDiagnosticButton(request.action.confirmEvent)
    let confirmed = target, description = trimmed
    error = nil
    busy = true
    Task { await submit(confirmed, description: description) }
  }

  private func submit(_ confirmed: SegmentActionTarget, description: String) async {
    defer { busy = false }
    do {
      if isRewrite {
        text = try await store.api.correctSegment(confirmed, description: description)
      } else {
        try await store.api.deleteSegment(confirmed)
      }
      store.editHints.recordCompletion(.timeline)
      guard current else { return }
      store.closeSegmentAction()
      if isRewrite { store.refreshContentSoon() }
      else { store.revision += 1 }
    } catch {
      guard current else { return }
      if confirmed.binding != store.api.currentBinding {
        store.closeSegmentAction(notice: L10n.segmentConnectionChanged)
        return
      }
      switch (error as? HubError)?.status {
      case 409:
        await reload(confirmed)
      case 404:
        // The old row is stale even if the follow-up read cannot complete.
        store.revision += 1
        store.closeSegmentAction(notice: L10n.segmentGone)
      case 403:
        self.error = L10n.segmentAccessDenied
      case 429 where !isRewrite:
        self.error = L10n.segmentDeleteLimit
      default:
        self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      }
    }
  }

  private func reload(_ confirmed: SegmentActionTarget) async {
    do {
      let diary = try await store.reloadSegmentDay(confirmed)
      guard current else { return }
      guard confirmed.binding == store.api.currentBinding else {
        store.closeSegmentAction(notice: L10n.segmentConnectionChanged)
        return
      }
      store.refreshContentSoon()
      guard let updated = confirmed.updated(in: diary) else {
        store.closeSegmentAction(notice: L10n.segmentChangedAndClosed)
        return
      }
      target = updated
      changed = true
      needsReload = false
    } catch {
      guard current else { return }
      if confirmed.binding != store.api.currentBinding {
        store.closeSegmentAction(notice: L10n.segmentConnectionChanged)
      } else {
        // Keep the edit, but retry the read before accepting any new confirmation.
        self.error = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
        needsReload = true
      }
    }
  }
}
