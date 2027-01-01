import Foundation

/// Only compare the current, readable text. Offsets in a different recording
/// have no common clock, so a link must be explicit to compare those sources.
struct MediaWords: Equatable, Sendable {
  struct Match: Sendable {
    let phrase: String
    let frame, speech: Int
    let frameAtMS: Int
  }

  let cues: [MediaCue]
  var linked: [String]? = nil

  private static let runs = try! NSRegularExpression(
    pattern: #"[\p{script=Han}]{4,}|[a-z][a-z0-9-]+(?:[ \t]+[a-z0-9-]+)*"#)

  private static func terms(_ value: String, visit: (String) -> Bool) {
    let text = value.precomposedStringWithCompatibilityMapping.lowercased()
    for run in runs.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
      guard let range = Range(run.range, in: text) else { continue }
      let part = text[range]
      if part.first?.isASCII == true {
        var last: Substring = ""
        for word in part.split(whereSeparator: { $0 == " " || $0 == "\t" }) {
          if word.count >= 5, word.contains(where: \.isNumber), visit(String(word)) { return }
          if !last.isEmpty, last.count + word.count >= 7, visit("\(last) \(word)") { return }
          last = word
        }
      } else {
        let scalars = Array(part.unicodeScalars)
        for start in 0..<(scalars.count - 3) {
          if visit(String(String.UnicodeScalarView(scalars[start..<(start + 4)]))) { return }
        }
      }
    }
  }

  // Consecutive equal frames share a caption. Only the run starting just
  // before the speech and the first sample of the next run can be closest.
  // Keep the word index per caption, not per sample of every word.
  private func closestFrame(_ hits: [Int], to at: Int) -> (index: Int, time: Int) {
    var low = 0, high = hits.count
    while low < high {
      let middle = (low + high) / 2
      if cues[hits[middle]].atMS < at { low = middle + 1 } else { high = middle }
    }
    let frame = hits[max(0, low - 1)]
    var time = cues[frame].atMS
    for sample in cues[frame].repeatedAtMS ?? [] {
      if abs(sample - at) < abs(time - at) { time = sample }
      if sample >= at { break }
    }
    if low < hits.count, cues[hits[low]].atMS - at < abs(time - at) {
      return (hits[low], cues[hits[low]].atMS)
    }
    return (frame, time)
  }

  func matches() -> [Match] {
    var frames: [String: [Int]] = [:]
    let indices = cues.indices.filter { cues[$0].kind == .ocr }.sorted { cues[$0].atMS < cues[$1].atMS }
    for index in indices {
      if Task.isCancelled { return [] }
      Self.terms(cues[index].text) { term in
        if frames[term]?.last != index, frames.count < 25_000 || frames[term] != nil {
          frames[term, default: []].append(index)
        }
        return false
      }
    }
    guard !frames.isEmpty else { return [] }
    var result: [Match] = []
    for index in linked?.indices ?? cues.indices {
      if Task.isCancelled { return [] }
      if linked == nil && cues[index].kind != .speech { continue }
      Self.terms(linked?[index] ?? cues[index].text) { term in
        guard let hits = frames[term], !result.contains(where: { $0.phrase == term }) else { return false }
        var frame = (index: hits[0], time: cues[hits[0]].atMS)
        if linked == nil {
          let at = cues[index].atMS
          frame = closestFrame(hits, to: at)
          if abs(at - frame.time) > 15_000 { return false }
        }
        result.append(Match(phrase: term, frame: frame.index, speech: index, frameAtMS: frame.time))
        return true
      }
      if result.count == 8 { break }
    }
    return result
  }
}
