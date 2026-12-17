import SwiftUI
import CollectorCore

struct RecentDeletionSheet: View {
  struct Request: Identifiable {
    let id = UUID()
    let binding: HubBinding.Route
  }

  static var title: String { L10n.text(zh: "删除最近的记录", en: "Delete recent records") }
  static let ranges = [15, 60, 180]
  let binding: HubBinding.Route
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var minutes = 15
  @State private var preview: HubAPI.RecentDeletionPreview?
  @State private var retry = 0
  @State private var busy = false
  @State private var message: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(Self.title).font(.system(size: TextSize.title, weight: .semibold))
      Picker(L10n.text(zh: "最近", en: "Last"), selection: $minutes) {
        ForEach(Self.ranges, id: \.self) { n in
          Text(ViewerFormat.minutes(n)).tag(n)
        }
      }.pickerStyle(.segmented).disabled(busy)
      if let message {
        Text(message).foregroundStyle(Palette.attention)
        Button(L10n.text(zh: "重新预览", en: "Refresh preview")) {
          store.noteDiagnosticButton(.retry)
          retry += 1
        }
      } else {
        VStack(alignment: .leading, spacing: 4) {
          Text(current.map(summary) ?? L10n.loading)
          if (current?.count ?? 0) > 0 {
            Text(L10n.text(zh: "跨过这个时刻的会整条删除，备份和还没同步来的记录不会删。",
                           en: "Records that overlap this time are deleted in full. Backups and records that haven’t synced yet are kept."))
              .foregroundStyle(Palette.muted)
          }
        }.fixedSize(horizontal: false, vertical: true)
      }
      HStack {
        Spacer()
        Button(L10n.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction).disabled(busy)
        Button(L10n.text(zh: "永久删除", en: "Delete permanently"), role: .destructive) {
          if let current, !busy {
            store.noteDiagnosticButton(.confirmRecentDeletion)
            Task { await remove(current) }
          }
        }.tint(Palette.attention).disabled(busy || (current?.count ?? 0) == 0)
      }
    }
    .padding(24).frame(width: 460)
    .interactiveDismissDisabled(busy)
    .task(id: [minutes, retry]) {
      preview = nil
      message = nil
      do {
        let result = try await store.api.previewRecentDeletion(minutes: minutes, binding: binding)
        if !Task.isCancelled { preview = result }
      } catch {
        if !Task.isCancelled { message = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
      }
    }
  }

  private var current: HubAPI.RecentDeletionPreview? { preview?.minutes == minutes ? preview : nil }

  private func summary(_ preview: HubAPI.RecentDeletionPreview) -> String {
    let from = ViewerTime.parse(preview.from).map { ViewerFormat.clock($0) } ?? preview.from
    if preview.count == 0 { return L10n.text(zh: "从 \(from) 到现在没有记录。", en: "Nothing was recorded from \(from) until now.") }
    return L10n.count(preview.count, one: "%@ record from \(from) until now will be permanently deleted, along with its summaries.",
                      other: "%@ records from \(from) until now will be permanently deleted, along with their summaries.",
                      zh: "从 \(from) 到现在的 \(preview.count) 条记录会永久删除，相关摘要一起撤下。")
  }

  private func remove(_ selected: HubAPI.RecentDeletionPreview) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      let deleted = try await store.api.forgetRecent(selected, binding: binding)
      dismiss()
      store.deletedRecords = deleted
      store.recentSearches = []
      store.revision += 1
      AccessibilityNotification.Announcement(L10n.deletedRecords(deleted)).post()
    } catch {
      preview = nil
      message = (error as? HubError)?.status == 409
        ? L10n.text(zh: "记录已变化，请重新预览后确认。", en: "The selection has changed. Refresh the preview before deleting.")
        : UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }
}
