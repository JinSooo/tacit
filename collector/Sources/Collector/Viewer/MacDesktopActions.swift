import AppKit
import CollectorCore

extension MacReader {
  func sourceIcon(_ args: Object) -> String? {
    guard let source = args["source"] as? String else { return nil }
    let identity = TimelineSourceIdentity(source: source, app: args["app"] as? String)
    guard let image = identity.nativeBundles.lazy.compactMap(AppIcons.icon).first,
          let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 64, pixelsHigh: 64, bitsPerSample: 8,
                                        samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                        bytesPerRow: 0, bitsPerPixel: 0),
          let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    context.imageInterpolation = .high
    image.draw(in: NSRect(x: 0, y: 0, width: 64, height: 64))
    NSGraphicsContext.restoreGraphicsState()
    guard let png = bitmap.representation(using: .png, properties: [:]) else { return nil }
    return "data:image/png;base64," + png.base64EncodedString()
  }

  func openLink(_ args: Object) -> Bool {
    guard let text = args["url"] as? String, let url = URL(string: text),
          let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
          url.user == nil, url.password == nil, url.host?.isEmpty == false else { return false }
    return NSWorkspace.shared.open(url)
  }

  func reveal(_ args: Object) -> Bool {
    guard let path = args["path"] as? String, path.hasPrefix("/"), !path.hasPrefix("//"),
          !path.utf8.contains(0), FileManager.default.fileExists(atPath: path) else { return false }
    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    return true
  }

  func share(_ args: Object) throws {
    guard let text = args["text"] as? String, !text.isEmpty, let view = surface?.view,
          view.window?.isVisible == true else { throw NSHFailure.invalid }
    let picker = NSSharingServicePicker(items: [text])
    let point = view.convert(view.window!.mouseLocationOutsideOfEventStream, from: nil)
    let anchor = view.bounds.contains(point) ? point : NSPoint(x: view.bounds.midX, y: view.bounds.midY)
    picker.show(relativeTo: NSRect(origin: anchor, size: NSSize(width: 1, height: 1)), of: view, preferredEdge: .minY)
  }

  func catchUp(_ args: Object) async throws -> Any? {
    guard let day = args["canonicalDay"] as? String, TimelineDay.date(day) != nil,
          let binding, store.api.currentBinding == binding, store.canManageBackend else { return nil }
    let now = Date()
    if let last = store.catchUpRequestedAt, now.timeIntervalSince(last) < TimelineCatchUp.interval { return nil }
    let request = try MacReaderRequest(["path": "/v1/days/" + day, "method": "GET"], binding: binding, device: store.device)
    let diary = try HubAPI.decodeDiary(await request.load(api: store.api, source: store.dataSource))
    let selection = TimelineDaySelection(diary: diary, isToday: true, now: now)
    guard diary.date == day, store.api.currentBinding == binding,
          TimelineCatchUp.shouldRequest(selection: selection, cutoff: diary.detail?.cutoff.flatMap(ViewerTime.parse),
                                        lastRequest: store.catchUpRequestedAt, now: now) else { return nil }
    store.catchUpRequestedAt = now
    let info = try await store.api.requestDistill(kind: "regen_days", range: DistillDateRange(from: day, to: day),
                                                   expectedBinding: binding)
    guard binding == store.api.currentBinding, TimelineCatchUp.isRunning(info) else { return nil }
    store.catchUpRequest = info
    return ["id": info.id, "kind": info.kind, "status": info.status, "from": day, "to": day, "created_at": info.createdAt]
  }

  func checkUpdate() async throws -> Object {
    let updates = store.update
    if updates.canCheck {
      updates.checkNow()
      while updates.manual == .checking { try await Task.sleep(for: .milliseconds(100)) }
      if updates.manual == .failed { throw NSHFailure.unavailable }
    }
    var response: Object = ["configured": updates.canCheck, "currentVersion": updates.currentVersion ?? "",
                            "available": updates.latest != nil]
    response["version"] = updates.latest?.version
    return response
  }

  /// Only expose the timestamp and presence of a failure. The destination,
  /// access credentials and the recovery secret never enter the reader.
  func changeLanguage(_ args: Object) throws {
    guard let key = args["language"] as? String,
          let value = LanguagePreference(rawValue: key == "auto" ? "system" : key) else { throw NSHFailure.invalid }
    LanguageStore.shared.preference = value
  }
}

extension MacReader {
  func updateDiscovery(_ settings: DeviceSettings?) {
    let valid = settings?.pairing.flatMap { ViewerTime.parse($0.expiresAt) }
    if let active = invitation, let expires = ViewerTime.parse(active.expiresAt), expires == valid, expires > .now {
      store.onDeviceSettingsUpdate?(settings, active.hubId)
    } else {
      invitation = nil
      store.onDeviceSettingsUpdate?(settings, nil)
    }
  }

  func systemAction(_ name: String, _ args: Object) async throws {
    guard let binding, binding == store.api.currentBinding else { throw NSHFailure.changed }
    switch name {
    case "diagnostic_button":
      guard let key = args["button"] as? String, let action = DiagnosticButton(rawValue: key) else { throw NSHFailure.invalid }
      store.noteDiagnosticButton(action)
    case "panel_invalidate_reads": store.invalidatePanel?()
    case "refresh_device_discovery":
      guard binding.remote == nil else { return }
      let settings = try await store.api.deviceSettings()
      guard store.api.currentBinding == binding, !Task.isCancelled else { throw NSHFailure.changed }
      updateDiscovery(settings)
    case "copy_secret":
      guard let active = invitation, let expires = ViewerTime.parse(active.expiresAt), expires > .now,
            active.uri == args["text"] as? String, store.canManageBackend else { throw NSHFailure.denied }
      let board = NSPasteboard.general
      let item = NSPasteboardItem()
      item.setString(active.uri, forType: .string)
      item.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
      board.clearContents()
      guard board.writeObjects([item]) else { throw NSHFailure.unavailable }
    case "agent_open_installer":
      guard binding.remote == nil, store.canManageBackend,
            let code = args["installer"] as? String, ["trae", "vscode"].contains(code) else { throw NSHFailure.denied }
      let installer = code == "trae" ? AgentInstaller.trae : .vscode
      let settings = try await store.api.agentSettings()
      guard binding == store.api.currentBinding, !Task.isCancelled,
            let url = installer.link(settings.otherMcp, bundle: Bundle.main.bundleURL),
            NSWorkspace.shared.urlForApplication(toOpen: url) != nil, NSWorkspace.shared.open(url) else { throw NSHFailure.unavailable }
    case "prepare_backend_again":
      guard let app = store.controls as? AppDelegate, binding.remote == nil else { throw NSHFailure.unavailable }
      try await app.prepareBackendAgain()
      store.refreshCapture()
    default: throw NSHFailure.denied
    }
  }
}

extension MacReader {
  /// Build the public issue with the Mac redaction policy. AppKit can only
  /// open the exact draft the user just previewed in this window.
  func diagnosticAction(_ name: String, _ args: Object) async throws -> Any? {
    let epoch = contentEpoch
    func check() throws {
      try Task.checkCancellation()
      guard contentEpoch == epoch, !WindowVisibility.sessionLocked, binding == store.api.currentBinding
        else { throw NSHFailure.changed }
    }
    switch name {
    case "mac_diagnostics":
      guard let app = store.controls as? AppDelegate else { throw NSHFailure.unavailable }
      let text = try await DiagnosticPreview.text(api: store.api, dataDir: app.config.dataDir)
      try check()
      return text
    case "mac_issue":
      guard let raw = args["category"] as? String, let category = DiagnosticShare.Category(rawValue: raw),
            let from = args["from"] as? Double, let to = args["to"] as? Double,
            from.isFinite, to.isFinite, 0 <= from, from <= to, to <= Date.distantFuture.timeIntervalSince1970 * 1000
        else { throw NSHFailure.invalid }
      issuePreview = nil
      let request = IssueReportRequest(category, range: Date(timeIntervalSince1970: from / 1000)...Date(timeIntervalSince1970: to / 1000))
      let preview = try await request.preview(store: store)
      try check()
      issuePreview = preview
      return ["title": preview.title, "body": preview.body, "text": preview.text,
              "url": preview.url.map { $0.absoluteString as Any } ?? NSNull()] as Object
    case "diagnostic_open_issue":
      guard let preview = issuePreview, let url = preview.url, url.absoluteString == args["url"] as? String
        else { throw NSHFailure.denied }
      guard NSWorkspace.shared.open(url) else { throw NSHFailure.unavailable }
      return nil
    default: throw NSHFailure.invalid
    }
  }
}
