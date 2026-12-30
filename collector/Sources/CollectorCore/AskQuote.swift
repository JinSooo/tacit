import Foundation

/// An answer quotes a stored passage as one line, speaker marks and clock times included. This splits it back into who
/// said what. Both apps follow schema/fixtures/ask-quote-lines.json.
public enum AskQuote {
  public struct Turn: Equatable, Sendable {
    /// The words before the first mark have no speaker.
    public let speaker: String?
    public let text: String
  }

  private static let session = try! NSRegularExpression(pattern: #"(?:^|\s)\[(我|AI)\] "#)
  private static let recording = try! NSRegularExpression(
    pattern: #"(?:^|\s)(?:\[\d\d:\d\d(?::\d\d)?\] *)?(对方(?: *\d+)?|其他人|说话人未确认|我|Speaker(?: *\d+)?|Me) *[：:] *"#)

  /// Empty when this source keeps no speakers, or the passage names none.
  public static func turns(_ quote: String, source: String) -> [Turn] {
    let marker: NSRegularExpression
    if AgentTools.session(source: source) != nil { marker = session }
    else if AudioSource.isAudio(source) { marker = recording }
    else { return [] }
    // A passage cut out of a long record can begin or end inside a mark.
    let quote = quote.replacingOccurrences(of: #"^…[^\[\]\s]{0,8}\](?=\s)"#, with: "…", options: .regularExpression)
      .replacingOccurrences(of: #"\[[^\[\]\s]{0,8}…$"#, with: "…", options: .regularExpression)
    let text = quote as NSString
    let marks = marker.matches(in: quote, range: NSRange(location: 0, length: text.length))
    guard let first = marks.first?.range.location else { return [] }
    var turns: [Turn] = []
    func add(_ speaker: String?, _ range: NSRange) {
      let words = text.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
      if words.isEmpty || words == "…" { return }
      if let last = turns.last, last.speaker == speaker {
        turns[turns.count - 1] = Turn(speaker: speaker, text: last.text + " " + words)
      } else { turns.append(Turn(speaker: speaker, text: words)) }
    }
    add(nil, NSRange(location: 0, length: first))
    for (index, mark) in marks.enumerated() {
      let start = NSMaxRange(mark.range), end = index + 1 < marks.count ? marks[index + 1].range.location : text.length
      add(text.substring(with: mark.range(at: 1)), NSRange(location: start, length: end - start))
    }
    return turns
  }

  /// What the sentence says before it quotes the passage, or nil when it is not such a quotation.
  public static func lead(_ sentence: String, quote: String) -> String? {
    guard !quote.isEmpty, let range = sentence.range(of: quote),
          sentence[range.upperBound...].allSatisfy({ "”\"」。. ".contains($0) }) else { return nil }
    return String(sentence[..<range.lowerBound]).replacingOccurrences(of: #"[“"「\s]+$"#, with: "", options: .regularExpression)
  }
}
