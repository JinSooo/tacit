import SwiftUI
import CollectorCore

struct RecentDeletionSheet: View {
  struct Request: Identifiable {
    let id = UUID()
    let binding: HubBinding.Route
  }

  static var title: String { L10n.text(zh: "删除最近记录", en: "Delete recent records") }
  let binding: HubBinding.Route
  @Environment(ViewerStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var minutes = 15
  @State private var preview: HubAPI.RecentDeletionPreview?
  @State private var retry = 0
  @State private var busy = false
  @State private var message: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(Self.title).font(.system(size: TextSize.title, weight: .semibold))
      Picker(L10n.text(zh: "最近", en: "Last"), selection: $minutes) {
        ForEach([15, 60, 180], id: \.self) { n in
          Text(L10n.text(zh: "\(n) 分钟", en: "\(n) min")).tag(n)
        }
      }.pickerStyle(.segmented).disabled(busy)
      if let message {
        Text(message).foregroundStyle(Palette.attention)
        Button(L10n.text(zh: "重新预览", en: "Refresh preview")) { retry += 1 }
      } else if let preview, preview.minutes == minutes {
        Text("\(stamp(preview.from)) – \(stamp(preview.to))")
        Text(L10n.text(zh: "共 \(preview.count) 条记录（含修正）。", en: "\(preview.count) records, including corrections."))
      } else {
        Text(L10n.loading)
      }
      Text(L10n.text(zh: "按原始记录的发生时间选取，涵盖所有设备已上传的记录。跨过边界的记录会整条删除，相关摘要一并撤下。尚未上传的记录可能稍后出现，已有备份需单独处理。",
                     en: "Uses the time of the original record across all devices that have synced. Overlapping records are deleted in full and related summaries are withdrawn. Unsynced records may arrive later. Manage existing backups separately."))
        .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      HStack {
        Spacer()
        Button(L10n.cancel) { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
        Button(L10n.text(zh: "永久删除", en: "Delete permanently"), role: .destructive) {
          if let preview, preview.minutes == minutes, !busy { Task { await remove(preview) } }
        }.disabled(busy || preview?.minutes != minutes || (preview?.count ?? 0) == 0)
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

  private func stamp(_ iso: String) -> String {
    ViewerTime.parse(iso)?.formatted(date: .abbreviated, time: .standard) ?? iso
  }

  private func remove(_ selected: HubAPI.RecentDeletionPreview) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      _ = try await store.api.forgetRecent(selected, binding: binding)
      dismiss()
      store.revision += 1
    } catch {
      preview = nil
      message = (error as? HubError)?.status == 409
        ? L10n.text(zh: "记录已变化，请重新预览后确认。", en: "The selection has changed. Refresh the preview before deleting.")
        : UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }
}
