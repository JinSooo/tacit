import Foundation
import Observation
import UIKit

@MainActor @Observable final class Connection {
  private(set) var name: String?
  private(set) var canView = false
  private(set) var busy = false
  private(set) var lastSync: Date?
  private(set) var route: String?
  private(set) var manual = ""
  private(set) var mailbox = ""
  private(set) var rejected = 0
  private(set) var deletes = 0
  private(set) var issue: String?
  private(set) var changed = 0
  @ObservationIgnored private var next = Date.distantPast
  @ObservationIgnored private var delay: TimeInterval = 30
  @ObservationIgnored private(set) var lastDevice: String?
  var showingToday = false

  func load(_ library: Library) async {
    do {
      let binding = try PhoneBinding.load(library.vault)
      if lastDevice != binding?.device {
        changed &+= 1
        lastDevice = binding?.device
      }
      name = binding?.name
      canView = binding?.role == "view"
      manual = binding?.manual?.absoluteString ?? ""
      lastSync = binding?.lastContact
      route = binding?.lastRoute
      mailbox = binding?.relay.flatMap { URL(string: $0.url)?.host } ?? ""
      if let binding {
        let ledger = try await library.deliveryStatus(binding.hub)
        rejected = ledger.0
        deletes = ledger.1
      } else { rejected = 0; deletes = 0 }
    } catch { issue = Self.explanation(error) }
  }

  func pair(_ invitation: DevicePairingInvitation, address: String, phone: Phone) async {
    guard !busy, let library = phone.library else { return }
    busy = true
    defer { busy = false }
    issue = nil
    do {
      let manual = try PhoneRoute.manual(address)
      let transport = try await PhoneRoute.transport(hub: invitation.hubID, manual: manual,
                                                      origins: invitation.addresses, relay: invitation.relay)
      let attempt = try PhoneHandshake.prepare(invitation, vault: library.vault)
      _ = try await attempt.accept(invitation, vault: library.vault, transport: transport, manual: manual)
      phone.record(.paired)
      try await library.consumeSeed()
      await phone.refresh()
      phone.schedule()
      await load(library)
      await synchronize(phone, library: library, retry: true)
    } catch {
      issue = Self.explanation(error)
      await load(library)
    }
  }

  func setAddress(_ value: String, phone: Phone) async {
    guard !busy, let library = phone.library else { return }
    do {
      guard var binding = try PhoneBinding.load(library.vault) else { throw PhoneLinkError.notConnected }
      binding.manual = try PhoneRoute.manual(value)
      binding.lastOrigin = nil
      try library.vault.put(binding, PhoneBinding.key)
      await load(library)
      await sync(phone, retry: true)
    } catch { issue = Self.explanation(error) }
  }

  func sync(_ phone: Phone, retry: Bool = false) async {
    guard !busy, let library = phone.library, name != nil, retry || Date() >= next else { return }
    busy = true
    await synchronize(phone, library: library, retry: retry)
    busy = false
  }

  private func synchronize(_ phone: Phone, library: Library, retry: Bool) async {
    let vault = library.vault
    let before = (try? vault.load(StorageLedger.self, StorageLedger.key))?.generation ?? 0
    do {
      guard let binding = try PhoneBinding.load(vault) else { return }
      let transport = try await PhoneRoute.transport(for: binding)
      let channel = try PhoneChannel(binding: binding, transport: transport, vault: vault)
      let origin = (transport as? DirectDeviceTransport)?.origin
      let updated = try await channel.access(origin: origin)
      try vault.put(updated, PhoneBinding.key)
      if updated.sharedRevision != binding.sharedRevision { try SharedRecords.clear(vault: vault) }
      if updated.role != "view" {
        canView = false
        try await library.clearComputer()
      }
      if retry { try await library.retryDelivery(for: binding) }
      try await channel.synchronize(library) { @MainActor [weak phone] ids in
        if !ids.isEmpty { phone?.stopPlayback() }
        await library.touch()
        await phone?.refresh()
      }
      if updated.role == "view" {
        try await ComputerTimeline.pull(vault: vault, send: channel.reader)
        if let grant = try SharedRecordGrant.current(vault),
           try SharedRecords.queue(vault: vault, grant: grant).pending > 0 {
          try await SharedRecords.flush(vault: vault, send: channel.reader)
          try await channel.receiveChanges(library)
          try await ComputerTimeline.pull(vault: vault, send: channel.reader)
        }
        if showingToday { _ = try await ComputerTimeline.catchUp(vault: vault, send: channel.reader) }
        if origin != nil {
          try await ComputerTimeline.prefetch(vault: vault, localDevice: binding.device, send: channel.reader)
        }
      }
      // Diagnostics have their own acknowledgements. An older hub or lost
      // diagnostic reply cannot fail a completed record transfer.
      try? await channel.publishEvents(library)
      try Task.checkCancellation()
      guard var current = try PhoneBinding.load(vault), binding.matches(current) else { throw LocalError.changed }
      current.lastContact = Date()
      try vault.put(current, PhoneBinding.key)
      delay = 30
      if issue != nil { phone.record(.online) }
      next = Date().addingTimeInterval(45)
      issue = nil
    } catch is CancellationError {
      next = .distantPast
    } catch {
      if issue == nil { phone.record(Self.waitingForConnection(error) ? .waiting : .offline) }
      issue = Self.explanation(error)
      if case DeviceClientError.deviceRemoved = error {
        do { try await forget(library) } catch { issue = Self.explanation(error) }
      } else if Self.accessWithdrawn(error) {
        canView = false
        do {
          if var binding = try PhoneBinding.load(vault) {
            binding.role = "collect"
            binding.sharedRevision = nil
            try vault.put(binding, PhoneBinding.key)
          }
          try await library.clearComputer()
        } catch { issue = Self.explanation(error) }
      }
      delay = min(delay * 2, 3600)
      next = Date().addingTimeInterval(delay)
    }
    if let after = try? vault.load(StorageLedger.self, StorageLedger.key), after.generation > before {
      await phone.revokeOldBackups()
    }
    let oldRejected = rejected
    await load(library)
    if rejected > oldRejected { phone.record(.transferRejected) }
    await library.touch()
    await phone.refresh()
    if let playing = phone.playing, !phone.book.talks.contains(where: { $0.lines.contains { $0.id == playing && $0.canPlay } }) {
      phone.stopPlayback()
    }
  }

  func disconnect(_ phone: Phone) async {
    guard let library = phone.library, !busy else { return }
    busy = true
    defer { busy = false }
    do {
      guard let binding = try PhoneBinding.load(library.vault) else { return }
      try await forget(library)
      phone.record(.disconnected)
      issue = nil
      await phone.refresh()
      // The local connection is already gone. Never restore it if the computer is asleep.
      let route = try await PhoneRoute.transport(for: binding)
      let client = try binding.client(transport: route)
      _ = try await client.send(op: "leave")
    } catch {
      issue = name == nil ? words("已在本机断开。电脑暂时联系不上，可在电脑的设备列表移除这部手机。",
          "Disconnected here. Remove this iPhone from the computer’s device list when available.") : Self.explanation(error)
    }
  }

  private func forget(_ library: Library) async throws {
    canView = false
    try await library.clearComputer()
    try library.vault.transaction {
      try library.vault.remove(PhoneBinding.key)
      try library.vault.remove(PhoneHandshake.pendingKey)
      try library.vault.remove(PhoneHandshake.voiceKey)
    }
    next = .distantPast
    delay = 30
    await load(library)
  }

  func viewerRequest(_ phone: Phone) -> HubRequest? {
    guard let library = phone.library, canView, let selected = try? PhoneBinding.load(library.vault),
          selected.device == lastDevice, selected.role == "view" else { return nil }
    return { op, data in
      let vault = library.vault
      guard let binding = try PhoneBinding.load(vault), selected.matches(binding), binding.role == "view"
      else { throw PhoneLinkError.noAccess }
      let route = try await PhoneRoute.transport(for: binding, longRequest: op == "ask")
      guard selected.matches(try PhoneBinding.load(vault)) else { throw LocalError.changed }
      let channel = try PhoneChannel(binding: binding, transport: route, vault: vault)
      return try await channel.reader(op, data)
    }
  }

  private static func accessWithdrawn(_ error: Error) -> Bool {
    switch error {
    case DeviceClientError.operationError(_, 403, _), ComputerTimeline.SyncError.revoked: return true
    default: return false
    }
  }

  static func waitingForConnection(_ error: Error) -> Bool {
    switch error {
    case PhoneLinkError.noRoute, DeviceClientError.transportError, DeviceClientError.hubBusy,
         RelayMailboxError.transportError, RelayMailboxError.rateLimited, is URLError: return true
    default: return false
    }
  }

  static func explanation(_ error: Error) -> String {
    if waitingForConnection(error) {
      return words("正在等待电脑连接，稍后自动重试。", "Waiting for the computer. Tacit will retry automatically.")
    }
    switch error {
    case PhoneLinkError.invalidAddress: return words("请填写电脑的地址和设备端口。", "Enter the computer’s address and device port.")
    case PhoneLinkError.expired, DeviceClientError.inviteExpired: return words("邀请已失效，请在电脑上重新添加手机。", "Invitation expired. Add a phone again on the computer.")
    case DeviceClientError.invalidInvitation: return words("无法识别邀请，请从电脑重新复制。", "Copy the invitation again from your computer.")
    case PhoneLinkError.unsupported, DeviceClientError.operationError(_, 426, _):
      return words("请更新电脑和手机的 Tacit 后再试。", "Update Tacit on both devices and retry.")
    case PhoneLinkError.noAccess, DeviceClientError.operationError(_, 403, _):
      return words("电脑没有授予这项权限。", "The computer has not granted this permission.")
    case DeviceClientError.deviceRemoved: return words("电脑已移除这部手机。", "The computer removed this iPhone.")
    case LocalError.storage, LocalError.damaged, LocalError.key: return words("无法保存，请检查本机存储。", "Check the available storage on this iPhone.")
    case PhoneLinkError.invalidReply, DeviceClientError.invalidEnvelope, DeviceClientError.cryptographicFailure:
      return words("无法验证电脑的回复，未确认送达。", "Couldn’t verify the computer’s reply. Delivery remains unconfirmed.")
    default: return words("暂时连不上电脑，请检查网络和电脑端 Tacit。", "Check your network and make sure Tacit is running on the computer.")
    }
  }
}

extension Library {
  func deliveryStatus(_ hub: String) throws -> (Int, Int) {
    let ledger = try PhoneLedger.load(vault, hub)
    return (ledger.failureCount, ledger.deleted.count)
  }

  func clearViewingCache() throws {
    try ComputerTimeline.clear(vault: vault)
    touch()
  }

  func clearComputer() throws {
    try SharedRecords.clear(vault: vault)
    try clearViewingCache()
  }
}
