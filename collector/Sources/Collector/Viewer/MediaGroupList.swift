import CollectorCore
import SwiftUI

extension ViewerStore {
  func openLinkedRecord(_ id: String, using client: LocalMediaClient, focus: RecordSearchFocus? = nil) {
    guard mediaBinding != nil, client.isCurrent, ImportedMedia.validID(id) else { return }
    let target = Route.reviewRecord(id, focus: focus)
    if let index = path.lastIndex(of: target) { path = Array(path[...index]) }
    else { path.append(target) }
  }
}

/// The day owns membership and order. An info response may also contain other
/// attachments or other members of the batch excluded by the day's filters.
struct MediaGroupList: View {
  let ids: [String]
  @Environment(ViewerStore.self) private var store
  @State private var loaded: [ImportedMedia]?
  @State private var failed = false
  @State private var reload = 0

  private struct Key: Equatable {
    let ids: [String]
    let revision: Int
    let reload: Int
    let binding: HubBinding.Route?
  }

  var body: some View {
    let key = Key(ids: ids, revision: store.revision, reload: reload, binding: store.mediaBinding)
    if let binding = key.binding, let client = store.api.localMedia(on: binding) {
      VStack(alignment: .leading, spacing: 8) {
        if let loaded { MediaRows(items: loaded, client: client) }
        if failed {
          HStack {
            Text(MediaWords.loadFailed).foregroundStyle(Palette.attention)
            Button(L10n.retry) { reload += 1 }.buttonStyle(.quiet)
          }
        } else if loaded == nil {
          DelayedProgress(label: L10n.loadingOriginalRecords)
        }
      }
      .task(id: key) {
        loaded = nil
        failed = false
        do {
          repeat {
            let rows = try await client.group(ids: key.ids)
            guard !Task.isCancelled, client.isCurrent else { return }
            if loaded != rows { loaded = rows }
            failed = rows.count < key.ids.count
            guard !failed, rows.contains(where: { $0.state == .processing }) else { return }
            await WindowVisibility.pause(.seconds(4))
          } while !Task.isCancelled && client.isCurrent
        } catch {
          if !Task.isCancelled, client.isCurrent { failed = true }
        }
      }
    } else {
      Text(L10n.localServiceRequired)
        .font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
    }
  }
}

struct MediaRows: View {
  let items: [ImportedMedia]
  let client: LocalMediaClient
  @Environment(\.readingScale) private var scale
  @Environment(ViewerStore.self) private var store

  var body: some View {
    LazyVStack(alignment: .leading, spacing: 4) {
      ForEach(items) { item in
        Button { store.openLinkedRecord(item.id, using: client) } label: {
          HStack(spacing: 12) {
            OriginalThumbnail(item: item, client: client)
            VStack(alignment: .leading, spacing: 4) {
              Text(item.title).font(.system(size: TextSize.scaled(TextSize.body, scale)))
                .foregroundStyle(Palette.ink).lineLimit(2)
              Text(metadata(item)).font(.system(size: TextSize.scaled(TextSize.meta, scale)))
                .foregroundStyle(Palette.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            PhIcon("caret-right", size: 12).foregroundStyle(Palette.muted)
          }
          .padding(.vertical, 4).contentShape(Rectangle())
        }
        .buttonStyle(.plain).help(MediaWords.original)
      }
    }
  }

  private func metadata(_ item: ImportedMedia) -> String {
    var labels = [MediaWords.kind(item.kind), ViewerFormat.bytes(item.size)]
    if let ms = item.durationMs, ms > 0 { labels.append(Fmt.duration(Double(ms) / 1000)) }
    if !item.hasOriginal { labels.append(MediaWords.unavailable) }
    else if item.state != .ready { labels.append(MediaWords.state(item.state)) }
    return labels.joined(separator: L10n.comma)
  }
}

private struct OriginalThumbnail: View {
  let item: ImportedMedia
  let client: LocalMediaClient
  @State private var thumbnail: CGImage?

  var body: some View {
    MediaThumbnail(image: thumbnail, kind: item.kind)
      .task(id: item.hasOriginal) {
        thumbnail = await MediaPreview.thumbnail(item, client: client, pixels: 128)
      }
  }
}
