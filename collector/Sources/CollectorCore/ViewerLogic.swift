import Foundation

public enum HistoryDeviceFilter {
  // The reader filters already loaded rows by identity. The hub's broader device=mac
  // query is still available, but a row labelled just "mac" cannot identify a paired Mac.
  public static func matches(_ device: String, selection: String?) -> Bool {
    selection == nil || device == selection
  }

  /// Assign labels across the full directory, independently of which computer is first.
  /// Reserve real names even when they look exactly like a generated label.
  public static func distinctNames(_ names: [String: String], reserving reserved: Set<String> = []) -> [String: String] {
    var result = names
    var used = reserved.union(names.values)
    for (name, entries) in Dictionary(grouping: names, by: \.value) where entries.count > 1 || reserved.contains(name) {
      var number = 1
      for id in entries.map(\.key).sorted() {
        var label: String
        repeat {
          label = "\(number) · \(name)"
          number += 1
        } while !used.insert(label).inserted
        result[id] = label
      }
    }
    return result
  }

  /// 界面上的设备名：设置里登记的名字；没读到时按类型称呼，不露出内部编号。
  public static func label(_ device: String, names: [String: String] = [:], lang: AppLanguage = .current) -> String {
    if let name = names[device], !name.isEmpty { return name }
    switch device.split(separator: "-").first {
    case "mac": return "Mac"
    case "watch": return "Apple Watch"
    case "win": return L10n.text(zh: "Windows 电脑", en: "Windows PC", lang: lang)
    case "android": return L10n.text(zh: "手机", en: "Phone", lang: lang)
    default: return L10n.text(zh: "其他设备", en: "Other device", lang: lang)
    }
  }
}

/// 客户端展示用的纯逻辑：时间解析与格式、连续片段合并、泳道归类、日记章节排布。

/// 各设备录音共用对话阅读规则。
public enum AudioSource {
  public static let sources = ["mac.audio", "windows.audio", "android.audio", "watch.audio"]
  public static func isAudio(_ source: String) -> Bool { sources.contains(source) }
}

public enum WeChatSource {
  public static let android = "android.wechat"
  public static let sources = ["mac.wechat", "windows.wechat", android]
  public static let androidApp = "com.tencent.mm"
  public static let desktopBundle = "com.tencent.xinWeChat"

  public static func contains(_ source: String) -> Bool { sources.contains(source) }
}

/// 记录标题的显示写法。采集端存的标题是"应用 · 窗口""复制 · 文字""对话 · 时间 · 人""微信 · 会话 · 发言人"，
/// 界面上不用中间点拼接：旁边已经有应用图标时去掉应用名，其余前缀改成冒号。空标题返回 nil，由调用方用来源名代替。
public enum RecordTitles {
  public static func display(_ raw: String, source: String, appShown: Bool = false, lang: AppLanguage = .current) -> String? {
    let t = raw.trimmingCharacters(in: .whitespaces)
    if t.isEmpty { return nil }
    // 对话标题里是转写当时的说话人编号（"说话人 OK"），对人没有意义；有总结时由调用方换成总结标题。
    if source == "mac.audio" || source == "windows.audio" { return L10n.text(zh: "对话", en: "Conversation", lang: lang) }
    if source == "android.audio" { return L10n.text(zh: "手机录音", en: "Phone recording", lang: lang) }
    if source == "watch.audio" { return L10n.text(zh: "手表录音", en: "Apple Watch recording", lang: lang) }
    if source == "android.notification" || source == "android.usage" || source == ImportedMedia.source { return t }
    var parts = t.components(separatedBy: " · ").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    // 会话没有项目或没有用户的话时，采集端固定存这两个词。
    if lang == .en, AgentTools.session(source: source) != nil {
      parts = parts.map { ["未知项目": "Unknown project", "AI 回复": "AI reply"][$0] ?? $0 }
    }
    guard parts.count > 1 else { return parts.first ?? t }
    let comma = lang == .zh ? "，" : ", "
    let colon = lang == .zh ? "：" : ": "
    let head = parts[0], rest = parts.dropFirst().joined(separator: comma)
    switch source {
    case "mac.screen", "windows.screen", "mac.app":
      let window = parts.dropFirst().filter { $0 != head && $0 != "无标题" && $0 != "（无标题）" }.joined(separator: comma)
      if window.isEmpty { return head }
      return appShown ? window : head + colon + window
    case _ where WeChatSource.contains(source):
      if parts.count >= 3 {
        let speaker = parts.dropFirst(2).joined(separator: comma)
        // 一对一聊天里对方的话，会话名和发言人是同一个。
        return speaker == parts[1] ? speaker : parts[1] + colon + speaker
      }
      return appShown ? rest : L10n.text(zh: "微信", en: "WeChat", lang: lang) + colon + rest
    case _ where appShown && parts.count > 2 && AgentTools.session(source: source) != nil:
      // 存的是“工具 · 项目 · 第一句话”，工具和项目旁边都有。
      return parts.dropFirst(2).joined(separator: " · ")
    default:
      return head + colon + rest
    }
  }
}

/// 试听片段下面的说明。一段模糊的录音很难凭音色认出是谁，所以带上时间和他当时说的话。
public enum SampleNote {
  public static func line(stamp: String?, said: String?, lang: AppLanguage = .current) -> String {
    let quote = said?.trimmingCharacters(in: .whitespaces)
    switch (stamp, quote?.isEmpty == false ? quote : nil) {
    case let (.some(stamp), .some(quote)): return L10n.text(zh: "\(stamp)，当时说：\(quote)", en: "\(stamp), said: \(quote)", lang: lang)
    case let (.some(stamp), nil): return L10n.text(zh: "\(stamp) 录到的", en: "Recorded at \(stamp)", lang: lang)
    case (nil, _): return ""
    }
  }
}

public enum ViewerTime {
  // 详细档会一次读到几千对起止时间。手机记录常带毫秒，更高精度仍交给旧格式器截到毫秒。
  private static let commonTimestamp = #/(?:19[7-9][0-9]|20[0-9]{2})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,3})?(?:Z|[+-](?:0[0-9]|1[0-4]):[0-5][0-9])/#
  private static let plain: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; return f }()
  private static let fractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f
  }()
  private static let lock = NSLock()

  /// hub 里既有 `2026-11-09T12:20:55+09:00`，也有 `2026-11-09T03:16:24.791Z`。
  /// 时间线绘制时会对同一批时间串反复解析，ISO8601DateFormatter 每次都很贵；按原串缓存结果，超量时整体清空。
  private static var cache: [String: Date?] = [:]
  public static func parse(_ s: String) -> Date? {
    lock.lock(); defer { lock.unlock() }
    if let hit = cache[s] { return hit }
    let instant = s.wholeMatch(of: commonTimestamp) != nil ? LocalTime.fastRFC3339(s) : nil
    let date = instant ?? plain.date(from: s) ?? fractional.date(from: s)
    if cache.count >= 20_000 { cache.removeAll(keepingCapacity: true) }
    cache[s] = date
    return date
  }

  /// 当天首个有效时刻到次日首个有效时刻，午夜可能因夏令时被跳过。
  public static func dayBounds(_ day: Date, calendar: Calendar = .current) -> (start: Date, end: Date) {
    let start = calendar.startOfDay(for: day)
    let nextDay = calendar.date(byAdding: .day, value: 1, to: start)!
    return (start, calendar.startOfDay(for: nextDay))
  }

  /// hub 的 `to` 是闭区间（t_start <= to），取次日零点前 1 毫秒。
  public static func dayQuery(_ day: Date, calendar: Calendar = .current) -> (from: String, to: String) {
    let b = dayBounds(day, calendar: calendar)
    let to = b.end.addingTimeInterval(-0.001)
    let f = ISO8601DateFormatter()
    f.timeZone = calendar.timeZone
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return (f.string(from: b.start), f.string(from: to))
  }

  /// 日记中的 HH:mm 是本地钟面时刻，24:00 是次日的开始。
  public static func clockOnDay(_ hhmm: String, day: Date, calendar: Calendar = .current) -> Date? {
    let parts = hhmm.split(separator: ":").compactMap { Int($0) }
    guard parts.count == 2, (0...24).contains(parts[0]), (0..<60).contains(parts[1]) else { return nil }
    var components = calendar.dateComponents([.era, .year, .month, .day], from: day)
    components.hour = parts[0]
    components.minute = parts[1]
    return calendar.date(from: components)
  }
}

public enum ViewerFormat {
  public static func clock(_ d: Date, calendar: Calendar = .current, lang: AppLanguage = .current) -> String {
    L10n.clock(d, lang: lang, calendar: calendar)
  }

  public static func duration(_ seconds: TimeInterval, lang: AppLanguage = .current) -> String {
    let s = Int(max(0, seconds))
    if s < 60 { return L10n.text(zh: "\(s) 秒", en: "\(s) sec", lang: lang) }
    return minutes(s / 60, lang: lang)
  }

  /// 紧凑写法：9 小时 25 分、42 分、30 秒。
  public static func compact(_ seconds: TimeInterval, lang: AppLanguage = .current) -> String {
    let s = Int(max(0, seconds))
    if s >= 60, s < 3600, lang == .zh { return "\(s / 60) 分" }
    return duration(seconds, lang: lang)
  }

  public static func minutes(_ m: Int, lang: AppLanguage = .current) -> String {
    if lang == .en { return L10n.englishDuration(minutes: m) }
    return m < 60 ? "\(m) 分钟" : (m % 60 == 0 ? "\(m / 60) 小时" : "\(m / 60) 小时 \(m % 60) 分")
  }

  public static func relative(_ date: Date?, now: Date = Date(), lang: AppLanguage = .current) -> String {
    guard let date else { return L10n.text(zh: "暂无活动", en: "No activity yet", lang: lang) }
    let m = Int(max(0, now.timeIntervalSince(date)) / 60)
    if m < 1 { return L10n.text(zh: "刚刚", en: "Just now", lang: lang) }
    if m < 60 { return L10n.text(zh: "\(m) 分钟前", en: "\(L10n.number(m)) min ago", lang: lang) }
    if m < 1440 { return L10n.text(zh: "\(m / 60) 小时前", en: "\(L10n.number(m / 60)) hr ago", lang: lang) }
    return L10n.count(m / 1440, one: "%@ day ago", other: "%@ days ago", zh: "\(m / 1440) 天前", lang: lang)
  }

  public static func updated(_ date: Date, now: Date = Date(), lang: AppLanguage = .current) -> String {
    let age = relative(date, now: now, lang: lang)
    return L10n.text(zh: age + "更新", en: age == "Just now" ? age : "Updated " + age, lang: lang)
  }

  public static func dayTitle(_ day: Date, now: Date = Date(), calendar: Calendar = .current, lang: AppLanguage = .current) -> String {
    if calendar.isDate(day, inSameDayAs: now) { return L10n.text(zh: "今天", en: "Today", lang: lang) }
    if let y = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(day, inSameDayAs: y) {
      return L10n.text(zh: "昨天", en: "Yesterday", lang: lang)
    }
    return date(day, now: now, calendar: calendar, lang: lang)
  }

  public static func date(_ day: Date, now: Date = Date(), calendar: Calendar = .current, lang: AppLanguage = .current) -> String {
    let c = calendar.dateComponents([.year, .month, .day], from: day)
    let includeYear = c.year != calendar.component(.year, from: now)
    if lang == .en {
      let formatter = DateFormatter()
      formatter.locale = lang.locale()
      formatter.calendar = calendar
      formatter.timeZone = calendar.timeZone
      formatter.dateFormat = includeYear ? "MMM d, yyyy" : "MMM d"
      return formatter.string(from: day)
    }
    let year = includeYear ? "\(c.year!) 年 " : ""
    return "\(year)\(c.month!) 月 \(c.day!) 日"
  }

  public static func weekday(_ day: Date, calendar: Calendar = .current, lang: AppLanguage = .current) -> String {
    let index = calendar.component(.weekday, from: day) - 1
    return L10n.text(zh: "星期" + ["日", "一", "二", "三", "四", "五", "六"][index],
                     en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][index], lang: lang)
  }

  public static func bytes(_ n: Int) -> String {
    n < 1024 ? "\(n) B" : n < 1_048_576 ? String(format: "%.1f KB", Double(n) / 1024) : String(format: "%.1f MB", Double(n) / 1_048_576)
  }
}

/// 一条或多条相邻、同来源、同标题的记录，列表里合并成一行显示（记录本身不变）。
public struct RecordRun: Identifiable, Hashable, Sendable {
  public let records: [HistoryRecord]  // 新的在前
  /// 这几条是同一场对话（被静音切开的几段），列表里一场一行。
  public let conversation: ConversationRef?
  public init(records: [HistoryRecord], conversation: ConversationRef? = nil) { self.records = records; self.conversation = conversation }
  public var id: String { records[0].id }
  public var newest: HistoryRecord { records[0] }
  public var start: Date { records.last!.start }
  public var end: Date? { records.compactMap { $0.end ?? $0.start }.max() }
  public var seconds: TimeInterval { records.reduce(0) { $0 + $1.seconds } }
}

public enum RecordRuns {
  /// records 需按开始时间从新到旧排列。相邻两条间隔不超过 gap 秒才合并。
  /// 属于同一场对话的 mac.audio 记录不管中间夹着什么，都并进这场对话第一次出现的那一行（用户报告：一场会议被切成五条）。
  public static func collapse(_ records: [HistoryRecord], gap: TimeInterval = 300, conversations: [ConversationRef] = []) -> [RecordRun] {
    let owner = Dictionary(conversations.flatMap { c in c.recordIds.map { ($0, c) } }, uniquingKeysWith: { a, _ in a })
    var runs: [[HistoryRecord]] = [], owners: [ConversationRef?] = [], placed: [String: Int] = [:]
    for r in records {
      if AudioSource.isAudio(r.source), let c = owner[r.id] {
        if let i = placed[c.id] { runs[i].append(r) } else { placed[c.id] = runs.count; runs.append([r]); owners.append(c) }
        continue
      }
      if !r.isImportedMedia, owners.last == .some(nil), var last = runs.last, let newer = last.last, newer.source == r.source, newer.title == r.title,
         newer.start.timeIntervalSince(r.end ?? r.start) <= gap {
        last.append(r); runs[runs.count - 1] = last
      } else {
        runs.append([r]); owners.append(nil)
      }
    }
    return zip(runs, owners).map { RecordRun(records: $0, conversation: $1) }
  }
}

/// 菜单栏面板的最近记录：相邻的同一件事合成一行（用户报告：同一个微信聊天的几条消息分开列，占满了面板）。
/// 同一应用的窗口、浏览器记录不按标题拆行；微信按聊天合并。
public enum RecentRuns {
  /// records 按开始时间从新到旧排列；最多返回 limit 行，每行里新的在前。
  public static func group(_ records: [HistoryRecord], gap: TimeInterval = 300, limit: Int = 5) -> [[HistoryRecord]] {
    var out: [[HistoryRecord]] = []
    var i = 0
    while i < records.count {
      let r = records[i]
      if let run = out.last, joins(r, run), run.last!.start.timeIntervalSince(r.end ?? r.start) <= gap {
        out[out.count - 1].append(r)
      } else {
        if out.count == limit { break }
        out.append([r])
      }
      i += 1
    }
    return out
  }

  public static func chat(_ run: [HistoryRecord]) -> String? {
    run.lazy.compactMap { $0.contextText("chat") }.first
  }

  static func joins(_ r: HistoryRecord, _ run: [HistoryRecord]) -> Bool {
    // Agent 会话没有应用，按同一来源、同一仓库或目录合并（用户截图：连着 4 次提交各占一行）。
    if r.contextText("app") == nil, let place = r.contextText("repo") ?? r.contextText("cwd") {
      return run.allSatisfy { $0.source == r.source && $0.contextText("app") == nil && ($0.contextText("repo") ?? $0.contextText("cwd")) == place }
    }
    guard let app = r.contextText("app"), run.allSatisfy({ $0.contextText("app") == app }) else { return false }
    switch (r.contextText("chat"), chat(run)) {
    case let (c?, rc?): return c.filter { !$0.isWhitespace } == rc.filter { !$0.isWhitespace }
    case (_?, nil): return run.allSatisfy { $0.source == "mac.screen" || $0.source == "windows.screen" }
    case (nil, _?): return r.source == "mac.screen" || r.source == "windows.screen"
    case (nil, nil):
      let windows = ["mac.screen", "windows.screen", "mac.browser", "windows.browser"]
      if windows.contains(r.source), run.allSatisfy({ windows.contains($0.source) }) { return true }
      return r.source == run[0].source && r.title == run[0].title
    }
  }
}

/// 搜索结果里命中位置附近的一段正文，压成一行。
public struct SearchSnippet: Decodable, Hashable, Sendable {
  public let before: String
  public let match: String
  public let after: String

  /// 前后各留 radius 个字符，被截断的一侧加省略号。正文没命中时不显示片段。
  public static func make(_ body: String, query: String, radius: Int = 36) -> SearchSnippet? {
    guard let hit = hitRange(in: body, query: query) else { return nil }
    let left = body[..<hit.lowerBound], right = body[hit.upperBound...]
    var before = flattened(left)
    if !before.isEmpty, left.last.map(isSearchSpace) == true { before += " " }
    var after = flattened(right)
    if !after.isEmpty, right.first.map(isSearchSpace) == true { after = " " + after }
    return SearchSnippet(before: (before.count > radius ? "…" : "") + before.suffix(radius),
                         match: flattened(body[hit]),
                         after: after.prefix(radius) + (after.count > radius ? "…" : ""))
  }

  /// Prefer a continuous hit. If the words are separated (or some match only in the title),
  /// use the first word found in the body. Keep indices in the unmodified text for reading.
  public static func hitRange(in body: String, query: String) -> Range<String.Index>? {
    let terms = query.split(whereSeparator: isSearchSpace)
    guard let first = terms.first else { return nil }
    let options: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]
    let hit = continuousHit(in: body, first: first, rest: terms.dropFirst(), options: options)
      ?? terms.dropFirst().reduce(body.range(of: first, options: options)) { earliest, term in
        guard let next = body.range(of: term, options: options),
              earliest.map({ next.lowerBound < $0.lowerBound }) ?? true else { return earliest }
        return next
      }
    guard let hit else { return nil }
    return Range((body as NSString).rangeOfComposedCharacterSequences(for: NSRange(hit, in: body)), in: body) ?? hit
  }

  private static func continuousHit(in body: String, first: Substring, rest: ArraySlice<Substring>,
                                    options: String.CompareOptions) -> Range<String.Index>? {
    var start = body.startIndex
    while let hit = body.range(of: first, options: options, range: start..<body.endIndex) {
      var end = hit.upperBound
      var matched = 0
      for term in rest {
        let next = body[end...].drop(while: isSearchSpace).startIndex
        guard next > end, let following = body.range(of: term, options: options.union(.anchored), range: next..<body.endIndex) else { break }
        end = following.upperBound
        matched += 1
      }
      if matched == rest.count { return hit.lowerBound..<end }
      start = body.index(after: hit.lowerBound)
    }
    return nil
  }

  // Keep whitespace aligned with the backend's JavaScript query splitting.
  private static func isSearchSpace(_ character: Character) -> Bool {
    (character.isWhitespace && character != "\u{85}") || character == "\u{FEFF}"
  }

  private static func flattened(_ text: Substring) -> String {
    text.split(whereSeparator: isSearchSpace).joined(separator: " ")
  }

  public struct Fragment: Equatable, Sendable {
    public let text: String
    public let isMatch: Bool
  }

  public static func browsingPreview(_ body: String) -> [Fragment]? {
    let text = body.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    guard !text.isEmpty else { return nil }
    return [.init(text: String(text.prefix(120)), isMatch: false)]
  }

  /// 搜索结果优先围绕整段查询，找不到时围绕正文里最早出现的查询词。
  public static func forSearchResult(_ body: String, query: String) -> [Fragment]? {
    let words = query.split(whereSeparator: \.isWhitespace)
    guard !words.isEmpty else { return nil }
    let text = body.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    let terms = Set(words.map(String.init))
    let options: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]
    let firstHit = text.range(of: words.joined(separator: " "), options: options)
      ?? terms.lazy.compactMap { text.range(of: $0, options: options) }.min { a, b in
        a.lowerBound == b.lowerBound ? a.upperBound > b.upperBound : a.lowerBound < b.lowerBound
      }
    guard let firstHit else { return nil }
    let anchor = text.rangeOfComposedCharacterSequences(for: firstHit)

    // 摘录最多显示两行，留短前文让命中靠近行首。开头本来就放得下时整句显示，不用“…”换掉几个字（手机同一条规则）。
    let fits = text.index(anchor.lowerBound, offsetBy: -24, limitedBy: text.startIndex).map { $0 == text.startIndex } ?? true
    var lower = fits ? text.startIndex : text.index(anchor.lowerBound, offsetBy: -18)
    var upper = text.index(anchor.upperBound, offsetBy: 112, limitedBy: text.endIndex) ?? text.endIndex
    // Words written with spaces are not cut in half: the excerpt starts and ends on a whole word when one fits.
    if lower > text.startIndex, isSpacedLetter(text[lower]), isSpacedLetter(text[text.index(before: lower)]) {
      var next = lower
      while next < anchor.lowerBound, isSpacedLetter(text[next]) { next = text.index(after: next) }
      // The half word ended before the hit: drop it with the spaces and punctuation that followed it.
      if !isSpacedLetter(text[next]) {
        while next < anchor.lowerBound, isSeparator(text[next]) { next = text.index(after: next) }
        lower = next
      }
    }
    if upper < text.endIndex, isSpacedLetter(text[upper]), isSpacedLetter(text[text.index(before: upper)]) {
      var previous = upper
      while previous > anchor.upperBound, isSpacedLetter(text[text.index(before: previous)]) { previous = text.index(before: previous) }
      if !isSpacedLetter(text[text.index(before: previous)]) {
        while previous > anchor.upperBound, isSeparator(text[text.index(before: previous)]) { previous = text.index(before: previous) }
        upper = previous
      }
    }
    return fragments(text, in: lower..<upper, terms: terms, matches: [anchor])
  }

  private static func isSeparator(_ character: Character) -> Bool { character.isWhitespace || character.isPunctuation }

  private static func isSpacedLetter(_ character: Character) -> Bool {
    (character.isLetter || character.isNumber) && (character.unicodeScalars.first?.value ?? 0) < 0x2E80
  }

  /// 标题和描述整句显示，标出每个查询词。
  public static func highlight(_ text: String, query: String) -> [Fragment] {
    fragments(text, in: text.startIndex..<text.endIndex, terms: Set(query.split(whereSeparator: \.isWhitespace).map(String.init)), matches: [])
  }

  private static func fragments(_ text: String, in range: Range<String.Index>, terms: Set<String>, matches known: [Range<String.Index>]) -> [Fragment] {
    let options: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]
    var matches = known
    for term in terms {
      var start = range.lowerBound
      while start < range.upperBound, let hit = text.range(of: term, options: options, range: start..<range.upperBound) {
        let characters = text.rangeOfComposedCharacterSequences(for: hit)
        matches.append(characters)
        start = characters.upperBound
      }
    }

    var highlights: [Range<String.Index>] = []
    for match in matches.sorted(by: { $0.lowerBound < $1.lowerBound }) {
      if let previous = highlights.last, previous.upperBound >= match.lowerBound {
        highlights[highlights.count - 1] = previous.lowerBound..<max(previous.upperBound, match.upperBound)
      } else {
        highlights.append(match)
      }
    }

    var fragments: [Fragment] = []
    var cursor = range.lowerBound
    for hit in highlights {
      let prefix = cursor == range.lowerBound && range.lowerBound > text.startIndex ? "…" : ""
      let context = prefix + text[cursor..<hit.lowerBound]
      if !context.isEmpty { fragments.append(Fragment(text: context, isMatch: false)) }
      fragments.append(Fragment(text: String(text[hit]), isMatch: true))
      cursor = hit.upperBound
    }
    let tail = String(text[cursor..<range.upperBound]) + (range.upperBound < text.endIndex ? "…" : "")
    if !tail.isEmpty { fragments.append(Fragment(text: tail, isMatch: false)) }
    return fragments
  }
}

public enum ActiveTime {
  /// 并集时长：重叠的时段只算一次；给了 range 时只算落在其中的部分。
  public static func seconds(_ rows: [HistoryRecord], within range: ClosedRange<Date>? = nil) -> TimeInterval {
    let spans = rows.compactMap { record -> DateInterval? in
      guard let end = record.end else { return nil }
      let from = max(record.start, range?.lowerBound ?? record.start)
      let to = min(end, range?.upperBound ?? end)
      return to > from ? DateInterval(start: from, end: to) : nil
    }
    return TimelineActivity.union(spans).reduce(0) { $0 + $1.duration }
  }
}

public enum RecordedApplication {
  /// Window titles have an application prefix in old records, even when the bundle ID is unknown.
  public static func name(_ record: HistoryRecord) -> String? {
    if let name = usable(record.contextText("name")) { return name }
    guard ["mac.screen", "windows.screen", "mac.app"].contains(record.source), let separator = record.title.range(of: " · ") else { return nil }
    return usable(String(record.title[..<separator.lowerBound]))
  }

  private static let placeholders: Set<String> = ["", "unknown", "unknown app", "null", "n/a", "未知", "未知应用"]

  public static func usable(_ value: String?) -> String? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
          !placeholders.contains(value.lowercased()) else { return nil }
    return value
  }
}

/// History 列表里的一块：一段活动和它当前可见的记录（新的在前）。
public struct SegmentBlock: Identifiable, Hashable, Sendable {
  public let segment: HistorySegment
  public let records: [HistoryRecord]
  public init(segment: HistorySegment, records: [HistoryRecord]) { self.segment = segment; self.records = records }
  public var id: String { segment.id }
}

public enum SegmentBlocks {
  /// Keep the original group ID and thread while describing only the records still in the list.
  private static func projected(_ segment: HistorySegment, rows: [HistoryRecord]) -> HistorySegment {
    enum AppKey: Hashable { case app(String), source(String, name: String?) }
    let groups = Dictionary(grouping: rows) { record -> AppKey in
      if let id = RecordedApplication.usable(record.contextText("app")) { return .app(id.lowercased()) }
      return .source(record.source, name: RecordedApplication.name(record)?.lowercased())
    }
    let apps: [HistorySegment.App] = groups.values.compactMap { records in
      guard let first = records.first else { return nil }
      return .init(app: first.contextText("app"), name: records.lazy.compactMap(RecordedApplication.name).first,
                   source: first.source, records: records.count, seconds: ActiveTime.seconds(records))
    }.sorted { a, b in
      if a.seconds != b.seconds { return a.seconds > b.seconds }
      if a.records != b.records { return a.records > b.records }
      return (a.app ?? a.source, a.name ?? "") < (b.app ?? b.source, b.name ?? "")
    }
    let start = rows.map(\.start).min() ?? segment.start
    let end = rows.map { $0.end ?? $0.start }.max() ?? start
    return HistorySegment(id: segment.id, kind: segment.kind, startMs: start.timeIntervalSince1970 * 1000,
      endMs: end.timeIntervalSince1970 * 1000, thread: segment.thread, apps: apps, activeSeconds: ActiveTime.seconds(rows),
      recordIds: rows.map(\.id), privateCount: rows.filter { $0.sensitivity == "private" }.count)
  }

  /// 把 hub 给的活动段和当天读到的记录对上，按开始时间从新到旧排列。
  /// visible 不为 nil 时只保留其中的记录，一条都不剩的段不显示。
  /// 不在任何段里的记录（两次读取之间新到的）各自成一段，不让记录从列表里消失。
  public static func join(_ segments: [HistorySegment], records: [HistoryRecord], visible: Set<String>? = nil) -> [SegmentBlock] {
    let byID = Dictionary(records.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    let keep = { (id: String) in visible?.contains(id) ?? true }
    var covered = Set<String>()
    // A batch can straddle two activity segments or arrive before either segment.
    // Project the remaining members of each segment normally, even without a filter.
    let media = records.filter { $0.isImportedMedia && keep($0.id) }
    var blocks = importedBlocks(media)
    for s in segments {
      covered.formUnion(s.recordIds)
      let members = s.recordIds.compactMap { byID[$0] }
      let rows = members.filter { !$0.isImportedMedia && keep($0.id) }
      guard !rows.isEmpty else { continue }
      let subset = (visible != nil && rows.count < s.recordIds.count) || members.contains(where: \.isImportedMedia)
        ? projected(s, rows: rows) : s
      blocks.append(SegmentBlock(segment: subset, records: rows.sorted { ($0.start, $0.id) > ($1.start, $1.id) }))
    }
    for r in records where !r.isImportedMedia && !covered.contains(r.id) && keep(r.id) {
      let s = HistorySegment(id: "r:\(r.id)", kind: "app", startMs: r.start.timeIntervalSince1970 * 1000,
                             endMs: (r.end ?? r.start).timeIntervalSince1970 * 1000, thread: nil,
                             apps: [.init(app: r.contextText("app"), source: r.source, records: 1, seconds: r.seconds)],
                             activeSeconds: r.seconds, recordIds: [r.id], privateCount: r.sensitivity == "private" ? 1 : 0)
      blocks.append(SegmentBlock(segment: s, records: [r]))
    }
    return blocks.sorted { ($0.segment.startMs, $0.id) > ($1.segment.startMs, $1.id) }
  }

  private static func importedBlocks(_ records: [HistoryRecord]) -> [SegmentBlock] {
    struct Batch: Hashable {
      let group: String
      let device: String
      let project: String?
      let hidden: Bool
    }
    let groups = Dictionary(grouping: records) {
      Batch(group: $0.mediaGroup ?? $0.id, device: $0.device, project: $0.mediaProject, hidden: $0.sensitivity == "private")
    }
    return groups.compactMap { key, members in
      let rows = members.sorted { ($0.start, $0.id) > ($1.start, $1.id) }
      guard let first = rows.last else { return nil }
      let at = first.start.timeIntervalSince1970 * 1000
      let segment = HistorySegment(id: "media:\(first.id)", kind: "app", startMs: at, endMs: at, thread: nil,
        apps: [.init(app: nil, source: first.source, records: rows.count, seconds: 0)],
        activeSeconds: 0, recordIds: rows.reversed().map(\.id), privateCount: key.hidden ? rows.count : 0)
      return SegmentBlock(segment: segment, records: rows)
    }
  }
}

/// History 列表里一行：一段活动，或者连续几段零碎活动折成的一行。
public enum SegmentListItem: Identifiable, Hashable, Sendable {
  case single(SegmentBlock)
  case minor([SegmentBlock])
  public var id: String {
    switch self {
    case .single(let b): return b.id
    case .minor(let bs): return "minor:" + (bs.first?.id ?? "")
    }
  }
  public var start: Date {
    switch self {
    case .single(let b): return b.segment.start
    case .minor(let bs): return bs.first?.segment.start ?? .distantPast
    }
  }
}

public enum SegmentFold {
  /// 零碎段：还没归入线程、最多 2 条记录、活跃不到 2 分钟（比如顺手切到音乐、通知窗口）。
  public static func isMinor(_ b: SegmentBlock) -> Bool {
    b.records.first?.isImportedMedia != true && b.segment.thread == nil && b.records.count <= 2 && b.segment.activeSeconds < 120
  }

  /// 连续至少 minRun 段零碎活动折成一行，不足的照常单独显示；顺序不变。
  public static func fold(_ blocks: [SegmentBlock], minRun: Int = 3) -> [SegmentListItem] {
    var out: [SegmentListItem] = [], run: [SegmentBlock] = []
    func flush() {
      if run.count >= minRun { out.append(.minor(run)) } else { out.append(contentsOf: run.map { .single($0) }) }
      run = []
    }
    for b in blocks {
      if isMinor(b) { run.append(b) } else { flush(); out.append(.single(b)) }
    }
    flush()
    return out
  }
}

/// 一天的条带图里，来源归到的泳道。
public enum Lane: Int, CaseIterable, Sendable {
  case screen, browser, agent, terminal, voice, other
  public static func of(_ source: String) -> Lane {
    if AgentTools.session(source: source) != nil { return .agent }
    if WeChatSource.contains(source) || AudioSource.isAudio(source) { return .voice }
    switch source {
    case "mac.screen", "windows.screen", "mac.app", "android.usage": return .screen
    case "mac.browser", "windows.browser": return .browser
    case "mac.shell", "mac.git": return .terminal
    case "mac.calendar", "android.notification": return .voice
    default: return .other
    }
  }
  public var title: String {
    switch self {
    case .screen: return L10n.text(zh: "屏幕", en: "Screen")
    case .browser: return L10n.text(zh: "浏览", en: "Browsing")
    case .agent: return L10n.Settings.aiTools
    case .terminal: return L10n.text(zh: "终端", en: "Terminal")
    case .voice: return L10n.text(zh: "对话", en: "Conversation")
    case .other: return L10n.text(zh: "其他", en: "Other")
    }
  }
}

/// 日记章节在条带上的横向排布。模型给的章节时间常有交叉（10:07–10:49 和 10:25–11:22），
/// 直接按各自时间画，色块和文字会叠在一起。这里按开始时间排，每段只占到下一段开始为止。
public enum ChapterStrip {
  public struct Slot: Equatable, Sendable {
    public let index: Int     // 在输入里的位置
    public let lo: Double
    public let hi: Double
    public let label: Double? // 留给文字的宽度；放不下就是 nil，只画色块
  }

  /// spans 是各章节在屏幕上的 [起点, 终点]（已裁到可见范围）。比 minWidth 还窄的章节不画。
  public static func layout(_ spans: [(lo: Double, hi: Double)], minWidth: Double = 1, padding: Double = 6, minLabel: Double = 28) -> [Slot] {
    let order = spans.indices.sorted { (spans[$0].lo, spans[$0].hi, $0) < (spans[$1].lo, spans[$1].hi, $1) }
    var out: [Slot] = []
    for (k, i) in order.enumerated() {
      let lo = spans[i].lo
      var hi = spans[i].hi
      if k + 1 < order.count { hi = min(hi, spans[order[k + 1]].lo) }
      guard hi - lo >= minWidth else { continue }
      let text = hi - lo - 2 * padding
      out.append(Slot(index: i, lo: lo, hi: hi, label: text >= minLabel ? text : nil))
    }
    return out
  }
}

/// 单个 WAV（16 位 PCM）取出若干段峰值，画试听样本的波形。
public enum Waveform {
  public static func peaks(wav data: Data, buckets: Int) -> [Float] {
    guard buckets > 0, data.count > 44, data.prefix(4) == Data("RIFF".utf8) else { return [] }
    var offset = 12, pcm: Range<Int>?, bits = 16, channels = 1
    while offset + 8 <= data.count {
      let id = String(decoding: data[offset..<offset + 4], as: UTF8.self)
      let size = Int(data[offset + 4]) | Int(data[offset + 5]) << 8 | Int(data[offset + 6]) << 16 | Int(data[offset + 7]) << 24
      let body = offset + 8
      if id == "fmt ", body + 16 <= data.count {
        channels = max(1, Int(data[body + 2]) | Int(data[body + 3]) << 8)
        bits = Int(data[body + 14]) | Int(data[body + 15]) << 8
      }
      if id == "data" { pcm = body..<min(data.count, body + size); break }
      offset = body + size + (size & 1)
    }
    guard let pcm, bits == 16 else { return [] }
    let frames = pcm.count / (2 * channels)
    guard frames > 0 else { return [] }
    let per = max(1, frames / buckets)
    var out: [Float] = []
    out.reserveCapacity(buckets)
    data.withUnsafeBytes { raw in
      let base = raw.baseAddress!.advanced(by: pcm.lowerBound)
      for b in 0..<min(buckets, frames) {
        var peak: Int32 = 0
        let from = b * per, to = min(frames, from + per)
        for f in from..<to {
          let v = Int32(Int16(littleEndian: base.loadUnaligned(fromByteOffset: f * 2 * channels, as: Int16.self)))
          peak = max(peak, abs(v))
        }
        out.append(Float(peak) / 32768)
      }
    }
    let top = out.max() ?? 0
    return top > 0 ? out.map { $0 / top } : out
  }
}

/// 待确认操作按按钮的理想尺寸排版；中文标签不能为挤进同一行而被拆开。
/// 放不下就把整个控件换到下一行，同一行上下居中。
public enum FlowRows {
  public static func arrange(_ sizes: [CGSize], width: CGFloat, gap: CGFloat = 8, lineGap: CGFloat? = nil) -> (size: CGSize, points: [CGPoint]) {
    var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, usedWidth: CGFloat = 0
    var points: [CGPoint] = [], rowStart = 0
    func center() { for i in rowStart..<points.count { points[i].y += (rowHeight - sizes[i].height) / 2 } }
    for size in sizes {
      if x > 0 && x + size.width > width {
        center()
        rowStart = points.count; x = 0; y += rowHeight + (lineGap ?? gap); rowHeight = 0
      }
      points.append(CGPoint(x: x, y: y))
      usedWidth = max(usedWidth, x + size.width)
      rowHeight = max(rowHeight, size.height)
      x += size.width + gap
    }
    center()
    return (CGSize(width: usedWidth, height: y + rowHeight), points)
  }
}
