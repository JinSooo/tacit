import AppKit
import CollectorCore

/// AppKit owns folder grants and credentials. Only the selected operation can
/// consume a grant, and only while this reader still shows the original hub.
@MainActor final class MacReaderBackup {
  typealias Object = MacReader.Object
  typealias Status = IncrementalBackup.Status
  enum Destination: String { case folder, drive, file }
  struct Grant {
    let id = UUID().uuidString
    let kind: Destination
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
    var value: Object = ["path": status.path, "cloud": status.cloud == true, "drive": status.drive == true,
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

  static func spaceSnapshot(_ space: IncrementalBackup.Space) -> Object {
    var value: Object = ["points": space.points, "keep": space.keep, "used_bytes": space.usedBytes,
                         "removable_points": space.removablePoints, "reclaimable_bytes": space.reclaimableBytes]
    if space.extraArchivePoint == true { value["extra_archive_point"] = true }
    value["estimated_bytes"] = space.estimatedBytes as Any? ?? NSNull()
    value["limit_bytes"] = space.limitBytes as Any? ?? NSNull()
    value["monthly_upload_bytes"] = space.monthlyUploadBytes as Any? ?? NSNull()
    value["plan"] = space.cleanupPlan as Any? ?? NSNull()
    value["warning"] = space.warning?.rawValue as Any? ?? NSNull()
    return value
  }

  private struct Archive: Codable, Sendable {
    let enabled, eligible: Bool
    let target, plan: String
    let recordings, frames: Int
    let savedAt, checkedAt: String?
    let checked, total: Int?
    let issue: String?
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
    func archive(_ action: String) async throws -> Data? {
      guard args["generation"] as? Int == binding.generation, reader.store.remoteBackend?.frozen != true,
            reader.store.remoteBackend?.recovering != true else { throw changed }
      let arguments: [String]
      if action == "archive-status" {
        guard args["plan"] == nil else { throw planChanged }
        arguments = []
      } else {
        guard let plan = args["plan"] as? String, plan.wholeMatch(of: #/[0-9a-f]{64}/#) != nil else { throw planChanged }
        // Pass the original confirmation through. Only the CLI can check the
        // sealed destination and permissions atomically with the operation.
        arguments = ["--plan", plan]
        inspection.invalidate()
      }
      try app.switchWriteGate.begin()
      defer { app.switchWriteGate.end() }
      let result: Archive? = try await IncrementalBackup.command(config: config, action: action, arguments: arguments)
      try current()
      let encoder = JSONEncoder()
      encoder.keyEncodingStrategy = .convertToSnakeCase
      return try result.map(encoder.encode)
    }
    if command == "settings_archive_status" { return try await archive("archive-status") }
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
    case "settings_archive_enable": return try await archive("archive-enable")
    case "settings_archive_disable": return try await archive("archive-disable")
    case "settings_archive_check": return try await archive("archive-check")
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
      guard let kind = (args["kind"] as? String).flatMap(Destination.init(rawValue:)),
            let window = reader.surface?.view.window, window.attachedSheet == nil else { throw NSHFailure.invalid }
      grant = nil
      let picker = NSOpenPanel()
      picker.canChooseDirectories = true
      picker.canChooseFiles = false
      picker.canCreateDirectories = true
      picker.allowsMultipleSelection = false
      picker.message = switch kind {
      case .folder: IncrementalBackup.contents
      case .drive: IncrementalBackup.DriveChoice.automatic.guidance
      case .file: IncrementalBackup.DriveChoice.file.guidance
      }
      guard await picker.beginSheetModal(for: window) == .OK, let url = picker.url else { return nil }
      try current()
      let choice = Grant(kind: kind, folder: url)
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
      return Self.spaceSnapshot(space)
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
    case "settings_disconnect_drive_backup", "settings_disconnect_cloud_backup":
      let drive = command == "settings_disconnect_drive_backup"
      let latest: Status? = try await IncrementalBackup.command(config: config, action: "status")
      try current()
      guard let status, status.sameSelection(as: latest), (drive ? status.drive : status.cloud) == true else { throw changed }
      inspection.invalidate()
      let ok: Bool = try await IncrementalBackup.command(config: config, action: drive ? "disconnect-drive" : "disconnect-cloud")
      try current()
      if ok { publish(nil, to: reader.store) }
      return ok
    case "settings_save_incremental_backup", "mac_save_cloud", "settings_pack_backup":
      let pack = command == "settings_pack_backup", drive = args["drive"] as? Bool == true
      let saved: Status
      inspection.invalidate()
      if let cloud {
        saved = try await IncrementalBackup.backUp(config: config, source: cloud)
      } else if let id = args["parent"] as? String {
        guard let selected = grant, selected.id == id, selected.kind == (pack ? .file : drive ? .drive : .folder),
              !(args["expand"] is String) else { throw NSHFailure.denied }
        grant = nil
        if pack {
          let choice = IncrementalBackup.DriveChoice.file
          let file: IncrementalBackup.DriveFile = try await IncrementalBackup.command(
            config: config, action: choice.action, arguments: choice.arguments(selected.folder))
          try current()
          return ["path": file.path, "written_bytes": file.writtenBytes, "records": file.records,
                  "media": Self.counts(file.media)] as Object
        } else if drive {
          let choice = IncrementalBackup.DriveChoice.automatic
          saved = try await IncrementalBackup.command(config: config, action: choice.action, arguments: choice.arguments(selected.folder))
          if let code = saved.error { throw IncrementalBackup.Failure(code: code) }
        } else {
          saved = try await IncrementalBackup.enable(config: config, folder: selected.folder)
        }
      } else {
        guard !pack, !drive, let status, !(args["cloud"] is Object) else { throw changed }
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
