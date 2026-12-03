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
      OperationRecorder.removeExpiredFiles(in: config.dataDir)
    }
    guard !sending, Date() >= nextTry, writeGate?.isPaused != true, let route = try? config.hubRoute() else { return }
    sending = true
    defer { sending = false; nextTry = Date().addingTimeInterval(30) }
    if let scope = Self.pairedScope(config: config, route: route),
       let recorder = Self.recorder(config: config, scope: scope),
       let batch = await recorder.batch(), !batch.isEmpty, writeGate?.isPaused != true,
       let connection = try? await session.connection(for: route), connection.diagnosticScope == scope {
      if let reply = try? await connection.client.send(op: OperationRecorder.publishOp, body: batch),
         batch.matches(reply.bodyData) {
        await recorder.acknowledge(batch)
      }
    }
    if route.remote == nil, let token = config.token,
       let recorder = Self.legacyRecorder(config: config, route: route, token: token),
       let batch = await recorder.batch(), !batch.isEmpty, writeGate?.isPaused != true,
       (try? config.hubRoute()) == route, config.token == token {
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

    // A first read happens on a diagnostic writer, outside business queues.
    func read() -> SymmetricKey? {
      lock.withLock {
        if let key { return key }
        guard Date() >= retry else { return nil }
        key = AudioStore.existingDiagnosticKey()
        retry = Date().addingTimeInterval(30)
        return key
      }
    }
  }
}
