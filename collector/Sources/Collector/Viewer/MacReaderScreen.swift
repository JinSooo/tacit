import AppKit
import CollectorCore
import UniformTypeIdentifiers

@MainActor final class MacReaderScreen {
  typealias Object = MacReader.Object
  private var selection: String?
  private var updating = false
  private var revision = 0
  private var snapshot: VisualOptions?
  private var models = [VisionModel]()

  func clear() {
    selection = nil
    snapshot = nil
    models = []
    revision += 1
  }

  func options(_ reader: MacReader) -> Object {
    let options = VisualOptions(reader.store.preferences)
    let root = (reader.store.controls as? AppDelegate)?.config.dataDir
    let choices = root.map { VisionModel.available($0) } ?? []
    if snapshot != options || choices != models {
      revision += 1
      snapshot = options
      models = choices
    }
    let selected = root.flatMap { VisionModel.selected($0, options: options)?.id }
    let frames = root.map { FileManager.default.fileExists(atPath: FrameVault(root: $0).folder.path) } ?? false
    return ["revision": revision, "save": options.save, "selected": selected ?? "off", "days": options.days,
            "showRetention": options.save || frames, "local": reader.binding?.remote == nil,
            "failed": reader.store.preferences.bool(forKey: VisualCapture.issue),
            "models": choices.map { ["id": $0.id, "model": $0.model, "base": $0.base, "provider": $0.provider] }]
  }

  func update(_ args: Object, reader: MacReader) async throws -> Object {
    let prefs = reader.store.preferences
    guard let app = reader.store.controls as? AppDelegate, let binding = reader.binding, let before = snapshot,
          !updating, revision == args["revision"] as? Int, before == VisualOptions(prefs) else { throw NSHFailure.changed }
    let epoch = reader.contentEpoch, root = app.config.dataDir
    func current() throws {
      try Task.checkCancellation()
      guard binding == reader.store.api.currentBinding, epoch == reader.contentEpoch,
            !WindowVisibility.sessionLocked, reader.surface != nil else { throw NSHFailure.changed }
    }
    try current()
    updating = true
    defer { updating = false }
    let change = args["change"] as? Object
    if let value = change?["model"] {
      guard binding.remote == nil else { throw NSHFailure.denied }
      var target: VisionModel?
      if !(value is NSNull) {
        guard let id = value as? String, let item = models.first(where: { $0.id == id }),
              VisionModel.available(root).contains(item) else { throw NSHFailure.changed }
        // Only a generated test chart may be used to check the destination.
        try await item.verify(root: root) { VisualOptions(prefs) == before && !Task.isCancelled }
        try current()
        guard revision == args["revision"] as? Int, VisualOptions(prefs) == before,
              VisionModel.available(root).contains(item) else { throw NSHFailure.changed }
        target = item
      }
      prefs.set(false, forKey: VisualOptions.cloudKey)
      prefs.set(target?.id, forKey: VisualOptions.selectionKey)
      prefs.set(UUID().uuidString, forKey: VisualOptions.generationKey)
      prefs.set(false, forKey: VisualCapture.issue)
    } else {
      let clearAll = args["change"] as? String == "clear"
      let days = clearAll ? before.days : change?["days"] as? Int
      guard let days, days >= 0, days <= Int(UInt32.max) else { throw NSHFailure.invalid }
      if !clearAll { prefs.set(days, forKey: VisualOptions.daysKey) }
      prefs.set(UUID().uuidString, forKey: VisualOptions.generationKey)
      if clearAll || days > 0 && (before.days == 0 || days < before.days) {
        try await Task.detached(priority: .utility) { try FrameVault(root: root).purge(days: days, all: clearAll) }.value
        try current()
      }
    }
    return options(reader)
  }

  private func exclusions(_ app: AppDelegate) -> Object {
    var data: Object = ["active": NSNull(), "recentApps": []]
    if let list = app.screenExclusions.snapshot {
      data["active"] = list.active.map { rule -> Object in
        var row: Object = ["kind": rule.kind.rawValue, "value": rule.value, "since": rule.since]
        if rule.kind == .app, let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: rule.value) {
          row["label"] = url.deletingPathExtension().lastPathComponent
        }
        return row
      }
    }
    return data
  }

  func exclusionsAction(_ name: String, _ args: Object, reader: MacReader) async throws -> Any? {
    guard let app = reader.store.controls as? AppDelegate else { throw NSHFailure.unavailable }
    if name == "screen_exclusions" { return exclusions(app) }
    if name == "pick_exclusion_app" {
      guard let window = reader.surface?.view.window, window.attachedSheet == nil else { throw NSHFailure.unavailable }
      let epoch = reader.contentEpoch
      let panel = NSOpenPanel()
      panel.directoryURL = URL(fileURLWithPath: "/Applications")
      panel.allowedContentTypes = [.applicationBundle]
      panel.allowsMultipleSelection = false
      selection = nil
      guard await panel.beginSheetModal(for: window) == .OK else { return nil }
      guard !Task.isCancelled, reader.surface?.view.window === window, !WindowVisibility.sessionLocked,
            epoch == reader.contentEpoch, reader.binding == reader.store.api.currentBinding else { throw NSHFailure.changed }
      guard let url = panel.url, let bundle = Bundle(url: url)?.bundleIdentifier else { throw NSHFailure.invalidApp }
      selection = bundle
      return bundle
    }
    guard let kind = (args["kind"] as? String).flatMap(ScreenExclusions.Kind.init(rawValue:)),
          let value = args["value"] as? String, let excluded = args["excluded"] as? Bool else { throw NSHFailure.invalid }
    if excluded {
      if kind == .site, ScreenExclusions.host(value) == nil { throw NSHFailure.invalidSite }
      if kind == .app {
        guard selection == value else { throw NSHFailure.denied }
        selection = nil
      }
    }
    _ = try app.screenExclusions.update { list in
      if excluded { try list.add(kind, value: value) }
      else if let rule = list.active.first(where: { $0.kind == kind && $0.value == value && $0.since == args["since"] as? Int64 }) {
        list.remove(rule)
      } else { throw NSHFailure.changed }
    }
    app.closeSegment()
    return exclusions(app)
  }
}
