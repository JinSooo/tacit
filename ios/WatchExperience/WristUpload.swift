import Foundation
#if os(iOS)
@testable import Tacit
#endif

/// Persists only in the sealed memo journal. Manual consent belongs to this
/// file and its pinned destination. It is never inferred from a retry.
struct WristUpload: Codable, Equatable, Sendable {
  enum State: String, Codable, Sendable {
    case waiting, processing, retry, stalled, ready, empty, expired, removed
    case consent = "needs_consent"
  }
  var state: State = .waiting
  var manual = false
  var due: Date?
  var failures = 0

  var scheduled: Bool { [.waiting, .processing, .retry].contains(state) }
  var canRequest: Bool { [.consent, .empty].contains(state) && !manual }
  var canRetry: Bool { [.retry, .stalled, .expired].contains(state) }

  private static let backoff: [TimeInterval] = [60, 5 * 60, 15 * 60, 3600, 6 * 3600]
  private var delay: TimeInterval? {
    switch state {
    case .waiting: 30
    case .processing: 6
    case .retry: Self.backoff[min(max(1, failures), Self.backoff.count) - 1]
    default: nil
    }
  }

  /// A persisted wall-clock deadline can move hours into the future after
  /// time correction. Never block newer files for longer than this poll's
  /// original delay. Only a verified connection can bypass normal backoff.
  func wakeup(after now: Date, reconnected: Bool) -> Date? {
    guard let due, let delay, due > now, due.timeIntervalSince(now) <= delay + 1,
          !(reconnected && state == .retry) else { return nil }
    return due
  }

  mutating func advance(_ result: State, at now: Date) {
    state = result
    switch result {
    case .waiting: break
    case .retry: failures = min(failures, Self.backoff.count - 1) + 1
    case .processing, .stalled, .empty, .ready, .consent, .expired, .removed: failures = 0
    }
    due = delay.map { now.addingTimeInterval($0) }
  }
}

extension WristComputer {
  struct Policy: Decodable, Sendable {
    let retention_days: Int
    let purge_before: String?
    let available: Bool
  }

  func check(using network: WristNetwork) async throws -> Policy {
    let policy: Policy = try await send("watch.policy", [:], using: network)
    guard (0...365).contains(policy.retention_days) else { throw Failure.invalid }
    return policy
  }

  /// Query before reading any audio. Short or unrecognized memos can need
  /// independent consent. A lost ACK or a suspended process never requires
  /// retrying a complete file that the computer has already processed.
  func transfer(_ entry: WristOutbox.Entry, from file: URL, using network: WristNetwork) async throws -> WristUpload.State {
    try await transfer(entry, from: file) { body in
      try await send("watch.sync", body, using: network)
    }
  }

  struct UploadReply: Decodable, Sendable { let state: String; let next: Int? }

  func transfer(_ entry: WristOutbox.Entry, from file: URL,
                exchange: ([String: DeviceJSON]) async throws -> UploadReply) async throws -> WristUpload.State {
    guard entry.finished, entry.recipient == recipient else { throw Failure.changed }
    let memo = entry.audio
    try memo.checkFile(file)
    guard memo.frames <= 30 * 60 * WristTransfer.rate,
          let ms = Int64(exactly: (memo.start.timeIntervalSince1970 * 1000).rounded()) else { throw Failure.invalid }
    let metadata: [String: DeviceJSON] = [
      "id": .string(memo.id.uuidString.lowercased()), "scene": .string((entry.scene ?? entry.id).uuidString.lowercased()),
      "start_ms": .int(ms),
      "frames": .int(Int64(memo.frames)), "manual": .bool(entry.upload?.manual == true)
    ]
    try Task.checkCancellation()
    var response = try await exchange(metadata)
    let limit = 16 * WristTransfer.rate
    if response.state == "send" {
      // Decrypt a bounded packet at a time. An interruption can leave a
      // partial packet at a transfer boundary, so offsets are sample counts,
      // not file positions or block numbers.
      let handle = try FileHandle(forReadingFrom: file)
      defer { try? handle.close() }
      var position = WristManifest.Cursor()
      var tail = Data()
      var expected: Int?
      var restarted = false
      while response.state == "send" {
        try Task.checkCancellation()
        // A computer restart can discard an in-memory upload between two
        // packets. Recheck permission before replaying any samples. A second
        // reset uses the queue's backoff instead of looping on the watch.
        if expected != nil, response.next == 0 {
          guard !restarted else { return .retry }
          restarted = true
          response = try await exchange(metadata)
          guard response.state == "send" else { break }
          try handle.seek(toOffset: 0)
          position = WristManifest.Cursor()
          tail.removeAll(keepingCapacity: true)
          expected = nil
          continue
        }
        guard let next = response.next, next >= 0, next < memo.frames, next.isMultiple(of: limit),
              expected == nil || next == expected else { throw Failure.invalid }
        let end = min(memo.frames, next + limit)
        var pcm = Data()
        pcm.reserveCapacity((end - next) * 2)
        pcm.append(tail)
        tail.removeAll(keepingCapacity: true)
        while position.frames < end {
          try Task.checkCancellation()
          let begin = position.frames
          guard let block = try memo.readBlock(handle, cursor: &position) else { throw WristTransfer.Failure.damaged }
          if position.frames <= next { continue }
          let first = max(0, next - begin) * 2, last = min(position.frames - begin, end - begin) * 2
          pcm.append(block[first..<last])
          if last < block.count { tail = Data(block.dropFirst(last)) }
        }
        guard pcm.count == (end - next) * 2 else { throw WristTransfer.Failure.damaged }
        if end == memo.frames, try memo.readBlock(handle, cursor: &position) != nil { throw WristTransfer.Failure.damaged }
        var body = metadata
        body["offset"] = .int(Int64(next))
        if let packed = PCMDelta.pack(pcm, maxBytes: limit * 2) {
          body["packed"] = .string(DeviceProtocol.base64URLEncode(packed))
        } else {
          body["pcm"] = .string(DeviceProtocol.base64URLEncode(pcm))
        }
        try Task.checkCancellation()
        response = try await exchange(body)
        expected = end
      }
    }
    switch response.state {
    case "busy": return .waiting
    case "retry": return .retry
    case "processing": return .processing
    case "needs_consent": return .consent
    case "ready": return .ready
    case "empty": return .empty
    case "expired": return .expired
    case "removed": return .removed
    default: throw Failure.invalid
    }
  }
}
