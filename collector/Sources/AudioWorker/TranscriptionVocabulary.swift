import CollectorCore
import Foundation

/// Only a short list of names supported by this utterance may reach local ASR.
/// A literal match wins. For Mandarin require all but one character verbatim.
struct TranscriptionVocabulary {
  private struct Entry {
    let word: String
    let literal: NSRegularExpression
    let han: [UnicodeScalar]
  }
  private let entries: [Entry]
  var isEmpty: Bool { entries.isEmpty }

  init(_ terms: [String]) {
    entries = TranscriptionQuality.names(terms).compactMap { word in
      let spelling = word.range(of: #"\A[A-Za-z0-9]{2,12}\z"#, options: .regularExpression) == nil
        ? NSRegularExpression.escapedPattern(for: word) : word.map(String.init).joined(separator: #"[ \t]*"#)
      let pattern = #"(?<![A-Za-z0-9])"# + spelling + #"(?![A-Za-z0-9])"#
      guard let literal = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return nil }
      let han = word.unicodeScalars.allSatisfy(Self.isHan) ? Array(word.unicodeScalars) : []
      return Entry(word: word, literal: literal, han: han)
    }
  }

  func supported(in source: String) -> [String] {
    guard !isEmpty, !source.isEmpty else { return [] }
    let range = NSRange(location: 0, length: source.utf16.count)
    let speech = Array(source.unicodeScalars)
    var readings: [UnicodeScalar: String] = [:]
    func soundsLike(_ left: UnicodeScalar, _ right: UnicodeScalar) -> Bool {
      if left == right { return true }
      for value in [left, right] where readings[value] == nil { readings[value] = Self.reading(value) }
      return readings[left] != "" && readings[left] == readings[right]
    }
    return entries.compactMap { entry -> String? in
      if entry.literal.firstMatch(in: source, range: range) != nil { return entry.word }
      let term = entry.han
      guard term.count >= 3, speech.count >= term.count else { return nil }
      for start in 0...(speech.count - term.count) {
        var mismatch: Int?
        for i in term.indices where term[i] != speech[start + i] {
          if mismatch != nil { mismatch = nil; break }
          mismatch = i
        }
        guard let i = mismatch else { continue }
        let old = speech[start + i]
        guard Self.isHan(old), !Self.protected.contains(old), !Self.protected.contains(term[i]),
              soundsLike(old, term[i]) else { continue }
        let ambiguous = entries.contains { other in
          other.word != entry.word && other.han.count == term.count &&
            term.indices.allSatisfy { soundsLike(term[$0], other.han[$0]) }
        }
        return ambiguous ? nil : entry.word
      }
      return nil
    }
  }

  private static let protected = Set("不没未无别否非勿莫零〇一二三四五六七八九十百千万亿两".unicodeScalars)
  private static func isHan(_ value: UnicodeScalar) -> Bool { (0x4E00...0x9FFF).contains(value.value) }

  // Same per-scalar reading as scripts/generate-mandarin-readings.swift.
  private static func reading(_ value: UnicodeScalar) -> String {
    guard let pinyin = String(value).applyingTransform(.mandarinToLatin, reverse: false) else { return "" }
    let marks: Set<UnicodeScalar> = ["\u{0304}", "\u{0301}", "\u{030C}", "\u{0300}"]
    let untoned = pinyin.decomposedStringWithCanonicalMapping.unicodeScalars.filter { !marks.contains($0) }
    return String(String.UnicodeScalarView(untoned)).precomposedStringWithCanonicalMapping
  }
}
