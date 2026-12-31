import CryptoKit
import Foundation
#if os(iOS)
@testable import Tacit
#endif

/// Entering an address is only discovery. Neither a changed address nor a
/// response from /hello can authorize a different key to receive audio.
struct WristComputer: Codable, Equatable, Sendable {
  let address: String
  let hub: String
  let publicKey: Data
  let device: String
  let privateKey: Data
  // A rejected connection pauses delivery. It must never change the
  // recipient or redirect a new recording to the phone.
  var needsVerification: Bool?

  enum Failure: Error { case address, invitation, connection, removed, unavailable, changed, invalid }

  // A tagged binding cannot ever be a 32-byte WatchConnectivity phone key.
  // The address is deliberately absent so DHCP changes are recoverable.
  var recipient: Data {
    Data([0xd7]) + Data(SHA256.hash(data: publicKey + Data(device.utf8) + privateKey))
  }

  // A broken destination is not the same as an unbound phone. This sealed
  // journal tag cannot match any phone key or computer, even after repair.
  static let watchOnly = Data([0xd8])

  static func keptOnWatch(_ recipient: Data?) -> Bool {
    recipient == watchOnly || (recipient?.count == 33 && recipient?.first == 0xd7)
  }

  static func endpoint(_ input: String) throws -> URL {
    let parts = input.trimmingCharacters(in: .whitespacesAndNewlines)
      .split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 1 || parts.count == 2 else { throw Failure.address }
    let port = parts.count == 2 ? parts[1] : "47824"
    guard let value = UInt16(port), value != 0, String(value) == port else { throw Failure.address }
    let fields = parts[0].split(separator: ".", omittingEmptySubsequences: false)
    let ip = fields.compactMap { UInt8($0) }
    guard ip.count == 4, ip.map(String.init).joined(separator: ".") == parts[0] else { throw Failure.address }
    var local = ip[0] == 10 || ip[0] == 192 && ip[1] == 168 ||
      ip[0] == 172 && (16...31).contains(ip[1])
    #if DEBUG
    local = local || ip == [127, 0, 0, 1]
    #endif
    guard local, let url = URL(string: "http://\(parts[0]):\(value)/v1/device") else { throw Failure.address }
    return url
  }

  func validate() throws {
    _ = try Self.endpoint(address)
    guard try DeviceProtocol.hubID(forPublicKey: publicKey) == hub, device.hasPrefix("watch-"),
          DeviceProtocol.isValidDeviceID(device), privateKey.count == 32 else { throw Failure.invalid }
    _ = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
  }

  struct Verification: Sendable {
    let address: String
    let code: String
    fileprivate let confirmation: [String: DeviceJSON]
    fileprivate let key: Curve25519.KeyAgreement.PrivateKey
    fileprivate let peer: Curve25519.KeyAgreement.PublicKey

    func cancel(using network: WristNetwork) async {
      struct Reply: Decodable { let state: String }
      let _: Reply? = try? await network.request(address: address, key: key, peer: peer,
                                                op: "watch.cancel", body: confirmation)
    }

    func finish(using network: WristNetwork) async throws -> WristComputer? {
      struct Reply: Decodable { let state: String; let device_id: String?; let hub_id: String? }
      let reply: Reply = try await network.request(address: address, key: key, peer: peer,
                                                   op: "watch.finish", body: confirmation)
      if reply.state == "verify" { return nil }
      guard reply.state == "paired", let device = reply.device_id, let hub = reply.hub_id else { throw Failure.invalid }
      let result = WristComputer(address: address, hub: hub, publicKey: peer.rawRepresentation,
                                 device: device, privateKey: key.rawRepresentation)
      try result.validate()
      return result
    }
  }

  static func begin(_ input: String, using network: WristNetwork) async throws -> Verification {
    struct Hello: Decodable {
      struct Invitation: Decodable { let session: String; let pk: String }
      let v: Int
      let hub_id: String
      let watch: Invitation?
    }
    struct Challenge: Decodable { let challenge: String }
    struct Proved: Decodable { let state: String }
    let address = input.trimmingCharacters(in: .whitespacesAndNewlines)
    let helloData = try await network.fetch(try endpoint(address).appendingPathComponent("hello"), nil)
    let hello = try JSONDecoder().decode(Hello.self, from: helloData)
    guard hello.v == 1, let invite = hello.watch,
          DeviceProtocol.base64URLDecode(invite.session, expectedLength: 16) != nil,
          let bytes = DeviceProtocol.base64URLDecode(invite.pk, expectedLength: 32),
          try DeviceProtocol.hubID(forPublicKey: bytes) == hello.hub_id else { throw Failure.invitation }
    let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: bytes)
    let key = Curve25519.KeyAgreement.PrivateKey()
    let deviceKey = DeviceEnvelope.publicKeyBase64URL(key.publicKey)
    let salt = SymmetricKey(size: .bits256).withUnsafeBytes { DeviceProtocol.base64URLEncode(Data($0)) }
    let commitment = DeviceProtocol.base64URLEncode(Data(SHA256.hash(data: Data(salt.utf8))))
    var body: [String: DeviceJSON] = ["session": .string(invite.session), "device_pk": .string(deviceKey)]
    let challenge: Challenge = try await network.request(address: address, key: key, peer: peer, op: "watch.begin",
      body: body.merging(["commitment": .string(commitment)]) { _, new in new })
    guard DeviceProtocol.base64URLDecode(challenge.challenge, expectedLength: 32) != nil else { throw Failure.invalid }
    body["challenge"] = .string(challenge.challenge)
    body["salt"] = .string(salt)
    let proof: Proved = try await network.request(address: address, key: key, peer: peer, op: "watch.prove", body: body)
    guard proof.state == "verify" || proof.state == "approved" else { throw Failure.invalid }
    let fields = ["tacit-watch-v1", invite.session, invite.pk, deviceKey, challenge.challenge, salt]
    let digest = SHA256.hash(data: Data(fields.joined(separator: "/").utf8))
    let number = digest.prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
    let code = String(format: "%08u", number % 100_000_000)
    return Verification(address: address, code: code, confirmation: body, key: key, peer: peer)
  }

  func send<T: Decodable>(_ op: String, _ body: [String: DeviceJSON], using network: WristNetwork) async throws -> T {
    try validate()
    return try await network.request(address: address, key: Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey),
      peer: Curve25519.KeyAgreement.PublicKey(rawRepresentation: publicKey), device: device, op: op, body: body)
  }
}

struct WristNetwork: Sendable {
  typealias Failure = WristComputer.Failure
  private final class Direct: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
      completionHandler(nil)
    }
  }

  private static let local: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.allowsCellularAccess = false
    config.timeoutIntervalForRequest = 12
    config.timeoutIntervalForResource = 24
    config.httpMaximumConnectionsPerHost = 1
    return URLSession(configuration: config, delegate: Direct(), delegateQueue: nil)
  }()

  var fetch: @Sendable (URL, Data?) async throws -> Data = { url, body in
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    if let body {
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = body
    }
    let (bytes, response) = try await local.bytes(for: request)
    defer { bytes.task.cancel() }
    guard let http = response as? HTTPURLResponse, http.url == url else { throw Failure.connection }
    if http.statusCode == 401 || http.statusCode == 403 { throw Failure.removed }
    guard http.statusCode == 200, http.expectedContentLength <= 16_384 else { throw Failure.connection }
    var reply = Data()
    for try await byte in bytes {
      guard reply.count < 16_384 else { throw Failure.invalid }
      reply.append(byte)
    }
    return reply
  }

  fileprivate func request<T: Decodable>(address: String, key: Curve25519.KeyAgreement.PrivateKey,
      peer: Curve25519.KeyAgreement.PublicKey, device: String? = nil, op: String,
      body: [String: DeviceJSON]) async throws -> T {
    try Task.checkCancellation()
    let sealed = try DeviceEnvelope.makeRequest(op: op, body: body, deviceID: device, hubPublicKey: peer,
                                                senderPrivateKey: device == nil ? nil : key)
    let wire = try await fetch(try WristComputer.endpoint(address), sealed.wireData)
    try Task.checkCancellation()
    let reply = try DeviceEnvelope.openResponse(wireData: wire, requestNonce: sealed.nonce,
                                                recipientPrivateKey: key, hubPublicKey: peer)
    guard reply.status == 200 else {
      if reply.status == 409 { throw Failure.invitation }
      throw reply.status == 403 ? Failure.removed : Failure.unavailable
    }
    return try reply.decodeBody(T.self)
  }
}
