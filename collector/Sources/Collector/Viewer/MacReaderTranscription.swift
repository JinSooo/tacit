import AppKit
import CollectorCore

/// The renderer can see model names and whether a credential is present.
/// Secrets never enter the JS runtime, including when a replacement is typed.
@MainActor final class MacReaderTranscription {
  typealias Object = MacReader.Object
  private var busy = false
  private weak var prompt: NSWindow?

  func dismiss() {
    if let prompt, let window = prompt.sheetParent { window.endSheet(prompt, returnCode: .cancel) }
  }

  static func update(_ input: Object, current: CloudTranscriptionSettings) throws -> CloudTranscriptionSettings {
    guard let mode = (input["mode"] as? String).flatMap(CloudTranscriptionSettings.Mode.init(rawValue:)),
          let preset = input["preset"] as? String, CloudTranscriptionPreset.all.contains(where: { $0.id == preset }),
          let workspace = input["workspaceID"] as? String, let address = input["baseURL"] as? String,
          let model = input["model"] as? String, [workspace, address, model].allSatisfy({ $0.utf8.count < 8192 })
    else { throw NSHFailure.invalid }
    var settings = CloudTranscriptionSettings(mode: mode, preset: preset, workspaceID: workspace, baseURL: address, model: model)
    // Changing mode or endpoint must not select an unverified download.
    settings.quality = current.quality
    return settings
  }

  static func snapshot(_ settings: CloudTranscriptionSettings, installed: [String],
                       hasKey: Bool = false, keyUnavailable: Bool = false) -> Object {
    var editor: Object = ["mode": settings.mode.rawValue, "preset": settings.preset, "workspaceID": settings.workspaceID,
                          "baseURL": settings.baseURL, "model": settings.model]
    editor["quality"] = settings.quality
    return ["settings": editor, "recordingNotice": settings.recordingNotice,
            "qualities": TranscriptionQuality.allCases.map(\.rawValue), "installed": installed,
            "hasKey": hasKey, "keyUnavailable": keyUnavailable, "canTest": hasKey && settings.endpoint != nil]
  }

  private func ask(for provider: CloudTranscriptionPreset, in window: NSWindow) async throws -> String? {
    guard window.attachedSheet == nil else { throw NSHFailure.unavailable }
    let dialog = NSAlert()
    dialog.messageText = L10n.text(zh: provider.label, en: provider.labelEN)
    dialog.informativeText = L10n.text(zh: "API key 将保存在这台 Mac 的钥匙串中。", en: "The API key will be saved in this Mac’s Keychain.")
    let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 308, height: 26))
    field.placeholderString = "API key"
    field.setAccessibilityLabel("API key")
    dialog.accessoryView = field
    dialog.addButton(withTitle: L10n.Settings.save)
    dialog.addButton(withTitle: L10n.Settings.cancel)
    dialog.window.initialFirstResponder = field
    prompt = dialog.window
    defer { field.stringValue = ""; prompt = nil }
    guard await dialog.beginSheetModal(for: window) == .alertFirstButtonReturn else { return nil }
    let key = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard CloudTranscriptionSecrets.isValidKey(key) else { throw NSHFailure.transcriptionKey }
    return key
  }

  func run(_ command: String, _ args: Object, reader: MacReader) async throws -> Object? {
    let reading = command == "audio_transcription_status"
    guard let app = reader.store.controls as? AppDelegate else {
      if reading { return Self.snapshot(.init(), installed: ["fast"]) }
      throw NSHFailure.unavailable
    }
    let config = app.config, root = config.dataDir
    let epoch = reader.contentEpoch
    func check() throws {
      try Task.checkCancellation()
      guard reader.binding == reader.store.api.currentBinding, !WindowVisibility.sessionLocked,
            epoch == reader.contentEpoch, reader.surface != nil else { throw NSHFailure.changed }
    }
    func fresh(_ expected: CloudTranscriptionSettings) throws {
      try check()
      guard CloudTranscriptionSettings.load(in: root) == expected else { throw NSHFailure.changed }
    }
    func status() async throws -> Object {
      let value = CloudTranscriptionSettings.load(in: root)
      if reading, args["editor"] as? Bool != true {
        return Self.snapshot(value, installed: [])
      }
      let installed = TranscriptionQuality.allCases.filter { $0 == .fast || $0.isInstalled(config) }.map(\.rawValue)
      guard value.mode == .cloud, let id = value.provider?.id else { return Self.snapshot(value, installed: installed) }
      let found: Bool? = await Task.detached { try? CloudTranscriptionSecrets().read(for: id) != nil }.value
      try fresh(value)
      return Self.snapshot(value, installed: installed, hasKey: found == true, keyUnavailable: found == nil)
    }
    if reading { return try await status() }
    guard !busy else { throw NSHFailure.unavailable }
    busy = true
    defer { busy = false }
    try check()
    let current = CloudTranscriptionSettings.load(in: root)
    switch command {
    case "audio_transcription_save":
      guard let update = args["update"] as? Object else { throw NSHFailure.invalid }
      try Self.update(update, current: current).save(in: root)
    case "audio_transcription_quality":
      guard let quality = (args["quality"] as? String).flatMap(TranscriptionQuality.init(rawValue:)),
            let download = args["allowDownload"] as? Bool, current.mode == .local else { throw NSHFailure.invalid }
      do {
        let use = try await AudioModelDownload.prepareTranscription(quality, config: config, allowDownload: download)
        defer { use?.release() }
        try fresh(current)
        var next = current
        next.quality = quality.rawValue
        try next.save(in: root)
      } catch AudioModelDownload.PreparationError.downloadRequired {
        throw NSHFailure.transcriptionDownload
      }
    case "mac_transcription_key", "audio_transcription_key":
      guard let provider = current.provider, current.mode == .cloud, provider.id == args["preset"] as? String,
            let window = reader.surface?.view.window else { throw NSHFailure.denied }
      let replacing = command == "mac_transcription_key"
      var key: String?
      if replacing {
        guard let value = try await ask(for: provider, in: window) else { return try await status() }
        key = value
      } else if !(args["key"] is NSNull) { throw NSHFailure.denied }
      try fresh(current)
      do {
        try await Task.detached { [key] in
          let secrets = CloudTranscriptionSecrets()
          if let key { try secrets.save(key, for: provider.id) }
          else { try secrets.clear(for: provider.id) }
        }.value
      } catch { throw NSHFailure.transcriptionKey }
      try fresh(current)
    case "audio_transcription_test":
      guard let endpoint = current.endpoint else { throw NSHFailure.denied }
      let error = await Task.detached { () -> CloudTranscriptionError? in
        guard let key = try? CloudTranscriptionSecrets().read(for: current.preset) else { return .key }
        do { try CloudTranscriptionClient().testConnection(endpoint: endpoint, key: key); return nil }
        catch { return error as? CloudTranscriptionError ?? .response }
      }.value
      try fresh(current)
      switch error {
      case .busy: throw NSHFailure.busy
      case .network: throw NSHFailure.network
      case .server: throw NSHFailure.server
      case .key: throw NSHFailure.key
      case .response: throw NSHFailure.response
      case nil: return nil
      }
    default: throw NSHFailure.invalid
    }
    try check()
    return try await status()
  }
}
