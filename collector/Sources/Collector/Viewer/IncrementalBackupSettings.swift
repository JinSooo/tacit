import AppKit
import CollectorCore
import Foundation
import SwiftUI

enum IncrementalBackup {
  struct Point: Decodable, Hashable {
    let id: String?
    let createdAt: Date
    let sealed: Bool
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
      return path == other.path && store == other.store && cloud == other.cloud && scope == other.scope
        && selectionId == other.selectionId
    }
  }

  struct Restored: Decodable {
    struct Database: Decodable { let records: Int }
    let database: Database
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
      case "backup_selection_changed":
        return L10n.text(zh: "备份位置或范围已有变化，请重新核对。", en: "Review the backup destination and contents again. They may have changed.")
      case "backup_plan_changed":
        return L10n.text(zh: "备份已变化，请重新检查空间。", en: "The backups changed. Check space again.")
      case "backup_cleanup_unsafe":
        return L10n.text(zh: "无法安全清理旧备份。若保存失败，请保留原文件，换个空位置备份。", en: "Tacit can’t safely clean up old backups. If saving fails, keep the original files and back up to an empty location.")
      case "backup_cut_unverified":
        return L10n.text(zh: "无法核对已删除的片段。请选择最新备份，并粘贴首次删除片段后重新复制的完整密钥备份。", en: "Cannot verify deleted segments. Choose the latest restore point and paste the full key backup copied after your first deletion.")
      case "backup_media_missing":
        return L10n.text(zh: "这个恢复点没有录音或截图，请选择其他恢复点。", en: "This restore point has no recordings or screenshots. Choose another point.")
      case "backup_media_unavailable":
        return L10n.text(zh: "无法读取本机录音或截图，请稍后再试。", en: "Couldn’t read local recordings or screenshots. Try again later.")
      case "backup_key_invalid":
        return L10n.text(zh: "密钥与备份不匹配。请核对密钥类型，并完整粘贴密钥备份。", en: "This key cannot open the backup. Check the type and the key you saved.")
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
    present: @MainActor (NSOpenPanel, @escaping (NSApplication.ModalResponse) -> Void) -> Void = { panel, reply in
      panel.begin(completionHandler: reply)
    }
  ) async -> URL? {
    let panel = NSOpenPanel()
    if forBackup { panel.message = contents }
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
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
        Button(L10n.text(zh: "云存储…", en: "Cloud storage…")) { cloudForm = true }
        if state?.cloud == true {
          Button(L10n.text(zh: "停止云备份", en: "Stop cloud backups")) {
            Task {
              await disconnectCloud()
            }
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
          if let last = state.last {
            let date = Fmt.dateTime(last.createdAt)
            let count = L10n.Settings.recordCount(last.records)
            Text(L10n.text(zh: "上次备份于 \(date)", en: "Last backup on \(date)"))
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
      SettingsMessage(text: L10n.text(zh: "你删过谈话片段。换机恢复时，请用首次删除后重新复制的完整密钥备份。",
        en: "To verify deleted conversation segments on a new computer, use the full key backup you copied after the first deletion."), warning: false)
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

  private func disconnectCloud() async {
    guard !backupControlsDisabled else { return }
    beginBackupChange()
    defer { busy = false }
    do {
      let _: Bool = try await IncrementalBackup.command(config: config, action: "disconnect-cloud")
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
      let count = IncrementalBackup.pointCount(result.removedPoints)
      let bytes = IncrementalBackup.byteCount(result.removedBytes)
      let report = result.removedPoints == 0
        ? L10n.text(zh: "已清理 \(bytes) 的剩余文件。", en: "Removed \(bytes) of leftover files.")
        : L10n.text(zh: "已删除 \(count)，共清理 \(bytes) 的备份文件。", en: "Removed \(count) and \(bytes) of backup files.")
      cleanupFeedback = result.incomplete
        ? (L10n.text(zh: "清理未完成，请重新检查备份空间。", en: "Cleanup was interrupted. Check backup space again."), true)
        : (report, false)
    } catch { cleanupFeedback = (error.localizedDescription, true) }
  }
}

struct RestoreBackupRow: View {
  private enum Action: String, Identifiable {
    case verify, restore
    var id: Self { self }
  }

  let config: Config
  let restore: (IncrementalBackup.Source, IncrementalBackup.Point, HistoryVerification.Format, String) async throws -> Int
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

/// One reflection along the primary action as it becomes visible. Keep the label
/// and hit area untouched, even if the sheet is dismissed during the sweep.
private struct WelcomeTrace: View {
  @State private var passed = false

  var body: some View {
    GeometryReader { frame in
      LinearGradient(colors: [.clear, Palette.onAccent.opacity(0.86), .clear],
                     startPoint: .init(x: 0.25, y: 0.4), endPoint: .init(x: 0.75, y: 0.6))
        .offset(x: (passed ? 1 : -1) * frame.size.width)
        .mask { RoundedRectangle(cornerRadius: Radius.control, style: .continuous).strokeBorder(lineWidth: 1.5) }
    }
    .accessibilityHidden(true).allowsHitTesting(false)
    .onAppear { withAnimation(Motion.welcomeTrace) { passed = true } }
  }
}

struct RestoreBackupSheet: View {
  let config: Config
  let restore: (IncrementalBackup.Source, IncrementalBackup.Point, HistoryVerification.Format, String) async throws -> Int
  let completed: () -> Void
  var finishInitial: (() throws -> Void)? = nil
  var downloadsSpeechModel = false
  var verifyOnly = false
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var source: IncrementalBackup.Source?
  @State private var cloudForm = false
  @State private var points: [IncrementalBackup.Point] = []
  @State private var point: IncrementalBackup.Point?
  @State private var format = HistoryVerification.Format.database
  @State private var secret = ""
  @State private var busy = false
  @State private var message: String?
  @State private var restored = false
  @State private var welcomePhase = 0
  @State private var welcomePlayed = false
  @State private var welcomeWasVisible = false
  @State private var exported = false
  @State private var verification: IncrementalBackup.RecoveryCheck?

  /// 第一次打开应用：多数人直接开始，换电脑的人才要恢复。
  private var welcoming: Bool { finishInitial != nil && points.isEmpty && !restored }
  private var animatesWelcome: Bool { welcoming && !reduceMotion && !Motion.reduced && !welcomePlayed }

  private var title: String {
    if verifyOnly { return L10n.text(zh: "验证备份", en: "Verify backup") }
    if welcoming { return L10n.text(zh: "欢迎使用 Tacit", en: "Welcome to Tacit") }
    return L10n.text(zh: "从备份恢复", en: "Restore from backup")
  }

  private var instructions: String {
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
    VStack(alignment: .leading, spacing: 16) {
      if welcoming {
        HStack(spacing: 76) {
          EnsoMark(size: 56, duration: animatesWelcome ? Motion.welcomeInkDuration : nil, gathersInk: true)
          WelcomeSignal().padding(.trailing, -28)
        }
      }
      Text(title)
        .font(.system(size: welcoming ? 28 : TextSize.title, weight: .semibold))
      if welcoming {
        VStack(alignment: .leading, spacing: 4) {
          Text(L10n.text(zh: "录音和 AI 对话按时间排列。搜几个字，找回原话。", en: "Recordings and AI chats share a timeline. Search a few words to find the original conversation."))
            .font(.system(size: TextSize.reading)).foregroundStyle(Palette.readingBody)
          Text(downloadsSpeechModel ? L10n.Settings.firstSpeechModelDownload :
            L10n.text(zh: "换了电脑？可以先恢复以前的记录。", en: "New computer? You can restore your previous records first."))
            .font(.system(size: TextSize.body)).foregroundStyle(Palette.muted)
        }
        .lineSpacing(TextSize.lineSpacing(TextSize.body))
        .fixedSize(horizontal: false, vertical: true)
        .padding(.bottom, 8)
        .opacity(animatesWelcome && welcomePhase < 1 ? 0.72 : 1)
        .offset(y: animatesWelcome && welcomePhase < 1 ? 3 : 0)
      } else if !restored {
        Text(instructions).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
        HStack {
          Button(L10n.text(zh: "选择备份文件夹…", en: "Choose backup folder…")) { Task { await choose() } }
            .buttonStyle(.neutral).disabled(busy)
          Button(L10n.text(zh: "云存储…", en: "Cloud storage…")) { cloudForm = true }.buttonStyle(.neutral).disabled(busy)
          if case .folder(let folder) = source { Text(folder.lastPathComponent).lineLimit(1).truncationMode(.middle) }
        }
      }
      if !points.isEmpty {
        Picker(L10n.text(zh: "恢复点", en: "Restore point"), selection: $point) {
          ForEach(points, id: \.self) { saved in
            Text(Fmt.dateTimeSeconds(saved.createdAt)).tag(Optional(saved))
          }
        }.disabled(busy || restored)
          .onChange(of: point, initial: true) { _, next in
            exported = false
            verification = nil
            format = next?.sealed == true ? .sealed : .database
            secret = ""
            message = nil
          }
        Picker(L10n.text(zh: "密钥类型", en: "Key type"), selection: $format) {
          Text(L10n.text(zh: "数据库密钥", en: "Database key")).tag(HistoryVerification.Format.database)
          if point?.sealed == true {
            Text(L10n.text(zh: "根密钥", en: "Master key")).tag(HistoryVerification.Format.sealed)
          }
        }.disabled(busy || restored)
          .onChange(of: format) { _, _ in secret = ""; verification = nil; message = nil }
        SecureField(L10n.text(zh: "粘贴密钥", en: "Paste key"), text: Binding(
          get: { secret }, set: { secret = $0; verification = nil; if verifyOnly { message = nil } }
        ))
          .disabled(busy || restored)
        if verifyOnly, verification == nil, let point, let notice = source?.verificationNotice(for: point) {
          SettingsMessage(text: notice, warning: false)
        }
        if !verifyOnly, !restored, point?.id != nil {
          Button(L10n.text(zh: "另存录音和截图…", en: "Save media as…")) { Task { await extractMedia() } }
            .buttonStyle(.neutral).disabled(busy || secret.isEmpty)
        }
      }
      if busy && verifyOnly && point != nil {
        ProgressView(L10n.text(zh: "正在验证备份…", en: "Verifying backup…")).controlSize(.small)
      } else if busy {
        ProgressView().controlSize(.small)
      } else if let verification {
        BackupRecoveryResult(result: verification)
      } else if let message {
        SettingsMessage(text: message, warning: !restored && !exported)
      }
      HStack {
        if welcoming {
          Menu {
            Button(L10n.text(zh: "选择备份文件夹…", en: "Choose backup folder…")) { Task { await choose() } }
            Button(L10n.text(zh: "我的云存储（S3 / WebDAV）…", en: "My cloud storage (S3 / WebDAV)…")) {
              cloudForm = true
            }
          } label: {
            HStack(spacing: 6) {
              Text(L10n.text(zh: "从备份恢复…", en: "Restore from backup…"))
              Image(systemName: "chevron.down").font(.caption).accessibilityHidden(true)
            }
            .frame(minHeight: 36)
          }.menuStyle(.button).menuIndicator(.hidden).buttonStyle(.neutral).fixedSize().disabled(busy)
        }
        Spacer()
        if let finishInitial {
          Button {
            do {
              try finishInitial()
              if restored { completed() }
            } catch { message = error.localizedDescription }
          } label: {
            Text(points.isEmpty || restored ? L10n.text(zh: "开始记录", en: "Start recording")
                 : L10n.text(zh: "不恢复，直接开始", en: "Start without restoring"))
              .padding(.horizontal, 6).frame(minHeight: 36)
          }.buttonStyle(.accent).keyboardShortcut(points.isEmpty || restored ? .defaultAction : nil).disabled(busy)
            .overlay {
              if animatesWelcome && welcomePhase == 2 { WelcomeTrace() }
            }
        } else {
          Button(L10n.text(zh: "关闭", en: "Close")) {
            secret = ""
            dismiss()
            if restored { completed() }
          }.buttonStyle(.neutral).keyboardShortcut(.cancelAction).disabled(busy)
        }
        if verifyOnly {
          Button(L10n.text(zh: "验证", en: "Verify")) { Task { await verify() } }
            .buttonStyle(.accent).keyboardShortcut(.defaultAction)
            .disabled(busy || point == nil || secret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        } else if !restored && !welcoming {
          Button(L10n.text(zh: "恢复", en: "Restore")) { Task { await run() } }
            .buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(busy || point == nil || secret.isEmpty)
        }
      }
      .opacity(animatesWelcome && welcomePhase < 2 ? 0.72 : 1)
    }
    .padding(welcoming ? 28 : 24).frame(width: welcoming ? 512 : 460)
    .background { if welcoming { Palette.paperRaised.ignoresSafeArea() } }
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
        point = saved.first
      }
    }
    .task(id: welcoming) {
      guard animatesWelcome else { return }
      let clock = ContinuousClock()
      let start = clock.now
      do {
        for (index, delay) in [Motion.welcomeDescriptionDelay, Motion.welcomeActionsDelay].enumerated() {
          try await clock.sleep(until: start + .seconds(delay))
          withAnimation(Motion.welcomeReveal) { welcomePhase = index + 1 }
        }
      } catch { return }
    }
    // A presenting sheet can spend several frames preparing its first draw.
    // Let the brush finish on SwiftUI's animation clock, never a wall-clock deadline.
    .onDisappear { welcomePlayed = true }
    .onChange(of: welcoming) { _, welcoming in
      if !welcoming { welcomePlayed = true }
    }
    .onAppear {
      welcomeWasVisible = WindowVisibility.visible
      if reduceMotion || Motion.reduced { welcomePlayed = true }
    }
    .onReceive(NotificationCenter.default.publisher(for: NSWindow.didChangeOcclusionStateNotification)
      .receive(on: DispatchQueue.main)) { _ in
        let visible = WindowVisibility.visible
        if welcomeWasVisible && !visible { welcomePlayed = true }
        welcomeWasVisible = visible
      }
    .onChange(of: reduceMotion) { _, reduced in
      if reduced { welcomePlayed = true }
    }
  }

  private func choose() async {
    guard !busy, let picked = await IncrementalBackup.pickFolder() else { return }
    busy = true
    defer { busy = false }
    source = .folder(picked)
    verification = nil
    message = nil
    point = nil
    points = []
    secret = ""
    do {
      points = try await IncrementalBackup.command(config: config, action: "points", arguments: ["--bundle", picked.path])
      point = points.first
      if points.isEmpty { message = L10n.text(zh: "这个文件夹里还没有恢复点。", en: "This folder has no restore points yet.") }
    } catch { message = error.localizedDescription }
  }

  private func verify() async {
    guard verifyOnly, !busy, let source, let point, !secret.isEmpty else { return }
    busy = true
    let key = secret
    secret = ""
    verification = nil
    message = nil
    defer { busy = false }
    do {
      verification = try await IncrementalBackup.verifyRecovery(config: config, source: source, point: point, format: format, key: key)
    } catch { message = error.localizedDescription }
  }

  private func extractMedia() async {
    guard !busy, let source, let id = point?.id, !secret.isEmpty else { return }
    busy = true
    defer { busy = false }
    guard let folder = await IncrementalBackup.pickFolder() else { return }
    let key = secret
    secret = ""
    message = nil
    exported = false
    do {
      let result: IncrementalBackup.Export = try await IncrementalBackup.command(
        config: config, action: "export-media",
        arguments: source.arguments + ["--point", id, "--format", format.rawValue, "--key-stdin", "--output", folder.path],
        secret: source.input(key: key))
      exported = true
      let name = URL(fileURLWithPath: result.folder).lastPathComponent
      message = L10n.text(zh: "已另存到 \(name)。", en: "Saved to \(name).")
      NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: result.folder)])
    } catch { message = error.localizedDescription }
  }

  private func run() async {
    exported = false
    guard !busy, let source, let point, !secret.isEmpty else { return }
    let key = secret
    secret = ""
    message = nil
    busy = true
    defer { busy = false }
    do {
      let count = try await restore(source, point, format, key)
      self.source = nil
      restored = true
      let records = L10n.Settings.recordCount(count)
      message = L10n.text(zh: "已恢复 \(records)记录。", en: "Restored \(records).")
    } catch { message = error.localizedDescription }
  }
}
