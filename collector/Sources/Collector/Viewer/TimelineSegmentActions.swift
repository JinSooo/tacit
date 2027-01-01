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
    guard !item.isMediaGroup, item.start != nil, let ids = item.recordIds, !ids.isEmpty,
          Set(ids).count == ids.count else { return nil }
    self.date = item.canonicalDate ?? day
    self.item = item
    self.recordIDs = ids
    self.binding = binding
  }

  var path: String { "/v1/days/\(date)/segments/\(item.id)" }
  /// The same segment, with the same members, wherever it is listed. A reorganized segment that reuses
  /// the id with other records is not hidden by an earlier deletion.
  var deletionKey: String { Self.deletionKey(date: date, item: item) }
  static func deletionKey(date: String, item: DayDiary.Item) -> String {
    "\(date)|\(item.id)|\(item.tStart)|\((item.recordIds ?? []).joined(separator: ","))"
  }
  var body: [String: Any] {
    ["t_start": item.tStart, "record_ids": recordIDs, "expected_description": item.description]
  }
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
          current.id != item.id || current.start != item.start || Set(next.recordIDs) != originals ||
            current.description != item.description else { return nil }
    return next
  }
}

struct SegmentActionRequest: Identifiable {
  enum Action {
    case rewrite, exclude, delete

    /// 撤下这段以前没有诊断事件，按钮编号是各端共用的登记，这里不新增。
    var openEvent: DiagnosticButton? {
      switch self {
      case .rewrite: .openSegmentRewrite
      case .delete: .openSegmentDeletion
      case .exclude: nil
      }
    }
    var confirmEvent: DiagnosticButton? {
      switch self {
      case .rewrite: .confirmSegmentRewrite
      case .delete: .confirmSegmentDeletion
      case .exclude: nil
      }
    }
  }

  let id = UUID()
  let action: Action
  let target: SegmentActionTarget
  /// Reopened because the segment changed while it was being deleted: confirm the new one.
  var changed = false
}

extension ViewerStore {
  var segmentActionBinding: HubBinding.Route? {
    canManageBackend ? recentDeletionBinding : nil
  }

  func openSegmentAction(_ action: SegmentActionRequest.Action, item: DayDiary.Item, on day: Date) {
    guard segmentActionRequest == nil, let binding = segmentActionBinding,
          let target = SegmentActionTarget(item, on: TimelineDay.key(day), binding: binding) else { return }
    if let event = action.openEvent { noteDiagnosticButton(event) }
    segmentActionRequest = .init(action: action, target: target)
  }

  /// 这一段能不能改写、撤下和删除：要能管这个后台，段也要有开始时刻和不重复的原始记录。
  func offersSegmentActions(_ item: DayDiary.Item, on day: Date) -> Bool {
    guard let binding = segmentActionBinding else { return false }
    return SegmentActionTarget(item, on: TimelineDay.key(day), binding: binding) != nil
  }

  func closeSegmentAction(notice: String? = nil) {
    guard segmentActionRequest != nil else { return }
    segmentActionNotice = notice
    segmentActionRequest = nil
  }

  /// Deleting waits on the backend's write lock, which can take seconds while it organizes. The sheet
  /// closes at once and the segment leaves every list; a failure brings it back with the reason, and a
  /// segment that changed meanwhile reopens the sheet for a fresh confirmation (2026-12-14).
  func startSegmentDeletion(_ target: SegmentActionTarget) {
    let key = target.deletionKey
    deletingSegments.insert(key)
    closeSegmentAction()
    Task { @MainActor in
      do {
        try await api.deleteSegment(target)
        editHints.recordCompletion(.timeline)
        // Keep it hidden: the reread keeps the old page on screen until the new one arrives.
        revision += 1
      } catch {
        deletingSegments.remove(key)
        await segmentDeletionFailed(target, error: error)
      }
    }
  }

  func isDeletingSegment(_ item: DayDiary.Item, on day: Date) -> Bool {
    !deletingSegments.isEmpty
      && deletingSegments.contains(SegmentActionTarget.deletionKey(date: item.canonicalDate ?? TimelineDay.key(day), item: item))
  }

  private func segmentDeletionFailed(_ target: SegmentActionTarget, error: Error) async {
    guard target.binding == api.currentBinding else {
      segmentActionNotice = L10n.segmentConnectionChanged
      return
    }
    switch (error as? HubError)?.status {
    case 409:
      do {
        let diary = try await reloadSegmentDay(target)
        refreshContentSoon()
        guard target.binding == api.currentBinding else {
          segmentActionNotice = L10n.segmentConnectionChanged
          return
        }
        if let updated = target.updated(in: diary), segmentActionRequest == nil {
          segmentActionRequest = .init(action: .delete, target: updated, changed: true)
        } else {
          segmentActionNotice = L10n.segmentChangedAndClosed
        }
      } catch {
        segmentActionNotice = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
      }
    case 404:
      // The old row is stale even if the follow-up read cannot complete.
      revision += 1
      segmentActionNotice = L10n.segmentGone
    case 403: segmentActionNotice = L10n.segmentAccessDenied
    case 429: segmentActionNotice = L10n.segmentDeleteLimit
    default: segmentActionNotice = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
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
    _changed = State(initialValue: request.changed)
  }

  private var isRewrite: Bool { request.action == .rewrite }
  private var isExclude: Bool { request.action == .exclude }
  private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var current: Bool { store.segmentActionRequest?.id == request.id }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(isRewrite ? L10n.rewriteSegmentTitle : isExclude ? L10n.excludeActivityFromSummaries : L10n.deleteThisActivitysRecords)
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
      } else if isExclude {
        Text(L10n.excludingActivityFromSummaries).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true)
      } else {
        Text(L10n.deletingActivityRecords(target.recordIDs.count))
      }
      if let error {
        Text(error).foregroundStyle(Palette.attention)
      }
      HStack {
        Spacer()
        Button(L10n.cancel) { store.closeSegmentAction() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction).disabled(busy)
        if needsReload {
          Button(L10n.retry) {
            busy = true
            error = nil
            Task {
              await reload(target)
              busy = false
            }
          }.buttonStyle(.neutral).disabled(busy)
        } else if isRewrite {
          Button(busy ? L10n.saving : L10n.save, action: confirm)
            .buttonStyle(.accent).keyboardShortcut(.defaultAction)
            .disabled(busy || trimmed.isEmpty || trimmed == target.item.description)
            .disabledWhileComposing()
        } else if isExclude {
          Button(L10n.excludeConfirm, action: confirm)
            .buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(busy)
        } else {
          Button(L10n.delete, role: .destructive, action: confirm)
            .buttonStyle(.neutral).disabled(busy)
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
    if let event = request.action.confirmEvent { store.noteDiagnosticButton(event) }
    if request.action == .delete {
      store.startSegmentDeletion(target)
      return
    }
    let confirmed = target, description = trimmed
    error = nil
    busy = true
    Task { await submit(confirmed, description: description) }
  }

  private func submit(_ confirmed: SegmentActionTarget, description: String) async {
    defer { busy = false }
    do {
      switch request.action {
      case .rewrite:
        text = try await store.api.correctSegment(confirmed, description: description)
      case .exclude:
        guard let day = TimelineDay.date(confirmed.date) else { throw HubError(status: 0, kind: .badResponse) }
        try await store.api.excludeSegment(confirmed.item, on: day, recordIds: confirmed.recordIDs, binding: confirmed.binding)
      case .delete:
        return  // startSegmentDeletion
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

/// 一段的操作，右键菜单、展开后那一行、详细档右侧详情三处同一组、同一顺序（2026-12-11 用户确认）：
/// 这件事的经过 ｜ 改写这段…、撤下这段… ｜ 删除这段…。改写、撤下和删除都走同一个确认框。
struct SegmentContextMenuItems: View {
  @Environment(ViewerStore.self) private var store
  let item: DayDiary.Item
  let day: Date
  var offersThreadStory = false

  var body: some View {
    let story = offersThreadStory ? item.threadId : nil
    let edits = store.offersSegmentActions(item, on: day)
    if let story {
      Button(L10n.taskHistory) { store.path.append(.threadStory(story)) }
      if edits { Divider() }
    }
    if edits {
      Button(L10n.rewriteSegment) { store.openSegmentAction(.rewrite, item: item, on: day) }
      Button(L10n.excludeFromSummaries) { store.openSegmentAction(.exclude, item: item, on: day) }
      Divider()
      Button(role: .destructive) { store.openSegmentAction(.delete, item: item, on: day) } label: {
        Text(L10n.deleteSegment).foregroundStyle(Palette.attention)
      }
    }
  }
}

/// 同一组操作排成一行：只有跳去“这件事的经过”用强调色；改写、撤下是改内容的操作，用暖灰，悬停才变深；
/// 删除放在右端、只染胭脂色文字，和记录详情一样。
struct SegmentActionRow: View {
  @Environment(ViewerStore.self) private var store
  let item: DayDiary.Item
  let day: Date
  var offersThreadStory = false
  /// 窄的右侧详情里删除单独放在下一行，隔开一段，不跟其他操作挤在一起折行。
  var deleteBelow = false

  var body: some View {
    let story = offersThreadStory ? item.threadId : nil
    let edits = store.offersSegmentActions(item, on: day)
    if story != nil || edits {
      if deleteBelow {
        VStack(alignment: .leading, spacing: 12) {
          actions(story: story, edits: edits)
          if edits { delete }
        }
      } else {
        HStack(alignment: .top, spacing: 16) {
          actions(story: story, edits: edits)
          if edits { delete }
        }
      }
    }
  }

  private func actions(story: String?, edits: Bool) -> some View {
    FlowLayout(spacing: 16, lineSpacing: 8) {
      if let story {
        Button(L10n.taskHistory) { store.path.append(.threadStory(story)) }.buttonStyle(.accentLink)
      }
      if edits {
        Button(L10n.rewriteSegment) { store.openSegmentAction(.rewrite, item: item, on: day) }.buttonStyle(.quiet)
        Button(L10n.excludeFromSummaries) { store.openSegmentAction(.exclude, item: item, on: day) }.buttonStyle(.quiet)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var delete: some View {
    Button(L10n.deleteSegment) { store.openSegmentAction(.delete, item: item, on: day) }
      .buttonStyle(.plain).foregroundStyle(Palette.attention).fixedSize()
  }
}
