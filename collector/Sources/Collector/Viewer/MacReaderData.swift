import AppKit
import CollectorCore

extension MacReader {
  func localSettings() -> Object {
    let language = LanguageStore.shared.preference
    return ["version": store.update.currentVersion ?? "", "port": store.api.base.port ?? 0,
            "language": language == .system ? "auto" : language.rawValue, "updaterConfigured": store.update.canCheck,
            "loginInstalled": store.loginStartup?.installed == true, "loginMixed": store.loginStartup?.mixed == true]
  }

  func status() -> Object {
    let capture = store.capture
    let paused: Bool, until: String?
    if case .paused(let deadline) = capture.state {
      paused = true
      until = ISO8601DateFormatter().string(from: deadline)
    } else {
      paused = false
      until = nil
    }
    let remote = store.remoteBackend, link = remote?.context.link
    let external = binding?.remote != nil
    let channel = remote?.channel.map { $0 == .direct ? "direct" : "relay" } ?? "offline"
    let current = binding != nil && store.api.currentBinding == binding
    var connection: Object = [
      "generation": binding?.generation ?? 0, "mode": external ? "remote" : "local",
      "role": external && channel == "direct" && !store.canManageBackend ? "view" : "admin",
      "frozen": remote?.frozen ?? false, "retained": [], "has_relay": channel == "relay",
    ]
    if external {
      connection["channel"] = ["kind": channel]
      connection["hub_id"] = link?.hub_id
      connection["hub_name"] = link?.hubName
      connection["device_id"] = link?.device_id
    }
    if !current { connection["binding_error"] = "changed" }
    func enabled(_ key: String) -> Bool { capture.source(key)?.enabled == true }
    func source(_ key: String) -> Object {
      var result: Object = ["running": capture.source(key)?.running ?? false]
      if let date = capture.source(key)?.lastRun { result["lastRunAt"] = ISO8601DateFormatter().string(from: date) }
      return result
    }
    let options = ["agentSessions": enabled("agent-sessions"), "browser": enabled("browser"),
                   "screen": enabled("screen"), "ocr": enabled("ocr"), "audio": enabled("audio"),
                   "wechat": enabled("wechat"), "wechatAdded": capture.source("wechat") != nil]
    var delivery: Object = ["waiting": capture.queue]
    switch capture.saveIssue {
    case .encryptedOnDisk: delivery["issue"] = "encrypted_on_disk"
    case .refusedOnDisk: delivery["issue"] = "refused_on_disk"
    case .retryingInMemory: delivery["issue"] = "retrying_in_memory"
    case .saveFailed: delivery["issue"] = "save_failed"
    case .unavailable: delivery["issue"] = "unavailable"
    case nil: break
    }
    var result: Object = [
      "lang": AppLanguage.current.rawValue, "sourceDevice": store.device, "settings": options,
      "macSources": Self.sourceRows(capture), "macWeChatNote": L10n.Settings.wechatSourceNote,
      "hub": current && capture.hubError == nil ? ["state": "running"] : ["state": "failed", "message": L10n.Settings.connectionInterrupted],
      "paused": paused, "remote": connection, "delivery": delivery,
      "agentSessions": source("agent-sessions"), "browser": source("browser"),
      "wechat": ["added": 0], "screen": ["acceptedTotal": capture.sent, "ocrLanguage": "auto"] as Object,
      "audio": ["state": !capture.recordingEnabled ? "off" : paused ? "paused" : capture.showsListeningMark ? "recording" : "preparing",
                "today": 0, "unreadable": 0, "pending": 0, "modelsReady": !capture.needsSpeechModel] as Object,
      "initialHistoryChoice": store.awaitingHistoryChoice,
    ]
    let extensions: [Object] = capture.installedExtensions.map { plugin in
      let id = plugin.id
      var item = source(id)
      item["name"] = plugin.manifest.name
      item["id"] = id
      item["description"] = plugin.manifest.description
      item["origin"] = plugin.revision != nil ? "git" : "local"
      item["enabled"] = enabled(id)
      return item
    }
    var headline: Object = [
      "title": paused ? L10n.recordingPaused : capture.statusTitle, "recording": capture.canPause,
      "settled": capture.canShowAgentReads, "listening": capture.showsListeningMark,
      "attention": capture.headlineNeedsAttention, "needsScreenAccess": capture.needsScreenAccess,
    ]
    if let issue = capture.saveIssue { headline["detail"] = issue.message }
    else if case .paused(let until) = capture.state { headline["detail"] = L10n.pausedUntil(ViewerFormat.clock(until)) }
    else if let guidance = capture.audioGuidance { headline["detail"] = guidance }
    else if capture.queue > 0 { headline["detail"] = L10n.Menu.queued(capture.queue) }
    result["capture"] = headline
    var jobs: Object = [:]
    for (key, name) in [(MaintenanceTask.syncAll,"sync"), (.reimportRecent,"recent"), (.importAll,"all")] {
      if let job = capture.jobs[key] { jobs[name] = ["running": job.running, "text": L10n.Settings.operationStatus(job.text)] as Object }
    }
    result["maintenance"] = jobs
    result["extensionSources"] = ["available": capture.pluginsAvailable, "items": extensions,
                                  "canDelete": capture.canDeleteExtensionRecords] as Object
    result["pausedUntil"] = until
    return result
  }

  /// Do not pass an MCP secret through NSH, even when copying fails.
  static func mcpKeyReply(_ data: Data, copy: (String) -> Bool) throws -> Object {
    guard let result = try JSONSerialization.jsonObject(with: data) as? Object,
          let id = result["id"] as? String, let secret = result["secret"] as? String,
          secret.hasPrefix("tacit_mcp_") else { throw NSHFailure.invalid }
    return ["status": 201, "body": ["id": id, "copied": copy(secret)] as Object]
  }

  /// NSH receives only the response body and a status, never local paths,
  /// authorization headers or the backend URL.
  func backend(_ args: Object) async throws -> Any {
    guard let binding, binding == store.api.currentBinding else { throw NSHFailure.changed }
    let input = try MacReaderRequest(args, binding: binding, device: store.device)
    if input.parts.starts(with: ["settings", "mcp"]) || input.parts.first == "saved-passages",
       !store.canManageBackend || WindowVisibility.sessionLocked { throw NSHFailure.denied }
    if input.parts.first == "media", store.mediaBinding != binding { throw NSHFailure.denied }
    if input.parts.first == "diagnostic-cases",
       !store.canManageBackend || store.remoteBackend?.frozen == true || store.remoteBackend?.recovering == true {
      throw NSHFailure.denied
    }
    let revision = store.revision
    let epoch = contentEpoch
    do {
      let data: Data
      if let channel = input.channel, input.path == "/v1/ask" {
        let id = UUID().uuidString
        let answer = Task { [api = store.api, source = store.dataSource] in
          try await input.load(api: api, source: source)
        }
        pendingAnswers[id] = answer
        defer { pendingAnswers[id] = nil }
        send("ask-registered", ["id": id, "channel": channel] as Object)
        data = try await withTaskCancellationHandler(operation: { try await answer.value }, onCancel: { answer.cancel() })
      } else if let pending = openingDays?.take(input, revision: revision, refresh: store.contentRefresh) {
        data = try await withTaskCancellationHandler(operation: { try await pending.value }, onCancel: { pending.cancel() })
      } else {
        data = try await input.load(api: store.api, source: store.dataSource)
      }
      try Task.checkCancellation()
      guard binding == store.api.currentBinding,
            input.method != "GET" || (revision == store.revision && epoch == contentEpoch && !WindowVisibility.sessionLocked)
        else { throw NSHFailure.changed }
      if input.method == "POST", input.path == "/v1/settings/mcp/keys" {
        return try Self.mcpKeyReply(data) { secret in
          self.surface?.view.window?.isKeyWindow == true && self.contentEpoch == epoch &&
            !WindowVisibility.sessionLocked && KeyBackup.copySecret(secret)
        }
      }
      if input.path == "/v1/settings/devices/pairing" {
        invitation = input.method == "POST" ? try HubJSON.decoder().decode(DeviceInvitation.self, from: data) : nil
      }
      if input.path == "/v1/settings/devices", input.method == "GET", binding.remote == nil,
         let settings = try? HubJSON.decoder().decode(DeviceSettings.self, from: data) {
        store.adoptDeviceNames(settings)
        updateDiscovery(settings)
      }
      if input.method == "POST", input.path == "/v1/records",
         let record = args["body"] as? Object, record["source"] as? String == "manual.note",
         let receipt = try JSONSerialization.jsonObject(with: data) as? Object,
         receipt["accepted"] as? Int == 1 || receipt["duplicates"] as? Int == 1 {
        store.didAddNote()
      } else if input.method == "POST", input.path == "/v1/saved-passages/note" {
        store.didAddNote()
      } else if input.method == "DELETE" && ["records", "days", "media", "saved-passages"].contains(input.parts[0])
                  || input.path == "/v1/privacy/forget" {
        store.revision += 1
      } else if input.method != "GET", ["pending", "projects", "threads", "facts", "days", "records", "conversations"].contains(input.parts[0]) {
        store.refreshContentSoon()
        store.onRevision?()
      }
      return Self.reply(data)
    } catch let error as HubError {
      var body = [String: String]()
      body["error"] = error.readerErrorCode
      return ["status": error.status, "body": body] as Object
    } catch is ConversationLineConflict {
      return ["status": 409, "body": ["error": "version_conflict"]] as Object
    }
  }

  nonisolated static func reply(_ data: Data) -> Data {
    var result = Data(#"{"status":200,"body":"#.utf8)
    if data.isEmpty { result.append(contentsOf: "null".utf8) }
    else { result.append(data) }
    result.append(125)
    return result
  }
}
