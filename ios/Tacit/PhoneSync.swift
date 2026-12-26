import Foundation

struct PhoneChannel: Sendable {
  let binding: PhoneBinding
  let client: DeviceClient
  let maxEnvelopeBytes: Int
  let vault: Vault

  init(binding: PhoneBinding, transport: any DeviceTransport, vault: Vault) throws {
    self.binding = binding
    self.client = try binding.client(transport: transport)
    self.maxEnvelopeBytes = transport.maxEnvelopeBytes
    self.vault = vault
  }

  func response(_ operation: String, _ body: DeviceBody = [:]) async throws -> DeviceResponsePayload {
    try Task.checkCancellation()
    guard binding.matches(try PhoneBinding.load(vault)) else { throw LocalError.changed }
    let response = try await client.send(op: operation, body: body, timeout: operation == "ask" ? 230 : nil)
    try Task.checkCancellation()
    guard binding.matches(try PhoneBinding.load(vault)) else { throw LocalError.changed }
    return response
  }

  func send(_ operation: String, _ body: DeviceBody = [:]) async throws -> DeviceBody {
    try await response(operation, body).body
  }

  var reader: HubRequest {
    { op, raw in
      guard try PhoneBinding.load(vault)?.role == "view" else { throw PhoneLinkError.noAccess }
      let result = try await response(op, JSONDecoder().decode(DeviceBody.self, from: raw)).bodyData
      guard try PhoneBinding.load(vault)?.role == "view" else { throw PhoneLinkError.noAccess }
      return result
    }
  }

  func access(origin: URL?) async throws -> PhoneBinding {
    let body = try await send("relay")
    guard let role = body["role"]?.stringValue, ["view", "collect"].contains(role) else { throw PhoneLinkError.noAccess }
    var updated = binding
    updated.role = role
    updated.sharedRevision = role == "view" ? body["shared_revision"]?.intValue.flatMap { $0 > 0 ? $0 : nil } : nil
    updated.relay = try PhoneRoute.relay(in: body)
    updated.lastOrigin = origin ?? binding.lastOrigin
    updated.lastRoute = origin == nil ? "relay" : "direct"
    return updated
  }

  private func receiveRecordChanges(_ library: Library) async throws -> Bool {
    var supportsAliases = false
    var cursor: Int64 = 0
    while true {
      let body: DeviceBody = ["cursor": .int(cursor), "summary_exclusions": .bool(true), "participant_aliases": .int(1)]
      let response = try await send("sync", body)
      supportsAliases = response["participant_aliases"] == .int(1)
      let page = try PhoneChanges(response, cursor: cursor)
      if page.next > cursor {
        try await library.apply(page, binding: binding)
        var acknowledgement: DeviceBody = ["cursor": .int(page.next), "summary_exclusions": .bool(true)]
        if supportsAliases { acknowledgement["participant_aliases"] = .int(1) }
        let ack = try await send("sync.ack", acknowledgement)
        guard ack["ok"] == .bool(true) else { throw PhoneLinkError.invalidReply }
      }
      if !page.more { break }
      cursor = page.next
    }
    return supportsAliases
  }

  @discardableResult
  func receiveChanges(_ library: Library) async throws -> Bool {
    let supportsAliases = try await receiveRecordChanges(library)
    let cleanup = try PhoneCleanup(try await send("audio.sync", ["device_local_audio": .bool(true)]))
    if !cleanup.refs.isEmpty || cleanup.cutoff != nil {
      try await library.apply(cleanup, binding: binding)
      let ack = try await send("audio.sync.ack", cleanup.ack)
      guard ack["acknowledged"] == .bool(true) else { throw PhoneLinkError.invalidReply }
    }
    return supportsAliases
  }

  func flushDeletes(_ library: Library) async throws {
    while true {
      let ids = Array(try PhoneLedger.load(vault, binding.hub).deleted.sorted().prefix(100))
      if ids.isEmpty { break }
      let reply = try await send("delete", ["ids": .array(ids.map(DeviceJSON.string))])
      try await library.acknowledgeDeletion(ids, reply: reply, binding: binding)
    }
  }

  func sendChanges(_ library: Library) async throws {
    try await flushDeletes(library)
    var deferred = Set<UUID>()
    while true {
      let batch = try await library.uploadBatch(for: binding, skipping: deferred)
      guard !batch.isEmpty else { break }
      let reply = try await send("ingest", ["records": .array(batch.map { .object($0.wire) })])
      let verify: Set<UUID>
      do { verify = try await library.receive(reply, batch: batch, binding: binding) }
      catch PhoneLinkError.unsupported {
        // Leave guarded items pending for a compatible hub. Keep draining
        // unrelated uploads without retrying the same page forever.
        deferred.formUnion(batch.filter { $0.delivery.excluded }.map(\.id))
        verify = []
      }
      if !verify.isEmpty {
        _ = try await receiveRecordChanges(library)
        try await library.finishExclusions(verify, binding: binding)
      }
      try await flushDeletes(library)
    }
    if !deferred.isEmpty { throw PhoneLinkError.unsupported }
  }

  func synchronize(_ library: Library, onWithdrawal: SegmentWithdrawal = { _ in }) async throws {
    // Read withdrawals first, including changes made before a re-pair.
    try await segmentSync(library, onWithdrawal: onWithdrawal) { vault, ids in
      try StorageLedger.recordErasure(vault: vault, lineIDs: Array(ids))
    }
    let aliases = try await receiveChanges(library)
    try await sendChanges(library)
    if aliases { try await sendAliases(library) }
    try await segmentRegister(library)
    try await syncSummaries(library)
  }
}

extension PhoneLedger {
  var pendingCount: Int { deleted.count + deliveries.values.filter { !$0.confirmed || $0.protection != nil }.count }
  var failureCount: Int { deliveries.values.filter { $0.rejected || $0.protection == .rejected }.count + (blockedAliases?.count ?? 0) }
}
