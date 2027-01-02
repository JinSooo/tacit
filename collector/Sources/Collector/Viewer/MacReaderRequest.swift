import Foundation
import CollectorCore

/// A command from the bundled, offline UI. Only resource names cross this
/// boundary. URLs, credentials, transport and the active device stay in Swift.
struct MacReaderRequest: Sendable {
  let method: String
  let path: String
  let parts: [String]
  let query: [String: String]
  let data: Data?
  let binding: HubBinding.Route
  let channel: Int?
  let preferLocal: Bool?
  let skipMissingSync: Bool

  init(_ input: [String: Any], binding: HubBinding.Route, device: String) throws {
    guard let path = input["path"] as? String, path.hasPrefix("/v1/"), path.utf8.count <= 2048,
          let method = input["method"] as? String, ["GET","POST","PUT","PATCH","DELETE"].contains(method) else {
      throw NSHFailure.invalid
    }
    let parts = try path.dropFirst(4).split(separator: "/", omittingEmptySubsequences: false).map { component -> String in
      guard !component.isEmpty, let part = component.removingPercentEncoding, part != ".", part != "..",
            part.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
              || [45, 46, 95, 58, 126].contains($0) }) else { throw NSHFailure.invalid }
      return part
    }
    guard !parts.isEmpty, parts.count <= 6 else { throw NSHFailure.invalid }
    guard input["query"] == nil || input["query"] is NSNull || input["query"] is [String: String] else {
      throw NSHFailure.invalid
    }
    var query = input["query"] as? [String: String] ?? [:]
    let generation = query.removeValue(forKey: "backend_generation")
    let watch = parts.starts(with: ["settings", "devices"]) && parts.count >= 3
      && (parts[2] == "watch" || parts[2].hasPrefix("watch-"))
    let driveAccess = parts.starts(with: ["settings", "devices"]) && parts.count == 4 && parts.last == "backup"
    let localOnly = driveAccess || watch || parts.first == "media" || parts.first == "saved-passages"
      || parts.starts(with: ["settings", "mcp"])
    let pinned = localOnly || ["quote-marks", "privacy", "diagnostic-cases"].contains(parts[0])
      || parts.starts(with: ["audio", "cut"]) || parts[0] == "days" && method != "GET"
      || parts[0] == "records" && parts.count == 3 && ["quote", "agent-reads"].contains(parts[2])
    guard !pinned && generation == nil || generation == String(binding.generation) else { throw NSHFailure.changed }
    if localOnly, binding.remote != nil { throw NSHFailure.denied }
    if let hint = query.removeValue(forKey: "sync_search") { preferLocal = hint == "1" } else { preferLocal = nil }
    skipMissingSync = query.removeValue(forKey: "skip_missing_sync") == "1"
    var body = input["body"] as? [String: Any]
    if let supplied = input["body"], !(supplied is NSNull) && (body == nil || method == "GET") { throw NSHFailure.invalid }
    body?.removeValue(forKey: "backend_generation")
    if parts == ["records"], method == "POST" {
      guard let source = body?["source"] as? String, ["manual.note", "manual.correction"].contains(source),
            !device.isEmpty else { throw NSHFailure.denied }
      body?["device"] = device
    }
    if parts.first == "conversations", parts.last == "participant-alias", body?["record_id"] as? String != parts[1] {
      throw NSHFailure.invalid
    }
    self.parts = parts
    self.path = "/v1/" + parts.joined(separator: "/")
    self.method = method
    self.query = query
    self.binding = binding
    self.channel = input["cancelChannel"] as? Int
    data = try body.map { try JSONSerialization.data(withJSONObject: $0) }
    _ = try operation()
  }

  var isWatch: Bool { parts.starts(with: ["settings","devices"]) && parts.count >= 3 && (parts[2] == "watch" || parts[2].hasPrefix("watch-")) }

  var timeout: TimeInterval? {
    switch path {
    case "/v1/ask": 230
    // The relay can poll once a minute while the watch is offline.
    case _ where parts.first == "diagnostic-cases" && binding.remote != nil: 95
    case "/v1/audio/cut/commit": 30
    case "/v1/status": 3
    case "/v1/settings/mcp/sharing": 15
    case "/v1/settings/relay" where method == "PUT": 75
    case "/v1/settings/relay", "/v1/settings/devices", "/v1/settings/security-events": 5
    case "/v1/settings/models/catalog", "/v1/settings/models/local": 8
    default: isWatch ? 5 : path.hasPrefix("/v1/settings/agents/") ? 120 : nil
    }
  }

  /// Maps to the same operations as HubAPI. A nil operation is deliberately
  /// local-only, or a reading projection handled by the viewer data source.
  func operation() throws -> HubAPI.DeviceOperation? {
    typealias Op = HubAPI.DeviceOperation
    let p = parts
    let id = p.count > 1 ? p[1] : ""
    let key = method + " " + path.dropFirst(4)
    func fields(_ keys: String...) -> [String: DeviceJSON] {
      var fields: [String: DeviceJSON] = [:]
      for key in keys {
        guard let value = query[key] else { continue }
        if ["limit", "start", "end"].contains(key), let n = Int64(value) { fields[key] = .int(n) }
        else { fields[key] = .string(value) }
      }
      return fields
    }
    func identified(_ name: String, _ id: String) -> Op { Op(name, ["id": .string(id)]) }
    func remote(_ name: String, _ params: [String: DeviceJSON] = [:]) -> Op? {
      binding.remote == nil ? nil : Op(name, params)
    }
    switch key {
    case "GET status": return Op("status.get")
    case "GET projects", "GET threads", "GET days/active", "GET timeline", "GET records",
         "GET records/sources", "GET history/segments": return nil
    case "GET pending": return Op("pending.list")
    case "GET speakers": return Op("speakers.list")
    case "POST ask": return remote("ask")
    case "POST records": return Op("records.create", fields("expected_version_id"))
    case "POST facts": return Op("facts.create")
    case "POST distill/requests": return Op("distill.request")
    case "GET distill/requests": return Op("distill.list")
    case "POST privacy/forget/preview": return Op("privacy.forget.preview")
    case "POST privacy/forget": return Op("privacy.forget")
    case "GET quote-marks": return remote("quote-marks.list", fields("q", "from", "to", "source", "cursor"))
    case "GET saved-passages", "GET saved-passages/status", "POST saved-passages", "POST saved-passages/note": return nil
    case "GET quote-marks/selection": return remote("quote-marks.selection", fields("record_id", "version_id", "start", "end"))
    case "PUT quote-marks/selection": return remote("quote-marks.set")
    case "GET audio/settings": return Op("audio.settings.get")
    case "PUT audio/settings": return Op("audio.settings.put")
    case "POST audio/purge": return Op("audio.purge")
    case "POST audio/cut/preview", "POST audio/cut/commit", "POST audio/cut/status", "POST audio/cut/cancel":
      return Op("audio.cut." + p[2])
    case "GET audit": return Op("audit.list", fields("limit", "cursor", "tool"))
    case "GET runtime/models": return Op("runtime.models", fields("limit", "cursor", "task", "status", "from", "to"))
    case "GET runtime/background":
      return query["source"] == "hub" ? Op("diagnostics.get") : Op("runtime.background", fields("source"))
    case "POST diagnostic-cases": return Op("diagnostic.case.create")
    case "GET settings/models": return Op("settings.models.get")
    case "PUT settings/models": return Op("settings.models.put")
    case "POST settings/models/catalog": return Op("settings.models.catalog")
    case "POST settings/models/local": return Op("settings.models.local")
    case "GET settings/general": return Op("settings.general.get")
    case "PUT settings/general": return Op("settings.general.put")
    case "GET settings/agents", "PUT settings/hub": return nil
    case "GET settings/mcp", "POST settings/mcp/keys", "POST settings/mcp/retry", "PUT settings/mcp/sharing": return nil
    case "GET settings/hub": return Op("settings.hub.get")
    case "GET settings/devices": return Op("devices.list")
    case "POST settings/devices/pairing": return Op("devices.pairing.create")
    case "DELETE settings/devices/pairing": return Op("devices.pairing.cancel")
    case "GET settings/devices/watch", "POST settings/devices/watch",
         "POST settings/devices/watch/approve", "POST settings/devices/watch/cancel": return nil
    case "GET settings/relay": return Op("settings.relay.get")
    case "PUT settings/relay": return Op("settings.relay.put")
    case "POST settings/relay/test": return Op("settings.relay.test")
    case "GET settings/security-events": return Op("settings.security-events.list")
    default: break
    }

    switch (method, p[0], p.count, p.last!) {
    case ("GET", "days", 2, _), ("GET", "projects", 2, _), ("GET", "threads", 2, _),
         ("GET", "records", 2, _), ("GET", "conversations", 2, _),
         ("GET", "projects", 3, "context"), ("GET", "projects", 3, "pending-evidence"),
         ("GET", "projects", 4, _) where p[2] == "pending-evidence",
         ("GET", "threads", 3, "decision-history"),
         ("GET", "threads", 4, _) where p[2] == "decision-history",
         ("GET", "timeline", 3, _) where id == "record": return nil
    case ("GET", "records", 3, "quote"):
      var args = fields("version_id", "start", "end", "project_id")
      args["record_id"] = .string(id)
      return remote("records.quote", args)
    case ("GET", "media", 2, _), ("DELETE", "media", 2, _), ("POST", "media", 3, "retry"):
      guard ImportedMedia.validID(id), binding.remote == nil else { throw NSHFailure.denied }
      return nil
    case ("GET", "records", 3, "agent-reads"):
      var args = fields("cursor")
      args["record_id"] = .string(id)
      return remote("records.agent-reads", args)
    case ("GET", "records", 3, "wechat-chat-link"): return identified("wechat.chat-link.get", id)
    case ("POST", "records", 3, "wechat-chat-link"): return identified("wechat.chat-link.undo", id)
    case ("DELETE", "records", 2, _):
      guard query["expected_version_id"]?.isEmpty == false else { throw NSHFailure.invalid }
      var args = fields("expected_version_id")
      args["ids"] = .array([.string(id)])
      return Op("delete", args)
    case ("GET", "quote-marks", 2, _): return remote("quote-marks.get", ["id": .string(id)])
    case ("GET", "saved-passages", 2, _), ("DELETE", "saved-passages", 2, _):
      guard ImportedMedia.validID(id) else { throw NSHFailure.invalid }
      return nil
    case ("PATCH", "conversations", 3, "participant-alias"): return Op("conversation.alias.set")
    case ("POST", "pending", 2, _): return identified("pending.resolve", id)
    case ("POST", "facts", 3, "detach"): return identified("facts.detach", id)
    case ("DELETE", "projects", 2, _): return identified("project.remove", id)
    case ("PATCH", "projects", 2, _): return identified("project.rename", id)
    case ("POST", "projects", 3, "merge"): return identified("project.merge", id)
    case ("PATCH", "threads", 2, _): return identified("thread.status", id)
    case ("PATCH", "days", 4, _) where p[2] == "segments",
         ("DELETE", "days", 4, _) where p[2] == "segments",
         ("POST", "days", 5, "exclude") where p[2] == "segments":
      let name = method == "POST" ? "exclude" : method == "DELETE" ? "delete" : "correct"
      return Op("segment." + name, ["id": .string(p[3]), "date": .string(id)])
    case ("GET", "diagnostic-cases", 2, _): return identified("diagnostic.case.get", id)
    case ("GET", "runtime", 3, _) where id == "calls": return identified("runtime.call", p[2])
    case ("PUT", "settings", 3, _) where id == "agents": return nil
    case ("DELETE", "settings", 4, _) where id == "mcp" && p[2] == "keys": return nil
    case ("DELETE", "settings", 3, _) where id == "devices": return isWatch ? nil : identified("devices.remove", p[2])
    case ("PUT", "settings", 4, "backup") where id == "devices" && !isWatch: return nil
    case ("PUT", "settings", 4, "name") where id == "devices": return isWatch ? nil : identified("devices.rename", p[2])
    case ("PUT", "settings", 4, "role") where id == "devices" && !isWatch: return identified("devices.role.update", p[2])
    case ("POST", "settings", 4, "ack") where id == "security-events": return identified("settings.security-events.ack", p[2])
    case ("PUT", "settings", 3, _) where id == "keys": return Op("settings.keys.put", ["provider": .string(p[2])])
    case ("DELETE", "settings", 3, _) where id == "keys": return Op("settings.keys.delete", ["provider": .string(p[2])])
    default: throw NSHFailure.denied
    }
  }
}
