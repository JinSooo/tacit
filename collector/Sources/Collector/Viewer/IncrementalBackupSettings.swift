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

struct IncrementalBackupSettingsRows: View {
  let config: Config
  let restore: (URL, IncrementalBackup.Point, HistoryVerification.Format, String) async throws -> Int
  let completed: () -> Void
  @State private var state: IncrementalBackup.Status?
  @State private var busy = false
  @State private var error: String?
  @State private var showingRestore = false

  var body: some View {
    SettingsRow {
      Button(L10n.text(zh: "选择位置…", en: "Choose location…")) {
        Task {
          guard !busy, let folder = await IncrementalBackup.pickFolder() else { return }
          await save(["--output", folder.path])
        }
      }.disabled(busy)
      if state != nil {
        Button(L10n.text(zh: "立即备份", en: "Back up now")) { Task { await save([]) } }
          .disabled(busy)
      }
    } label: {
      Text(L10n.text(zh: "加密增量备份", en: "Encrypted incremental backup"))
      Group {
        Text(L10n.text(zh: "Tacit 运行时每天备份。旧恢复点会保留，原始录音需要另行备份。",
                       en: "Tacit backs up daily while running. Earlier restore points are kept. Back up original audio separately."))
          .fixedSize(horizontal: false, vertical: true)
        if let state {
          Text(state.path).lineLimit(1).truncationMode(.middle)
          if let last = state.last {
            Text(L10n.text(zh: "最近备份 \(last.createdAt.formatted())，\(last.records) 条记录。",
                           en: "Last backup \(last.createdAt.formatted()), \(last.records) records."))
          }
        }
      }
      .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
    }
    if busy {
      ProgressView(L10n.text(zh: "正在备份…", en: "Backing up…")).controlSize(.small)
    } else if let note = error ?? state?.error.map({ IncrementalBackup.Failure(code: $0).localizedDescription }) {
      SettingsMessage(text: note)
    }
    SettingsRow(L10n.text(zh: "从备份恢复", en: "Restore from backup")) {
      Button(L10n.text(zh: "恢复…", en: "Restore…")) { showingRestore = true }.disabled(busy)
    }.sheet(isPresented: $showingRestore, onDismiss: {
      Task { await refresh() }
    }) {
      RestoreBackupSheet(config: config, restore: restore, completed: completed)
    }
    .task {
      while !Task.isCancelled {
        if !busy { await refresh() }
        do { try await Task.sleep(for: .seconds(30)) } catch { break }
      }
    }
  }

  private func refresh() async {
    do {
      let status: IncrementalBackup.Status? = try await IncrementalBackup.command(config: config, action: "status")
      if !busy { state = status }
    } catch { /* The native command reports actionable errors when saving or restoring. */ }
  }

  private func save(_ arguments: [String]) async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do { state = try await IncrementalBackup.command(config: config, action: "save", arguments: arguments) }
    catch { self.error = error.localizedDescription }
  }
}

struct RestoreBackupSheet: View {
  let config: Config
  let restore: (URL, IncrementalBackup.Point, HistoryVerification.Format, String) async throws -> Int
  let completed: () -> Void
  var finishInitial: (() throws -> Void)? = nil
  @Environment(\.dismiss) private var dismiss
  @State private var folder: URL?
  @State private var points: [IncrementalBackup.Point] = []
  @State private var point: IncrementalBackup.Point?
  @State private var format = HistoryVerification.Format.database
  @State private var secret = ""
  @State private var busy = false
  @State private var message: String?
  @State private var restored = false

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(finishInitial == nil
           ? L10n.text(zh: "从备份恢复", en: "Restore from backup")
           : L10n.text(zh: "准备历史库", en: "Set up your history")).font(.headline)
      if finishInitial != nil && !restored {
        Text(L10n.text(zh: "可以从旧设备恢复，或从空库开始记录。", en: "Restore your history from a previous device or start recording with an empty library."))
          .foregroundStyle(Palette.muted)
      }
      if finishInitial == nil || !points.isEmpty {
        Text(L10n.text(
        zh: "只能恢复到空的本机历史库。选中的版本可能包含后来删除的原文。请准备从旧设备单独保存的密钥，原始录音另行恢复。",
        en: "Restore into an empty local library. The selected point may contain records deleted afterward. Have the key you saved from the old device ready. Restore original audio separately."
        )).foregroundStyle(Palette.muted)
      }
      HStack {
        Button(L10n.text(zh: "选择备份文件夹…", en: "Choose backup folder…")) { Task { await choose() } }
          .disabled(busy || restored)
        if let folder { Text(folder.lastPathComponent).lineLimit(1).truncationMode(.middle) }
      }
      if !points.isEmpty {
        Picker(L10n.text(zh: "恢复点", en: "Restore point"), selection: $point) {
          ForEach(points, id: \.self) { saved in
            Text(saved.createdAt.formatted(date: .abbreviated, time: .standard)).tag(Optional(saved))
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
        Spacer()
        if let finishInitial {
          Button(restored ? L10n.text(zh: "开始记录", en: "Start recording")
                 : L10n.text(zh: "从空库开始", en: "Start with an empty library")) {
            do {
              try finishInitial()
              if restored { completed() }
            } catch { message = error.localizedDescription }
          }.disabled(busy)
        } else {
          Button(L10n.text(zh: "关闭", en: "Close")) {
            secret = ""
            dismiss()
            if restored { completed() }
          }.keyboardShortcut(.cancelAction).disabled(busy)
        }
        if !restored {
          Button(L10n.text(zh: "恢复", en: "Restore")) { Task { await run() } }
            .keyboardShortcut(.defaultAction).disabled(busy || point == nil || secret.isEmpty)
        }
      }
    }.padding(20).frame(width: 500).interactiveDismissDisabled(busy || restored || finishInitial != nil)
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
      message = L10n.text(zh: "已恢复 \(count) 条记录。", en: "Restored \(count) records.")
    } catch { message = error.localizedDescription }
  }
}
