import Foundation
import Observation

/// There is one transfer lane per watch. Only a foreground, idle recorder
/// lends it time. Each phone recording remains under WatchConnectivity and
/// each computer recording stays pinned to its own recipient.
@MainActor @Observable
final class WristDesktopQueue {
  private(set) var computer: WristComputer?
  private(set) var pairingUnreadable = false
  var captureRecipient: Data? { pairingUnreadable ? WristComputer.watchOnly : computer?.recipient }
  private(set) var sending: UUID?
  @ObservationIgnored private var transfer: Task<Void, Never>?
  @ObservationIgnored private var maintenance: Task<Void, Never>?
  @ObservationIgnored private var nextCheck = Date.distantPast
  @ObservationIgnored private var nextWrite = Date.distantPast
  @ObservationIgnored private var reconnected = false
  @ObservationIgnored private var generation = UUID()
  @ObservationIgnored var network = WristNetwork()
  @ObservationIgnored var changed: () -> Void = {}

  func load(_ box: WristOutbox) throws {
    let saved: WristComputer?
    var damaged = false
    do { saved = try box.computer(previouslySelected: computer != nil || pairingUnreadable) }
    catch WristTransfer.Failure.damaged {
      saved = nil
      damaged = true
    }
    if saved != computer || damaged != pairingUnreadable {
      pause()
      computer = saved
      pairingUnreadable = damaged
      reconnected = false
      nextCheck = .distantPast
      nextWrite = .distantPast
    }
  }

  func select(_ value: WristComputer?, box: WristOutbox) throws {
    try box.select(value)
    try load(box)
    // Only enrollment or a successful check of the entered address calls
    // select with a verified peer. Simply reopening the app keeps backoff.
    reconnected = value != nil && value?.needsVerification != true
    if reconnected { nextWrite = .distantPast }
    changed()
  }

  private func requireCheck(_ original: WristComputer, box: WristOutbox) {
    var paused = original
    paused.needsVerification = true
    do {
      guard try box.computer() == original else { return }
      try select(paused, box: box)
    } catch {
      nextWrite = Date().addingTimeInterval(60)
    }
  }

  func pause() {
    generation = UUID()
    if maintenance != nil { nextCheck = .distantPast }
    transfer?.cancel()
    maintenance?.cancel()
    transfer = nil
    maintenance = nil
    sending = nil
  }

  func retry(_ id: UUID, consent: Bool, box: WristOutbox) throws {
    let entry = try box.load(id)
    var upload = entry.upload ?? WristUpload()
    guard let computer, computer.needsVerification != true,
          entry.recipient == computer.recipient, entry.finished, sending != id,
          consent ? upload.canRequest : upload.canRetry else { throw WristComputer.Failure.changed }
    if consent { upload.manual = true }
    upload.state = .waiting
    upload.due = nil
    upload.failures = 0
    try box.setUpload(upload, id: id, for: computer)
    nextWrite = .distantPast
    changed()
  }

  /// Return a wakeup only for future work. In-flight operations schedule
  /// the next pass from their completion, without a polling timer at idle.
  func run(_ entries: [WristOutbox.Entry], box: WristOutbox, at now: Date) -> Date? {
    guard let computer, computer.needsVerification != true, transfer == nil, maintenance == nil else { return nil }
    if nextWrite > now, nextWrite.timeIntervalSince(now) <= 61 { return nextWrite }
    nextWrite = .distantPast
    let binding = computer.recipient
    let mine = entries.filter { $0.recipient == binding && $0.finished }
    let current = generation
    // Refresh retention only on an authenticated connection to the original
    // computer. Unfinished and untranscribed originals are never aged out.
    if (nextCheck <= now || nextCheck.timeIntervalSince(now) > 15 * 60 + 1),
       mine.contains(where: { $0.upload?.state == .ready }) {
      nextCheck = now.addingTimeInterval(15 * 60)
      maintenance = Task { [weak self, network] in
        do {
          let policy = try await computer.check(using: network)
          guard let self, generation == current, !Task.isCancelled else { return }
          try box.cleanPublished(mine, computer: computer, policy: policy, now: now)
        } catch WristComputer.Failure.removed {
          guard let self, generation == current, !Task.isCancelled else { return }
          requireCheck(computer, box: box)
        } catch {
          guard let self, generation == current, !Task.isCancelled else { return }
          nextCheck = now.addingTimeInterval(60)
        }
        guard let self, generation == current, !Task.isCancelled else { return }
        maintenance = nil
        changed()
      }
      return nil
    }
    var due: Date?
    // Collect a pending result before starting the next file. In particular
    // do not evict a staged upload while the computer's model is busy.
    let outstanding = mine.first { $0.upload?.state == .processing }
    if reconnected && !mine.contains(where: { $0.upload?.state == .retry }) { reconnected = false }
    for entry in mine where outstanding == nil || entry.id == outstanding?.id {
      let upload = entry.upload ?? WristUpload()
      guard upload.scheduled else { continue }
      if let time = upload.wakeup(after: now, reconnected: reconnected) {
        due = min(due ?? time, time)
        continue
      }
      sending = entry.id
      transfer = Task { [weak self, network] in
        var progress = upload
        do {
          let result = try await computer.transfer(entry, from: box.file(entry.id), using: network)
          progress.advance(result, at: .now)
        } catch WristComputer.Failure.removed {
          guard let self, generation == current, !Task.isCancelled else { return }
          requireCheck(computer, box: box)
          if generation == current { transfer = nil; sending = nil; changed() }
          return
        } catch WristTransfer.Failure.damaged, WristComputer.Failure.invalid {
          progress.advance(.stalled, at: .now)
        } catch {
          progress.advance(.retry, at: .now)
        }
        guard let self, generation == current, !Task.isCancelled else { return }
        do { try box.setUpload(progress, id: entry.id, for: computer) }
        catch { nextWrite = Date().addingTimeInterval(60) }
        // A disconnected computer cannot receive the next hundred memos
        // either. Back off the lane, not just the first recording.
        if progress.state == .retry {
          reconnected = false
          nextWrite = Date().addingTimeInterval(60)
        }
        if progress.state == .waiting, let due = progress.due { nextWrite = due }
        transfer = nil
        sending = nil
        changed()
      }
      return nil
    }
    return due
  }
}
