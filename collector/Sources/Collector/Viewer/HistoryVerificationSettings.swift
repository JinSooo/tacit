import AppKit
import CollectorCore
import SwiftUI

struct HistoryVerificationSettingsRow: View {
  let config: Config
  @State private var showing = false

  var body: some View {
    SettingsRow(L10n.text(zh: "验证文字备份", en: "Verify text backup")) {
      Button(L10n.text(zh: "核验…", en: "Verify…")) { showing = true }
    }
    .sheet(isPresented: $showing) { HistoryVerificationSheet(config: config) }
  }
}

private struct HistoryVerificationSheet: View {
  let config: Config
  @Environment(\.dismiss) private var dismiss
  @State private var file: URL?
  @State private var format = HistoryVerification.Format.database
  @State private var secret = ""
  @State private var busy = false
  @State private var result: HistoryVerification.Result?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.text(zh: "验证文字备份", en: "Verify text backup")).font(.system(size: TextSize.title, weight: .semibold))
      Text(L10n.text(
        zh: "请选择停止旧后台后拷出的 history.db。只在本机核验库里的文字记录，原始音频需另外备份。",
        en: "Choose the history.db copy made after stopping the old background service. This checks the text records on this computer. Back up original audio separately."
      )).foregroundStyle(Palette.muted)
      HStack {
        Button(L10n.text(zh: "选择备份…", en: "Choose backup…"), action: pickFile)
          .disabled(busy)
        if let file { Text(file.lastPathComponent).lineLimit(1).truncationMode(.middle) }
      }
      Picker(L10n.text(zh: "密钥类型", en: "Key type"), selection: $format) {
        Text(L10n.text(zh: "Mac 数据库密钥", en: "Mac database key")).tag(HistoryVerification.Format.database)
        Text(L10n.text(zh: "Windows 根密钥", en: "Windows master key")).tag(HistoryVerification.Format.sealed)
      }.disabled(busy)
      .onChange(of: format) { _, _ in secret = ""; result = nil }
      SecureField(L10n.text(zh: "粘贴密钥", en: "Paste key"), text: Binding(
        get: { secret }, set: { secret = $0; result = nil }
      )).disabled(busy)
      Text(format == .database
           ? L10n.text(zh: "粘贴导出的 db-key 那一行，或其中的十六进制密钥。", en: "Paste the exported db-key line or its hexadecimal key.")
           : L10n.text(zh: "把同份备份的 secrets.enc 放在 history.db 旁，粘贴导出的 64 位十六进制根密钥。",
                       en: "Keep secrets.enc from the same backup beside history.db. Paste the exported 64-character hexadecimal master key."))
        .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
      if busy {
        ProgressView(L10n.text(zh: "正在核验…", en: "Verifying…")).controlSize(.small)
      } else if let result {
        SettingsMessage(text: result.message, warning: result.status != .ok)
      }
      HStack {
        Spacer()
        Button(L10n.text(zh: "关闭", en: "Close")) { secret = ""; dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(L10n.text(zh: "核验", en: "Verify"), action: verify)
          .buttonStyle(.accent).keyboardShortcut(.defaultAction).disabled(busy || file == nil || secret.isEmpty)
      }
    }
    .padding(24)
    .frame(width: 460)
  }

  private func pickFile() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    panel.resolvesAliases = true
    panel.begin { response in
      if response == .OK {
        file = panel.url
        secret = ""
        result = nil
      }
    }
  }

  private func verify() {
    guard let file, !busy, !secret.isEmpty else { return }
    let request = HistoryVerification.Request(file: file.path, format: format, secret: secret)
    secret = ""
    result = nil
    busy = true
    Task {
      result = await HistoryVerification.run(request, config: config)
      busy = false
    }
  }
}

enum HistoryVerification {
  enum Format: String, Encodable, Sendable { case database, sealed }
  struct Request: Encodable, Sendable { let file: String; let format: Format; let secret: String }
  enum Status: String, Decodable {
    case ok, incomplete, unreadable, unavailable
    case liveDatabase = "live_database", notHistory = "not_history", missingSecrets = "missing_secrets"
    case invalidKey = "invalid_key", wrongKey = "wrong_key", rootOrSecrets = "root_or_secrets"
  }
  struct Result: Decodable {
    let status: Status
    var count: Int?
    var first: String?
    var last: String?

    var message: String {
      switch status {
      case .ok:
        if count == 0 { return L10n.text(zh: "备份通过完整性检查。库里有 0 条记录。", en: "The backup passed the integrity check. It contains 0 records.") }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let count, let first = first.flatMap(iso.date(from:)), let last = last.flatMap(iso.date(from:)) {
          let start = Fmt.date(first), end = Fmt.date(last)
          return L10n.text(zh: "备份通过完整性检查。\(count) 条记录，最早 \(start)，最晚 \(end)。",
                           en: "The backup passed the integrity check. \(L10n.Settings.recordCount(count, lang: .en)), from \(start) to \(end).")
        }
        return Result(status: .unavailable).message
      case .liveDatabase:
        return L10n.text(zh: "选中了应用的本机库。请停止旧后台后，把库拷贝到别处再选副本。",
                         en: "You selected the app’s local library. Stop the old background service, make a copy elsewhere, and select that copy.")
      case .incomplete:
        return L10n.text(zh: "备份不完整、已损坏或仍在使用。请在旧后台停止后重新拷贝。",
                         en: "The backup is incomplete, damaged, or still in use. Copy it again after the old background service stops.")
      case .notHistory:
        return L10n.text(zh: "这个文件不是 Tacit 文字库。请选择 history.db。", en: "This file is not a Tacit text library. Choose history.db.")
      case .missingSecrets:
        return L10n.text(zh: "缺少同份 Windows 备份的 secrets.enc，或文件里没有数据库密钥。",
                         en: "The matching Windows secrets.enc file is missing or contains no database key.")
      case .invalidKey:
        return L10n.text(zh: "密钥格式不对。请核对密钥类型和导出内容。", en: "Check the key type and the format of the exported key.")
      case .wrongKey:
        return L10n.text(zh: "无法解密文字库。请核对密钥是否与备份配套；库的开头也可能已损坏。",
                         en: "The library couldn’t be decrypted. Check that the key matches the backup. Its first page may also be damaged.")
      case .rootOrSecrets:
        return L10n.text(zh: "根密钥无法打开 secrets.enc。请核对它们是否配套，文件也可能已损坏。",
                         en: "The master key couldn’t decrypt secrets.enc. Check that they match. The file may also be damaged.")
      case .unreadable:
        return L10n.text(zh: "无法读取备份。请检查文件位置和读取权限。", en: "The backup couldn’t be read. Check the file location and read permissions.")
      case .unavailable:
        return L10n.text(zh: "本机核验工具不可用。请重新安装 Tacit 后再试。", en: "The local verification tool is unavailable. Reinstall Tacit and try again.")
      }
    }
  }

  static func run(_ request: Request, config: Config) async -> Result {
    guard let repo = config.repo else { return Result(status: .unavailable) }
    let dataDir = config.dataDir.path, bun = config.bun
    return await Task.detached(priority: .utility) {
      let fallback = Result(status: .unavailable)
      let process = Process(), input = Pipe(), output = Pipe()
      process.executableURL = URL(fileURLWithPath: bun)
      process.arguments = ["--no-install", repo + "/hub/src/cli.ts", "history-verify"]
      process.currentDirectoryURL = URL(fileURLWithPath: repo)
      var environment = ProcessInfo.processInfo.environment
      environment["RA_DATA_DIR"] = dataDir
      process.environment = environment
      process.standardInput = input
      process.standardOutput = output
      process.standardError = FileHandle.nullDevice
      guard var data = try? JSONEncoder().encode(request), data.count <= 32_768 else { return Result(status: .invalidKey) }
      defer { data.resetBytes(in: data.startIndex..<data.endIndex) }
      do { try process.run() } catch { return fallback }
      let wrote = FrozenHistoryCommands.writeInput(data, to: input.fileHandleForWriting.fileDescriptor)
      try? input.fileHandleForWriting.close()
      let response = output.fileHandleForReading.readDataToEndOfFile()
      process.waitUntilExit()
      guard wrote, process.terminationStatus == 0 else { return fallback }
      return (try? JSONDecoder().decode(Result.self, from: response)) ?? fallback
    }.value
  }
}
