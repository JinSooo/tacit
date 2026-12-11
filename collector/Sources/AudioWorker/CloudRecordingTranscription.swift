import AudioAnalysis
import CollectorCore
import Foundation

final class CloudRecordingTranscription: Transcription {
  private let cloud: CloudTranscription
  private let local: ([Float]) throws -> Recognition
  private var failures: [CloudTranscriptionError: Int] = [:]

  init(cloud: CloudTranscription, local: @escaping ([Float]) throws -> Recognition) {
    self.cloud = cloud
    self.local = local
  }

  func transcribe(_ samples: [Float]) throws -> Recognition {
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
