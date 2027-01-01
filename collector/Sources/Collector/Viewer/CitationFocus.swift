import Foundation
import CollectorCore

extension AskEvidence {
  func focus(in detail: RecordDetail) -> RecordSearchFocus? {
    guard detail.record.id == recordId, detail.record.sensitivity != "private",
          detail.current.sensitivity != "private",
          let version = ([detail.record] + detail.corrections).first(where: { $0.id == versionId }),
          version.sensitivity != "private" else { return nil }
    let citation = CitationFocus(quote: quote ?? "", body: version.body ?? "")
    return RecordSearchFocus(version: version.id, query: "", citation: citation)
  }
}

extension RecordSearchFocus {
  func matchRange(in body: String) -> NSRange? {
    // An imported clip uses its own timestamp. Its first text match may be another utterance.
    if mediaAtMs != nil { return nil }
    if let citation {
      guard let range = citation.range, Range(range, in: body) != nil else { return nil }
      return range
    }
    return SearchSnippet.hitRange(in: body, query: query).map { NSRange($0, in: body) }
  }
}

/// Retain only the location, never the quote, when leaving the search page.
struct CitationFocus: Hashable {
  let range: NSRange?
  init(quote: String, body: String) { range = Self.match(quote, in: body) }

  /// The hub collapses runs of whitespace and can clip either end of a quote.
  /// Never fall back to just the first word when a citation no longer matches.
  static func match(_ citation: String, in body: String) -> NSRange? {
    var excerpt = citation[...]
    if excerpt.first == "…" { excerpt.removeFirst() }
    if excerpt.last == "…" { excerpt.removeLast() }
    let pieces = excerpt.split(separator: " ").map { NSRegularExpression.escapedPattern(for: String($0)) }
    guard !pieces.isEmpty else { return nil }
    let pattern = pieces.joined(separator: #"[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+"#)
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
    let source = body as NSString
    guard let match = regex.firstMatch(in: body, range: NSRange(location: 0, length: source.length)) else { return nil }
    let after = NSMaxRange(source.rangeOfComposedCharacterSequence(at: match.range.location))
    guard regex.firstMatch(in: body, range: NSRange(location: after, length: source.length - after)) == nil else { return nil }
    return source.rangeOfComposedCharacterSequences(for: match.range)
  }
}
