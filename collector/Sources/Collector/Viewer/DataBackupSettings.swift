import AppKit
import CollectorCore
import Foundation
import SwiftUI

struct DataBackupSettingsRow: View {
  let config: Config
  @State private var showing = false

  var body: some View {
    SettingsRow {
      Button(L10n.text(zh: "备份…", en: "Back up…")) { showing = true }
    } label: {
      Text(L10n.text(zh: "数据库备份", en: "Database backup"))
      Text(L10n.text(zh: "保存文字记录和整理设置，方便迁移到服务器。", en: "Save text records and summary settings to move them to a server."))
        .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
    }
    .sheet(isPresented: $showing) { DataBackupSheet(config: config) }
  }
}

private struct DataBackupSheet: View {
  let config: Config
  @Environment(\.dismiss) private var dismiss
  @State private var parent: URL?
  @State private var busy = false
  @State private var result: DataBackup.Result?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.text(zh: "数据库备份", en: "Database backup")).font(.system(size: TextSize.title, weight: .semibold))
      Text(L10n.text(
        zh: "数据库备份包含加密的文字记录和整理设置。要一起保存录音和截图，请使用「通用 → 自动备份」。密钥请单独保管。",
        en: "This backup contains encrypted text records and summary settings. To include recordings and screenshots, use General → Automatic backup. Keep your keys separately."
      )).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      HStack {
        Button(L10n.text(zh: "选择保存位置…", en: "Choose save location…"), action: pickFolder)
          .disabled(busy)
        if let parent { Text(parent.lastPathComponent).lineLimit(1).truncationMode(.middle) }
      }
      if busy {
        ProgressView(L10n.text(zh: "正在备份…", en: "Backing up…")).controlSize(.small)
      } else if let result {
        SettingsMessage(text: result.message, warning: !result.isSuccess)
        if case let .success(path, _) = result {
          Text(path).font(.system(size: TextSize.caption)).textSelection(.enabled).lineLimit(2).truncationMode(.middle)
        }
      }
      HStack {
        Spacer()
        Button(L10n.text(zh: "关闭", en: "Close")) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(L10n.text(zh: "开始备份", en: "Back up"), action: run)
          .buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(busy || parent == nil)
      }
    }
    .padding(24)
    .frame(width: 460)
  }

  private func pickFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.resolvesAliases = true
    panel.begin { response in
      if response == .OK {
        parent = panel.url
        result = nil
      }
    }
  }

  private func run() {
    guard let parent, !busy else { return }
    busy = true
    result = nil
    Task {
      result = await DataBackup.run(config: config, parent: parent)
      busy = false
    }
  }
}

private enum DataBackup {
  enum Result: Sendable {
    case success(path: String, records: Int)
    case changed, exists, invalidDestination, timeout, failed

    var isSuccess: Bool {
      if case .success = self { return true }
      return false
    }

    var message: String {
      switch self {
      case let .success(_, records):
        return L10n.text(zh: "备份完成，共 \(records) 条文字记录。", en: "Backup finished with \(records) text records.")
      case .changed:
        return L10n.text(zh: "备份时记录库仍在写入，请稍后再试。", en: "The record library changed during backup. Try again shortly.")
      case .exists:
        return L10n.text(zh: "目标位置已经有同名备份，请换一个文件夹后再试。", en: "A backup with the same name already exists there. Choose another folder and try again.")
      case .invalidDestination:
        return L10n.text(zh: "保存位置不可用，请选择一个已有且可写的文件夹。", en: "Choose an existing writable folder for the backup.")
      case .timeout:
        return L10n.text(zh: "备份时间过长，尚未完成。请稍后再试。", en: "The backup took too long and did not finish. Try again shortly.")
      case .failed:
        return L10n.text(zh: "备份没有完成，请检查磁盘空间和数据目录权限。", en: "The backup did not finish. Check disk space and data-folder permissions.")
      }
    }
  }

  private struct Manifest: Decodable {
    struct Database: Decodable { let records: Int }
    let database: Database
  }

  static func run(config: Config, parent: URL) async -> Result {
    guard let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun) else { return .failed }
    let stamp = DateFormatter.backupStamp.string(from: Date())
    let output = parent.appendingPathComponent("tacit-backup-\(stamp)", isDirectory: true)
    guard !FileManager.default.fileExists(atPath: output.path) else { return .exists }
    return await Task.detached(priority: .utility) {
      let process = Process(), stdout = Pipe(), stderr = Pipe()
      process.executableURL = URL(fileURLWithPath: config.bun)
      process.arguments = ["--no-install", repo + "/hub/src/cli.ts", "backup", "create", "--data-dir", config.dataDir.path, "--output", output.path]
      process.currentDirectoryURL = URL(fileURLWithPath: repo)
      var environment = ProcessInfo.processInfo.environment
      environment["RA_DATA_DIR"] = config.dataDir.path
      process.environment = environment
      process.standardOutput = stdout
      process.standardError = stderr
      process.standardInput = FileHandle.nullDevice
      var timedOut = false
      let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
      do { try process.run() } catch { return .failed }
      timer.schedule(deadline: .now() + 300)
      timer.setEventHandler {
        if process.isRunning {
          timedOut = true
          process.terminate()
        }
      }
      timer.resume()
      let response = stdout.fileHandleForReading.readDataToEndOfFile()
      let error = String(decoding: stderr.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
      process.waitUntilExit()
      timer.cancel()
      if timedOut { return .timeout }
      guard process.terminationStatus == 0 else {
        if error.contains("backup_file_changed") { return .changed }
        if error.contains("backup_bundle_exists") { return .exists }
        if error.contains("backup_output_invalid") { return .invalidDestination }
        return .failed
      }
      guard let manifest = try? JSONDecoder().decode(Manifest.self, from: response) else { return .failed }
      return .success(path: output.path, records: manifest.database.records)
    }.value
  }
}

private extension DateFormatter {
  static let backupStamp: DateFormatter = {
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = .current
    formatter.dateFormat = "yyyyMMdd-HHmmss"
    return formatter
  }()
}
