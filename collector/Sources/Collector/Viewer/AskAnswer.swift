import SwiftUI
import CollectorCore

// 问问：在搜索页整句提问，回答的每句话后面挂着原话出处；找不到就说找不到（2026-12-10）。
// 回答只留在这次打开的搜索页里：离开搜索页、关窗就清空，不存历史。

struct AskQuery: Codable, Hashable, Sendable {
  let keywords: String
  let from: String?
  let to: String?
  let source: String?
}

struct AskEvidence: Decodable, Hashable, Sendable {
  let n: Int
  let recordId: String
  let versionId: String
  let markId: String?
  var quote: String? = nil
  let title: String
  let source: String
  let tStart: String
}

struct AskSentence: Decodable, Hashable, Sendable {
  let text: String
  let cites: [Int]
}

struct AskReply: Decodable, Sendable {
  let status: String
  let sentences: [AskSentence]?
  let evidence: [AskEvidence]?
  let queries: [AskQuery]
  let error: String?
  let until: String?
}

/// Freeze the same inclusive instants as record search. A different backend or a withdrawal also ends this conversation.
struct AskScope: Hashable, Sendable {
  // Local identity only. Follow-ups keep the original search field unchanged.
  let search: String
  let from: String?
  let to: String?
  let source: String?
  let project: String?
  let markedOnly: Bool
  let timeZone: String
  let revision: Int
  let binding: HubBinding.Route?

  @MainActor init(search: String, filter: TimelineSearchReading.Filter, markedOnly: Bool, revision: Int, binding: HubBinding.Route?) {
    self.search = search
    var query = HubAPI.RecordQuery()
    filter.apply(to: &query)
    from = query.from
    to = query.to
    source = query.source
    project = filter.project
    self.timeZone = TimeZone.current.identifier
    self.markedOnly = markedOnly
    self.revision = revision
    self.binding = binding
  }

  var allowsAsk: Bool { project == nil }

  func armsAsk(hasNoMatches: Bool) -> Bool {
    allowsAsk && !markedOnly && hasNoMatches
  }

  var parameters: [String: Any] {
    var result: [String: Any] = ["time_zone": timeZone]
    if let from, let to { result["from"] = from; result["to"] = to }
    if let source { result["source"] = source }
    if markedOnly { result["marked_only"] = true }
    return result
  }
}

extension HubAPI {
  /// 问问最多调用三次模型，比普通读取等得久。
  func ask(_ question: String, history: [(question: String, answer: String)], language: AppLanguage,
           scope: AskScope) async throws -> AskReply {
    guard let binding = scope.binding else { throw HubError.invalidBinding }
    var body: [String: Any] = [
      "question": question, "language": language.rawValue,
      "history": history.map { ["question": $0.question, "answer": $0.answer] },
    ]
    body["scope"] = scope.parameters
    return try await call(AskReply.self, "POST", "/v1/ask", body, timeout: 230,
                          device: binding.remote == nil ? nil : .init("ask"), expectedBinding: binding)
  }
}

enum AskText {
  static var ask: String { L10n.text(zh: "问", en: "Ask") }
  static var askPrefix: String { L10n.text(zh: "问一问：", en: "Ask: ") }
  static var followUp: String { L10n.text(zh: "接着问", en: "Ask a follow-up") }
  static var asking: String { L10n.text(zh: "正在查…", en: "Looking…") }
  static var notFound: String { L10n.text(zh: "没找到相关记录", en: "No related records found") }
  static var searched: String { L10n.text(zh: "查过：", en: "Searched:") }
  static var scopeProject: String { L10n.text(zh: "问一问暂不支持按项目限定范围。", en: "Ask can’t use the project filter.") }

  /// 冷却、用量上限按暂停到几点说；模型出错沿用整理错误的大白话。
  static func error(_ code: String, until: Date?) -> String {
    let category = code.split(separator: ":").first.map(String.init) ?? code
    switch category {
    case "budget":
      return L10n.text(zh: "今天的模型用量已到上限，明天可以再问。", en: "Today's model usage limit is reached. You can ask again tomorrow.")
    case "rate_limited", "quota", "network":
      if let until {
        let time = Fmt.dateTime(until)
        return L10n.text(zh: "模型服务暂时用不了，\(time) 之后可以再问。", en: "The model service is unavailable for now. You can ask again after \(time).")
      }
    case "content_refused":
      return L10n.text(zh: "模型服务的内容审核没让这次的问题通过。", en: "The model service's content review declined this question.")
    case "timeout", "server_error", "schema_mismatch", "invalid_json", "unknown":
      return L10n.text(zh: "这次没查完，可以再问一次。", en: "This lookup didn't finish. Try asking again.")
    default: break
    }
    return ModelErrorText.plain(code)
  }

  /// 一组查询写成一行：关键词，日期，来源。
  static func describe(_ query: AskQuery) -> String {
    var parts: [String] = []
    if !query.keywords.isEmpty { parts.append(query.keywords) }
    let days = [query.from, query.to].compactMap { $0.flatMap { TimelineDay.date($0) ?? ViewerTime.parse($0) } }
    if let first = days.first {
      let last = days.last ?? first
      parts.append(Calendar.current.isDate(first, inSameDayAs: last) ? Fmt.date(first) : "\(Fmt.date(first)) – \(Fmt.date(last))")
    }
    if let source = query.source { parts.append(SourceInfo.name(source)) }
    return parts.joined(separator: L10n.comma)
  }
}

/// 搜索结果上方的回答。一句一行，后面跟出处编号，点一下打开那条记录的那一版。
struct AskAnswerView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  let session: AskSession
  let scope: AskScope
  let open: (AskEvidence) -> Void
  @State private var followUp = ""
  @FocusState private var followUpFocused: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      ForEach(session.turns) { turn in
        VStack(alignment: .leading, spacing: 12) {
          Text(turn.heading(singleTurn: session.turns.count == 1, search: store.timelineSearch))
            .font(.system(size: TextSize.reading, weight: .semibold)).foregroundStyle(Palette.ink)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
          state(turn)
        }
        .transition(.opacity)
      }
      if session.turns.last?.state.allowsFollowUp == true { followUpField }
    }
    .padding(.horizontal, TimelineReadingLayout.edge)
  }

  @ViewBuilder private func state(_ turn: AskSession.Turn) -> some View {
    switch turn.state {
    case .asking:
      AskPending()
    case .answered(let sentences, let evidence):
      answer(sentences, evidence: evidence)
    case .notFound(let queries):
      VStack(alignment: .leading, spacing: 8) {
        Text(scope.parameters == nil ? AskText.notFound
             : L10n.text(zh: "所选范围内没找到相关记录", en: "No related records in this selection"))
          .readingText(Palette.muted)
        if !queries.isEmpty {
          VStack(alignment: .leading, spacing: 4) {
            Text(AskText.searched)
            ForEach(Array(queries.enumerated()), id: \.offset) { _, query in Text(AskText.describe(query)) }
          }
          .font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
          .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
      }
    case .failed(let message):
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        ReadingNote(text: message, tone: .problem, scale: .section)
        Button(L10n.Settings.retry) { session.retry(turn.id, api: store.api) }
          .buttonStyle(.quiet).fixedSize()
      }
      .padding(.bottom, 12)
    }
  }

  private func answer(_ sentences: [AskSentence], evidence: [AskEvidence]) -> some View {
    let byNumber = Dictionary(evidence.map { ($0.n, $0) }, uniquingKeysWith: { first, _ in first })
    let lines = sentences.map { AskLine($0, evidence: byNumber) }
    return VStack(alignment: .leading, spacing: 16) {
      VStack(alignment: .leading, spacing: 16) {
        ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
          // 接连几句都是原话时，“原话是”只写一次。
          Text(line.text(accent: accent, after: index > 0 ? lines[index - 1] : nil))
            .readingText(Palette.readingBody)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        }
      }
      .environment(\.openURL, OpenURLAction { url in
        guard url.scheme == "tacit-ask", let n = Int(url.lastPathComponent), let item = byNumber[n] else { return .discarded }
        open(item)
        return .handled
      })
      VStack(alignment: .leading, spacing: 4) {
        ForEach(evidence.sorted { $0.n < $1.n }, id: \.n) { item in
          AskSourceRow(item: item, quoted: lines.contains { $0.quoted == item.n }) { open(item) }
        }
      }
    }
  }

  private var followUpField: some View {
    HStack(spacing: 8) {
      TextField(AskText.followUp, text: $followUp)
        .textFieldStyle(.plain).font(.system(size: TextSize.reading)).focused($followUpFocused)
        .onSubmit(sendFollowUp)
      if !followUp.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        Button(AskText.ask, action: sendFollowUp)
          .buttonStyle(.accentLink).font(.system(size: TextSize.reading))
          .transition(.opacity)
      }
    }
    .animation(Motion.quick, value: followUp.isEmpty)
    .padding(.horizontal, 12).padding(.vertical, 8)
    .background(Palette.fill, in: RoundedRectangle(cornerRadius: Radius.group, style: .continuous))
  }

  private func sendFollowUp() {
    let text = followUp.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !session.busy else { return }
    followUp = ""
    session.ask(text, followUp: true, scope: scope, api: store.api)
  }
}

/// 答案里的一句。引用原话的那句按谁说的分行，出处编号跟在最后。
struct AskLine {
  let sentence: AskSentence
  /// 全文写进了这一句的那条出处。
  let quoted: Int?
  private let lead: String
  private let turns: [(speaker: String?, text: String)]

  init(_ sentence: AskSentence, evidence: [Int: AskEvidence]) {
    self.sentence = sentence
    let source = sentence.cites.lazy.compactMap { n -> (item: AskEvidence, lead: String)? in
      guard let item = evidence[n], let lead = AskQuote.lead(sentence.text, quote: item.quote ?? "") else { return nil }
      return (item, lead)
    }.first
    quoted = source?.item.n
    lead = source?.lead ?? ""
    turns = source.map { AskText.turns($0.item) } ?? []
  }

  func text(accent: Color, after previous: AskLine? = nil) -> AttributedString {
    guard !turns.isEmpty else { return cited(sentence.text, accent: accent) }
    let repeated = previous.map { !$0.turns.isEmpty && $0.lead == lead } ?? false
    var result = AttributedString(lead.isEmpty || repeated ? "" : lead + L10n.text(zh: "：", en: ":"))
    for (index, turn) in turns.enumerated() {
      if !result.characters.isEmpty { result.append(AttributedString("\n")) }
      if let speaker = turn.speaker {
        var name = AttributedString(speaker + "\u{2003}")
        name.foregroundColor = speaker == L10n.speaker("我") ? accent : Palette.muted
        result.append(name)
      }
      result.append(index + 1 < turns.count ? AttributedString(turn.text) : cited(turn.text, accent: accent))
    }
    return result
  }

  /// 编号是小一号的上标，可以点，挂在句末标点前面：“下个版本¹。”
  private func cited(_ text: String, accent: Color) -> AttributedString {
    let end = text.last.map { "。！？；.!?;".contains($0) } == true ? text.index(before: text.endIndex) : text.endIndex
    var result = AttributedString(String(text[..<end]))
    for n in sentence.cites {
      var mark = AttributedString("\u{2009}\(n)")
      mark.font = .system(size: TextSize.meta, weight: .semibold).monospacedDigit()
      mark.baselineOffset = 5
      mark.foregroundColor = accent
      mark.link = URL(string: "tacit-ask://cite/\(n)")
      result.append(mark)
    }
    result.append(AttributedString(String(text[end...])))
    return result
  }
}

extension AskText {
  static func turns(_ item: AskEvidence) -> [(speaker: String?, text: String)] {
    AskQuote.turns(item.quote ?? "", source: item.source).map { turn in
      (turn.speaker.map { $0 == "AI" ? AgentTools.session(source: item.source)?.label ?? $0 : L10n.speaker($0) }, turn.text)
    }
  }

  /// 出处的标题只写来源和原话都没说的部分：工具名、会话第一句话不再抄一遍。
  static func subject(_ item: AskEvidence) -> String? {
    if AudioSource.isAudio(item.source) { return nil }
    let known = [SourceInfo.name(item.source), AgentTools.session(source: item.source)?.label, "未知项目"].compactMap { $0 }
    var parts: [String] = []
    for part in item.title.components(separatedBy: " · ").map({ $0.trimmingCharacters(in: .whitespaces) })
    where !part.isEmpty && !known.contains(part) && !parts.contains(part) {
      let words = part.hasSuffix("…") ? String(part.dropLast()) : part
      if item.quote?.contains(words) != true { parts.append(part) }
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}

/// 出处一行：编号、来源、时间和标题，点一下和点编号一样。答案里没全文引用的，下面再写原话。
private struct AskSourceRow: View {
  @Environment(\.viewerAccent) private var accent
  let item: AskEvidence
  let quoted: Bool
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text("\(item.n)").monospacedDigit().foregroundStyle(accent)
        VStack(alignment: .leading, spacing: 2) {
          Text(line).foregroundStyle(hovering ? Palette.ink : Palette.muted).lineLimit(1).truncationMode(.tail)
          if let quote {
            Text(verbatim: quote).lineLimit(2).multilineTextAlignment(.leading).foregroundStyle(Palette.readingBody)
          }
        }
        Spacer(minLength: 0)
      }
      .font(.system(size: TextSize.meta))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .hoverState($hovering)
    .accessibilityHint(L10n.goToTimeline)
  }

  private var quote: String? {
    guard !quoted, let quote = item.quote, !quote.isEmpty else { return nil }
    let turns = AskText.turns(item)
    if turns.isEmpty { return quote }
    return turns.map { turn in turn.speaker.map { $0 + L10n.text(zh: "：", en: ": ") + turn.text } ?? turn.text }.joined(separator: "  ")
  }

  private var line: String {
    var parts = [SourceInfo.name(item.source)]
    if let date = ViewerTime.parse(item.tStart) { parts.append(Fmt.dateTime(date)) }
    if let subject = AskText.subject(item) { parts.append(subject) }
    return parts.joined(separator: L10n.comma)
  }
}

/// 正在查：先什么都不写，过一会儿还没好才淡出“正在查…”和转圈。
private struct AskPending: View {
  @State private var visible = false

  var body: some View {
    HStack(spacing: 8) {
      ProgressView().controlSize(.mini)
      Text(AskText.asking).font(.system(size: TextSize.meta)).foregroundStyle(Palette.muted)
    }
    .opacity(visible ? 1 : 0)
    .accessibilityElement(children: .combine)
    .task {
      try? await Task.sleep(for: Motion.loadingDelay)
      withAnimation(Motion.quick) { visible = true }
    }
  }
}
