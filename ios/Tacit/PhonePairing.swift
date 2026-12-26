import CryptoKit
import Foundation
import Network

typealias DeviceBody = [String: DeviceJSON]
typealias HubRequest = @Sendable (String, Data) async throws -> Data

enum PhoneLinkError: Error {
  case invalidReply, notConnected, noRoute, alreadyPaired, noAccess, invalidAddress, unsupported, expired, incomplete
}

struct PhoneBinding: Codable, Sendable {
  let device: String
  let hub: String
  let name: String
  let hubKey: String
  let identity: Data
  let origins: [URL]
  var manual: URL?
  var relay: DeviceRelayConfig?
  var role: String
  var sharedRevision: Int64?
  var lastContact: Date?
  var lastRoute: String?
  var lastOrigin: URL?

  static let key = "connection"
  static func load(_ vault: Vault) throws -> Self? {
    try vault.load(Self.self, key)
  }

  func matches(_ other: Self?) -> Bool {
    guard let other else { return false }
    return hub == other.hub && device == other.device && identity == other.identity && hubKey == other.hubKey
  }

  func client(transport: any DeviceTransport) throws -> DeviceClient {
    try DeviceClient(hubPublicKeyBase64URL: hubKey, deviceID: device,
                     keyStore: InMemoryDeviceKeyStore(rawRepresentation: identity), transport: transport)
  }
}

struct PhoneVoiceSeed: Codable, Equatable {
  let vector: [Float]
  let threshold: Double

  static func validated(_ value: DeviceJSON?) -> Self? {
    guard let value, let data = try? JSONEncoder().encode(value),
          let seed = try? JSONDecoder().decode(Self.self, from: data),
          seed.vector.count == 512, seed.vector.allSatisfy(\.isFinite), seed.vector.contains(where: { $0 != 0 }),
          (0...1).contains(seed.threshold) else { return nil }
    return seed
  }
}

// The hub currently calls the phone protocol "android", including in record sources.
// Keep its existing capability checks, while presenting the actual device name.
struct PhoneHandshake: Codable {
  let identity: Data
  let nonce: String
  let wire: Data
  let fingerprint: Data
  let deadline: Date
  static let pendingKey = "pairing-attempt"
  static let voiceKey = "pairing-voice"
  static let continuityKey = "phone-continuity"

  static func prepare(_ invite: DevicePairingInvitation, vault: Vault, now: Date = Date()) throws -> Self {
    guard invite.role != "admin" else { throw PhoneLinkError.noAccess }
    guard invite.expiresAt > now else { throw PhoneLinkError.expired }
    guard try PhoneBinding.load(vault) == nil else { throw PhoneLinkError.alreadyPaired }
    let digest = Data(SHA256.hash(data: Data((invite.hubID + invite.code).utf8)))
    if let previous = try vault.load(Self.self, pendingKey), previous.fingerprint == digest, previous.deadline > now {
      return previous // Lost replies must be retried using the same nonce and public key.
    }
    let key = Curve25519.KeyAgreement.PrivateKey()
    let pk = DeviceEnvelope.publicKeyBase64URL(key.publicKey)
    var body: DeviceBody = ["code": .string(invite.code), "device_pk": .string(pk), "name": .string("iPhone"),
                            "platform": .string(DevicePlatform.android.rawValue)]
    if let raw = try vault.load([String: Data].self, continuityKey)?[invite.hubID] {
      let old = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw)
      var sender = try HPKE.Sender(recipientKey: invite.hubPublicKey, ciphersuite: DeviceProtocol.ciphersuite,
        info: Data("tacit-android-audio-continuity-v1".utf8), authenticatedBy: old)
      let ct = try sender.seal(Data(), authenticating: Data((invite.code + ":" + pk).utf8))
      body["audio_continuity"] = .object([
        "v": .int(1), "pk": .string(DeviceEnvelope.publicKeyBase64URL(old.publicKey)),
        "enc": .string(DeviceProtocol.base64URLEncode(sender.encapsulatedKey)), "ct": .string(DeviceProtocol.base64URLEncode(ct))
      ])
    }
    let sealed = try DeviceEnvelope.makeRequest(op: DeviceClient.wireOperation("pair", phone: true),
        body: body, deviceID: nil, hubPublicKey: invite.hubPublicKey, senderPrivateKey: nil, timestamp: now)
    let pending = Self(identity: key.rawRepresentation, nonce: sealed.nonce, wire: sealed.wireData,
                       fingerprint: digest, deadline: invite.expiresAt)
    try vault.put(pending, pendingKey)
    return pending
  }

  func accept(_ invitation: DevicePairingInvitation, vault: Vault, transport: any DeviceTransport,
              manual: URL? = nil) async throws -> PhoneBinding {
    guard deadline > Date() else { throw PhoneLinkError.expired }
    let sealed = SealedDeviceRequest(envelope: try JSONDecoder().decode(DeviceRequestEnvelope.self, from: wire),
                                     wireData: wire, nonce: nonce)
    let reply = try await transport.send(sealed)
    guard reply.statusCode == 200 else { throw PhoneLinkError.invalidReply }
    let response = try DeviceEnvelope.openResponse(wireData: reply.body, requestNonce: nonce,
      recipientPrivateKey: Curve25519.KeyAgreement.PrivateKey(rawRepresentation: identity), hubPublicKey: invitation.hubPublicKey)
    if response.status == 403 { throw PhoneLinkError.expired }
    if [400, 426].contains(response.status) { throw PhoneLinkError.unsupported }
    let data = response.body
    guard response.status == 200, data["hub_id"]?.stringValue == invitation.hubID,
          let device = data["device_id"]?.stringValue, DeviceProtocol.isValidDeviceID(device), device.hasPrefix("android-"),
          let role = data["role"]?.stringValue, ["view", "collect"].contains(role) else { throw PhoneLinkError.invalidReply }
    let relay = try PhoneRoute.relay(in: data)
    let binding = PhoneBinding(device: device, hub: invitation.hubID,
        name: data["hub_name"]?.stringValue ?? invitation.hubName, hubKey: invitation.hubPublicKeyBase64URL,
        identity: identity, origins: invitation.addresses, manual: manual, relay: relay, role: role)
    try Task.checkCancellation()
    try vault.transaction {
      guard try PhoneBinding.load(vault) == nil,
            try vault.load(Self.self, Self.pendingKey)?.nonce == nonce else { throw LocalError.changed }
      var proof = try vault.load([String: Data].self, Self.continuityKey) ?? [:]
      if proof[binding.hub] == nil { proof[binding.hub] = identity }
      try vault.put(proof, Self.continuityKey)
      if let seed = PhoneVoiceSeed.validated(data["initial_voiceprint"]) {
        try vault.put(seed, Self.voiceKey)
      }
      try vault.put(binding, PhoneBinding.key)
      try vault.remove(Self.pendingKey)
    }
    await (transport as? RelayDeviceTransport)?.confirmAuthenticatedReply(nonce)
    return binding
  }
}

enum PhoneRoute {
  static let rateLimit = RelayMailboxRateLimit(clock: { Date() })

  static func relay(in data: DeviceBody) throws -> DeviceRelayConfig? {
    guard let value = data["relay"], value != .null else { return nil }
    return try JSONDecoder().decode(DeviceRelayConfig.self, from: JSONEncoder().encode(value))
  }

  static func manual(_ input: String) throws -> URL? {
    guard !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    guard let origin = DevicePairingInvitation.normalizeOrigin(input) else { throw PhoneLinkError.invalidAddress }
    return origin
  }

  static func transport(hub: String, manual: URL?, origins: [URL], relay: DeviceRelayConfig?, longRequest: Bool = false) async throws -> any DeviceTransport {
    var seen = Set<URL>()
    let targets = ([manual].compactMap { $0 } + origins).filter { seen.insert($0).inserted }.prefix(16)
    let direct: DirectDeviceTransport? = await withTaskGroup(of: DirectDeviceTransport?.self) { group in
      for target in targets {
        group.addTask {
          guard let route = try? DirectDeviceTransport(origin: target, helloTimeout: 3),
                await route.matchesHub(hubID: hub) else { return nil }
          return route
        }
      }
      for await route in group {
        if let route { group.cancelAll(); return route }
      }
      return nil
    }
    try Task.checkCancellation()
    if let direct { return direct }
    if let relay {
      guard !rateLimit.isPaused(relay.space) else { throw RelayMailboxError.rateLimited(status: 429) }
      return RelayDeviceTransport(mailbox: HTTPRelayMailboxClient(config: relay, requestTimeout: 12, rateLimit: rateLimit),
                                  replyTimeout: longRequest ? 230 : 26, pollInterval: 1)
    }
    throw PhoneLinkError.noRoute
  }

  static func transport(for binding: PhoneBinding, longRequest: Bool = false) async throws -> any DeviceTransport {
    try await transport(hub: binding.hub, manual: binding.manual,
                        origins: [binding.lastOrigin].compactMap { $0 } + binding.origins, relay: binding.relay, longRequest: longRequest)
  }
}
