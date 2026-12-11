import AudioStore
import CollectorCore
import CryptoKit
import Foundation

/// A diagnostics-only pump driven by the collector's existing flush timer.
actor OperationPublishing {
  private struct LocalBatch: Encodable {
    let device: String
    let batch: OperationRecorder.Batch

    func encode(to encoder: Encoder) throws {
      try batch.encode(to: encoder)
      var fields = encoder.container(keyedBy: CodingKeys.self)
      try fields.encode(device, forKey: .device)
    }

    private enum CodingKeys: String, CodingKey { case device }
  }

  private let config: Config
  private let session: HostDeviceSession
  private let writeGate: RemoteSwitchWriteGate?
  private var sending = false
  private var nextTry = Date.distantPast
  private var nextCleanup = Date.distantPast

  init(config: Config, session: HostDeviceSession, writeGate: RemoteSwitchWriteGate?) {
    self.config = config
    self.session = session
    self.writeGate = writeGate
  }

  func flush() async {
    if Date() >= nextCleanup {
      nextCleanup = Date().addingTimeInterval(86_400)
      scheduleCleanup()
    }
    guard !sending, Date() >= nextTry, writeGate?.isPaused != true, let route = try? config.hubRoute() else { return }
    sending = true
    defer { sending = false; nextTry = Date().addingTimeInterval(30) }
    if let scope = Self.pairedScope(config: config, route: route),
       let recorder = Self.recorder(config: config, scope: scope),
       let queued = await recorder.batch(supportsRecentEvents: true), !queued.isEmpty, writeGate?.isPaused != true,
       let connection = try? await session.connection(for: route), connection.diagnosticScope == scope {
      let supportsRecent = queued.hasRecentEvents ? (try? await connection.client.send(
        op: RecentDiagnosticEvent.capabilityOp, timeout: 2
      ).decodeBody(RecentDiagnosticEvent.Capabilities.self).supportsRecentEvents) == true : true
      if let batch = supportsRecent ? queued : await recorder.batch(), !batch.isEmpty,
         writeGate?.isPaused != true, (try? config.hubRoute()) == route,
         let reply = try? await connection.client.send(op: OperationRecorder.publishOp, body: batch),
         batch.matches(reply.bodyData) {
        await recorder.acknowledge(batch)
      }
    }
    if route.remote == nil, let token = config.token,
       let recorder = Self.legacyRecorder(config: config, route: route, token: token),
       let queued = await recorder.batch(supportsRecentEvents: true), !queued.isEmpty {
      let supportsRecent = queued.hasRecentEvents ? await supportsLocalRecentEvents(token: token) : true
      guard let batch = supportsRecent ? queued : await recorder.batch(), !batch.isEmpty,
            writeGate?.isPaused != true, (try? config.hubRoute()) == route, config.token == token else { return }
      var request = URLRequest(url: config.hubURL.appendingPathComponent("v1/operations/publish"), timeoutInterval: 10)
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      guard let body = try? JSONEncoder().encode(LocalBatch(device: config.device, batch: batch)) else { return }
      request.httpBody = body
      if let reply = try? await LocalDeviceLink.request(request), reply.statusCode == 200, batch.matches(reply.body) {
        await recorder.acknowledge(batch)
      }
    }
  }

  private func supportsLocalRecentEvents(token: String) async -> Bool {
    var request = URLRequest(url: config.hubURL.appendingPathComponent(RecentDiagnosticEvent.capabilityPath), timeoutInterval: 2)
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    guard let reply = try? await LocalDeviceLink.request(request), reply.statusCode == 200 else { return false }
    return (try? JSONDecoder().decode(RecentDiagnosticEvent.Capabilities.self, from: reply.body))?.supportsRecentEvents == true
  }

  private func scheduleCleanup() {
    let directory = config.dataDir
    Task.detached(priority: .utility) {
      OperationRecorder.removeExpiredFiles(in: directory)
      let scopes = OperationRecorder.outboxScopes(in: directory)
      for scope in scopes {
        await OperationRecorder(directory: directory, scope: scope, readKey: { Self.existingKey.read() })?.prune()
      }
      await OperationRecorder.recentHistory(in: directory) { Self.existingKey.read() }.prune()
    }
  }

  nonisolated static func recentHistory(config: Config) -> OperationRecorder {
    OperationRecorder.recentHistory(in: config.dataDir) { existingKey.read() }
  }

  nonisolated static func recordButton(_ button: DiagnosticButton, config: Config) {
    let at = Date()
    let id = OperationRecorder.id()
    let directory = config.dataDir
    let history = OperationRecorder.recentHistory(in: directory) { existingKey.read(creatingIfEmpty: directory) }
    // Resolve the current binding before a button can disconnect or switch it.
    let destination = CaptureStatePublishing.recorder(for: config)
    history.recordRecent(.button(button), id: id, at: at, alsoEnqueueIn: destination)
  }

  nonisolated static func pairedScope(config: Config, route: HubBinding.Route) -> String? {
    if let remote = route.remote {
      guard let link = try? RemoteDeviceLink.read(from: config.dataDir, identity: remote) else { return nil }
      return OperationRecorder.scope(route: route, device: link.device_id, identity: link.hub_pk)
    }
    guard let link = try? LocalDeviceLink.Files(directory: config.dataDir).collector() else { return nil }
    return OperationRecorder.scope(route: route, device: link.device_id, identity: link.hub_pk)
  }

  nonisolated static func recorder(config: Config, scope: String) -> OperationRecorder? {
    OperationRecorder(directory: config.dataDir, scope: scope) { existingKey.read() }
  }

  nonisolated static func legacyRecorder(config: Config, route: HubBinding.Route, token: String) -> OperationRecorder? {
    guard route.remote == nil, !token.isEmpty else { return nil }
    return recorder(config: config, scope: OperationRecorder.scope(route: route, device: config.device, identity: token))
  }

  nonisolated static func audioRecorder(config: Config, route: HubBinding.Route, deviceID: String?, store: AudioStore) -> OperationRecorder? {
    let scope: String
    if let deviceID {
      if let remote = route.remote {
        guard let link = try? RemoteDeviceLink.read(from: config.dataDir, identity: remote), link.device_id == deviceID else { return nil }
        scope = OperationRecorder.scope(route: route, device: deviceID, identity: remote.hub_pk)
      } else {
        guard let link = try? LocalDeviceLink.Files(directory: config.dataDir).collector(), link.device_id == deviceID else { return nil }
        scope = OperationRecorder.scope(route: route, device: deviceID, identity: link.hub_pk)
      }
    } else {
      guard route.remote == nil, let token = config.token, !token.isEmpty else { return nil }
      scope = OperationRecorder.scope(route: route, device: config.device, identity: token)
    }
    return store.operationRecorder(directory: config.dataDir, scope: scope)
  }

  private static let existingKey = ExistingKey()
  private final class ExistingKey: @unchecked Sendable {
    private let lock = NSLock()
    private var key: SymmetricKey?
    private var retry = Date.distantPast
    private var createRetry = Date.distantPast

    // A first read happens on a diagnostic writer, outside business queues. A button in
    // a new installation can initialize the same device key before audio has ever run.
    func read(creatingIfEmpty directory: URL? = nil) -> SymmetricKey? {
      lock.withLock {
        let now = Date()
        if key == nil && now >= retry {
          key = AudioStore.existingDiagnosticKey()
          retry = now.addingTimeInterval(30)
        }
        if let key { return key }
        guard let directory, now >= createRetry,
              !FileManager.default.fileExists(atPath: directory.appendingPathComponent("audio").path),
              !FileManager.default.fileExists(atPath: directory.appendingPathComponent("operation-recent/history.enc").path),
              OperationRecorder.outboxScopes(in: directory).isEmpty else { return nil }
        createRetry = now.addingTimeInterval(30)
        key = try? AudioStore.loadKey()
        return key
      }
    }
  }
}
