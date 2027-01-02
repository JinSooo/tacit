import AppKit
import CollectorCore

/// The bundled reader edits installed sources only. Updates use the origin
/// from the native registry, a reviewed preview and a single-use ticket.
@MainActor final class MacReaderPlugins {
  typealias Object = MacReader.Object
  private var shown: ExtensionPlugin?
  private var preview: ExtensionPreview?

  func clear(_ store: ViewerStore) {
    shown = nil
    if let ticket = preview?.ticket, let controls = store.controls {
      Task { _ = try? await controls.pluginCommand(PluginRequest(action: "discard", ticket: ticket)) }
    }
    preview = nil
  }

  private func encode<T: Encodable>(_ item: T) throws -> Any {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(item))
  }

  static func values(_ payload: Object, _ manifest: ExtensionManifest) throws -> [String: PluginValue] {
    guard let fields = payload["values"] as? Object, Set(fields.keys).isSubset(of: Set(manifest.config.map(\.key))) else {
      throw NSHFailure.invalid
    }
    let values = try JSONDecoder().decode([String: PluginValue].self, from: JSONSerialization.data(withJSONObject: fields))
    guard let valid = PluginDraft(values).submission(for: manifest) else { throw NSHFailure.invalid }
    return valid
  }

  func run(_ command: String, _ args: Object, reader: MacReader) async throws -> Any? {
    let store = reader.store, epoch = reader.contentEpoch
    func check() throws {
      try Task.checkCancellation()
      guard reader.binding == store.api.currentBinding, reader.contentEpoch == epoch, !WindowVisibility.sessionLocked else {
        throw NSHFailure.changed
      }
    }
    try check()
    if command == "extension_run" {
      guard let id = args["id"] as? String, store.capture.installedExtensions.contains(where: { $0.id == id })
        else { throw NSHFailure.changed }
      return try reader.sourceAction("settings_run_source", ["source": id])
    }
    if command == "extension_pick_path" {
      guard let shown, store.capture.installedExtensions.contains(shown), let directory = args["directory"] as? Bool,
            let key = args["key"] as? String, let window = reader.surface?.view.window,
            window.attachedSheet == nil else { throw NSHFailure.denied }
      let form = preview?.manifest ?? shown.manifest
      guard let field = form.config.first(where: { $0.key == key }),
            form.scope(of: field) == (directory ? .directory : .file) else { throw NSHFailure.invalid }
      let panel = NSOpenPanel()
      panel.canChooseDirectories = directory
      panel.canChooseFiles = !directory
      panel.allowsMultipleSelection = false
      guard await panel.beginSheetModal(for: window) == .OK else { return nil }
      try check()
      guard self.shown == shown else { throw NSHFailure.changed }
      return panel.url?.path
    }
    guard let request = args["request"] as? Object, let action = request["action"] as? String else { throw NSHFailure.invalid }
    if action == "discard" {
      guard let ticket = preview?.ticket, ticket == request["ticket"] as? String else { throw NSHFailure.changed }
      preview = nil
      _ = try await store.controls?.pluginCommand(PluginRequest(action: "discard", ticket: ticket))
      return Object()
    }
    guard let id = request["id"] as? String,
          let plugin = store.capture.installedExtensions.first(where: { $0.id == id }), !store.extensions.busy else {
      throw NSHFailure.changed
    }
    if action == "enable" {
      guard let on = request["enabled"] as? Bool, !on || store.capture.pluginsAvailable else { throw NSHFailure.denied }
      store.perform(.setSource(id, on))
      return Object()
    }
    if action == "get" {
      clear(store)
      shown = plugin
      return ["plugin": try encode(plugin)]
    }
    guard shown == plugin else { throw NSHFailure.changed }
    let operation: PluginRequest
    switch action {
    case "prepare":
      guard preview == nil, request["source"] as? String == plugin.origin, store.capture.pluginsAvailable else {
        throw NSHFailure.denied
      }
      operation = PluginRequest(action: action, source: plugin.origin, id: id)
    case "install":
      guard let preview, let ticket = request["ticket"] as? String, ticket == preview.ticket,
            preview.updating, preview.manifest.id == id, store.capture.pluginsAvailable else { throw NSHFailure.changed }
      operation = PluginRequest(action: action, id: id, ticket: ticket, values: try Self.values(request, preview.manifest))
    case "configure":
      guard preview == nil, store.capture.pluginsAvailable else { throw NSHFailure.denied }
      operation = PluginRequest(action: action, id: id, values: try Self.values(request, plugin.manifest))
    case "uninstall":
      guard let remove = request["deleteRecords"] as? Bool, !remove || (store.capture.canDeleteExtensionRecords && reader.binding?.remote == nil && reader.binding != nil),
            preview == nil else { throw NSHFailure.denied }
      operation = PluginRequest(action: action, id: id, deleteRecords: remove)
    default: throw NSHFailure.invalid
    }
    guard let result = await store.extensions.send(operation, store: store) else { throw NSHFailure.pluginOperation }
    if let candidate = result.preview {
      do {
        try check()
        guard self.shown == plugin, candidate.manifest.id == plugin.id, candidate.updating else { throw NSHFailure.changed }
        preview = candidate
        return ["preview": try encode(candidate)]
      } catch {
        _ = try? await store.controls?.pluginCommand(PluginRequest(action: "discard", ticket: candidate.ticket))
        throw error
      }
    }
    try check()
    if let installed = result.plugin {
      if shown == plugin { shown = installed; preview = nil }
      return ["plugin": try encode(installed)]
    }
    guard action == "uninstall" else { throw NSHFailure.unavailable }
    if shown == plugin { clear(store) }
    return Object()
  }
}
