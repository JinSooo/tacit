import SwiftUI
import CollectorCore

struct SearchProjectChip: View {
  let projects: [Project]
  @Binding var project: String?

  var body: some View {
    if !projects.isEmpty {
      let (recent, older) = Project.byRecency(projects, now: .now)
      Menu {
        Picker(L10n.project, selection: $project) {
          Text(L10n.text(zh: "全部项目", en: "All projects")).tag(String?.none)
          ForEach(recent + older) { Text($0.name).tag(String?.some($0.id)) }
        }
        .pickerStyle(.inline).labelsHidden()
      } label: {
        FilterChipLabel(title: projects.first { $0.id == project }?.name ?? L10n.project, active: project != nil)
      }
    }
  }
}

struct FilterChipLabel: View {
  @Environment(\.viewerAccent) private var accent
  let title: String
  let active: Bool
  var menu = true
  @State private var hovering = false

  var body: some View {
    HStack(spacing: 4) {
      Text(title).fixedSize(horizontal: false, vertical: true)
      if menu { PhIcon("caret-down", size: 12) }
    }
    .font(.system(size: TextSize.meta, weight: active ? .semibold : .medium))
    .foregroundStyle(active ? accent : Palette.muted)
    .padding(.horizontal, 12).padding(.vertical, 4).frame(minHeight: 24)
    .background { ReadingRowBackground(selected: active, hovering: hovering) }
    .contentShape(Rectangle())
    .hoverState($hovering)
  }
}

/// 搜索结果从上到下的每一行，画面和键盘用同一份。
enum SearchResultRow: Identifiable {
  case day(Date)
  /// 一段活动和它在哪天。
  case segment(DayDiary.Item, Date)
  /// 命中的原话收在它所属的那段下面，同一件事不列两遍。
  case excerpt(HistoryRecord, [SearchSnippet.Fragment], segment: String)
  case more(segment: String, matches: [SearchResultRow])
  case record(HistoryRecord)

  var id: String {
    switch self {
    case .day(let day): "day/" + TimelineDay.key(day)
    case .segment(let item, _): "segment/" + item.timelineRowKey
    case .excerpt(let record, _, let segment): "excerpt/\(segment)/\(record.id)"
    case .more(let segment, _): "more/" + segment
    case .record(let record): "record/" + record.id
    }
  }

  static func showingMatches(in rows: [SearchResultRow], expanded: Set<String>) -> [SearchResultRow] {
    guard !expanded.isEmpty else { return rows }
    return rows.flatMap { row -> [SearchResultRow] in
      if case .more(let key, let matches) = row, expanded.contains(key) { return matches + [row] }
      return [row]
    }
  }

  static func rows(segments: [HubAPI.TimelineResult.Day], records: [HistoryRecord], query: String) -> [SearchResultRow] {
    let segments = Dictionary(uniqueKeysWithValues: localTimelineGroups(segments).map { ($0.date, $0.items) })
    let records = Dictionary(grouping: records) { TimelineDay.key($0.start) }
    return Set(segments.keys).union(records.keys).sorted(by: >).flatMap { date -> [SearchResultRow] in
      guard let day = TimelineDay.date(date) else { return [] }
      let items = segments[date] ?? [], found = records[date] ?? []
      // A title-only hit still needs its own row. Assign a shared quote to the
      // first visible activity, so keyboard navigation visits it only once.
      var owner: [String: String] = [:]
      for item in items {
        for id in item.recordIds ?? [] where owner[id] == nil { owner[id] = item.timelineRowKey }
      }
      var excerpts: [String: [SearchResultRow]] = [:], standalone: [SearchResultRow] = []
      for record in found {
        if let key = owner[record.id], let snippet = snippet(record, query: query) {
          excerpts[key, default: []].append(.excerpt(record, snippet, segment: key))
        } else { standalone.append(.record(record)) }
      }
      var rows: [SearchResultRow] = [.day(day)]
      for item in items {
        rows.append(.segment(item, day))
        guard let matches = excerpts[item.timelineRowKey] else { continue }
        let preview = matches.prefix(3)
        rows += preview
        let rest = matches.dropFirst(preview.count)
        if !rest.isEmpty { rows.append(.more(segment: item.timelineRowKey, matches: Array(rest))) }
      }
      return rows + standalone
    }
  }

  static func snippet(_ record: HistoryRecord, query: String) -> [SearchSnippet.Fragment]? {
    if let match = record.participantMatch {
      return SearchSnippet.forSearchResult(match.text, query: query) ?? SearchSnippet.browsingPreview(match.text)
    }
    let raw = record.body ?? record.searchSnippet.map { $0.before + $0.match + $0.after } ?? ""
    // OCR lines often come from unrelated columns. Select the hit before flattening whitespace.
    if !query.isEmpty, ["mac.screen", "windows.screen"].contains(record.source), record.corrects == nil {
      if record.body == nil {
        // A truncated remote excerpt has already lost the line breaks.
        return SearchSnippet.forSearchResult(record.title, query: query)
          ?? record.searchSnippet.flatMap { SearchSnippet.forSearchResult($0.match, query: query) }
      }
      guard let hit = SearchSnippet.hitRange(in: raw, query: query) else { return nil }
      let line = raw[raw.lineRange(for: hit.lowerBound..<hit.lowerBound)]
      return SearchSnippet.forSearchResult(String(line), query: query)
    }
    let source = excerptSource(record)
    if query.isEmpty, record.body != nil, AgentTools.session(source: source) != nil {
      // A short question is often the best way to recognize the task. Never run the answer into it.
      let turns = SessionDialogue.turns(raw, record: record)
      let first = turns.first { $0.speaker == "我" && $0.range.length > 0 } ?? turns.first { $0.range.length > 0 }
      return SearchSnippet.browsingPreview(first.map { (raw as NSString).substring(with: $0.range) } ?? raw)
    }
    let body = spokenExcerptText(record, raw: raw)
    // 只摘命中的那一次发言：去掉标记后把两个人的话接成一句，读起来像同一个人说的。
    let turns = record.body == nil ? [] : SpokenExcerpt.turns(raw, source: source, record: record)
    if !query.isEmpty, !turns.isEmpty {
      let phrase = query.split(whereSeparator: \.isWhitespace).joined(separator: " ")
      let whole = turns.first { $0.range(of: phrase, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
      if let hit = whole.flatMap({ SearchSnippet.forSearchResult($0, query: query) })
        ?? turns.lazy.compactMap({ SearchSnippet.forSearchResult($0, query: query) }).first { return hit }
    }
    if !query.isEmpty, let hit = SearchSnippet.forSearchResult(body, query: query) { return hit }
    // 命中的是群名、对方名字，或录音里已经去掉的说话人名字时，仍写出这条记录说了什么。
    let hitInMarker = !query.isEmpty && raw != body && SearchSnippet.forSearchResult(raw, query: query) != nil
    return query.isEmpty || ChatMessage.chat(record) != nil || hitInMarker ? SearchSnippet.browsingPreview(turns.first { $0.count >= 10 } ?? body) : nil
  }

  /// 正文按哪种来源的格式读。手写的修正保持原样；改一句只换了一行，正文仍是录音转写。
  private static func excerptSource(_ record: HistoryRecord) -> String {
    if case .object(let extra)? = record.context?["extra"] {
      for key in ["conversation_line_correction", ConversationSpeaker.metadataKey] {
        if case .object? = extra[key] { return "mac.audio" }
      }
    }
    return record.corrects == nil ? record.source : "manual.correction"
  }

  private static func spokenExcerptText(_ record: HistoryRecord, raw: String) -> String {
    let source = excerptSource(record)
    guard record.body == nil, let remote = record.searchSnippet else {
      return SpokenExcerpt.removingMarkers(raw, source: source)
    }
    // Remote excerpts have already lost their line breaks. Only the uncropped start
    // and well-defined remnants at the clipping edges can identify a speaker marker.
    let clippedStart = remote.before.hasPrefix("…")
    let clippedEnd = remote.after.hasSuffix("…")
    var text = SpokenExcerpt.removingMarkers(raw, source: source, startsAtBody: !clippedStart)
    if AgentTools.session(source: source) != nil {
      if clippedStart {
        text = text.replacingOccurrences(of: #"^…(?:AI|I|我)?\][ \t]+"#, with: "…", options: .regularExpression)
      }
      if clippedEnd {
        text = text.replacingOccurrences(of: #"(?<!\S)\[(?:A|AI|我)…$"#, with: "…", options: .regularExpression)
      }
    } else if AudioSource.isAudio(source) {
      if clippedStart {
        text = text.replacingOccurrences(of: #"^…[0-9]{2}:[0-9]{2}\][ \t]*(?:我|对方(?: *[0-9]+)?|其他人|说话人未确认)[：:][ \t]*"#,
                                         with: "…", options: .regularExpression)
      }
      if clippedEnd {
        text = text.replacingOccurrences(of: #"(?<!\S)\[[0-9]{2}:[0-9]{2}:[0-9]{0,2}…$"#,
                                         with: "…", options: .regularExpression)
      }
    }
    return text
  }
}

enum SpokenExcerpt {
  /// 一次次发言，不带标记；同一个人接连说的算一次。没有标记时为空。
  static func turns(_ text: String, source: String, record: HistoryRecord? = nil) -> [String] {
    var turns: [(speaker: String?, text: String)] = []
    func add(_ speaker: String?, _ words: String) {
      let words = words.split(whereSeparator: \.isWhitespace).joined(separator: " ")
      if words.isEmpty { return }
      if let last = turns.last, last.speaker == speaker { turns[turns.count - 1].text = last.text + " " + words }
      else { turns.append((speaker, words)) }
    }
    if AgentTools.session(source: source) != nil {
      for turn in SessionDialogue.turns(text, record: record) { add(turn.speaker, (text as NSString).substring(with: turn.range)) }
    } else if AudioSource.isAudio(source) {
      var marked = false
      for line in text.split(whereSeparator: \.isNewline).map(String.init) {
        if let mark = line.prefixMatch(of: #/\s*(?:\[\d\d:\d\d(?::\d\d)?\][ \t]*([^\[\]…：:]{1,24})|(我|对方(?: *\d+)?|其他人|说话人未确认))[：:]/#) {
          marked = true
          add(String(mark.1 ?? mark.2 ?? ""), String(line[mark.range.upperBound...]))
        } else { add(turns.last?.speaker, line) }
      }
      if !marked { return [] }
    }
    return turns.map(\.text)
  }

  static func removingMarkers(_ text: String, source: String, startsAtBody: Bool = true) -> String {
    let pattern: String
    if AgentTools.session(source: source) != nil {
      // Match the turn boundaries used by SessionDialogue.
      let start = startsAtBody ? #"(?:\A|(?<=\n\n))"# : #"(?<=\n\n)"#
      pattern = start + #"\[(?:我|AI)\] "#
    } else if AudioSource.isAudio(source) {
      let start = startsAtBody ? #"(?m)^"# : #"(?<=\n)"#
      pattern = start + #"\[[0-9]{2}:[0-9]{2}:[0-9]{2}\][ \t]*[^\[\]…：:\r\n]+[：:][ \t]*"#
    } else {
      return text
    }
    return text.replacingOccurrences(of: pattern, with: "", options: .regularExpression)
  }
}

enum SearchText {
  // Apply matches to the displayed text. Rebuilding it from the raw reply
  // would expose Markdown syntax or discard the link and code attributes.
  static func excerpt(_ text: AttributedString, query: String) -> AttributedString {
    guard !query.isEmpty else { return text }
    let parts = SearchSnippet.highlight(String(text.characters), query: query)
    var result = text
    var cursor = result.startIndex
    for part in parts {
      let next = result.characters.index(cursor, offsetBy: part.text.count)
      if part.isMatch {
        result[cursor..<next].backgroundColor = Palette.searchMark
        result[cursor..<next].foregroundColor = Palette.ink
      }
      cursor = next
    }
    return result
  }

  static func mark(_ value: String) -> AttributedString {
    var text = AttributedString(value)
    text.foregroundColor = Palette.ink
    text.backgroundColor = Palette.searchMark
    return text
  }

  static func attributed(_ fragments: [SearchSnippet.Fragment]) -> AttributedString {
    var result = AttributedString()
    for fragment in fragments {
      result.append(fragment.isMatch ? mark(fragment.text) : AttributedString(fragment.text))
    }
    return result
  }
}
