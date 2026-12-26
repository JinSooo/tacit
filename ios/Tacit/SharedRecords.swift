import CryptoKit
import Foundation

struct SharedRecordGrant: Codable, Equatable, Sendable {
  let hub: String
  let device: String
  let hubKey: String
  private let identity: Data
  let revision: Int64

  init?(_ binding: PhoneBinding?) {
    guard let binding, binding.role == "view", let revision = binding.sharedRevision, revision > 0 else { return nil }
    self.hub = binding.hub
    self.device = binding.device
    self.hubKey = binding.hubKey
    identity = Data(SHA256.hash(data: binding.identity))
    self.revision = revision
  }

  static func current(_ vault: Vault) throws -> Self? { try Self(PhoneBinding.load(vault)) }

  func check(_ vault: Vault, access: UUID? = nil) throws {
    guard try Self.current(vault) == self else { throw PhoneLinkError.noAccess }
    if let access, try ComputerTimeline.access(vault) != access { throw LocalError.changed }
  }
}

struct SharedRecordWrite: Codable, Identifiable, Sendable {
  enum Action: String, Codable, Sendable {
    case correctRecord = "record.correct", deleteRecord = "record.delete", mark = "quote-marks.set"
    case correctSegment = "segment.correct", deleteSegment = "segment.delete"
  }

  let id: String
  let grant: SharedRecordGrant
  let action: Action
  let body: DeviceBody
  var blocked = false

  var isDeletion: Bool { action == .deleteRecord || action == .deleteSegment }
  var text: String? { body["text"]?.stringValue ?? body["description"]?.stringValue }
  var roots: Set<String> {
    if let root = body["record_id"]?.stringValue { return [root] }
    return Set(body["record_ids"]?.arrayValue?.compactMap(\.stringValue) ?? [])
  }

  init(grant: SharedRecordGrant, action: Action, fields: DeviceBody) {
    id = ULID.make()
    self.grant = grant
    self.action = action
    body = fields.merging(["mutation_id": .string(id), "shared_revision": .int(grant.revision),
                           "action": .string(action.rawValue)]) { _, required in required }
  }
}

enum SharedRecords {
  static let didChange = Notification.Name("SharedRecords.didChange")
  private static let prefix = "shared-write/"
  private static let delivery = Delivery()

  enum Outcome: String, Sendable {
    case accepted, revoked, conflict, gone, rejected, limited
  }

  struct Queue {
    var pending = 0
    var conflicts: [SharedRecordWrite] = []
  }

  static func queue(vault: Vault, grant: SharedRecordGrant) throws -> Queue {
    try grant.check(vault)
    var queue = Queue()
    for key in try vault.keys(prefix) {
      guard let write = try vault.load(SharedRecordWrite.self, key), write.grant == grant else { continue }
      if write.blocked { queue.conflicts.append(write) } else { queue.pending += 1 }
    }
    try grant.check(vault)
    return queue
  }

  static func enqueue(_ write: SharedRecordWrite, replacing conflict: String?, vault: Vault,
                      validate: () throws -> Void = {}) throws {
    try vault.transaction {
      try write.grant.check(vault)
      try validate()
      if let conflict {
        let key = prefix + conflict
        guard let old = try vault.load(SharedRecordWrite.self, key),
              old.blocked, old.grant == write.grant, old.action == write.action, old.roots == write.roots,
              write.text != nil else { throw LocalError.changed }
        try vault.remove(key)
      }
      try vault.put(write, prefix + write.id)
    }
    notify(vault)
  }

  static func discard(_ draft: SharedRecordWrite, vault: Vault) throws {
    try vault.transaction {
      try draft.grant.check(vault)
      let key = prefix + draft.id
      guard try vault.load(SharedRecordWrite.self, key)?.blocked == true else { throw LocalError.changed }
      try vault.remove(key)
    }
    notify(vault)
    try vault.checkpoint()
  }

  static func clear(vault: Vault) throws {
    var removed = false
    try vault.transaction {
      let keys = try vault.keys(prefix)
      for key in keys { try vault.remove(key) }
      removed = !keys.isEmpty
    }
    notify(vault)
    if removed { try vault.checkpoint() }
  }

  static func flush(vault: Vault, send: @escaping HubRequest) async throws {
    try await delivery.flush(vault: vault, send: send)
  }

  private static func notify(_ vault: Vault, _ result: Outcome? = nil) {
    let info = result.map { ["outcome": $0.rawValue] }
    NotificationCenter.default.post(name: didChange, object: vault, userInfo: info)
  }

  private actor Delivery {
    private var active = Set<ObjectIdentifier>()

    func flush(vault: Vault, send: HubRequest) async throws {
      let identifier = ObjectIdentifier(vault)
      guard active.insert(identifier).inserted else { return }
      defer { active.remove(identifier) }
      let grant = try SharedRecordGrant.current(vault)
      var keys: [String] = []
      var purged = false
      try vault.transaction {
        guard try SharedRecordGrant.current(vault) == grant else { throw LocalError.changed }
        for key in try vault.keys(prefix) {
          guard let row = try vault.load(SharedRecordWrite.self, key) else { continue }
          if row.grant != grant {
            try vault.remove(key)
            purged = true
          } else if !row.blocked {
            keys.append(key)
          }
        }
      }
      if purged { notify(vault, .revoked); try vault.checkpoint() }
      guard let grant else { return }
      for key in keys.prefix(10) {
        try Task.checkCancellation()
        try grant.check(vault)
        guard let write = try vault.load(SharedRecordWrite.self, key), write.grant == grant, !write.blocked else { continue }
        let result = try await sendWrite(write, using: send)
        try Task.checkCancellation()
        var applied = false
        var refresh = false
        try vault.transaction {
          guard try SharedRecordGrant.current(vault) == grant,
                try vault.load(SharedRecordWrite.self, key)?.grant == grant else { return }
          applied = true
          if result == .revoked {
            if var binding = try PhoneBinding.load(vault) {
              binding.sharedRevision = nil
              try vault.put(binding, PhoneBinding.key)
            }
            for key in try vault.keys(prefix) { try vault.remove(key) }
          } else if (result == .conflict || result == .rejected), write.text != nil {
            var draft = write
            draft.blocked = true
            try vault.put(draft, key)
          } else {
            try vault.remove(key)
            if (write.isDeletion && result == .accepted) || (result == .gone && write.action != .deleteSegment && write.action != .correctSegment) {
              try withdraw(write.roots, vault: vault)
              refresh = true
            }
          }
        }
        if applied {
          notify(vault, result)
          if refresh { ComputerTimeline.notify(vault) }
          if result != .conflict { try vault.checkpoint() }
        }
        if result == .revoked { return }
      }
    }

    private func sendWrite(_ write: SharedRecordWrite, using send: HubRequest) async throws -> Outcome {
      do {
        let result = try await send("shared.write", JSONEncoder().encode(write.body))
        guard try JSONDecoder().decode(DeviceBody.self, from: result)["accepted"] == .bool(true)
        else { throw PhoneLinkError.invalidReply }
        return .accepted
      } catch let error as DeviceClientError {
        // Only an authenticated operation reply can settle an offline write.
        guard case .operationError("shared.write", let status, _) = error else { throw error }
        switch status {
        case 403: return .revoked
        case 404: return .gone
        case 409: return .conflict
        case 400, 413, 422: return .rejected
        case 429 where write.isDeletion: return .limited
        default: throw error
        }
      }
    }

    private func withdraw(_ roots: Set<String>, vault: Vault) throws {
      for key in try vault.keys(prefix) {
        if let row = try vault.load(SharedRecordWrite.self, key), !row.roots.isDisjoint(with: roots) {
          try vault.remove(key)
        }
      }
      guard var state = try ComputerTimeline.position(vault) else { return }
      state.access = UUID()
      for id in roots {
        try vault.remove(ComputerTimeline.originalKey(id, state))
        state.withdrawn.remove(id)
        state.previewAttempted.remove(id)
      }
      let oldest = ComputerTimeline.windowStart(Date())
      for (date, bounds) in state.days.sorted(by: { $0.key < $1.key }) {
        guard var day = try ComputerTimeline.readDay(date, state: state, vault: vault),
              !day.references.isDisjoint(with: roots) else { continue }
        if state.sharedHistory, bounds.last <= oldest { state.repairDays.insert(date) }
        day.withdraw(roots)
        if day.all.isEmpty { try ComputerTimeline.removeDay(date, state: &state, vault: vault) }
        else { try ComputerTimeline.saveDay(day, state: &state, vault: vault) }
      }
      try ComputerTimeline.save(state, vault)
    }
  }
}

extension SharedRecords.Outcome {
  var message: String {
    switch self {
    case .accepted: words("电脑已保存更改。", "The computer saved your change.")
    case .revoked: words("管理授权已收回，待同步操作已取消。", "Management access was withdrawn. Pending changes were canceled.")
    case .conflict: words("记录已更新，请重新查看后再确认。", "The record changed. Review the latest version before confirming again.")
    case .gone: words("这条记录已撤回或删除。", "The record was withdrawn or deleted.")
    case .rejected: words("电脑未接受更改。", "The computer rejected the change.")
    case .limited: words("已达到删除限额，本次删除已取消。", "The deletion limit was reached. This deletion was canceled.")
    }
  }
}
