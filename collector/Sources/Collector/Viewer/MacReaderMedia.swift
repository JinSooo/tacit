import AppKit
import CollectorCore
import SwiftUI

extension MediaImportBatch {
  /// The picker and pasteboard retain the URLs. File IDs are created for
  /// this batch only, never accepted as paths on subsequent calls.
  var presentation: NSHSurface.Object {
    let rows: [NSHSurface.Object] = entries.map { entry in
      var row: NSHSurface.Object = ["id": entry.id.uuidString, "name": entry.url.lastPathComponent]
      switch entry.state {
      case .checking: row["checking"] = true
      case .invalid(let message), .failed(_, let message):
        row["message"] = message
        row["problem"] = true
      case .ready(let file):
        row["message"] = phase == .finished ? L10n.text(zh: "未导入", en: "Not imported")
          : MediaWords.kind(file.kind) + L10n.comma + ViewerFormat.bytes(file.size)
      case .saving(let file, let sent): row["progress"] = Int(100 * Double(sent) / Double(max(file.size, 1)))
      case .saved(_, let receipt):
        row["record"] = receipt.id
        row["message"] = receipt.duplicate ? L10n.text(zh: "已在 Tacit 中", en: "Already in Tacit") : MediaWords.state(receipt.state)
        row["problem"] = !receipt.duplicate && receipt.state.canRetry
      }
      return row
    }
    let start = times.start.selection
    var result: NSHSurface.Object = [
      "batch": id.uuidString, "files": rows, "required": requiresPrivate, "canSubmit": canSubmit,
      "phase": phase == .editing ? "edit" : phase == .saving ? "saving" : "done",
      "day": TimelineDay.key(start), "time": NoteClock.digits(start),
    ]
    result["attached"] = attachment.map { RecordText.title($0) }
    return result
  }
}

extension MacReader {
  func syncMedia() {
    guard let batch = store.mediaImport else {
      if lastMedia != nil { lastMedia = nil; send("mac-media") }
      return
    }
    let state = batch.presentation
    guard let bytes = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]), bytes != lastMedia else { return }
    lastMedia = bytes
    send("mac-media", state)
  }

  func mediaAction(_ command: String, _ args: Object) async throws -> Any? {
    guard let binding, store.mediaBinding == binding else { throw NSHFailure.changed }
    if command == "mac_media_choose" {
      guard store.canBeginMediaImport, !modal else { throw NSHFailure.denied }
      var target: HistoryRecord?
      if let id = args["attach"] as? String {
        guard ImportedMedia.validID(id) else { throw NSHFailure.invalid }
        let row = try await store.dataSource.record(id)
        guard !row.current.syncPreview, binding == store.mediaBinding, !Task.isCancelled else { throw NSHFailure.changed }
        target = row.current
      }
      store.beginMediaImport(attachingTo: target)
      return nil
    }
    guard let batch = store.mediaImport, batch.binding == binding, batch.client.isCurrent,
          batch.id.uuidString == args["batch"] as? String else { throw NSHFailure.changed }
    switch args["action"] as? String {
    case "cancel":
      if batch.phase == .saving { batch.cancel() }
      else { store.mediaImport = nil }
    case "add" where batch.phase == .editing:
      MediaImportBatch.selectFiles { [weak batch] urls in batch?.add(urls) }
    case "detach" where batch.phase == .editing: batch.attachment = nil
    case "remove" where batch.phase == .editing:
      guard let file = args["file"] as? String, let id = UUID(uuidString: file) else { throw NSHFailure.invalid }
      batch.remove(id)
    case "submit":
      if batch.phase == .editing {
        guard let title = args["title"] as? String, let body = args["body"] as? String,
              let secret = args["private"] as? Bool, let when = args["when"] as? String,
              let time = AudioPolicy.date(when), title.utf16.count <= 200, body.utf16.count <= 200_000,
              time <= .now else { throw NSHFailure.invalid }
        batch.options.title = title
        batch.options.body = body
        batch.options.isPrivate = secret || batch.requiresPrivate
        batch.times = NoteTimes(start: time)
      }
      guard batch.canSubmit else { throw NSHFailure.invalid }
      batch.submit { [weak store] in store?.didAddNote() }
    default: throw NSHFailure.invalid
    }
    return nil
  }

  @ViewBuilder func mediaControl(_ props: Object) -> some View {
    if let binding, store.mediaBinding == binding, let client = store.api.localMedia(on: binding) {
      switch props["page"] as? String {
      case "mediaPreview":
        if let id = props["id"] as? String, ImportedMedia.validID(id) {
          MacMediaPreview(id: id, client: client, seek: props["seek"] as? Int, jump: props["jump"] as? Int)
            .id(id)
        }
      case "mediaFile":
        if let batch = store.mediaImport, let row = batch.entries.first(where: { $0.id.uuidString == props["id"] as? String }) {
          MediaImportPreview(file: row.state.file).id(row.id)
        }
      case "mediaAttachment":
        if let batch = store.mediaImport { MacAttachmentPicker(batch: batch) }
      default: EmptyView()
      }
    }
  }
}

private struct MacAttachmentPicker: View {
  let batch: MediaImportBatch
  @State private var choosing = false
  var body: some View {
    HStack(spacing: 6) {
      Button { choosing = true } label: {
        HStack(spacing: 8) {
          PhIcon("link", size: 14)
          if let record = batch.attachment {
            Text(RecordText.title(record)).lineLimit(1)
            Text(Fmt.dateTime(record.start)).monospacedDigit().fixedSize()
          } else { Text(MediaWords.attach) }
        }
        .frame(minHeight: 24)
      }
      .buttonStyle(.quiet)
      .popover(isPresented: $choosing) {
        MediaAttachmentPicker(client: batch.client) { record in
          batch.attachment = record
          choosing = false
        }
      }
      Spacer(minLength: 0)
    }
  }
}

/// AVKit handles decoding and secure byte ranges. NSH owns the timeline,
/// the clickable transcript, the cross-links and the retry/delete controls.
private struct MacMediaPreview: View {
  let id: String
  let client: LocalMediaClient
  let seek: Int?
  let jump: Int?
  @State private var item: ImportedMedia?
  @State private var playback: MediaPlayback?
  @State private var failed = false

  var body: some View {
    Group {
      if let item, item.kind == .image { MediaPhotograph(item: item, client: client) }
      else if let playback { MediaPlayerControls(playback: playback, video: item?.kind == .video) }
      else if failed { Text(MediaWords.loadFailed).foregroundStyle(Palette.attention) }
      else { DelayedProgress() }
    }
    .task(id: id) {
      let value = try? await client.items(for: id).first { $0.id == id && $0.hasOriginal }
      guard !Task.isCancelled, client.isCurrent else { return }
      guard let value else { failed = true; return }
      item = value
      if value.kind != .image {
        playback = MediaPlayback(value, client: client)
        seekIfNeeded()
      }
    }
    .onChange(of: jump) { seekIfNeeded() }
    .onDisappear { playback?.stop(); playback = nil; item = nil }
  }

  private func seekIfNeeded() {
    guard let seek, seek >= 0, let item, client.isCurrent,
          item.cues?.contains(where: { $0.atMs == seek }) == true ||
          item.matches?.contains(where: { $0.frameAtMs == seek || $0.speechAtMs == seek }) == true else { return }
    playback?.play(at: seek)
  }
}
