import AppKit
import CollectorCore

extension MacReader {
  static func systemRoute(_ detail: Object) -> Route? {
    guard let name = detail["page"] as? String else { return nil }
    switch name {
    case "runLog": return .runtime
    case "source": return (detail["id"] as? String).map(Route.source)
    case "modelTask": return (detail["id"] as? String).map { .settings(.modelTask($0)) }
    default:
      let choices: [SettingsSubpage] = [.backup, .spaceCleanup, .fullBackup, .screenSources, .transcription, .catchUp,
                                        .audioRetention, .privacyRules, .models, .changeModel, .backend, .audit, .schedule]
      return choices.first { String(describing: $0) == name }.map(Route.settings)
    }
  }

  func sourceAction(_ command: String, _ args: Object) throws -> Object {
    guard store.api.currentBinding == binding else { throw NSHFailure.changed }
    let key = args["source"] as? String
    switch command {
    case "set_source_enabled":
      guard let key, let on = args["enabled"] as? Bool,
            store.capture.source(key) != nil || (key == "wechat" && on) else { throw NSHFailure.invalid }
      store.perform(.setSource(key, on))
      return status()
    case "settings_run_source":
      guard let key, let source = store.capture.source(key), source.enabled, source.canRunNow,
            !source.running, !store.capture.isPaused, !store.extensions.busy else { throw NSHFailure.denied }
      store.perform(.runSource(key))
      return status()
    case "set_session_tool_enabled":
      guard let key, AgentTools.session(source: key) != nil, let on = args["enabled"] as? Bool else { throw NSHFailure.invalid }
      store.perform(.setSessionEnabled(key, on))
    case "session_tools": break
    default: throw NSHFailure.invalid
    }
    let sessions = store.capture.sessionCapture
    let tools: [Object] = AgentTools.sessionSources.map { key in
      var item: Object = ["source": key, "enabled": sessions.enabled(key), "scanned": sessions.scanned(key)]
      item["scan"] = sessions.scan[key]
      if let bundle = AgentTools.session(source: key)?.bundle {
        item["installed"] = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) != nil
      }
      return item
    }
    return ["scanned": AgentTools.sessionSources.filter(sessions.enabled).allSatisfy(sessions.scanned), "tools": tools]
  }

  struct ExportSelection {
    let ticket = UUID().uuidString
    let url: URL
    let exporting: Bool
    let includesPrivate: Bool
  }

  /// Only one outstanding, app-issued folder selection per window. Never take
  /// a filesystem destination or a private-content grant from the script.
  func chooseFolder(_ args: Object) async throws -> Object? {
    guard let window = surface?.view.window, window.attachedSheet == nil, store.controls is AppDelegate,
          let binding, binding.remote == nil, binding == store.api.currentBinding,
          let text = args["text"] as? Object else { throw NSHFailure.denied }
    selectedFolder = nil
    let exporting = text["option"] != nil
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = exporting
    panel.allowsMultipleSelection = false
    panel.resolvesAliases = true
    panel.message = exporting ? L10n.Settings.exportPlainText : L10n.Settings.importMessage
    panel.prompt = exporting ? L10n.Settings.exportPrompt : L10n.Settings.importPrompt
    let option = NSButton(checkboxWithTitle: L10n.Settings.exportIncludePrivate, target: nil, action: nil)
    if exporting {
      option.state = .off
      option.sizeToFit()
      panel.accessoryView = option
      panel.isAccessoryViewDisclosed = true
    }
    guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return nil }
    guard !Task.isCancelled, binding == store.api.currentBinding, surface?.view.window === window else { throw NSHFailure.changed }
    let selection = ExportSelection(url: url, exporting: exporting, includesPrivate: exporting && option.state == .on)
    selectedFolder = selection
    return ["path": selection.ticket, "option": selection.includesPrivate]
  }

  func useFolder(_ command: String, _ args: Object) async throws -> Object? {
    guard let chosen = selectedFolder, chosen.ticket == args["folder"] as? String,
          chosen.exporting == (command == "settings_export_records"),
          let binding, binding.remote == nil, binding == store.api.currentBinding, let app = store.controls as? AppDelegate
    else { throw NSHFailure.denied }
    selectedFolder = nil
    if chosen.exporting {
      switch await UserExportCommand.export(config: app.config, destination: chosen.url, includePrivate: chosen.includesPrivate) {
      case .success(let folder): NSWorkspace.shared.activateFileViewerSelecting([folder]); return nil
      case .exists: throw NSHFailure.folderExists
      case .changed: throw NSHFailure.exportChanged
      case .failed: throw NSHFailure.unavailable
      }
    }
    switch await UserExportCommand.importFolder(config: app.config, folder: chosen.url) {
    case .imported(let added, let skipped, let rejected):
      if added > 0 { store.didAddNote() }
      return ["imported": added, "skipped": skipped, "rejected": rejected]
    case .invalid: throw NSHFailure.invalidImport
    case .failed: throw NSHFailure.unavailable
    }
  }
}
