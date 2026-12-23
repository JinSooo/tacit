import AudioStore
import CollectorCore
import CryptoKit
import Foundation

/// Only the fast local recognizer is independent of the account, vocabulary and speaker labels.
/// Recompute admission, echo removal, attribution and playback ranges at finalization.
package final class MeetingProgress {
  private struct Entry: Codable {
    let digest: Data
    let recognition: Recognition
  }
  private let store: AudioStore
  private let url: URL
  private var entries: [AudioSegment: Entry]
  private var dirty = 0

  package init(store: AudioStore, meta: AudioMetadata) throws {
    self.store = store
    url = try store.directory(for: meta).appendingPathComponent("meeting-progress.enc")
    entries = (try? JSONDecoder().decode([AudioSegment: Entry].self, from: store.readPrivateData(at: url, migrate: false))) ?? [:]
  }

  func contains(_ segment: AudioSegment) -> Bool { entries[segment] != nil }

  func recognize(_ segment: AudioSegment, samples: [Float], local: ([Float]) throws -> Recognition) throws -> Recognition {
    let digest = samples.withUnsafeBytes { Data(SHA256.hash(data: $0)) }
    if let saved = entries[segment], saved.digest == digest { return saved.recognition }
    let result = try local(samples)
    // A redacted result would change retry behaviour. Never cache the sensitive original either.
    if RecordRedaction.string(result.text).count == 0 {
      entries[segment] = Entry(digest: digest, recognition: result)
      dirty += 1
      if dirty >= 8 { flush() }
    }
    return result
  }

  package func flush() {
    guard dirty > 0 else { return }
    do {
      try store.writePrivateData(JSONEncoder().encode(entries), to: url)
      dirty = 0
    } catch { /* Optional acceleration. The encrypted source remains authoritative. */ }
  }
}
