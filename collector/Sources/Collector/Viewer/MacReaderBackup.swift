import AppKit
import CollectorCore

/// AppKit owns folder grants and credentials. Only the selected operation can
/// consume a grant, and only while this reader still shows the original hub.
@MainActor final class MacReaderBackup {
  typealias Object = MacReader.Object
  typealias Status = IncrementalBackup.Status
  struct Grant {
    let id = UUID().uuidString
    let folder: URL
  }

  private var grant: Grant?
  private var status: Status?
  private var inspection = BackupSpaceInspection()
  private var revision = 0
  private var busy = false

  func clear() {
    grant = nil
    status = nil
    revision += 1
    inspection.invalidate()
  }

  private func publish(_ next: Status?, to store: ViewerStore) {
    if !(status?.sameSelection(as: next) ?? (next == nil)) { inspection.invalidate() }
    status = next
    store.autoBackup = AutoBackupState(next)
  }

  private static func counts(_ media: IncrementalBackup.Media) -> Object {
    ["recordings": media.recordings, "frames": media.frames, "pending": media.pending]
  }

  static func snapshot(_ status: Status) -> Object {
    var value: Object = ["path": status.path, "cloud": status.cloud == true,
                         "include_media": status.includeMedia == true, "requires_cut_key": status.requiresCutKey == true]
    value["store"] = status.store
    value["selection_id"] = status.selectionId
    value["media_scope"] = status.mediaScope
    value["error"] = status.error
    if let last = status.last {
      var saved: Object = ["created_at": ISO8601DateFormatter().string(from: last.createdAt), "records": last.records]
      saved["media"] = last.media.map(counts)
      value["last"] = saved
    }
    return value
  }

  func saveCloud(_ source: IncrementalBackup.Source, reader: MacReader) async throws {
    guard case .cloud = source, reader.store.systemSheet == .cloudBackup else { throw NSHFailure.denied }
    _ = try await run("mac_save_cloud", [:], reader: reader, cloud: source)
    reader.send("mac-backup-saved")
  }

  func run(_ command: String, _ args: Object, reader: MacReader, cloud: IncrementalBackup.Source? = nil) async throws -> Any? {
    guard let app = reader.store.controls as? AppDelegate, let binding = reader.binding, binding.remote == nil,
          reader.store.api.currentBinding == binding else { throw NSHFailure.denied }
    let config = app.config
    var stamp = revision
    func current() throws {
      try Task.checkCancellation()
      guard revision == stamp, reader.surface != nil, !WindowVisibility.sessionLocked,
            reader.store.api.currentBinding == binding else { throw NSHFailure.changed }
    }
    try current()
    let changed = IncrementalBackup.Failure(code: "backup_selection_changed")
    let planChanged = IncrementalBackup.Failure(code: "backup_plan_changed")
    if command == "settings_incremental_backup_status" {
      if busy { return status.map(Self.snapshot) }
      let next: Status? = try await IncrementalBackup.command(config: config, action: "status")
      try current()
      publish(next, to: reader.store)
      return status.map(Self.snapshot)
    }
    if command == "settings_estimate_backup" {
      let result = try await IncrementalBackup.estimate(config: config)
      try current()
      return ["estimated_bytes": result.estimatedBytes]
    }
    guard !busy else { throw IncrementalBackup.Failure(code: "backup_database_in_use") }
    busy = true
    defer { busy = false }
    // Supersede earlier status reads before opening a picker or starting a write.
    revision += 1
    stamp = revision
    switch command {
    case "mac_backup_sheet":
      guard reader.store.systemSheet == nil, let sheet = args["sheet"] as? String else { throw NSHFailure.denied }
      switch sheet {
      case "cloud": reader.store.systemSheet = .cloudBackup
      case "restore": reader.store.systemSheet = .restoreBackup
      case "verify": reader.store.systemSheet = .verifyBackup
      default: throw NSHFailure.invalid
      }
      return nil
    case "mac_backup_folder":
      guard args["kind"] as? String == "folder",
            let window = reader.surface?.view.window, window.attachedSheet == nil else { throw NSHFailure.invalid }
      grant = nil
      let picker = NSOpenPanel()
      picker.canChooseDirectories = true
      picker.canChooseFiles = false
      picker.canCreateDirectories = true
      picker.allowsMultipleSelection = false
      picker.message = IncrementalBackup.contents
      guard await picker.beginSheetModal(for: window) == .OK, let url = picker.url else { return nil }
      try current()
      let choice = Grant(folder: url)
      grant = choice
      return ["path": choice.id, "option": false] as Object
    case "settings_backup_space":
      guard let keep = args["keep"] as? Int, BackupSpaceInspection.validKeep.contains(keep), let status else {
        throw planChanged
      }
      inspection.keepText = String(keep)
      guard let request = inspection.startCheck() else { throw planChanged }
      var result: IncrementalBackup.Space?
      defer { _ = inspection.finishCheck(request, result: result) }
      let latest: Status? = try await IncrementalBackup.command(config: config, action: "status")
      try current()
      guard status.sameSelection(as: latest) else { throw changed }
      let space = try await IncrementalBackup.space(config: config, keep: keep)
      try current()
      guard space.keep == keep else { throw planChanged }
      result = space
      var value: Object = ["points": space.points, "keep": space.keep, "used_bytes": space.usedBytes,
                           "removable_points": space.removablePoints, "reclaimable_bytes": space.reclaimableBytes]
      value["estimated_bytes"] = space.estimatedBytes as Any? ?? NSNull()
      value["limit_bytes"] = space.limitBytes as Any? ?? NSNull()
      value["monthly_upload_bytes"] = space.monthlyUploadBytes as Any? ?? NSNull()
      value["plan"] = space.cleanupPlan as Any? ?? NSNull()
      value["warning"] = space.warning?.rawValue as Any? ?? NSNull()
      return value
    case "settings_prune_backup":
      guard let confirmed = inspection.preview, let plan = args["plan"] as? String, confirmed.space.cleanupPlan == plan,
            confirmed.space.keep == args["keep"] as? Int, let status else { throw planChanged }
      let latest: Status? = try await IncrementalBackup.command(config: config, action: "status")
      try current()
      guard status.sameSelection(as: latest) else { inspection.invalidate(); throw changed }
      inspection.askToDelete()
      guard let request = inspection.startCleanup(confirmed) else { throw planChanged }
      defer { inspection.finishCleanup() }
      let result = try await IncrementalBackup.prune(config: config, keep: request.keep, plan: request.plan)
      try current()
      return ["removed_points": result.removedPoints, "removed_bytes": result.removedBytes,
              "incomplete": result.incomplete] as Object
    case "settings_disconnect_cloud_backup":
      let latest: Status? = try await IncrementalBackup.command(config: config, action: "status")
      try current()
      guard let status, status.sameSelection(as: latest), status.cloud == true else { throw changed }
      inspection.invalidate()
      let ok: Bool = try await IncrementalBackup.command(config: config, action: "disconnect-cloud")
      try current()
      if ok { publish(nil, to: reader.store) }
      return ok
    case "settings_save_incremental_backup", "mac_save_cloud":
      let saved: Status
      inspection.invalidate()
      if let cloud {
        saved = try await IncrementalBackup.backUp(config: config, source: cloud)
      } else if let id = args["parent"] as? String {
        guard let selected = grant, selected.id == id,
              !(args["expand"] is String) else { throw NSHFailure.denied }
        grant = nil
        saved = try await IncrementalBackup.enable(config: config, folder: selected.folder)
      } else {
        guard let status, !(args["cloud"] is Object) else { throw changed }
        let expanding = args["expand"] as? String
        guard expanding == nil || expanding == status.selectionId else { throw changed }
        let latest: Status? = try await IncrementalBackup.command(config: config, action: "status")
        try current()
        guard status.sameSelection(as: latest) else { throw changed }
        saved = try await IncrementalBackup.backUp(config: config, expanding: expanding == nil ? nil : status)
      }
      try current()
      if status == nil || cloud != nil || args["parent"] is String { reader.store.backupKeyHint = true }
      publish(saved, to: reader.store)
      return Self.snapshot(saved)
    default: throw NSHFailure.invalid
    }
  }
}
