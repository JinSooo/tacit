import Foundation

// The desktop and Android use the same guards and examples (ask-answers.json).
// A local record is one transcript line, not everything said in a conversation.
extension IntelligenceAskContract {
  private func replacing(_ name: String, in text: String, with value: String = "") -> String {
    text.replacingOccurrences(of: pattern(name), with: value, options: [.regularExpression, .caseInsensitive])
  }

  private func preliminary(_ text: String) -> Bool {
    has("proposal", text) && !has("decision", text)
  }

  private func states(_ quote: String, claim: String) -> Bool {
    let source = replacing("trailing", in: quote), claim = replacing("trailing", in: claim)
    guard !claim.isEmpty, source.hasSuffix(claim) else { return false }
    let lead = String(source.dropLast(claim.count))
    return lead.isEmpty || has("intro", lead) && !has("negative", lead) && !has("proposal", lead)
  }

  func separated(_ word: String, in text: String) -> Bool {
    guard has("pair", word), !has("protectedCompound", word), !has("generic", word),
          let first = word.first, let second = word.last, let start = text.firstIndex(of: first) else { return false }
    return text[text.index(after: start)...].prefix(9).contains(second)
  }

  // A shared heading alone cannot tie two statements to the same decision.
  private func sameMatter(_ old: String, _ other: String, terms: [String], wording: String) -> Bool {
    let prefix = old.range(of: pattern("heading"), options: .regularExpression).map { String(old[$0]) } ?? ""
    let topic = String(prefix.dropLast())
    if terms.contains(topic), !other.contains(topic) { return false }
    let sameHeading = !prefix.isEmpty && other.hasPrefix(prefix)
    let a = sameHeading ? String(old.dropFirst(prefix.count)) : old
    let b = sameHeading ? String(other.dropFirst(prefix.count)) : other
    return terms.contains { term in
      guard a.contains(term) else { return false }
      if sameHeading && separated(term, in: wording) && separated(term, in: b) { return true }
      guard wording.contains(term), b.contains(term) else { return false }
      if sameHeading || !old.hasPrefix(term) || !other.hasPrefix(term) { return true }
      let next = String(a.dropFirst(term.count).prefix(2))
      if next.intelligenceTrimmed.count == 2 && b.dropFirst(term.count).hasPrefix(next) { return true }
      return [a, b].contains { value in
        let tail = String(value.dropFirst(term.count)).intelligenceTrimmed
        if tail.range(of: pattern("decision"), options: [.regularExpression, .caseInsensitive, .anchored]) != nil { return true }
        guard let hit = tail.range(of: pattern("change"), options: [.regularExpression, .caseInsensitive]) else { return false }
        return ["", "已", "已经"].contains(String(tail[..<hit.lowerBound]))
      }
    }
  }

  // Distinguish a copied instruction ("remove all ...") from a claim about how much was searched.
  private func copied(_ name: String, in text: String, quotes: [String]) -> Bool {
    let hits = text.intelligenceMatches("(?i)" + pattern(name))
    guard !hits.isEmpty else { return false }
    return hits.allSatisfy { hit in
      let word = String(text[hit]).lowercased()
      let before = String(text[..<hit.lowerBound].suffix(2)).lowercased() + word
      let after = word + String(text[hit.upperBound...].prefix(2)).lowercased()
      if name == "whole" { return quotes.contains { $0.contains(before) && $0.contains(after) } }
      return [before, after].contains { piece in
        piece.count > word.count && quotes.contains { $0.contains(piece) }
      }
    }
  }

  // Check the value against sources cited by this sentence, never the question or other hits.
  private func unsupportedValue(_ claim: String, quotes: [String], question: String) -> Bool {
    func places(_ text: String) -> [String] {
      text.intelligenceMatches(pattern("direction")).map { String(text[$0]) }
    }
    let directions = places(claim)
    if !directions.isEmpty {
      let cited = Set(quotes.flatMap(places))
      if cited.count != 1 || !cited.isSuperset(of: directions) { return true }
    }
    func parts(_ raw: String) -> [String] {
      let text = raw.precomposedStringWithCompatibilityMapping.lowercased()
        .replacingOccurrences(of: #"[「」『』“”"‘’']"#, with: "", options: .regularExpression)
      return replacing("valueClause", in: text, with: "\n")
        .split(separator: "\n").map { String($0).intelligenceTrimmed }.filter { !$0.isEmpty }
    }
    func words(_ text: String) -> String {
      text.replacingOccurrences(of: "([a-z]+)", with: " $1 ", options: .regularExpression)
        .replacingOccurrences(of: " +", with: " ", options: .regularExpression)
    }
    let clauses = parts(claim), sources = quotes.flatMap(parts).map(words)
    guard let regex = try? NSRegularExpression(pattern: pattern("valuePrefix"), options: .caseInsensitive) else { return true }
    return clauses.contains { part in
      var value = part, sameField: [String] = []
      if let prefix = regex.firstMatch(in: part, range: NSRange(part.startIndex..., in: part)),
         let span = Range(prefix.range, in: part), let field = Range(prefix.range(at: 1), in: part) {
        value = String(part[span.upperBound...])
        if value.hasSuffix("的") { value.removeLast() }
        guard has("shortValue", value) else { return false }
        if String(part[field]).intelligenceTrimmed.count >= 2 {
          let key = words(String(part[span]))
          sameField = sources.filter { $0.contains(key) }
        }
      } else if clauses.count != 1 || has("asksReason", question) || !has("bareValue", value) {
        return false
      }
      let key = words(value)
      return !(sameField.isEmpty ? sources : sameField).contains { source in
        if source.contains(key) { return true }
        guard has("topic", value), value.count >= 4 else { return false }
        return (2...(value.count - 2)).contains { offset in
          source.contains(String(value.prefix(offset))) && source.contains(String(value.dropFirst(offset)))
        }
      }
    }
  }

  func checked(_ raw: [[String: Any]], evidence: [IntelligenceEvidence], queries: [IntelligenceQuery], question: String,
               language: IntelligenceLanguage, partial: Bool, quoteOnlyThrough: Int = 0) -> IntelligenceAnswer {
    typealias Sentence = IntelligenceAnswer.Sentence
    let messages = (data["prompts"] as? [String: [String: Any]])?[language.rawValue]
    func message(_ key: String) -> String? { messages?[key] as? String }
    let request = replacing("calendar", in: question, with: " ").lowercased()
    let termGroups = queries.map { query in
      query.keywords.lowercased().split(separator: " ").map(String.init)
        .filter { $0.count > 1 && !has("generic", $0) && !has("change", $0) && !has("proposal", $0) }
    }
    let terms = termGroups.flatMap { $0 }
    let matches = try? NSRegularExpression(pattern: pattern("contentWord"))
    func words(in text: String) -> [String] {
      matches?.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap {
        Range($0.range(at: 1), in: text).map { String(text[$0]) }
      } ?? []
    }
    let questionTerms = words(in: request)
    let numbers = evidence.indices.map { $0 + 1 }
    func item(_ n: Int) -> IntelligenceEvidence { evidence[n - 1] }
    let content = evidence.map { replacing("speechMarker", in: $0.text).intelligenceTrimmed.lowercased() }
    func hasAmount(_ text: String) -> Bool {
      has("quantity", replacing("calendar", in: replacing("speechMarker", in: text), with: " "))
    }
    var lines = raw.prefix(maxSentences).compactMap { entry -> Sentence? in
      guard let rawText = entry["text"] as? String else { return nil }
      let text = rawText.split(whereSeparator: \.isWhitespace).joined(separator: " ")
      let cites = Array((entry["cites"] as? [Any] ?? []).compactMap(intelligenceNumber)
        .filter { numbers.contains($0) }.intelligenceUnique.prefix(maxCites))
      guard !cites.isEmpty, !text.isEmpty, text.unicodeScalars.count <= maxSentenceLength else { return nil }
      return Sentence(text: RecordRedaction.string(text).text, cites: cites)
    }
    // An explicit abstention can show a relevant draft. Never repair invalid citations.
    if raw.isEmpty, evidence.count == 1, preliminary(item(1).text) {
      let draft = content[0]
      let prefix = draft.range(of: pattern("heading"), options: .regularExpression).map { String(draft[$0]) } ?? ""
      let body = terms.contains(String(prefix.dropLast())) ? String(draft.dropFirst(prefix.count)) : draft
      if terms.contains(where: { body.contains($0) && question.lowercased().contains($0) }) {
        lines.append(.init(text: item(1).text, cites: [1]))
      }
    }

    // A shared heading alone cannot support a specific answer. Keep possible paraphrases verbatim.
    let names = Set(queries.map { $0.keywords.lowercased() }.filter {
      has("namedTopic", $0) && terms.contains($0) && request.contains($0)
    })
    func namedHeading(_ text: String) -> String? {
      guard let prefix = text.range(of: pattern("heading"), options: .regularExpression) else { return nil }
      let name = String(text[prefix].dropLast()).intelligenceTrimmed
      return has("namedTopic", name) && !has("generic", name) ? name : nil
    }
    let requested = namedHeading(request) ?? (names.count == 1 ? names.first : nil)
    func headerOnly(_ n: Int, claim: String) -> Bool {
      let source = content[n - 1]
      guard let prefix = source.range(of: pattern("heading"), options: .regularExpression),
            let title = requested ?? namedHeading(source), terms.contains(title), request.contains(title),
            terms.contains(where: { !title.contains($0) && request.contains($0) }) else { return false }
      let body = source[prefix.upperBound...].replacingOccurrences(of: title, with: " ")
      if states(source, claim: claim) || states(body, claim: claim) { return false }
      if termGroups.contains(where: { group in
        let detail = group.filter { !title.contains($0) }
        return !detail.isEmpty && detail.allSatisfy { body.contains($0) }
      }) { return false }
      let seen = Set(words(in: body))
      let details = words(in: replacing("decision", in: claim, with: " "))
      return !(questionTerms + details).contains { word in
        (word.count >= 4 || word.first?.isASCII == false) && !title.contains(word)
          && !has("generic", word) && seen.contains(word)
      }
    }

    let onlyDrafts = lines.allSatisfy { $0.cites.allSatisfy { preliminary(item($0).text) } }
    var sentences: [Sentence] = [], quoted = Set<Int>()
    for line in lines where sentences.count < maxSentences {
      let cites = line.cites, refs = cites.map(item), quotes = cites.map { content[$0 - 1] }
      let claim = line.text.lowercased(), wording = question.lowercased() + " " + claim
      let uncertain = cites.filter { headerOnly($0, claim: claim) }
      func related(_ n: Int) -> Bool {
        quotes.contains { sameMatter($0, content[n - 1], terms: terms, wording: wording) }
      }
      let newer = numbers.filter { n in
        let next = item(n)
        return !cites.contains(n) && cites.contains { old in
          let previous = item(old)
          return (has("change", next.text) || preliminary(previous.text) && has("decision", next.text))
            && (next.original == previous.original || next.time > previous.time)
            && sameMatter(content[old - 1], content[n - 1], terms: terms, wording: wording)
        }
      }.max { item($0).time < item($1).time }
      func quote(_ n: Int) {
        guard sentences.count < maxSentences, quoted.insert(n).inserted else { return }
        let needsCaveat = onlyDrafts && quoted.count == 1 && (newer.map { preliminary(item($0).text) } ?? true)
        sentences.append(.init(text: item(n).text, cites: [n], verbatim: true,
                               qualification: uncertain.contains(n) ? message("relevance") :
                                 needsCaveat ? message("preliminary") : nil))
      }

      let first = refs[0], text = replacing("calendar", in: line.text, with: " ")
      let direct = refs.count == 1 && states(first.text, claim: line.text)
      let aggregate = has("count", request) || (!direct && has("count", text) && !copied("count", in: text, quotes: quotes))
      let total = aggregate || has("quantityQuestion", request) || (!direct && has("quantityQuestion", text))
      let clauses = replacing("clause", in: text, with: "\n").split(separator: "\n")
      let extremes = has("whole", request) || clauses.contains { clause in
        let part = String(clause).intelligenceTrimmed
        return has("whole", part) && (has("recordScope", part) || has("whole", replacing("all", in: part))
          || !copied("whole", in: part, quotes: quotes))
      }
      let singleDecision = evidence.count == 1 || (has("decision", first.text) && !preliminary(first.text)
        && numbers.allSatisfy { n in n == cites.first || preliminary(item(n).text) && item(n).time < first.time && related(n) })
      let amount = direct && ((!aggregate && singleDecision) || has("count", first.text)) && hasAmount(line.text)
      let warnCount = total && (partial || !amount) && (aggregate || newer == nil && !onlyDrafts)
      if warnCount || (partial && extremes) {
        let relevant = numbers.filter { n in
          let candidate = item(n)
          return refs.contains { $0.original.line == candidate.original.line || $0.text == candidate.text }
            || (related(n) && (!warnCount || aggregate || hasAmount(candidate.text)))
        }
        let roots = Set(evidence.map { $0.original.line }).count
        let warning = aggregate ? message("recordCount")?.replacingOccurrences(of: "{count}", with: String(roots))
          : partial ? message("incomplete") : nil
        let note = warning.flatMap { value in sentences.contains { $0.text == value } ? nil : value }
        let cap = min(maxCites, maxSentences - sentences.count - (note == nil ? 0 : 1))
        var shown = Set(quoted.map { item($0).text }), used = 0
        for n in relevant where used < cap && shown.insert(item(n).text).inserted {
          quote(n)
          used += 1
        }
        if let note {
          sentences.append(.init(text: note, cites: Array((cites + relevant).intelligenceUnique.prefix(maxCites))))
        }
        continue
      }

      func supported(_ term: String) -> Bool { claim.contains(term) && quotes.contains { $0.contains(term) } }
      let rewrittenOnly = !request.intelligenceTrimmed.isEmpty && terms.contains(where: supported) && !questionTerms.contains(where: supported)
      let details = Set(words(in: claim).filter { ($0.count >= 4 || $0.first?.isASCII == false) && !request.contains($0) })
      let unrelated = details.count >= 3 && quotes.contains { !$0.isEmpty } && !details.contains(where: supported)
      let shortTopic = has("topic", request) && claim.contains(request) && !quotes.contains { $0.contains(request) }
      let risky = shortTopic || rewrittenOnly || unrelated || has("sensitive", question) || ([claim] + quotes).contains {
        has("sensitive", $0) || has("negative", $0) || has("change", $0) || has("proposal", $0)
      } || (!direct && unsupportedValue(claim, quotes: quotes, question: request))
      if newer == nil && !onlyDrafts && uncertain.isEmpty && !cites.contains(where: { $0 <= quoteOnlyThrough }) && (direct || !risky) {
        sentences.append(line)
      } else {
        if let newer { quote(newer) }
        cites.forEach(quote)
      }
    }
    let cited = Set(sentences.flatMap(\.cites))
    return .init(sentences: sentences, evidence: Dictionary(uniqueKeysWithValues: cited.map { ($0, item($0)) }), queries: queries)
  }
}
