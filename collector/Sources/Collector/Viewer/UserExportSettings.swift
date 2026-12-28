import AppKit
import CollectorCore
import Foundation
import SwiftUI

struct UserExportSettingsRow: View {
  let config: Config
  @State private var busy: Busy?
  @State private var message: Message?

  private enum Busy { case exporting, importing }
  private struct Message { let text: String; let warning: Bool }

  var body: some View {
    Group {
      SettingsRow(L10n.Settings.textRecords, icon: "file-text") {
        if let busy {
          ProgressView().controlSize(.small)
            .accessibilityLabel(busy == .exporting ? L10n.Settings.exportInProgress : L10n.Settings.importInProgress)
        } else {
          Button(L10n.Settings.importAction, action: chooseImport)
          Button(L10n.Settings.exportAction, action: chooseExport)
        }
      }
      if let message { SettingsMessage(text: message.text, warning: message.warning) }
    }
  }

  private func folderPanel(message: String, prompt: String, canCreate: Bool) -> NSOpenPanel {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = canCreate
    panel.allowsMultipleSelection = false
    panel.resolvesAliases = true
    panel.message = message
    panel.prompt = prompt
    return panel
  }

  /// One panel picks the folder and carries the only option, so exporting takes a single confirmation.
  private func chooseExport() {
    let panel = folderPanel(message: L10n.Settings.exportPlainText, prompt: L10n.Settings.exportPrompt, canCreate: true)
    let includePrivate = NSButton(checkboxWithTitle: L10n.Settings.exportIncludePrivate, target: nil, action: nil)
    includePrivate.state = .off
    includePrivate.sizeToFit()
    let accessory = NSView(frame: NSRect(x: 0, y: 0, width: includePrivate.frame.width + 40, height: includePrivate.frame.height + 20))
    includePrivate.setFrameOrigin(NSPoint(x: 20, y: 10))
    accessory.addSubview(includePrivate)
    panel.accessoryView = accessory
    panel.isAccessoryViewDisclosed = true
    panel.begin { response in
      guard response == .OK, let directory = panel.url else { return }
      let withPrivate = includePrivate.state == .on
      busy = .exporting
      message = nil
      Task {
        let result = await UserExportCommand.export(config: config, destination: directory, includePrivate: withPrivate)
        busy = nil
        switch result {
        case let .success(folder): NSWorkspace.shared.activateFileViewerSelecting([folder])
        case .changed: message = Message(text: L10n.Settings.exportRecordsChanged, warning: true)
        case .exists: message = Message(text: L10n.Settings.exportFolderExists, warning: true)
        case .failed: message = Message(text: L10n.Settings.exportFailed, warning: true)
        }
      }
    }
  }

  /// Existing and deleted records are skipped by the import itself, so choosing the folder is the confirmation.
  private func chooseImport() {
    let panel = folderPanel(message: L10n.Settings.importMessage, prompt: L10n.Settings.importPrompt, canCreate: false)
    panel.begin { response in
      guard response == .OK, let folder = panel.url else { return }
      busy = .importing
      message = nil
      Task {
        let result = await UserExportCommand.importFolder(config: config, folder: folder)
        busy = nil
        switch result {
        case let .imported(imported, skipped, rejected):
          message = Message(text: L10n.Settings.importResult(imported: imported, skipped: skipped, rejected: rejected), warning: false)
        case .invalid: message = Message(text: L10n.Settings.importInvalidFolder, warning: true)
        case .failed: message = Message(text: L10n.Settings.importFailed, warning: true)
        }
      }
    }
  }
}

private enum UserExportCommand {
  enum ExportOutcome: Sendable { case success(URL), changed, exists, failed }
  enum ImportOutcome: Sendable { case imported(Int, Int, Int), invalid, failed }
  struct ExportReceipt: Decodable { let path: String }
  struct ImportReceipt: Decodable { let imported: Int; let skipped: Int; let rejected: Int }

  static func export(config: Config, destination: URL, includePrivate: Bool) async -> ExportOutcome {
    let arguments = ["export", "--data-dir", config.dataDir.path, "--out", destination.path] + (includePrivate ? ["--include-private"] : [])
    guard let output = await run(config: config, arguments: arguments) else { return .failed }
    if output.status == 0, let receipt: ExportReceipt = lastJSON(output.data) {
      return .success(URL(fileURLWithPath: receipt.path, isDirectory: true))
    }
    let error = String(decoding: output.data, as: UTF8.self)
    if error.contains("(export_records_changed)") { return .changed }
    if error.contains("(export_folder_exists)") { return .exists }
    return .failed
  }

  static func importFolder(config: Config, folder: URL) async -> ImportOutcome {
    guard let output = await run(config: config, arguments: ["import", folder.path, "--data-dir", config.dataDir.path]) else { return .failed }
    if output.status == 0, let receipt: ImportReceipt = lastJSON(output.data) {
      return .imported(receipt.imported, receipt.skipped, receipt.rejected)
    }
    // Every format, checksum and manifest problem is reported with an import_ code.
    return String(decoding: output.data, as: UTF8.self).contains("(import_") ? .invalid : .failed
  }

  /// Warnings may share the pipe with the receipt, which is always the last JSON line.
  private static func lastJSON<T: Decodable>(_ data: Data) -> T? {
    for line in data.split(separator: 0x0A).reversed() where line.first == UInt8(ascii: "{") {
      if let value = try? JSONDecoder().decode(T.self, from: Data(line)) { return value }
    }
    return nil
  }

  private static func run(config: Config, arguments: [String]) async -> (status: Int32, data: Data)? {
    guard let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun) else { return nil }
    let bun = config.bun, zone = TimeZone.current.identifier
    return await Task.detached(priority: .utility) { () -> (status: Int32, data: Data)? in
      let process = Process(), result = Pipe()
      process.executableURL = URL(fileURLWithPath: bun)
      process.arguments = ["--no-install", repo + "/hub/src/cli.ts"] + arguments
      process.currentDirectoryURL = URL(fileURLWithPath: repo)
      var environment = ProcessInfo.processInfo.environment
      // Match the computer's timeline, even when the local background service has a fixed zone.
      environment["TZ"] = zone
      process.environment = environment
      process.standardInput = FileHandle.nullDevice
      process.standardOutput = result
      process.standardError = result
      do { try process.run() } catch { return nil }
      let data = result.fileHandleForReading.readDataToEndOfFile()
      process.waitUntilExit()
      return (process.terminationStatus, data)
    }.value
  }
}
