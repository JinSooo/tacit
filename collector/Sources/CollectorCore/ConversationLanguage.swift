// Keep the Swift and Kotlin rules aligned with schema/fixtures/conversation-language.json.
package enum ConversationLanguage {
  package struct Segment: Decodable {
    package let id: String
    let language: String?
    let durationMs: Int64
    let speaker: String?
    package let startMs: Int64

    package init(id: String, language: String?, durationMs: Int64, speaker: String?, startMs: Int64) {
      self.id = id
      self.language = language
      self.durationMs = durationMs
      self.speaker = speaker
      self.startMs = startMs
    }
  }

  package struct Plan: Decodable, Equatable {
    package let mainLanguage: String?
    package let retrySegmentIds: [String]
    package let keepSegmentIds: [String]
  }

  enum Thresholds {
    static let minMainSpeechMs: Int64 = 5_000
    static let minMainSharePercent: Int64 = 75
    static let maxUnknownSharePercent: Int64 = 20
    static let maxMinoritySharePercent: Int64 = 10
    static let maxShortSegmentMs: Int64 = 2_000
    static let maxConnectedGapMs: Int64 = 2_000
  }

  private static let recognized: Set<String> = ["zh", "yue", "en", "ja", "ko"]

  /// Pass first-pass speech in chronological order, with unique IDs and start times on the same timeline.
  /// Language is a canonical SenseVoice code, and speaker is a confirmed conversation-wide key if available.
  package static func plan(_ segments: [Segment]) -> Plan {
    let speech = segments.filter { $0.durationMs > 0 }
    var times: [String: Int64] = [:]
    var unknownMs: Int64 = 0
    for segment in speech {
      if let language = segment.language, recognized.contains(language) {
        times[language, default: 0] += segment.durationMs
      } else {
        unknownMs += segment.durationMs
      }
    }

    let knownMs = times.values.reduce(0, +)
    // A language with at least 75% of known speech cannot tie for first place.
    guard let main = times.first(where: {
      $0.value >= Thresholds.minMainSpeechMs && $0.value * 100 >= knownMs * Thresholds.minMainSharePercent
    }), unknownMs * 100 <= (knownMs + unknownMs) * Thresholds.maxUnknownSharePercent else {
      return Plan(mainLanguage: nil, retrySegmentIds: [], keepSegmentIds: segments.map(\.id))
    }

    // Neighboring spans in the same language count as sustained speech, including a
    // speaker's next span after a brief interjection from someone else.
    func connected(_ previous: Int, _ current: Int) -> Bool {
      speech[current].startMs - (speech[previous].startMs + speech[previous].durationMs)
        <= Thresholds.maxConnectedGapMs
    }

    var previousBySpeaker: [String: Int] = [:]
    var sustained = Set<Int>()
    for index in speech.indices {
      let segment = speech[index]
      if index > 0, speech[index - 1].language == segment.language, connected(index - 1, index) {
        sustained.formUnion([index - 1, index])
      }
      if let speaker = segment.speaker,
         let previous = previousBySpeaker.updateValue(index, forKey: speaker),
         speech[previous].language == segment.language, connected(previous, index) {
        sustained.formUnion([previous, index])
      }
    }

    let retry = speech.indices.compactMap { index -> String? in
      let segment = speech[index]
      guard let language = segment.language, language != main.key, let languageMs = times[language],
            segment.durationMs <= Thresholds.maxShortSegmentMs,
            languageMs * 100 <= knownMs * Thresholds.maxMinoritySharePercent,
            !sustained.contains(index) else { return nil }
      if language == "yue" {
        guard main.key == "zh", index > 0, index + 1 < speech.count,
              speech[index - 1].language == "zh", speech[index + 1].language == "zh",
              connected(index - 1, index), connected(index, index + 1) else { return nil }
      }
      return segment.id
    }
    let retryIds = Set(retry)
    return Plan(mainLanguage: main.key, retrySegmentIds: retry,
                keepSegmentIds: segments.map(\.id).filter { !retryIds.contains($0) })
  }
}
