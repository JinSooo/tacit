import Foundation

typealias SegmentWithdrawal = @Sendable (Set<UUID>) async -> Void

extension PhoneChannel {
  func segmentRegister(_ library: Library) async throws {
    let owner = SegmentDestination(binding)
    for root in try await library.segmentRegistrations(owner) {
      do {
        let reply = try await send("audio.cut.register", root.registration)
        guard reply["registered"] == .bool(true) else { throw PhoneLinkError.invalidReply }
        try await library.segmentRegistered(root, owner: owner)
      } catch DeviceClientError.operationError(_, 400, "设备操作无效") {
        return
      } catch DeviceClientError.operationError(_, let status, _) where [400, 404, 409].contains(status) {
        // A permanently refused root does not block the rest of the upload.
        continue
      }
    }
  }

  // Run before ordinary withdrawals and upload. Failure keeps the dedicated
  // receipt pending. Only the recorder's verified clean-up advances its cursor.
  func segmentSync(_ library: Library, onWithdrawal: SegmentWithdrawal = { _ in },
                   erase: @escaping SegmentErasureHook) async throws {
    let owner = SegmentDestination(binding)
    let previous = try vault.keys("segment/device/").map { try vault.require(SegmentLedger.self, $0) }
    do {
      try await segmentPull(library, owner: owner, role: "recorder", onWithdrawal: onWithdrawal, erase: erase)
      try await segmentResume(library, owner: owner, onWithdrawal: onWithdrawal, erase: erase)
      for state in previous where state.owner.hub == owner.hub && state.owner != owner && state.pending != nil {
        do {
          try await segmentPull(library, owner: state.owner, role: "recorder", onWithdrawal: onWithdrawal, erase: erase)
        } catch DeviceClientError.operationError(_, 403, _) {
          // The server has not established continuity with this old identity.
          // Preserve its journal for inspection or an authorized later retry.
          continue
        }
      }
      if try PhoneBinding.load(vault)?.role == "view" {
        do {
          try await segmentPull(library, owner: owner, role: "viewer", onWithdrawal: onWithdrawal, erase: erase)
        } catch DeviceClientError.operationError(_, 403, _) {
          try await library.clearComputer()
        }
      }
    } catch DeviceClientError.operationError(_, 400, "设备操作无效") where
      !previous.contains(where: {
        $0.owner.hub == owner.hub && ($0.pending != nil || $0.confirmed != nil || !$0.registered.isEmpty ||
            $0.recorder > 0 || $0.viewer > 0)
      }) {
      // An older backend without these operations cannot have made assignments.
      return
    }
  }

  private func segmentResume(_ library: Library, owner: SegmentDestination, onWithdrawal: SegmentWithdrawal,
                             erase: @escaping SegmentErasureHook) async throws {
    let state = try SegmentLedger.load(vault, owner)
    guard let intent = state.confirmed else { return }
    let lookup: DeviceBody = ["v": .int(1), "op": .string(intent.op)]
    let status = try await send("audio.cut.status", lookup)
    guard status["op"] == .string(intent.op), let phase = status["state"]?.stringValue
    else { throw PhoneLinkError.invalidReply }
    switch phase {
    case "cancelled", "expired":
      try await library.segmentAbort(intent.op, outcome: phase, owner: owner, connection: owner)
    case "committed":
      try await segmentPull(library, owner: owner, role: "recorder", onWithdrawal: onWithdrawal, erase: erase)
    case "preview":
      guard status["ready"] == .bool(true), let prepared = state.pending, prepared.op == intent.op,
            prepared.ticket == intent.planMac, prepared.cut == intent.cut,
            prepared.appliedSequence == nil else { return }
      let reply = try await send("audio.cut.commit", intent.wire)
      guard reply["op"] == .string(intent.op), reply["state"] == .string("committed"),
            let seq = reply["seq"]?.intValue, seq > 0, reply["fragments"] == .array([])
      else { throw PhoneLinkError.invalidReply }
      try await segmentPull(library, owner: owner, role: "recorder", onWithdrawal: onWithdrawal, erase: erase)
    default:
      throw PhoneLinkError.invalidReply
    }
  }

  private func segmentPull(_ library: Library, owner: SegmentDestination, role: String,
                           onWithdrawal: SegmentWithdrawal, erase: @escaping SegmentErasureHook) async throws {
    let connection = SegmentDestination(binding)
    let base: DeviceBody = ["v": .int(1), "capability": .string("audio_cut_v1"),
                           "role": .string(role), "target": .string(owner.device)]
    while true {
      let state = try SegmentLedger.load(vault, owner)
      let position = role == "recorder" ? state.recorder : state.viewer
      var request = base
      request["after"] = .int(position)
      if role == "recorder", let pending = state.pending { request["pending"] = .string(pending.op) }
      let page = try await send("audio.cut.pull", request)
      guard let head = page["head"]?.intValue, let more = page["more"]?.boolValue
      else { throw PhoneLinkError.invalidReply }

      if page["entry"] == .null {
        guard head == position, !more else { throw PhoneLinkError.invalidReply }
        if let decision = page["decision"]?.objectValue {
          guard role == "recorder", let op = decision["op"]?.stringValue, segmentULID(op),
                let decisionState = decision["state"]?.stringValue,
                state.pending == nil || state.pending?.op == op else { throw PhoneLinkError.invalidReply }
          switch decisionState {
          case "cancelled", "expired":
            try await library.segmentAbort(op, outcome: decisionState, owner: owner, connection: connection)
          case "preview":
            guard owner == connection else { return }
            // The local preview is still on screen. Acquire its durable lock
            // only after the user confirms; administrator requests can prepare immediately.
            if state.offered == op, state.confirmed?.op != op { return }
            let prepared: SegmentPreparation
            do {
              prepared = try await library.segmentPrepare(decision, owner: owner)
            } catch LocalError.changed where state.pending == nil {
              // Unsent or changed local evidence cannot prove preparation.
              // Let the preview expire without blocking ordinary sync.
              return
            } catch LocalError.missing where state.pending == nil {
              return
            }
            await onWithdrawal(Set(prepared.roots.map(\.id)))
            let reply = try await send("audio.cut.progress", base.merging([
              "op": .string(op), "phase": .string("prepared"), "ticket": .string(prepared.ticket), "proofs": prepared.proofs
            ]) { _, new in new })
            guard reply["op"] == .string(op), reply["phase"] == .string("prepared") else { throw PhoneLinkError.invalidReply }
          default:
            throw PhoneLinkError.invalidReply
          }
        }
        return
      }

      let phases = ["pending", "blocked", "switched", "cleaned"]
      guard let entry = page["entry"]?.objectValue, let op = entry["op"]?.stringValue, segmentULID(op),
            let seq = entry["seq"]?.intValue, seq == position + 1, head >= seq, more == (head > seq),
            entry["target"] == .string(owner.device), entry["role"] == .string(role),
            let phase = entry["phase"]?.stringValue, let phaseIndex = phases.firstIndex(of: phase),
            let receipt = entry["receipt"]?.stringValue, segmentToken(receipt)
      else { throw PhoneLinkError.invalidReply }
      let progress = base.merging(["op": .string(op), "seq": .int(seq), "receipt": .string(receipt)]) { _, new in new }
      do {
        if role == "viewer" {
          guard entry["reset"] == .bool(true) else { throw PhoneLinkError.invalidReply }
          try await library.clearComputer()
          await onWithdrawal([])
        } else {
          try await library.segmentApply(entry, seq: seq, owner: owner, connection: connection, erase: erase)
          await onWithdrawal(Set(state.pending?.roots.map(\.id) ?? []))
        }
      } catch {
        if phase != "cleaned", !(error is CancellationError) {
          let code: String
          switch error {
          case LocalError.storage: code = "storage"
          case LocalError.key: code = "key_unavailable"
          default: code = "needs_review"
          }
          _ = try? await send("audio.cut.progress", progress.merging([
            "phase": .string(phase), "error_code": .string(code)
          ]) { _, new in new })
        }
        throw error
      }
      for nextPhase in phases.dropFirst(phaseIndex + 1) {
        let reply = try await send("audio.cut.progress", progress.merging(["phase": .string(nextPhase)]) { _, new in new })
        guard reply["op"] == .string(op), reply["seq"] == .int(seq), reply["phase"] == .string(nextPhase)
        else { throw PhoneLinkError.invalidReply }
      }
      try await library.segmentAcknowledge(op, seq: seq, role: role, owner: owner, connection: connection)
      if !more { return }
    }
  }
}
