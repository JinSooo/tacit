import Foundation

struct IntelligenceQuery: Codable, Hashable {
  let keywords: String
  let from: String?
  let to: String?
  let source: String?
  var label: String {
    [keywords, [from, to].compactMap { $0 }.intelligenceUnique.joined(separator: "–"),
     source == nil ? "" : words("手机录音", "Phone recording")].filter { !$0.isEmpty }.joined(separator: " · ")
  }
  var json: [String: Any] {
    ["keywords": keywords, "from": from as Any? ?? NSNull(), "to": to as Any? ?? NSNull(), "source": source as Any? ?? NSNull()]
  }
}

struct IntelligenceEvidence: Identifiable, Hashable {
  let original: IntelligenceOriginal
  let text: String
  let speaker: String
  let time: Date
  let clipped: Bool
  var id: IntelligenceOriginal { original }
}

struct IntelligenceAnswer {
  struct Sentence: Equatable {
    let text: String
    let cites: [Int]
    var verbatim = false
    var qualification: String? = nil
  }
  let sentences: [Sentence]
  let evidence: [Int: IntelligenceEvidence]
  let queries: [IntelligenceQuery]

  var originals: [IntelligenceOriginal] { evidence.values.map(\.original) }
  var historyText: String { sentences.map { ($0.qualification ?? "") + $0.text }.joined(separator: "\n") }
}

struct IntelligenceAskTurn {
  let question: String
  let answer: IntelligenceAnswer
}

struct IntelligenceAskContract {
  let data: [String: Any]
  let rules: [String: Any]
  let plan: [String: Any]
  let answer: [String: Any]
  static let shared: Self? = {
    guard let bytes = IntelligenceTemplates.load("IntelligenceAskContract"),
          let values = try? IntelligenceTemplates.object(bytes),
          let rules = values["rules"] as? [String: Any],
          let plan = values["planSchema"] as? [String: Any],
          let answer = values["answerSchema"] as? [String: Any] else { return nil }
    return Self(data: values, rules: rules, plan: plan, answer: answer)
  }()

  private var planFields: [String: Any] { plan["properties"] as? [String: Any] ?? [:] }
  private var sentenceSchema: [String: Any] { (answer["properties"] as? [String: [String: Any]])?["sentences"] ?? [:] }
  private var sentenceFields: [String: [String: Any]] { (sentenceSchema["items"] as? [String: Any])?["properties"] as? [String: [String: Any]] ?? [:] }
  var maxQueries: Int { (planFields["queries"] as? [String: Any])?["maxItems"] as? Int ?? 4 }
  var maxSentences: Int { sentenceSchema["maxItems"] as? Int ?? 8 }
  var maxCites: Int { sentenceFields["cites"]?["maxItems"] as? Int ?? 3 }
  var maxSentenceLength: Int { sentenceFields["text"]?["maxLength"] as? Int ?? 500 }
  var maxKeywordLength: Int {
    let fields = (data["querySchema"] as? [String: Any])?["properties"] as? [String: [String: Any]]
    return fields?["keywords"]?["maxLength"] as? Int ?? 120
  }
  var maxQuestion: Int { rules["maxQuestion"] as? Int ?? 1000 }
  var maxHistory: Int { rules["maxHistory"] as? Int ?? 3 }
  var maxAnswer: Int { rules["maxAnswer"] as? Int ?? 4000 }
  var perQuery: Int { rules["perQuery"] as? Int ?? 6 }
  var maxEvidence: Int { rules["maxEvidence"] as? Int ?? 24 }
  var quoteLimit: Int { rules["quoteChars"] as? Int ?? 280 }

  func pattern(_ name: String) -> String {
    (rules["guards"] as? [String: String])?[name] ?? "(?!)"
  }

  func has(_ name: String, _ text: String) -> Bool {
    text.range(of: pattern(name), options: [.regularExpression, .caseInsensitive]) != nil
  }

  func normalize(_ raw: [String: Any], zone: TimeZone) -> IntelligenceQuery? {
    guard let text = raw["keywords"] as? String else { return nil }
    let words = clipped(text.split(whereSeparator: \.isWhitespace).joined(separator: " "), maxKeywordLength)
    let source = (raw["source"] as? String)?.intelligenceTrimmed
    guard source == nil || source == "android.audio" || source == "ios.audio" else { return nil }
    let formatter = intelligenceFormatter("yyyy-MM-dd", zone: zone)
    func date(_ key: String) -> String? {
      guard let value = raw[key] as? String, value.count == 10, let date = formatter.date(from: value),
            formatter.string(from: date) == value else { return nil }
      return value
    }
    let from = date("from"), to = date("to")
    if (raw["from"] is String && from == nil) || (raw["to"] is String && to == nil) { return nil }
    guard !words.isEmpty || (from != nil && to != nil) else { return nil }
    if let from, let to, from > to { return IntelligenceQuery(keywords: words, from: to, to: from, source: source) }
    return IntelligenceQuery(keywords: words, from: from, to: to, source: source)
  }

  func searches(_ raw: Any?, zone: TimeZone) -> [IntelligenceQuery] {
    Array((raw as? [[String: Any]] ?? []).prefix(maxQueries)).compactMap { normalize($0, zone: zone) }.intelligenceUnique
  }

  func clipped(_ text: String, _ max: Int) -> String { String(text.unicodeScalars.prefix(max)) }

  func search(_ talks: [Conversation], for query: IntelligenceQuery, language: IntelligenceLanguage, zone: TimeZone,
              literal: Bool = false) -> [IntelligenceEvidence] {
    let date = intelligenceFormatter("yyyy-MM-dd", zone: zone)
    let keywords = literal ? [query.keywords] : query.keywords.split(separator: " ").map(String.init)
    var result: [IntelligenceEvidence] = []
    for talk in talks where talk.intelligencePublic {
      for line in talk.transcript.reversed() {
        if query.from != nil || query.to != nil {
          let day = date.string(from: line.start)
          if day < (query.from ?? day) || day > (query.to ?? day) { continue }
        }
        let original = RecordRedaction.string(line.text ?? "").text.intelligenceTrimmed
        guard !original.isEmpty, keywords.allSatisfy({
          original.range(of: $0, options: [.caseInsensitive, .literal]) != nil
        }) else { continue }
        let (quote, limited) = excerpt(original, matching: keywords.first)
        result.append(IntelligenceEvidence(original: IntelligenceOriginal(talk: talk.id, line: line.id, version: talk.intelligenceVersion),
          text: quote, speaker: talk.intelligenceSpeaker(line, language), time: line.start, clipped: limited))
        if result.count > perQuery { return result }
      }
    }
    return result
  }

  private func excerpt(_ text: String, matching needle: String?) -> (String, Bool) {
    guard text.unicodeScalars.count > quoteLimit else { return (text, false) }
    let hit = needle.flatMap { text.range(of: $0, options: [.caseInsensitive, .literal])?.lowerBound } ?? text.startIndex
    let scalars = text.unicodeScalars
    let start = scalars.index(hit, offsetBy: -quoteLimit / 4, limitedBy: scalars.startIndex) ?? scalars.startIndex
    let left = start != scalars.startIndex
    let end = scalars.index(start, offsetBy: quoteLimit - (left ? 2 : 1), limitedBy: scalars.endIndex) ?? scalars.endIndex
    return ((left ? "…" : "") + String(scalars[start..<end]) + (end == scalars.endIndex ? "" : "…"), true)
  }

  func local(_ question: String, talks: [Conversation], language: IntelligenceLanguage, zone: TimeZone) -> IntelligenceAnswer {
    let query = IntelligenceQuery(keywords: question, from: nil, to: nil, source: nil)
    let matches = search(talks, for: query, language: language, zone: zone, literal: true)
    let items = Dictionary(uniqueKeysWithValues: matches.prefix(perQuery).enumerated().map { ($0.offset + 1, $0.element) })
    return IntelligenceAnswer(sentences: items.keys.sorted().map {
      .init(text: items[$0]!.text, cites: [$0], verbatim: true)
    }, evidence: items, queries: [query])
  }

  func ask(_ question: String, history: [IntelligenceAskTurn], language: IntelligenceLanguage, now: Date,
           zone: TimeZone, client: IntelligenceClient, search: (IntelligenceQuery) async throws -> [IntelligenceEvidence],
           readable: ([IntelligenceOriginal]) async throws -> Void) async throws -> IntelligenceAnswer {
    let prompts = (data["prompts"] as? [String: [String: Any]])?[language.rawValue] ?? [:]
    func wording(_ key: String) -> String { prompts[key] as? String ?? "" }
    let prior = history.suffix(maxHistory)
    let priorSources = prior.flatMap { $0.answer.originals }
    let dates = intelligenceFormatter("yyyy-MM-dd", zone: zone)
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let day = calendar.component(.weekday, from: now) - 1
    let weekday = (prompts["weekdays"] as? [String])?[day] ?? ""
    let offset = intelligenceFormatter("xxx", zone: zone).string(from: now)
    let today = wording("today").replacingOccurrences(of: "${date}", with: dates.string(from: now))
      .replacingOccurrences(of: "${weekday}", with: weekday).replacingOccurrences(of: "${offset}", with: offset)
    let old = prior.map { "Q: " + $0.question + "\nA: " + clipped($0.answer.historyText, maxAnswer) }.joined(separator: "\n")
    let opening = [today, old.isEmpty ? "" : wording("history") + "\n" + old, wording("question") + " " + question]
      .filter { !$0.isEmpty }.joined(separator: "\n\n")

    func complete(_ key: String, prompt: String, schema: [String: Any], timeout: Int,
                  evidence: [IntelligenceEvidence]) async throws -> [String: Any] {
      try Task.checkCancellation()
      let versions = priorSources + evidence.map(\.original)
      try await readable(versions)
      let instructions = (prompts[key] as? [String] ?? []).joined(separator: "\n")
      guard !instructions.isEmpty else { throw IntelligenceIssue(.config) }
      let system = instructions + "\n" + (try IntelligenceTemplates.json(schema))
      let result = try await client.chat(system: system, prompt: prompt, timeout: TimeInterval(timeout) / 1000)
      try await readable(versions)
      return try IntelligenceClient.object(result)
    }

    let planned = try await complete("planSystem", prompt: opening, schema: plan,
      timeout: rules["planTimeoutMs"] as? Int ?? 45_000, evidence: [])
    guard planned["queries"] is [[String: Any]] else { throw IntelligenceIssue(.format) }
    let initial = searches(planned["queries"], zone: zone)
    var queried = initial
    var evidence: [IntelligenceEvidence] = []
    var partial = false
    var quoteOnlyThrough = 0
    var recovered = false

    func lookup(_ queries: [IntelligenceQuery], extra: Bool = false) async throws {
      var groups: [[IntelligenceEvidence]] = []
      var seen = Set(evidence)
      for query in queries {
        try Task.checkCancellation()
        let hits = try await search(query)
        if hits.count > perQuery || hits.contains(where: \.clipped) { partial = true }
        groups.append(hits.prefix(perQuery).filter { seen.insert($0).inserted })
      }
      let combined = groups.reduce(0) { $0 + $1.count }
      if evidence.count + combined > maxEvidence {
        partial = true
        let reserve = extra ? min(perQuery, combined) : 0
        evidence = Array(evidence.prefix(maxEvidence - reserve))
      }
      for row in 0..<perQuery {
        for group in groups where row < group.count && evidence.count < maxEvidence { evidence.append(group[row]) }
      }
    }

    try await lookup(initial)
    var range: IntelligenceQuery?
    if var span = planned["date_range"] as? [String: Any],
       initial.contains(where: { $0.source == nil || $0.source == "android.audio" || $0.source == "ios.audio" }) {
      span["keywords"] = ""
      if let dates = normalize(span, zone: zone), let from = dates.from, let to = dates.to,
         let start = intelligenceFormatter("yyyy-MM-dd", zone: zone).date(from: from),
         let end = intelligenceFormatter("yyyy-MM-dd", zone: zone).date(from: to),
         (calendar.dateComponents([.day], from: start, to: end).day ?? 3) < 3 {
        let fits = initial.contains { ($0.from ?? from) <= from && ($0.to ?? to) >= to && ($0.from != nil || $0.to != nil) }
        if fits { range = dates; try await lookup([dates]); queried.append(dates) }
      }
    }
    if range == nil && evidence.isEmpty && queried.count < maxQueries,
       let shorter = shorterLookup(question, queries: queried) {
      try await lookup([shorter])
      queried.append(shorter)
      quoteOnlyThrough = evidence.count
      recovered = true
    }

    // Query the configured model only about this phone. Every subsequent lookup
    // inherits any common time range from the first plan.
    let clock = intelligenceFormatter("yyyy-MM-dd HH:mm", zone: zone)
    for round in 0...1 {
      if round == 1 && evidence.isEmpty { break }
      let passages = evidence.enumerated().map { index, item in
        "[\(index + 1)] " + clock.string(from: item.time) + " · " + language.text("手机录音", "Phone recording")
          + "\n" + item.speaker + "：" + item.text
      }.joined(separator: "\n\n")
      let checkedQueries = try IntelligenceTemplates.json(queried.map(\.json))
      let prompt = [opening, wording("queried"), checkedQueries, wording("verify"), partial ? wording("partial") : "",
        wording("evidence"), passages.isEmpty ? wording("noEvidence") : passages, wording(round == 0 ? "moreAllowed" : "finalRound")]
        .filter { !$0.isEmpty }.joined(separator: "\n")
      let output = try await complete("answerSystem", prompt: prompt, schema: answer,
        timeout: rules["answerTimeoutMs"] as? Int ?? 75_000, evidence: evidence)
      guard let status = output["status"] as? String, ["answer", "need_more"].contains(status),
            let sentences = output["sentences"] as? [[String: Any]] else { throw IntelligenceIssue(.format) }
      if round == 1 && status != "answer" { break }
      if round == 0, !initial.isEmpty {
        let rawMore = status == "need_more" ? searches(output["queries"], zone: zone) : []
        var more = rawMore.compactMap { restrict($0, to: initial) }.filter { !queried.contains($0) }.intelligenceUnique
        let requested = !more.isEmpty
        let cited = sentences.flatMap { ($0["cites"] as? [Any] ?? []).compactMap(intelligenceNumber) }
        if more.count < maxQueries, let next = decisionLookup(queried, evidence: evidence, question: question,
                                                             cited: cited, language: language), !more.contains(next) {
          more.append(next)
        } else if let progress = progressLookup(question, queries: queried, evidence: evidence, more: more) {
          more = progress
        }
        if !more.isEmpty {
          queried += more
          let previous = evidence
          try await lookup(more, extra: true)
          if !requested && evidence == previous {
            return checked(sentences, evidence: evidence, queries: queried, question: question,
                           language: language, partial: partial, quoteOnlyThrough: quoteOnlyThrough)
          }
          if !recovered && evidence.isEmpty && more.count < maxQueries && range == nil,
             let shorter = shorterLookup(question, queries: queried) {
            queried.append(shorter)
            try await lookup([shorter])
            quoteOnlyThrough = evidence.count
          }
          continue
        }
      }
      let checkedAnswer = checked(sentences, evidence: evidence, queries: queried, question: question,
        language: language, partial: partial, quoteOnlyThrough: quoteOnlyThrough)
      return checkedAnswer
    }
    return IntelligenceAnswer(sentences: [], evidence: [:], queries: queried)
  }

  private func restrict(_ proposed: IntelligenceQuery, to selected: [IntelligenceQuery]) -> IntelligenceQuery? {
    let spans = Set(selected.map { IntelligenceQuery(keywords: "", from: $0.from, to: $0.to, source: nil) })
    // Multiple disjoint input ranges cannot be broadened by a model follow-up.
    if spans.count > 1 {
      return selected.contains { $0.from == proposed.from && $0.to == proposed.to } ? proposed : nil
    }
    guard let limit = spans.first else { return nil }
    let from = max(limit.from ?? "", proposed.from ?? "")
    let to = min(limit.to ?? "9999-12-31", proposed.to ?? "9999-12-31")
    guard from <= to else { return nil }
    return IntelligenceQuery(keywords: proposed.keywords, from: from.isEmpty ? nil : from,
                             to: to == "9999-12-31" ? nil : to, source: proposed.source)
  }

  func shorterLookup(_ question: String, queries: [IntelligenceQuery]) -> IntelligenceQuery? {
    guard let first = queries.first,
          queries.allSatisfy({ $0.from == first.from && $0.to == first.to && $0.source == first.source }) else { return nil }
    for query in queries {
      let terms = query.keywords.split(separator: " ").map(String.init)
      guard (2...3).contains(terms.count), terms.contains(where: { has("topic", $0) && question.contains($0) }) else { continue }
      for (index, word) in terms.enumerated()
      where has("compound", word) && !question.contains(word) && !has("protectedCompound", word) {
        let head = String(word.prefix(2)), tail = String(word.suffix(2))
        let shortened = question.contains(tail) && !question.contains(head) ? tail : head
        guard !terms.enumerated().contains(where: { $0.offset != index && $0.element.contains(shortened) }) else { continue }
        var trimmed = terms
        trimmed[index] = shortened
        let result = IntelligenceQuery(keywords: trimmed.joined(separator: " "), from: query.from, to: query.to, source: query.source)
        if !queries.contains(result) { return result }
      }
    }
    return nil
  }

  // Keep the planner's exact source and dates. Discard draft-specific terms only
  // when the first answer actually relied on a proposal or a dated statement.
  func decisionLookup(_ queries: [IntelligenceQuery], evidence: [IntelligenceEvidence], question: String,
                      cited: [Int], language: IntelligenceLanguage) -> IntelligenceQuery? {
    let refs = evidence.enumerated().compactMap { index, item in cited.isEmpty || cited.contains(index + 1) ? item.text : nil }
    guard let first = refs.first else { return nil }
    let request = question.lowercased()
    func retry(_ keywords: String, from query: IntelligenceQuery) -> IntelligenceQuery {
      IntelligenceQuery(keywords: keywords, from: query.from, to: query.to, source: query.source)
    }
    for query in queries {
      let terms = query.keywords.split(separator: " ").map(String.init)
      let keep = terms.filter { $0 != "日期" && $0.lowercased() != "date" }
      guard keep.count < terms.count,
            keep.contains(where: {
              $0.count > 1 && !has("generic", $0) && !has("change", $0) && !has("proposal", $0)
                && request.contains($0.lowercased())
            }),
            refs.contains(where: { text in terms.allSatisfy { text.localizedCaseInsensitiveContains($0) } })
      else { continue }
      let more = retry(keep.joined(separator: " "), from: query)
      if !queries.contains(more) { return more }
    }
    guard refs.allSatisfy({ has("proposal", $0) && !has("decision", $0) }) else { return nil }
    let draft = first.intelligenceTrimmed.lowercased()
    let title = draft.range(of: pattern("heading"), options: .regularExpression).map { String(draft[$0].dropLast()) } ?? ""
    let project = has("proposal", title) ? "" : title
    let prompts = (data["prompts"] as? [String: [String: Any]])?[language.rawValue]
    func unused(_ keywords: String) -> Bool {
      keywords.count <= maxKeywordLength && !queries.contains { $0.keywords.lowercased() == keywords.lowercased() }
    }
    var fallback: IntelligenceQuery?
    for query in queries {
      let words = query.keywords.split(separator: " ").map(String.init).filter {
        draft.contains($0.lowercased()) && !has("proposal", $0)
      }
      guard !words.isEmpty else { continue }
      let shared = words.filter {
        (request.contains($0.lowercased()) || project.contains($0.lowercased())) && !has("generic", $0)
      }
      if let subject = shared.first(where: { $0.count >= 2 && title.contains($0.lowercased()) }),
         let pair = words.first(where: { !request.contains($0) && separated($0, in: request) && !title.contains($0) }) {
        let exact = ([subject] + pair.map(String.init)).joined(separator: " ")
        if unused(exact) { return retry(exact, from: query) }
      }
      var keywords = (shared.isEmpty ? words : shared).joined(separator: " ")
      let headingOnly = project.contains(keywords.lowercased())
      if headingOnly {
        for word in words where has("compound", word) && !request.contains(word) && !has("protectedCompound", word) {
          let prefix = String(word.prefix(2)), suffix = String(word.dropFirst(2))
          let half = request.contains(prefix) && !request.contains(suffix) ? suffix : prefix
          let more = keywords + " " + half
          if !has("generic", half), unused(more) { return retry(more, from: query) }
        }
      }
      if headingOnly || !unused(keywords) {
        guard let marker = prompts?["decisionKeyword"] as? String else { continue }
        keywords += " " + marker
      }
      if !unused(keywords) { continue }
      if !headingOnly { return retry(keywords, from: query) }
      if fallback == nil { fallback = retry(keywords, from: query) }
    }
    return fallback
  }

  private func progressLookup(_ question: String, queries: [IntelligenceQuery], evidence: [IntelligenceEvidence],
                              more: [IntelligenceQuery]) -> [IntelligenceQuery]? {
    guard has("all", question), has("whole", question), evidence.count == 1, let original = evidence.first?.text else { return nil }
    let terms = queries.flatMap { $0.keywords.split(separator: " ").map(String.init) }
      .filter { $0.count > 1 && !has("generic", $0) && question.localizedCaseInsensitiveContains($0) }
    for (index, query) in more.enumerated() {
      let words = query.keywords.split(separator: " ").map(String.init)
      guard words.count > 1, let name = words.first, has("topic", name), original.hasPrefix(name),
            terms.contains(where: { name.count >= $0.count + 2 && name.hasSuffix($0) }),
            !(queries + more).contains(where: { $0.keywords == name }) else { continue }
      let exact = IntelligenceQuery(keywords: name, from: query.from, to: query.to, source: query.source)
      if more.count < maxQueries { return more + [exact] }
      if words.dropFirst().allSatisfy({ has("change", $0) && original.contains($0) && !question.contains($0) }) {
        var revised = more
        revised[index] = exact
        return revised
      }
    }
    return nil
  }

}

extension Library {
  func intelligenceOriginalsValid(_ originals: [IntelligenceOriginal], scope: UUID?,
                                  configuration: IntelligenceConfiguration? = nil) -> Bool {
    if let configuration, (try? vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key)) != configuration { return false }
    guard let visible = try? unlockedTalks() else { return false }
    let grouped = Dictionary(grouping: originals, by: \.talk)
    for (id, references) in grouped {
      guard scope == nil || id == scope, let talk = visible.first(where: { $0.id == id }), talk.intelligencePublic else { return false }
      let version = talk.intelligenceVersion
      let lines = Set(talk.transcript.map(\.id))
      guard references.allSatisfy({ $0.version == version && lines.contains($0.line) }) else { return false }
    }
    return true
  }

  func intelligenceTalks(scope: UUID?) -> [Conversation] {
    ((try? unlockedTalks()) ?? []).filter { $0.intelligencePublic && (scope == nil || $0.id == scope) }.sorted { $0.start > $1.start }
  }
}
