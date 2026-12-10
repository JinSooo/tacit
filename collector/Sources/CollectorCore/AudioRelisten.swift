import Foundation

package enum RelistenOutcome: Codable, Equatable, Sendable {
  case keep, collapse, replace(String)

  package static func classify(text: String, language: String?, main: String) -> Self {
    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let words = text.split { !$0.isLetter && !$0.isNumber }.map(String.init)
    guard !words.isEmpty else { return .collapse }
    let filler = Set("嗯 啊 哦 噢 喔 呃 额 唉 哎 诶 欸 哈 呀 哼".map { $0 }.filter { !$0.isWhitespace })
    let onlyFiller = words.allSatisfy { word in
      word.allSatisfy { filler.contains($0) } ||
        word.range(of: "^(uh+|um+|hmm+|mm+|er+|ah+)$", options: [.regularExpression, .caseInsensitive]) != nil
    }
    guard !onlyFiller else { return .collapse }
    let chinese = main == "zh" || main == "yue"
    let matches = language == main || chinese && (language == "zh" || language == "yue" ||
      text.range(of: #"[\p{sc=Han}&&\p{L}]"#, options: .regularExpression) != nil)
    return matches ? .replace(text) : .collapse
  }
}

/// First-pass audio coordinates and work in progress. Stored only in the encrypted audio metadata.
package struct AudioRelistenIndex: Codable, Equatable, Sendable {
  package struct Line: Codable, Equatable, Sendable {
    package let index: Int
    package let file: String
    package let clock: String
    package let startMs: Int64
    package let firstFrame: Int
    package let endFrame: Int
    package let language: String?
    package let speaker: String?

    package init(index: Int, file: String, clock: String, startMs: Int64, firstFrame: Int, endFrame: Int, language: String?, speaker: String?) {
      self.index = index
      self.file = file
      self.clock = clock
      self.startMs = startMs
      self.firstFrame = firstFrame
      self.endFrame = endFrame
      self.language = language
      self.speaker = speaker
    }
    package var durationMs: Int64 { Int64((endFrame - firstFrame) / 16) }
  }

  package let rootID: String
  package let lines: [Line]
  package let initiallyCollapsed: [Int]
  package let initialBatchID: String
  package let finalBatchID: String
  package var initialSent = false
  package var settled = false
  package var finalLines: [Int: RelistenOutcome]?
  package var language: String?
  package var outcomes: [Int: RelistenOutcome] = [:]

  package init(rootID: String, lines: [Line], initiallyCollapsed: [Int]) {
    self.rootID = rootID
    self.lines = lines
    self.initiallyCollapsed = initiallyCollapsed
    initialBatchID = ULID.make()
    finalBatchID = ULID.make()
  }

  package static let quietSeconds: TimeInterval = 600
  package var lastSpeech: Date? {
    lines.map { $0.startMs + $0.durationMs }.max().map { Date(timeIntervalSince1970: Double($0) / 1000) }
  }

  package func originalTexts(in body: String) -> [String]? {
    let raw = body.components(separatedBy: "\n")
    guard raw.count == lines.count else { return nil }
    let prefix = #"^\[\d\d:\d\d:\d\d\][ \t\u3000]*[^：\r\n]+：[ \t\u3000]*"#
    let text = zip(raw, lines).compactMap { line, indexed -> String? in
      guard line.hasPrefix("[\(indexed.clock)]"), let found = line.range(of: prefix, options: .regularExpression) else { return nil }
      return String(line[found.upperBound...])
    }
    return text.count == lines.count ? text : nil
  }
}
