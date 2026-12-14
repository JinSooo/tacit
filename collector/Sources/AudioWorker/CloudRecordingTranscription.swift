import AudioAnalysis
import CollectorCore
import Foundation

final class CloudRecordingTranscription: Transcription {
  private let cloud: CloudTranscription
  private let local: ([Float]) throws -> Recognition
  private let load: (TranscriptionQuality) throws -> any PreciseTranscription
  private var selected: TranscriptionQuality = .fast
  private let vocabulary: TranscriptionVocabulary
  private var precise: (any PreciseTranscription)?
  private var unavailable = false
  private var failures: [CloudTranscriptionError: Int] = [:]

  init(cloud: CloudTranscription, terms: [String] = [], local: @escaping ([Float]) throws -> Recognition,
       load: @escaping (TranscriptionQuality) throws -> any PreciseTranscription = { _ in throw WorkerError.models }) {
    vocabulary = TranscriptionVocabulary(terms)
    self.load = load
    self.cloud = cloud
    self.local = local
  }

  func transcribe(_ samples: [Float]) throws -> Recognition {
    let quality = cloud.localQuality
    if quality != selected {
      precise = nil
      unavailable = false
      selected = quality
    }
    if quality != .fast {
      // Never route a local request to the network, even on load or decode failure.
      if !unavailable {
        var draft: Recognition?
        do {
          if precise == nil { precise = try load(quality) }
          if let precise {
            // The draft stays in memory and doubles as the fallback if decoding fails.
            if !vocabulary.isEmpty { draft = try? local(samples) }
            return try precise.transcribe(samples, terms: vocabulary.supported(in: draft?.text ?? ""))
          }
        } catch {
          unavailable = precise == nil
          fputs("local_transcription_fallback\n", stderr)
          if let draft { return draft }
        }
      }
      return try local(samples)
    }
    do {
      if let text = try cloud.recognize(samples) { return Recognition(text: text, confidence: nil) }
    } catch {
      failures[error as? CloudTranscriptionError ?? .response, default: 0] += 1
    }
    return try local(samples)
  }

  func logFailures() {
    for (kind, count) in failures.sorted(by: { $0.key.rawValue < $1.key.rawValue }) {
      fputs("cloud_transcription_failure category=\(kind.rawValue) count=\(count)\n", stderr)
    }
  }
}
