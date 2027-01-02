import CollectorCore
import Foundation

/// A browser authorization belongs to one draft, window and hub. A completed
/// grant stays in Swift and is only used for the matching provider destination.
@MainActor final class MacReaderModels {
  typealias Object = MacReader.Object
  private var authorizing: [String: Task<String, Error>] = [:]
  private var grants: [String: String] = [:]
  private var testing = false

  func clear() {
    authorizing.values.forEach { $0.cancel() }
    authorizing.removeAll()
    grants.removeAll()
  }

  static func isRouter(_ config: Object?) -> Bool {
    guard config?["provider"] as? String == "openai-compatible", var base = config?["base_url"] as? String else { return false }
    while base.hasSuffix("/") { base.removeLast() }
    return [OpenRouterAuthorization.endpoint, OpenRouterAuthorization.endpoint + "/chat/completions"].contains(base)
  }

  func run(_ command: String, args: Object, reader: MacReader) async throws -> Any? {
    let store = reader.store
    let draft = args["draft"] as? String
    if command == "cancel_openrouter", let draft {
      authorizing.removeValue(forKey: draft)?.cancel()
      grants[draft] = nil
      return nil
    }
    guard let route = reader.binding, route == store.api.currentBinding, store.canManageBackend else { throw NSHFailure.denied }
    let epoch = reader.contentEpoch
    func current() throws {
      try Task.checkCancellation()
      guard route == store.api.currentBinding, !WindowVisibility.sessionLocked, store.canManageBackend,
            reader.surface != nil, epoch == reader.contentEpoch else { throw NSHFailure.changed }
    }
    if command == "authorize_openrouter" {
      guard let draft, !draft.isEmpty, draft.utf8.count <= 180, authorizing[draft] == nil else { throw NSHFailure.invalid }
      let task = Task { try await OpenRouterAuthorization.authorize() }
      authorizing[draft] = task
      defer { authorizing[draft] = nil }
      let grant = try await task.value
      try current()
      guard !task.isCancelled, authorizing[draft] != nil else { throw NSHFailure.cancelled }
      grants[draft] = grant
      return nil
    }
    guard var payload = args["body"] as? Object else { throw NSHFailure.invalid }
    if command == "save_openrouter" {
      guard let draft, let grant = grants[draft], let tier = args["tier"] as? String,
            ["minute", "hour", "day", "vision"].contains(tier),
            let tiers = payload["tiers"] as? [String: Object], Self.isRouter(tiers[tier]),
            var keys = payload["credentials"] as? [String: String], payload["revision"] is String else {
        throw NSHFailure.denied
      }
      keys[tier] = grant
      payload["credentials"] = keys
      let result = try await store.api.request("/v1/settings/models", method: "PUT",
        body: JSONSerialization.data(withJSONObject: payload), timeout: 15, device: .init("settings.models.put"), expectedBinding: route)
      grants[draft] = nil
      try current()
      store.refreshContentSoon()
      return result
    }
    guard !testing else { throw NSHFailure.modelTestBusy }
    if command == "test_openrouter" {
      guard let draft, let grant = grants[draft], Self.isRouter(payload["config"] as? Object) else { throw NSHFailure.denied }
      payload["key"] = grant
    }
    guard let tier = payload["tier"] as? String, ["minute","hour","day","vision"].contains(tier) else { throw NSHFailure.invalid }
    testing = true
    defer { testing = false }
    let result = try await store.api.request("/v1/settings/models/test", method: "POST",
      body: JSONSerialization.data(withJSONObject: payload), timeout: 75, device: .init("settings.models.test"), expectedBinding: route)
    try current()
    guard let reply = try JSONSerialization.jsonObject(with: result) as? Object, let ok = reply["ok"] as? Bool else {
      throw NSHFailure.invalid
    }
    var fields: Object = ["ok": ok]
    fields["error"] = reply["error"]
    fields["ms"] = reply["ms"]
    if route.remote == nil { fields["detail"] = reply["detail"] }
    return fields
  }
}
