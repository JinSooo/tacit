import AppKit
import CollectorCore
import Foundation
import SwiftUI

struct DataBackupSettingsRow: View {
  let config: Config
  @State private var showing = false

  var body: some View {
    SettingsRow(L10n.text(zh: "整库备份", en: "Full data backup")) {
      Button(L10n.text(zh: "备份…", en: "Back up…")) { showing = true }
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
    VStack(alignment: .leading, spacing: 12) {
      Text(L10n.text(zh: "整库备份", en: "Full data backup")).font(.headline)
      Text(L10n.text(
        zh: "备份会生成一个新的目录，包含加密文字库和整理配置。服务端模式下会带上加密的密钥文件。原始录音不放进包里，请另行备份。密钥仍应放在密码管理器里，与备份分开保存。",
        en: "The backup creates a new folder with the encrypted text library and summarization settings. Server mode also includes its encrypted key file. Original audio is kept separate. Keep keys in a password manager, apart from this backup."
      )).foregroundStyle(Palette.muted)
      HStack {
        Button(L10n.text(zh: "选择保存位置…", en: "Choose save location…"), action: pickFolder)
          .disabled(busy)
        if let parent { Text(parent.lastPathComponent).lineLimit(1).truncationMode(.middle) }
      }
      Text(L10n.text(zh: "请选择数据目录之外的已有文件夹。Tacit 会在里面创建带时间的备份目录，不会覆盖已有目录。",
                      en: "Choose an existing folder outside Tacit’s data folder. Tacit creates a timestamped backup folder and never overwrites an existing one."))
        .font(.callout).foregroundStyle(Palette.muted)
      if busy {
        ProgressView(L10n.text(zh: "正在备份…", en: "Backing up…")).controlSize(.small)
      } else if let result {
        SettingsMessage(text: result.message, warning: !result.isSuccess)
        if case let .success(path, _) = result {
          Text(path).font(.caption).textSelection(.enabled).lineLimit(2).truncationMode(.middle)
        }
      }
      HStack {
        Spacer()
        Button(L10n.text(zh: "关闭", en: "Close")) { dismiss() }.keyboardShortcut(.cancelAction)
        Button(L10n.text(zh: "开始备份", en: "Back up"), action: run)
          .keyboardShortcut(.defaultAction).disabled(busy || parent == nil)
      }
    }
    .padding(20)
    .frame(width: 500)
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
