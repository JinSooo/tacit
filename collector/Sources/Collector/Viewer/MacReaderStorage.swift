import AppKit
import CollectorCore
import Foundation

/// Keep confirmations tied to a specific native preview and hub route. NSH
/// never supplies a file name, a path, or the list of recordings to remove.
@MainActor final class MacReaderStorage {
  typealias Object = NSHSurface.Object
  private var models: [String: IdleModelCleanup.Preview] = [:]
  private var audio: (id: String, preview: AudioCoordinator.SavedAudio)?
  private var generation = 0
  private var writing = false
  private var backupDestination: URL?

  func reset() {
    generation += 1
    backupDestination = nil
    models = [:]
    audio = nil
  }

  func run(_ command: String, args: Object, reader: MacReader) async throws -> Any? {
    guard let app = reader.store.controls as? AppDelegate, let binding = reader.binding,
          binding == reader.store.api.currentBinding else { throw NSHFailure.unavailable }
    let epoch = generation
    func current() throws {
      try Task.checkCancellation()
      guard reader.store.api.currentBinding == binding, generation == epoch, !WindowVisibility.sessionLocked else {
        throw NSHFailure.changed
      }
    }
    let directory = app.config.dataDir
    let cleanup = IdleModelCleanup(in: directory)
    switch command {
    case "mac_copy_keys":
      guard await KeyBackup.copy() == .copied else { throw NSHFailure.unavailable }
      reader.store.backupKeyHint = false
      return nil
    case "mac_verify_history": reader.store.systemSheet = .verifyHistory; return nil
    case "settings_pick_backup_destination":
      guard binding.remote == nil, let window = reader.surface?.view.window else { throw NSHFailure.denied }
      let picker = NSOpenPanel()
      picker.canChooseDirectories = true
      picker.canChooseFiles = false
      picker.allowsMultipleSelection = false
      picker.resolvesAliases = true
      guard await picker.beginSheetModal(for: window) == .OK, let destination = picker.url else { return nil }
      try current()
      backupDestination = destination
      return destination.path
    case "settings_create_backup":
      guard binding.remote == nil, !writing, let destination = backupDestination,
            destination.path == args["parent"] as? String else { throw NSHFailure.denied }
      writing = true
      defer { writing = false }
      switch await DataBackup.run(config: app.config, parent: destination) {
      case .success(let path, let records):
        try current()
        backupDestination = nil
        return ["records": records, "path": path, "created_at": ISO8601DateFormatter().string(from: .now)] as Object
      case .changed: throw NSHFailure.changed
      case .exists: throw NSHFailure.folderExists
      default: throw NSHFailure.unavailable
      }
    case "settings_local_usage":
      let usage = try await LocalStorageUsage.read(in: directory)
      try current()
      let groups = Dictionary(uniqueKeysWithValues: LocalStorageUsage.Category.allCases.map { ($0.rawValue, usage[$0]) })
      return ["total": usage.total, "groups": groups] as Object
    case "settings_idle_models":
      let items = await Task.detached(priority: .utility) { cleanup.previews() }.value
      try current()
      var active: [String: IdleModelCleanup.Preview] = [:]
      let result = items.map { item -> Object in
        let id = models.first { $0.value == item }?.key ?? UUID().uuidString
        active[id] = item
        return ["token": id, "quality": item.quality.rawValue, "bytes": item.bytes, "incomplete": item.incomplete]
      }
      models = active
      return result
    case "settings_remove_idle_model":
      guard !writing else { throw NSHFailure.localSpaceBusy }
      guard let selection = args["selection"] as? Object, let id = selection["token"] as? String,
            let item = models.removeValue(forKey: id), item.quality.rawValue == selection["quality"] as? String else {
        throw NSHFailure.localSpaceChanged
      }
      writing = true
      defer { writing = false }
      let result = await Task.detached(priority: .utility) { cleanup.remove(item) }.value
      switch result {
      case .removed: return nil
      case .changed: throw NSHFailure.localSpaceChanged
      case .failed, .partial: throw NSHFailure.unavailable
      }
    case "settings_local_space":
      guard let kind = args["kind"] as? String, let reclaim = args["reclaim"] as? Bool else { throw NSHFailure.invalid }
      guard !writing else { throw NSHFailure.localSpaceBusy }
      if reclaim { writing = true }
      defer { if reclaim { writing = false } }
      if kind == "viewerCache" {
        let freed = reclaim ? try await app.clearLocalViewerCache() : 0
        let bytes = try await app.viewerDataSource.reclaimableCacheBytes()
        return ["bytes": bytes, "freedBytes": freed, "incomplete": false] as Object
      }
      guard kind == "originalAudio" else { throw NSHFailure.invalid }
      let check = args["checkHistory"] as? Bool == true
      var freed: Int64 = 0
      do {
        if reclaim {
          guard let selected = args["selection"] as? Object, let active = audio,
                selected["scope"] as? String == active.id, active.preview.bytes > 0 else {
            throw NSHFailure.localSpaceChanged
          }
          audio = nil
          freed = try await app.audio.clearSavedAudio(active.preview, api: app.api)
        }
        // An ordinary refresh may not prompt for key access or contact a
        // paired computer. Only an explicit transcript check can do that.
        let saved = try await app.audio.reclaimableAudio(checkingHistoryWith: check ? app.api : nil)
        try current()
        let token = UUID().uuidString
        audio = saved.map { (token, $0) }
        var result: Object = ["bytes": saved?.bytes ?? 0, "freedBytes": freed, "incomplete": false,
                              "needsCheck": saved?.needsCheck ?? true]
        if let saved, saved.bytes > 0 { result["selection"] = ["scope": token, "files": [String]()] as Object }
        return result
      } catch AudioError.busy { throw NSHFailure.localSpaceBusy }
    default: throw NSHFailure.denied
    }
  }
}
