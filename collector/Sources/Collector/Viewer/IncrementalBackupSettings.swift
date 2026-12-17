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

  struct Saved: Decodable {
    let createdAt: Date
    let records: Int
  }

  struct Status: Decodable {
    let path: String
    let last: Saved?
    let error: String?
  }

  struct Restored: Decodable {
    struct Database: Decodable { let records: Int }
    let database: Database
  }

  struct Failure: LocalizedError {
    let code: String

    var errorDescription: String? {
      switch code {
      case "backup_key_invalid":
        return L10n.text(zh: "密钥打不开这份备份，请核对类型和保存的密钥。", en: "This key cannot open the backup. Check the type and the key you saved.")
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

  @MainActor static func pickFolder(
    present: @MainActor (NSOpenPanel, @escaping (NSApplication.ModalResponse) -> Void) -> Void = { panel, reply in
      panel.begin(completionHandler: reply)
    }
  ) async -> URL? {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.resolvesAliases = true
    return await withCheckedContinuation { continuation in
      present(panel) { response in continuation.resume(returning: response == .OK ? panel.url : nil) }
    }
  }

  static func command<T: Decodable & Sendable>(config: Config, action: String, arguments: [String] = [],
                                               secret: String? = nil) async throws -> T {
    guard let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun) else {
      throw Failure(code: "backup_failed")
    }
    return try await Task.detached(priority: .utility) {
      let process = Process(), stdout = Pipe(), errors = Pipe(), input = Pipe()
      process.executableURL = URL(fileURLWithPath: config.bun)
      process.arguments = ["--no-install", repo + "/hub/src/cli.ts", "backup", action, "--data-dir", config.dataDir.path] + arguments
      process.currentDirectoryURL = URL(fileURLWithPath: repo)
      process.standardOutput = stdout
      process.standardError = errors
      process.standardInput = secret == nil ? FileHandle.nullDevice : input
      if let secret, secret.utf8.count > 4096 { throw Failure(code: "backup_key_invalid") }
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
    guard let status: Status? = try? await command(config: config, action: "status") else { return nil }
    return AutoBackupState(status)
  }

  /// 选好位置后开启自动备份，并马上备份一次。
  static func enable(config: Config, folder: URL) async throws -> Status {
    try await command(config: config, action: "save", arguments: ["--output", folder.path])
  }
}

/// 通用页第一行：自动备份 › 备份页。
struct AutoBackupSummaryRow: View {
  @Environment(ViewerStore.self) private var store
  let config: Config

  var body: some View {
    let state = store.autoBackup
    SettingsLinkRow(title: L10n.Settings.automaticBackup, value: value(state), message: problem(state)) {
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
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    SettingsRow {
      Button(L10n.text(zh: "选择位置…", en: "Choose location…")) {
        Task {
          guard !busy, let folder = await IncrementalBackup.pickFolder() else { return }
          await save(["--output", folder.path])
        }
      }.disabled(busy)
      if state != nil {
        Button(L10n.text(zh: "备份", en: "Back up")) { Task { await save([]) } }
          .disabled(busy)
      }
    } label: {
      Text(L10n.text(zh: "自动备份", en: "Automatic backup"))
      Group {
        Text(L10n.text(zh: "每天备份一次，已加密，旧的也留着。录音要另外备份。",
                       en: "Backs up once a day, encrypted, and keeps earlier copies. Back up audio separately."))
          .fixedSize(horizontal: false, vertical: true)
        if let state {
          Text(state.path).lineLimit(1).truncationMode(.middle)
          if let last = state.last {
            let date = Fmt.dateTime(last.createdAt)
            let count = L10n.Settings.recordCount(last.records)
            Text(L10n.text(zh: "最近一次备份于 \(date) 保存了 \(count)记录。",
                           en: "The last backup saved \(count) on \(date)."))
          }
        }
      }
      .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
    }
    .task {
      while !Task.isCancelled {
        if !busy { await refresh() }
        do { try await Task.sleep(for: .seconds(30)) } catch { break }
      }
    }
    if busy {
      ProgressView(L10n.Settings.backingUp).controlSize(.small)
    } else if let note = error ?? state?.error.map({ IncrementalBackup.Failure(code: $0).localizedDescription }) {
      SettingsMessage(text: note)
    }
    if store.backupKeyHint, state != nil {
      SettingsMessage(text: L10n.Settings.copyKeyBackupNext, warning: false)
    }
  }

  private func refresh() async {
    do {
      let status: IncrementalBackup.Status? = try await IncrementalBackup.command(config: config, action: "status")
      if !busy {
        state = status
        store.autoBackup = AutoBackupState(status)
      }
    } catch { /* The native command reports actionable errors when saving or restoring. */ }
  }

  private func save(_ arguments: [String]) async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    let wasOff = state == nil
    do {
      let saved: IncrementalBackup.Status = try await IncrementalBackup.command(config: config, action: "save", arguments: arguments)
      state = saved
      store.autoBackup = AutoBackupState(saved)
      if wasOff { store.backupKeyHint = true }
    }
    catch { self.error = error.localizedDescription }
  }
}

struct RestoreBackupRow: View {
  let config: Config
  let restore: (URL, IncrementalBackup.Point, HistoryVerification.Format, String) async throws -> Int
  let completed: () -> Void
  @State private var showingRestore = false

  var body: some View {
    SettingsRow(L10n.text(zh: "从备份恢复", en: "Restore from backup")) {
      Button(L10n.text(zh: "恢复…", en: "Restore…")) { showingRestore = true }
    }.sheet(isPresented: $showingRestore) {
      RestoreBackupSheet(config: config, restore: restore, completed: completed)
    }
  }
}

/// 通用 › 自动备份：自动备份，下面是复制密钥备份，最后是从备份恢复。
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
  let restore: (URL, IncrementalBackup.Point, HistoryVerification.Format, String) async throws -> Int
  let completed: () -> Void
  var finishInitial: (() throws -> Void)? = nil
  var downloadsSpeechModel = false
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var folder: URL?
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

  /// 第一次打开应用：多数人直接开始，换电脑的人才要恢复。
  private var welcoming: Bool { finishInitial != nil && points.isEmpty && !restored }
  private var animatesWelcome: Bool { welcoming && !reduceMotion && !Motion.reduced && !welcomePlayed }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      if welcoming {
        EnsoMark(size: 46, duration: animatesWelcome ? Motion.welcomeInkDuration : nil, delay: Motion.welcomeInkDelay)
      }
      Text(welcoming ? L10n.text(zh: "欢迎使用 Tacit", en: "Welcome to Tacit") : L10n.text(zh: "从备份恢复", en: "Restore from backup"))
        .font(.system(size: TextSize.title, weight: .semibold))
        .opacity(animatesWelcome && welcomePhase < 1 ? 0 : 1)
        .offset(y: animatesWelcome && welcomePhase < 1 ? 4 : 0)
      if welcoming {
        Text(downloadsSpeechModel ? L10n.Settings.firstSpeechModelDownload :
          L10n.text(zh: "换了电脑的话，可以先把以前的记录恢复过来。", en: "If you’re moving from another computer, you can restore your earlier records first."))
          .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
          .opacity(animatesWelcome && welcomePhase < 2 ? 0 : 1)
          .offset(y: animatesWelcome && welcomePhase < 2 ? 4 : 0)
      } else if !restored {
        Text(L10n.text(
          zh: "只能恢复到还没有记录的 Tacit。准备好旧电脑上单独保存的密钥。后来删掉的记录可能会跟着回来，录音要另外拷。",
          en: "You can only restore into a Tacit with no records yet. Have the key you saved from the old computer ready. Records deleted later may come back, and audio is copied separately."
        )).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
        HStack {
          Button(L10n.text(zh: "选择备份文件夹…", en: "Choose backup folder…")) { Task { await choose() } }.disabled(busy)
          if let folder { Text(folder.lastPathComponent).lineLimit(1).truncationMode(.middle) }
        }
      }
      if !points.isEmpty {
        Picker(L10n.text(zh: "恢复点", en: "Restore point"), selection: $point) {
          ForEach(points, id: \.self) { saved in
            Text(Fmt.dateTimeSeconds(saved.createdAt)).tag(Optional(saved))
          }
        }.disabled(busy || restored)
          .onChange(of: point, initial: true) { _, next in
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
          .onChange(of: format) { _, _ in secret = "" }
        SecureField(L10n.text(zh: "粘贴密钥", en: "Paste key"), text: $secret)
          .disabled(busy || restored)
      }
      if busy {
        ProgressView().controlSize(.small)
      } else if let message {
        SettingsMessage(text: message, warning: !restored)
      }
      HStack {
        if welcoming {
          Button(L10n.text(zh: "从备份恢复…", en: "Restore from backup…")) { Task { await choose() } }.buttonStyle(.neutral).disabled(busy)
        }
        Spacer()
        if let finishInitial {
          Button(points.isEmpty || restored ? L10n.text(zh: "开始记录", en: "Start recording")
                 : L10n.text(zh: "不恢复，直接开始", en: "Start without restoring")) {
            do {
              try finishInitial()
              if restored { completed() }
            } catch { message = error.localizedDescription }
          }.buttonStyle(.accent).keyboardShortcut(points.isEmpty || restored ? .defaultAction : nil).disabled(busy)
        } else {
          Button(L10n.text(zh: "关闭", en: "Close")) {
            secret = ""
            dismiss()
            if restored { completed() }
          }.buttonStyle(.neutral).keyboardShortcut(.cancelAction).disabled(busy)
        }
        if !restored && !welcoming {
          Button(L10n.text(zh: "恢复", en: "Restore")) { Task { await run() } }
            .buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(busy || point == nil || secret.isEmpty)
        }
      }
      .opacity(animatesWelcome && welcomePhase < 3 ? 0 : 1)
    }
    .padding(24).frame(width: 460).interactiveDismissDisabled(busy || restored || finishInitial != nil)
    .task(id: welcoming) {
      guard animatesWelcome else { return }
      let clock = ContinuousClock()
      let start = clock.now
      do {
        for (index, delay) in [Motion.welcomeTitleDelay, Motion.welcomeDescriptionDelay, Motion.welcomeActionsDelay].enumerated() {
          try await clock.sleep(until: start + .seconds(delay))
          withAnimation(Motion.welcomeReveal) { welcomePhase = index + 1 }
        }
      } catch { return }
    }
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
    folder = picked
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

  private func run() async {
    guard !busy, let folder, let point, !secret.isEmpty else { return }
    let key = secret
    secret = ""
    message = nil
    busy = true
    defer { busy = false }
    do {
      let count = try await restore(folder, point, format, key)
      restored = true
      let records = L10n.Settings.recordCount(count)
      message = L10n.text(zh: "已恢复 \(records)记录。", en: "Restored \(records).")
    } catch { message = error.localizedDescription }
  }
}
