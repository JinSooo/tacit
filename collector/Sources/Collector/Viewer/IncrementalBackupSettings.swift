import AppKit
import CollectorCore
import Foundation
import SwiftUI
import UniformTypeIdentifiers

enum IncrementalBackup {
  struct Point: Decodable, Hashable {
    let id: String?
    let createdAt: Date
    let sealed: Bool
    var recordingsOnly: Bool { id == "recordings" }

    /// Multiple backups can complete within a second. Keep the timestamp
    /// and disambiguate those entries without displaying internal IDs.
    static func menuTitles(_ points: [Self]) -> [String] {
      let labels = points.map { Fmt.dateTimeSeconds($0.createdAt) }
      let counts = Dictionary(grouping: labels, by: { $0 }).mapValues(\.count)
      var seen: [String: Int] = [:]
      return labels.map { label in
        guard let count = counts[label], count > 1 else { return label }
        seen[label, default: 0] += 1
        return "\(label)  (\(seen[label, default: 0])/\(count))"
      }
    }
  }

  struct Media: Decodable, Sendable {
    let recordings: Int
    let frames: Int
    let pending: Int
  }

  struct Export: Decodable { let folder: String }

  struct Saved: Decodable {
    let media: Media?
    let createdAt: Date
    let records: Int
  }

  enum Scope {
    case text, audio, frames, all

    var includesAudio: Bool { self == .audio || self == .all }

    var description: String {
      switch self {
      case .text:
        L10n.text(zh: "当前仅备份文字，不含录音和截图。私密记录也会加密备份。",
                  en: "Current backups encrypt text only, including private records. No recordings or screenshots.")
      case .audio:
        L10n.text(zh: "当前加密备份文字和录音，不含截图。私密记录也会备份，连接其他电脑时的录音除外。",
                  en: "Backups encrypt local text and recordings, including private records. Screenshots and recordings made while connected to another computer are excluded.")
      case .frames:
        L10n.text(zh: "当前加密备份文字和截图，不含录音。私密记录也会备份。",
                  en: "Backups encrypt local text and screenshots, including private records. Recordings are excluded.")
      case .all:
        L10n.text(zh: "加密备份本机记录库中的文字、录音和截图，包括私密记录。连接其他电脑时的录音不在其中。",
                  en: "Backups encrypt text, recordings and screenshots in the local library, including private records. Recordings made while connected to another computer are excluded.")
      }
    }

    var addition: String? {
      switch self {
      case .text: L10n.text(zh: "加入录音和截图", en: "Add recordings and screenshots")
      case .audio: L10n.text(zh: "加入截图", en: "Add screenshots")
      case .frames: L10n.text(zh: "加入录音", en: "Add recordings")
      case .all: nil
      }
    }
  }

  struct Status: Decodable {
    let path: String
    let cloud: Bool?
    let drive: Bool?
    let store: String?
    let selectionId: String?
    let includeMedia: Bool?
    let mediaScope: String?
    let requiresCutKey: Bool?
    let last: Saved?
    let error: String?

    // The last point can predate a change of scope. Missing flags mean text only.
    var scope: Scope {
      switch mediaScope {
      case "audio": .audio
      case "frames": .frames
      default: includeMedia == true ? .all : .text
      }
    }

    func sameSelection(as other: Status?) -> Bool {
      guard let other else { return false }
      return path == other.path && store == other.store && cloud == other.cloud && drive == other.drive && scope == other.scope
        && selectionId == other.selectionId
    }
  }

  struct Restored: Decodable, Sendable {
    struct Database: Decodable, Sendable { let records: Int; let warning: String? }
    let database: Database
    let warning: String?
    var withdrawalNotice: String? { warning ?? database.warning }
  }

  struct Failure: LocalizedError {
    let code: String

    var errorDescription: String? {
      switch code {
      case "backup_cloud_config":
        return L10n.text(zh: "请检查 HTTPS 地址、存储桶或文件夹。", en: "Check the HTTPS endpoint and bucket or folder.")
      case "backup_cloud_access":
        return L10n.text(zh: "无法访问云存储。请核对账号、密码或访问密钥，以及读写权限。", en: "Check your storage credentials and permissions.")
      case "backup_cloud_quota":
        return L10n.text(zh: "云存储空间或上传额度不足。", en: "Storage or upload quota exceeded.")
      case "backup_cloud_network":
        return L10n.text(zh: "云存储连接中断，请重试。", en: "Storage connection interrupted. Try again.")
      case "backup_cloud_rate_limited":
        return L10n.text(zh: "网盘暂时限制了请求次数，请稍后重试。", en: "The storage provider is limiting requests. Try again later.")
      case "backup_selection_changed":
        return L10n.text(zh: "备份位置或范围已有变化，请重新核对。", en: "Review the backup destination and contents again. They may have changed.")
      case "backup_plan_changed":
        return L10n.text(zh: "备份已变化，请重新检查空间。", en: "The backups changed. Check space again.")
      case "backup_cleanup_unsafe":
        return L10n.text(zh: "无法安全清理旧备份。若保存失败，请保留原文件，换个空位置备份。", en: "Tacit can’t safely clean up old backups. If saving fails, keep the original files and back up to an empty location.")
      case "backup_cut_unverified":
        return L10n.text(zh: "无法核对已删除的片段。请选择最新备份，并粘贴最近一次删除片段后复制的完整密钥备份。", en: "Cannot verify deleted segments. Choose the latest backup and paste the full key backup copied after your most recent deletion.")
      case "backup_media_missing":
        return L10n.text(zh: "这个恢复点没有录音或截图，请选择其他恢复点。", en: "This restore point has no recordings or screenshots. Choose another point.")
      case "backup_media_unavailable":
        return L10n.text(zh: "无法读取本机录音或截图，请稍后再试。", en: "Couldn’t read local recordings or screenshots. Try again later.")
      case "backup_key_invalid":
        return L10n.text(zh: "密钥与备份不匹配。请核对密钥类型，并完整粘贴密钥备份。", en: "This key cannot open the backup. Check the type and the key you saved.")
      case "backup_revocation_unverified":
        return L10n.text(zh: "这份备份无法核对后来删除、转为私密或撤下的内容。请使用最新备份和密钥。",
                         en: "Changes to deleted, private or withdrawn items could not be checked. Use your latest backup and key.")
      case "backup_target_not_empty":
        return L10n.text(zh: "这台 Mac 已有历史、删除记录或配对的设备。只能恢复到空的本机库。", en: "This Mac already has history, deletions, or paired devices. Restore into an empty local library.")
      case "backup_destination_unavailable", "backup_output_invalid":
        return L10n.text(zh: "备份位置不可用。请重新连接硬盘，或选择另一个文件夹。", en: "The backup location is unavailable. Reconnect the drive or choose another folder.")
      case "backup_destination_other_library":
        return L10n.text(zh: "这个位置存的是另一份库的备份。请选择另一个文件夹。", en: "This location holds a backup for a different library. Choose another folder.")
      case "backup_database_in_use", "backup_source_sidecar":
        return L10n.text(zh: "记录库正在使用，请稍后再试。", en: "The library is in use. Try again shortly.")
      case "backup_file_changed", "backup_file_missing", "backup_bundle_invalid", "backup_database_invalid":
        return L10n.text(zh: "备份中有文件缺失或损坏。可以另选一个恢复点。", en: "The backup has missing or damaged files. You can choose another restore point.")
      case "backup_target_is_source":
        return L10n.text(zh: "请选择 Tacit 数据目录之外的备份位置。", en: "Choose a backup location outside the Tacit data folder.")
      default:
        return L10n.text(zh: "操作没有完成，请检查磁盘空间和文件夹权限。", en: "The operation didn’t finish. Check disk space and folder permissions.")
      }
    }
  }

  static var contents: String {
    L10n.text(zh: "选好位置后立即开始，首次成功后每天自动备份。",
              en: "Choose a location to start. After the first backup, Tacit backs up daily.") + "\n" + Scope.all.description
  }

  @MainActor static func pickFolder(
    forBackup: Bool = false,
    acceptsBackupFile: Bool = false,
    message: String? = nil,
    present: @MainActor (NSOpenPanel, @escaping (NSApplication.ModalResponse) -> Void) -> Void = { panel, reply in
      panel.begin(completionHandler: reply)
    }
  ) async -> URL? {
    let panel = NSOpenPanel()
    if let message { panel.message = message }
    else if forBackup { panel.message = contents }
    panel.canChooseDirectories = true
    panel.canChooseFiles = acceptsBackupFile
    if acceptsBackupFile, let type = UTType(filenameExtension: "tacit-backup") {
      panel.allowedContentTypes = [.folder, type]
    }
    panel.allowsMultipleSelection = false
    panel.resolvesAliases = true
    return await withCheckedContinuation { continuation in
      present(panel) { response in continuation.resume(returning: response == .OK ? panel.url : nil) }
    }
  }

  static func command<T: Decodable & Sendable>(config: Config, action: String, arguments: [String] = [],
                                               secret: String? = nil, selection: String? = nil) async throws -> T {
    guard let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun) else {
      throw Failure(code: "backup_failed")
    }
    return try await Task.detached(priority: .utility) {
      let process = Process(), stdout = Pipe(), errors = Pipe(), input = Pipe()
      process.executableURL = URL(fileURLWithPath: config.bun)
      process.arguments = ["--no-install", repo + "/hub/src/cli.ts", "backup", action, "--data-dir", config.dataDir.path] + arguments
      process.environment = ProcessInfo.processInfo.environment.merging(["RA_DATA_DIR": config.dataDir.path]) { _, current in current }
      if action == "status" || action == "save" {
        process.environment?["RA_BACKUP_SELECTION"] = selection ?? "inspect"
      }
      process.currentDirectoryURL = URL(fileURLWithPath: repo)
      process.standardOutput = stdout
      process.standardError = errors
      process.standardInput = secret == nil ? FileHandle.nullDevice : input
      if let secret, secret.utf8.count > (arguments.contains("--cloud-stdin") ? 16_384 : 4096) { throw Failure(code: "backup_key_invalid") }
      try process.run()
      if let secret {
        var bytes = Data(secret.utf8)
        _ = FrozenHistoryCommands.writeInput(bytes, to: input.fileHandleForWriting.fileDescriptor)
        bytes.resetBytes(in: bytes.startIndex..<bytes.endIndex)
        try? input.fileHandleForWriting.close()
      }
      let response = stdout.fileHandleForReading.readDataToEndOfFile()
      let diagnostic = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
      process.waitUntilExit()
      guard process.terminationStatus == 0 else {
        let code = diagnostic.range(of: #"\bbackup_[a-z_]+\b"#, options: .regularExpression)
          .map { String(diagnostic[$0]) } ?? "backup_failed"
        throw Failure(code: code)
      }
      let decoder = JSONDecoder()
      decoder.keyDecodingStrategy = .convertFromSnakeCase
      decoder.dateDecodingStrategy = .custom { decoder in
        let value = try decoder.singleValueContainer().decode(String.self)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = iso.date(from: value) else { throw Failure(code: "backup_bundle_invalid") }
        return date
      }
      return try decoder.decode(T.self, from: response)
    }.value
  }
}

/// 自动备份开没开、最近一次什么时候、有没有出错。通用页那一行、备份页和时间线提醒读同一份。
enum AutoBackupState: Equatable {
  case off
  case on(last: Date?, error: String?)

  init(_ status: IncrementalBackup.Status?) {
    guard let status else { self = .off; return }
    self = .on(last: status.last?.createdAt, error: status.error.map { IncrementalBackup.Failure(code: $0).localizedDescription })
  }

  var isOn: Bool { self != .off }
}

extension IncrementalBackup {
  /// 读不到（命令跑不起来）时返回 nil，界面什么都不写。
  static func state(config: Config) async -> AutoBackupState? {
    do {
      // 只有命令成功返回 null 才代表关闭。读取失败时保留上一次成功的状态。
      let status: Status? = try await command(config: config, action: "status")
      return AutoBackupState(status)
    } catch { return nil }
  }

  /// 选好位置后开启自动备份，并马上备份一次。
  static func enable(config: Config, folder: URL) async throws -> Status {
    try await backUp(config: config, source: .folder(folder))
  }

  static func saveArguments(for source: Source?, expand: Bool = false) -> [String] {
    let destination: [String] = switch source {
    case .folder(let url): ["--output", url.path]
    case .cloud: ["--cloud-stdin"]
    case nil: []
    }
    return source != nil || expand ? destination + ["--media", "include"] : []
  }

  static func backUp(config: Config, source: Source? = nil, expanding confirmed: Status? = nil) async throws -> Status {
    if let confirmed, source != nil || confirmed.scope == .all || confirmed.selectionId == nil {
      throw Failure(code: "backup_selection_changed")
    }
    return try await command(config: config, action: "save",
                             arguments: saveArguments(for: source, expand: confirmed != nil), secret: source?.input(),
                             selection: confirmed?.selectionId)
  }
}

/// 通用页第一行：自动备份 › 备份页。
struct AutoBackupSummaryRow: View {
  @Environment(ViewerStore.self) private var store
  let config: Config

  var body: some View {
    let state = store.autoBackup
    SettingsLinkRow(title: L10n.Settings.automaticBackup, icon: "arrow-clockwise", value: value(state), message: problem(state)) {
      store.path.append(.settings(.backup))
    }
    .task {
      while !Task.isCancelled {
        if let latest = await IncrementalBackup.state(config: config) { store.autoBackup = latest }
        await WindowVisibility.pause(.seconds(30))
      }
    }
  }

  private func value(_ state: AutoBackupState?) -> String? {
    switch state {
    case nil: return nil
    case .off: return L10n.Settings.backupOff
    case .on(_, let error?) where !error.isEmpty: return nil
    case .on(let last?, _):
      return Calendar.current.isDateInToday(last) ? ViewerFormat.clock(last) : Fmt.date(last)
    case .on: return L10n.Settings.backupOn
    }
  }

  private func problem(_ state: AutoBackupState?) -> String? {
    if case .on(_, let error?) = state, !error.isEmpty { return error }
    return nil
  }
}

struct IncrementalBackupSettingsRows: View {
  @Environment(ViewerStore.self) private var store
  let config: Config
  @State private var state: IncrementalBackup.Status?
  private enum StatusRead { case loading, ready, unavailable }
  @State private var statusRead = StatusRead.loading
  @State private var busy = false
  @State private var error: String?
  @State private var cloudForm = false
  @State private var driveForm = false
  @State private var expanding = false
  @State private var inspection = BackupSpaceInspection()
  @State private var cleanupFeedback: (text: String, warning: Bool)?
  @State private var statusRevision = UUID()

  private var backupControlsDisabled: Bool { busy || inspection.checking || inspection.cleaning }

  var body: some View {
    SettingsRow {
      Menu(L10n.text(zh: "选择位置…", en: "Choose location…")) {
        Button(L10n.text(zh: "本地文件夹…", en: "Local folder…")) {
          Task {
            guard !backupControlsDisabled, let folder = await IncrementalBackup.pickFolder(forBackup: true) else { return }
            await save(.folder(folder))
          }
        }
        Button(L10n.text(zh: "网盘…", en: "Cloud drive…")) { driveForm = true }
        Button(L10n.text(zh: "云存储（S3 / WebDAV）…", en: "Cloud storage (S3 / WebDAV)…")) { cloudForm = true }
        if let state, state.cloud == true || state.drive == true {
          Button(state.drive == true ? L10n.text(zh: "停止网盘自动备份", en: "Stop drive backups") :
                   L10n.text(zh: "停止云备份", en: "Stop cloud backups")) {
            Task { await disconnectCloud(drive: state.drive == true) }
          }
        }
      }.fixedSize().disabled(backupControlsDisabled)
      if state != nil {
        Button(L10n.text(zh: "立即备份", en: "Back up now")) {
          Task { await save() }
        }.disabled(backupControlsDisabled)
      }
    } label: {
      Text(L10n.text(zh: "自动备份", en: "Automatic backup"))
      Group {
        if statusRead == .ready {
          Text(state?.scope.description ?? IncrementalBackup.contents).fixedSize(horizontal: false, vertical: true)
        }
        if let state {
          Text(state.path).lineLimit(1).truncationMode(.middle)
          if state.drive == true {
            Text(L10n.text(zh: "同步进度请在网盘客户端查看，换机前从另一台电脑验证备份。",
                           en: "Check sync in your drive app and verify the backup from another computer before switching."))
          }
          if let last = state.last {
            let date = Fmt.dateTime(last.createdAt)
            let count = L10n.Settings.recordCount(last.records)
            Text(state.drive == true ? L10n.text(zh: "上次写入文件夹于 \(date)", en: "Last saved to the folder on \(date)") :
                   L10n.text(zh: "上次备份于 \(date)", en: "Last backup on \(date)"))
            if let media = last.media {
              let recordings = media.recordings == 1 ? "1 recording" : "\(media.recordings) recordings"
              let frames = media.frames == 1 ? "1 screenshot" : "\(media.frames) screenshots"
              Text(L10n.text(zh: "共 \(count)记录，含 \(media.recordings) 段录音、\(media.frames) 张截图。",
                             en: "\(count), \(recordings) and \(frames)"))
              if media.pending > 0 && state.scope.includesAudio {
                Text(L10n.text(zh: "还有 \(media.pending) 段录音未备份完整，下次会自动重试。",
                               en: media.pending == 1 ? "One incomplete recording will be retried." :
                                 "\(media.pending) incomplete recordings will be retried."))
              }
            } else {
              Text(L10n.text(zh: "共 \(count)记录。", en: count))
            }
          }
        }
      }
      .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
    }
    .sheet(isPresented: $cloudForm) {
      CloudBackupForm(config: config, restoring: false) { source in
        try await performSave(source)
      }
    }
    .sheet(isPresented: $driveForm) {
      DriveBackupSheet { choice, folder in
        guard !backupControlsDisabled else { throw IncrementalBackup.Failure(code: "backup_database_in_use") }
        beginBackupChange()
        defer { busy = false }
        switch choice {
        case .automatic:
          let status: IncrementalBackup.Status = try await IncrementalBackup.command(
            config: config, action: choice.action, arguments: choice.arguments(folder))
          if let code = status.error { throw IncrementalBackup.Failure(code: code) }
          updateStatus(status)
          store.backupKeyHint = true
          return nil
        case .file:
          return try await IncrementalBackup.command(config: config, action: choice.action, arguments: choice.arguments(folder))
        }
      }
    }
    .task {
      while !Task.isCancelled {
        if !busy { await refresh() }
        do { try await Task.sleep(for: .seconds(30)) } catch { break }
      }
    }
    if let state, state.selectionId != nil, let addition = state.scope.addition {
      SettingsRow(L10n.text(zh: "备份范围", en: "Backup contents")) {
        Button(addition + "…") { expanding = true }.disabled(backupControlsDisabled)
      }
      .sheet(isPresented: $expanding) {
        VStack(alignment: .leading, spacing: 16) {
          Text(addition + L10n.text(zh: "？", en: "?"))
            .font(.system(size: TextSize.title, weight: .semibold))
          Text(state.path).textSelection(.enabled)
          Text(L10n.text(zh: "本次和以后的备份都将包含本机记录库中的文字、录音和截图，包括私密记录。连接其他电脑时的录音不在其中。",
                         en: "This and future backups will include local text, recordings and screenshots, including private records. Recordings made while connected to another computer are excluded."))
            .fixedSize(horizontal: false, vertical: true)
          HStack {
            Spacer()
            Button(L10n.cancel) { expanding = false }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
            Button(L10n.text(zh: "加入并备份", en: "Add and back up")) {
              expanding = false
              Task { await save(expanding: state) }
            }.buttonStyle(.accent).disabled(backupControlsDisabled)
          }
        }.padding(24).frame(width: 420)
      }
    }
    if busy {
      ProgressView(L10n.Settings.backingUp).controlSize(.small)
    } else if statusRead == .unavailable {
      SettingsRow(L10n.text(zh: "暂时无法核对备份范围", en: "Can’t check backup contents right now")) {
        Button(L10n.text(zh: "重试", en: "Retry")) { Task { await refresh() } }
      }
    } else if let note = error ?? state?.error.map({ IncrementalBackup.Failure(code: $0).localizedDescription }) {
      SettingsMessage(text: note)
    }
    if state?.requiresCutKey == true {
      SettingsMessage(text: L10n.text(zh: "你删过谈话片段。换机前，请重新备份并复制最新的完整密钥，以便核对删除记录。",
        en: "You deleted conversation segments. Before moving computers, back up again and copy the latest full key backup to verify those deletions."), warning: false)
    } else if store.backupKeyHint, state != nil {
      SettingsMessage(text: L10n.Settings.copyKeyBackupNext, warning: false)
    }
    if state != nil {
      BackupSpaceRows(inspection: $inspection, unavailable: busy) {
        Task { await checkSpace() }
      } prune: { confirmed in
        Task { await prune(confirmed) }
      }
      if let cleanupFeedback {
        SettingsMessage(text: cleanupFeedback.text, warning: cleanupFeedback.warning)
      }
    } else if statusRead == .ready {
      BackupEstimateRows(config: config).disabled(busy)
    }
  }

  private func refresh() async {
    let revision = statusRevision
    do {
      let status: IncrementalBackup.Status? = try await IncrementalBackup.command(config: config, action: "status")
      if !Task.isCancelled, !busy, revision == statusRevision {
        updateStatus(status)
      }
    } catch {
      guard !Task.isCancelled, !busy, revision == statusRevision else { return }
      statusRead = .unavailable
      state = nil
      expanding = false
      inspection.invalidate()
    }
  }

  private func save(_ source: IncrementalBackup.Source? = nil, expanding confirmed: IncrementalBackup.Status? = nil) async {
    guard !backupControlsDisabled else { return }
    do { try await performSave(source, expanding: confirmed) }
    catch {
      self.error = error.localizedDescription
      await refresh()
    }
  }

  private func performSave(_ source: IncrementalBackup.Source?, expanding confirmed: IncrementalBackup.Status? = nil) async throws {
    guard !backupControlsDisabled else { throw IncrementalBackup.Failure(code: "backup_database_in_use") }
    beginBackupChange()
    defer { busy = false }
    let wasOff = state == nil
    let saved = try await IncrementalBackup.backUp(config: config, source: source, expanding: confirmed)
    updateStatus(saved)
    if wasOff || source != nil { store.backupKeyHint = true }
  }

  private func disconnectCloud(drive: Bool) async {
    guard !backupControlsDisabled else { return }
    beginBackupChange()
    defer { busy = false }
    do {
      let _: Bool = try await IncrementalBackup.command(config: config, action: drive ? "disconnect-drive" : "disconnect-cloud")
      updateStatus(nil)
    } catch { self.error = error.localizedDescription }
  }

  private func beginBackupChange() {
    statusRevision = UUID()
    inspection.invalidate()
    cleanupFeedback = nil
    busy = true
    error = nil
  }

  private func updateStatus(_ status: IncrementalBackup.Status?) {
    statusRead = .ready
    let sameSelection = state?.sameSelection(as: status) ?? (status == nil)
    if !sameSelection { expanding = false }
    if !sameSelection || state?.last?.createdAt != status?.last?.createdAt {
      inspection.invalidate()
      cleanupFeedback = nil
    }
    state = status
    store.autoBackup = AutoBackupState(status)
  }

  private func checkSpace() async {
    guard state != nil, !busy, let check = inspection.startCheck() else { return }
    cleanupFeedback = nil
    do {
      let result = try await IncrementalBackup.space(config: config, keep: check.keep)
      if inspection.finishCheck(check, result: result), inspection.preview == nil {
        cleanupFeedback = (IncrementalBackup.Failure(code: "backup_plan_changed").localizedDescription, true)
      }
    } catch {
      if inspection.finishCheck(check, result: nil) { cleanupFeedback = (error.localizedDescription, true) }
    }
  }

  private func prune(_ confirmed: BackupSpaceInspection.Preview) async {
    guard state != nil, !busy, let request = inspection.startCleanup(confirmed) else { return }
    cleanupFeedback = nil
    defer { inspection.finishCleanup() }
    do {
      let result = try await IncrementalBackup.prune(config: config, keep: request.keep, plan: request.plan)
      cleanupFeedback = (result.message, result.incomplete)
    } catch { cleanupFeedback = (error.localizedDescription, true) }
  }
}

struct RestoreBackupRow: View {
  private enum Action: String, Identifiable {
    case verify, restore
    var id: Self { self }
  }

  let config: Config
  let restore: (IncrementalBackup.Source, IncrementalBackup.Point, HistoryVerification.Format, String) async throws -> IncrementalBackup.Restored
  let completed: () -> Void
  @State private var action: Action?

  var body: some View {
    SettingsRow(L10n.text(zh: "验证与恢复", en: "Verify and restore")) {
      Button(L10n.text(zh: "验证…", en: "Verify…")) { action = .verify }
      Button(L10n.text(zh: "恢复…", en: "Restore…")) { action = .restore }
    }.sheet(item: $action) { selected in
      RestoreBackupSheet(config: config, restore: restore, completed: completed, verifyOnly: selected == .verify)
    }
  }
}

/// 通用 › 自动备份：自动备份、复制密钥备份、验证与恢复。
struct BackupSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store

  var body: some View {
    SettingsForm {
      Section {
        if !store.isRemoteBackend, let app = store.controls as? AppDelegate {
          IncrementalBackupSettingsRows(config: app.config)
          KeyBackupRow()
          RestoreBackupRow(config: app.config, restore: app.restoreHistory, completed: { store.clearViewerCacheState() })
        } else {
          KeyBackupRow()
        }
      }
    }
    .tint(accent)
  }
}

struct RestoreBackupSheet: View {
  let config: Config
  let restore: (IncrementalBackup.Source, IncrementalBackup.Point, HistoryVerification.Format, String) async throws -> IncrementalBackup.Restored
  let completed: () -> Void
  var finishInitial: (() throws -> Void)? = nil
  var downloadsSpeechModel = false
  var verifyOnly = false
  @Environment(\.dismiss) private var dismiss
  @State private var source: IncrementalBackup.Source?
  @State private var cloudForm = false
  @State private var points: [IncrementalBackup.Point] = []
  @State private var point: IncrementalBackup.Point?
  @State private var format = HistoryVerification.Format.database
  @State private var secret = ""
  @State private var progress: String?
  private var busy: Bool { progress != nil }
  @State private var message: String?
  @State private var restored = false
  @State private var withdrawalNotice: String?
  @State private var exported = false
  @State private var recordings: IncrementalBackup.RecordingList?
  @State private var verification: IncrementalBackup.RecoveryCheck?

  /// 第一次打开应用：多数人直接开始，换电脑的人才要恢复。
  private var welcoming: Bool { finishInitial != nil && points.isEmpty && !restored }

  private var title: String {
    if verifyOnly { return L10n.text(zh: "验证备份", en: "Verify backup") }
    return L10n.text(zh: "从备份恢复", en: "Restore from backup")
  }

  private var instructions: String {
    if point == nil {
      let location = L10n.text(zh: "使用网盘客户端时，请从同步目录选择 Tacit Backups 文件夹或 .tacit-backup 文件。",
                               en: "In your synced folder, choose Tacit Backups or a .tacit-backup file.")
      return location + (verifyOnly ? L10n.text(zh: "验证不会改动现有记录。", en: " Verification leaves your records unchanged.") : "")
    }
    if recordings != nil {
      return L10n.text(zh: "旧备份可能包含后来删除的录音片段。",
                       en: "Older backups may contain audio you deleted later.")
    }
    if point?.recordingsOnly == true {
      return L10n.text(zh: "这份文件只含录音。请粘贴录音电脑的恢复密钥。旧文件可能含后来删除的片段，另存的音频未加密。",
                       en: "This file only contains recordings. Paste the key saved on the recording computer. It may include audio deleted later. Exported audio is unencrypted.")
    }
    if verifyOnly {
      return L10n.text(zh: "粘贴单独保存的完整密钥备份，试着在临时库恢复文字，不会改动现有记录。",
                       en: "Paste the full key backup you saved separately. Tacit tests text recovery in a temporary library without changing your records.")
    }
    return L10n.text(
      zh: "请粘贴旧电脑的完整密钥备份。文字只能恢复到空库，可能包含备份后删除的记录。录音和截图可另存为未加密文件。",
      en: "Paste the full key backup from your old computer. Restoring text requires an empty library and may bring back records deleted later. You can save recordings and screenshots separately as unencrypted files."
    )
  }

  var body: some View {
    Group {
      if welcoming {
        MacFirstUse(downloadsSpeechModel: downloadsSpeechModel) { action in
          guard !busy, !cloudForm, welcoming, let finishInitial else { throw NSHFailure.denied }
          switch action {
          case "start": try finishInitial()
          case "folder": await choose()
          case "cloud": cloudForm = true
          default: throw NSHFailure.denied
          }
          return message
        }
        .frame(width: 512, height: AppLanguage.current == .zh ? 284 : 320)
      } else {
        recovery
      }
    }
    .interactiveDismissDisabled(busy || restored || finishInitial != nil)
    .sheet(isPresented: $cloudForm) {
      CloudBackupForm(config: config, restoring: true, verifyOnly: verifyOnly) { target in
        let saved: [IncrementalBackup.Point] = try await IncrementalBackup.command(
          config: config, action: "points", arguments: target.arguments, secret: target.input())
        guard !saved.isEmpty else { throw IncrementalBackup.Failure(code: "backup_file_missing") }
        source = target
        verification = nil
        message = nil
        secret = ""
        points = saved
        selectPoint(saved.first)
      }
    }
  }

  @State private var selectedDay = 0
  @State private var selectedRecording = 0

  private var recovery: some View {
    recoveryForm.frame(width: 550, height: restored ? (withdrawalNotice == nil ? 236 : 316) : points.isEmpty ? (AppLanguage.current == .zh ? 264 : 304) : 526)
  }

  private func selectPoint(_ next: IncrementalBackup.Point?) {
    point = next
    exported = false
    verification = nil
    recordings = nil
    format = next?.sealed == true ? .sealed : .database
    secret = ""
    message = nil
  }

  private var recoveryForm: NSHForm {
    var form = NSHForm(title, busy: busy)
    let hasKey = !secret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    if !restored {
      form.note("intro", instructions)
      form.button("choose", L10n.text(zh: "选择文件或文件夹…", en: "Choose file or folder…")) { await choose() }
      form.button("cloud", "S3 / WebDAV…") { cloudForm = true }
      if case .folder(let folder) = source { form.note("folder", folder.lastPathComponent) }
    }
    if !points.isEmpty, !restored {
      let choices = points
      form.select("point", L10n.text(zh: "恢复点", en: "Restore point"), titles: IncrementalBackup.Point.menuTitles(choices),
                  selected: point.flatMap { choices.firstIndex(of: $0) }) { index in
        guard choices == points, !busy else { return }
        selectPoint(choices[index])
      }
      var titles = [point?.recordingsOnly == true ? L10n.text(zh: "录音恢复密钥", en: "Recording recovery key") : L10n.text(zh: "数据库密钥", en: "Database key")]
      if point?.sealed == true { titles.append(L10n.text(zh: "根密钥", en: "Master key")) }
      form.select("format", L10n.text(zh: "密钥类型", en: "Key type"), titles: titles,
                  selected: format == .sealed ? 1 : 0) { index in
        guard !busy, index == 0 || point?.sealed == true else { return }
        format = index == 0 ? .database : .sealed
        secret = ""
        verification = nil
        recordings = nil
        message = nil
      }
      form.field("secret", L10n.text(zh: "粘贴密钥", en: "Paste key"), text: Binding(
        get: { secret }, set: { secret = $0; recordings = nil; verification = nil; message = nil; exported = false }
      ), secure: true)
      if recordings == nil, let point {
        if !verifyOnly {
          form.button("preview", L10n.text(zh: "验证备份", en: "Verify backup"), enabled: hasKey) { await verify() }
          if point.id != nil {
            form.button("list", L10n.text(zh: "选择一段录音…", en: "Choose a recording…"), enabled: hasKey) { await listRecordings() }
          }
        }
        if !busy, verification == nil { form.note("verification", source?.verificationNotice(for: point, verifyOnly: verifyOnly)) }
      }
      if !busy, !verifyOnly, point?.id != nil, case .cloud = source {
        form.note("download", L10n.text(zh: "选择或另存录音时会核对删除记录，可能需要下载完整文字库。",
          en: "Selecting or saving audio may download all text to check for deletions."))
      }
    }
    if let progress {
      form.note("progress", progress)
    } else if let verification {
      form.note("records", verification.textSummary)
      form.note("record-sources", verification.sourceSummary)
      form.note("recording-notice", verification.recordingNotice)
      form.note("deletions", verification.deletionSummary, warning: verification.deletions == .unknown)
      form.note("withdrawals", verification.withdrawalNotice, warning: true)
      form.note("media-result", verification.mediaSummary, warning: verification.mediaCheck == .failed)
      form.note("recording-scope", verification.recoveryScope)
      form.note("pending", verification.pendingSummary, warning: true)
    } else {
      form.note("result", message, warning: !restored && !exported)
      form.note("withdrawals", withdrawalNotice, warning: true)
    }
    if let finishInitial {
      let label = points.isEmpty || restored ? L10n.text(zh: "开始记录", en: "Start recording")
        : L10n.text(zh: "不恢复，直接开始", en: "Start without restoring")
      form.button("start", label, primary: points.isEmpty || restored, footer: true) {
        do {
          try finishInitial()
          if restored { completed() }
        } catch { message = error.localizedDescription }
      }
    } else {
      form.button("close", L10n.Settings.close, footer: true) {
        secret = ""
        dismiss()
        if restored { completed() }
      }
    }
    if verifyOnly {
      form.button("verify", L10n.text(zh: "验证", en: "Verify"), primary: true,
                  enabled: point != nil && hasKey, footer: true) { await verify() }
    } else if !restored {
      if let recordings {
        addPicker(recordings, to: &form)
      } else {
        if let point, point.id != nil {
          let save = point.recordingsOnly ? L10n.text(zh: "另存全部录音…", en: "Save all recordings…")
            : L10n.text(zh: "另存全部录音和截图…", en: "Save all media…")
          form.button("media", save, enabled: hasKey, footer: true) { await extractMedia() }
        }
        if point?.recordingsOnly != true {
          form.button("restore", L10n.text(zh: "恢复文字", en: "Restore text"), primary: true,
                      enabled: point != nil && hasKey, footer: true) { await run() }
        }
      }
    }
    return form
  }

  private func addPicker(_ choices: IncrementalBackup.RecordingList, to form: inout NSHForm) {
    let days = choices.days
    guard days.indices.contains(selectedDay) else { return }
    let items = choices.items[days[selectedDay]] ?? []
    form.select("recording-day", L10n.text(zh: "录音日期", en: "Recording date"), titles: days, selected: selectedDay) { index in
      selectedDay = index
      selectedRecording = 0
    }
    form.select("recording", L10n.text(zh: "录音", en: "Recording"),
                titles: items.enumerated().map { $0.element.label($0.offset + 1) }, selected: selectedRecording) {
      selectedRecording = $0
    }
    form.note("recording-privacy", recordingPrivacy)
    form.button("cancel-media", L10n.text(zh: "返回", en: "Back"), footer: true) { recordings = nil }
    form.button("one", L10n.text(zh: "另存所选录音…", en: "Save selected recording…"),
                primary: true, enabled: items.indices.contains(selectedRecording), footer: true) {
      guard let recordings, recordings.days.indices.contains(selectedDay),
            let current = recordings.items[recordings.days[selectedDay]], current.indices.contains(selectedRecording),
            items.indices.contains(selectedRecording), current[selectedRecording].token == items[selectedRecording].token else { return }
      await extractMedia(recording: current[selectedRecording].token)
    }
  }

  private func choose() async {
    guard !busy, let picked = await IncrementalBackup.pickFolder(acceptsBackupFile: true,
      message: L10n.text(zh: "选择 .tacit-backup 文件或完整的 Tacit Backups 文件夹。",
                         en: "Choose a .tacit-backup file or the complete Tacit Backups folder.")) else { return }
    progress = L10n.text(zh: "正在读取恢复点…", en: "Reading restore points…")
    defer { progress = nil }
    source = .folder(picked)
    verification = nil
    message = nil
    selectPoint(nil)
    points = []
    secret = ""
    do {
      points = try await IncrementalBackup.command(config: config, action: "points", arguments: ["--bundle", picked.path])
      selectPoint(points.first)
      if points.isEmpty { message = L10n.text(zh: "这个文件夹里还没有恢复点。", en: "This folder has no restore points yet.") }
    } catch { message = error.localizedDescription }
  }

  private func verify() async {
    guard !busy, !restored, recordings == nil, let source, let point, !secret.isEmpty else { return }
    progress = L10n.text(zh: "正在验证备份…", en: "Verifying backup…")
    exported = false
    let key = secret
    if verifyOnly { secret = "" }
    verification = nil
    message = nil
    defer { progress = nil }
    do {
      verification = try await IncrementalBackup.verifyRecovery(config: config, source: source, point: point, format: format, key: key)
    } catch { message = error.localizedDescription }
  }

  private func listRecordings() async {
    guard !busy, let source, let id = point?.id, !secret.isEmpty else { return }
    progress = L10n.text(zh: "正在核验录音清单…", en: "Checking the recording list…")
    exported = false
    verification = nil
    message = nil
    defer { progress = nil }
    do {
      let rows: [IncrementalBackup.Recording] = try await IncrementalBackup.command(
        config: config, action: "recordings",
        arguments: source.arguments + ["--point", id, "--format", format.rawValue, "--key-stdin"],
        secret: source.input(key: secret))
      if rows.isEmpty {
        message = L10n.text(zh: "这个恢复点没有可另存的录音。", en: "There are no recordings to save in this backup.")
        return
      }
      selectedDay = 0
      selectedRecording = 0
      recordings = try IncrementalBackup.RecordingList(rows)
    } catch { message = error.localizedDescription }
  }

  private var recordingPrivacy: String {
    L10n.text(zh: "所选录音将另存为未加密的音频文件，请选择安全的位置。",
              en: "Choose a private location for the unencrypted audio files.")
  }

  private func extractMedia(recording: String? = nil) async {
    guard !busy, let source, let id = point?.id, !secret.isEmpty else { return }
    progress = L10n.text(zh: "正在另存素材…", en: "Saving media…")
    defer { progress = nil }
    let prompt = recording == nil ? L10n.text(zh: "另存的文件不会加密，请选择安全的位置。",
                                              en: "Choose a private location for the unencrypted files.") : recordingPrivacy
    guard let folder = await IncrementalBackup.pickFolder(message: prompt) else { return }
    let key = secret
    secret = ""
    verification = nil
    recordings = nil
    message = nil
    exported = false
    do {
      let result: IncrementalBackup.Export = try await IncrementalBackup.command(
        config: config, action: "export-media",
        arguments: source.arguments + ["--point", id, "--format", format.rawValue, "--key-stdin", "--output", folder.path]
          + (recording.map { ["--recording", $0] } ?? []),
        secret: source.input(key: key))
      exported = true
      let name = URL(fileURLWithPath: result.folder).lastPathComponent
      message = L10n.text(zh: "已另存到 \(name)。", en: "Saved to \(name).")
      NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: result.folder)])
    } catch { message = error.localizedDescription }
  }

  private func run() async {
    exported = false
    guard !busy, let source, let point, !point.recordingsOnly, !secret.isEmpty else { return }
    let key = secret
    secret = ""
    verification = nil
    message = nil
    progress = L10n.text(zh: "正在恢复…", en: "Restoring…")
    defer { progress = nil }
    do {
      let result = try await restore(source, point, format, key)
      self.source = nil
      withdrawalNotice = result.withdrawalNotice
      restored = true
      let records = L10n.Settings.recordCount(result.database.records)
      message = L10n.text(zh: "已恢复 \(records)记录。", en: "Restored \(records).")
    } catch { message = error.localizedDescription }
  }
}
