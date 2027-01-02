import Foundation

/// 与 hub/src/redact.ts 的入库规则一致；加密待发送文件也只保存脱敏后的文字。
/// schema/fixtures/redaction.json 保存共用的兼容性样例。
public enum RecordRedaction {
  // 同一组固定规则会逐个检查每条记录的正文、标题及上下文字段。只复用表达式，匹配结果留在本次调用里。
  private static let patterns: [(String, NSRegularExpression)] = [
    ("私钥", #"-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----"#),
    ("AWS", #"(?<![A-Za-z0-9_])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9_])"#),
    ("Tacit MCP", #"tacit_mcp_[A-Za-z0-9_-]{16,}"#),
    ("GitHub", #"(?<![A-Za-z0-9_])(?:gh[pors]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_])"#),
    ("Anthropic", #"(?<![A-Za-z0-9_])sk-ant-[A-Za-z0-9_-]{16,}"#),
    ("OpenAI", #"(?<![A-Za-z0-9_])sk-(?!ant-)[A-Za-z0-9_-]{16,}"#),
    ("Slack", #"(?<![A-Za-z0-9_])xox[a-z]-[A-Za-z0-9-]{10,}"#),
    ("Stripe", #"(?<![A-Za-z0-9_])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}"#),
    ("Google", #"(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{35}"#),
    ("GitLab", #"(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,}"#),
    ("HuggingFace", #"(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9_])"#),
    ("JWT", #"(?<![A-Za-z0-9_])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_])"#),
  ].map { ($0, try! NSRegularExpression(pattern: $1)) }

  private static let authorizationBasic = try! NSRegularExpression(pattern: #"(?i)((?<!(?-i:[A-Za-z0-9_]))(?:Proxy-)?Authorization:[ \t]*Basic[ \t]+)[A-Za-z0-9+/]+=*"#)
  private static let mapToken = try! NSRegularExpression(pattern: #"(?i)([?&](?:amp;)?tk=)[a-f0-9]{32}(?![a-f0-9])"#)
  private static let bearerToken = try! NSRegularExpression(pattern: #"(?i)((?<!(?-i:[A-Za-z0-9_]))(?:Bearer|Token)\s+)[A-Za-z0-9._~+/\-]{16,}=*"#)
  private static let standaloneBasic = try! NSRegularExpression(pattern: #"((?<![A-Za-z0-9_])Basic[ \t]+)([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])"#)
  private static let urlPassword = try! NSRegularExpression(pattern: #"(?i)((?<!(?-i:[A-Za-z0-9_]))[a-z][a-z0-9+.-]*://[^\s/@:]+:)([^\s/@]+)(@)"#)
  private static let urlUser = try! NSRegularExpression(pattern: #"(?i)((?<!(?-i:[A-Za-z0-9_]))(?:https?|wss?|socks(?:4a?|5h?)?)://)[^\s/@:?#]+@(?=[^\s/@?#])"#)
  private static let assignedSecret = try! NSRegularExpression(pattern: #"(?i)((?:["']?)(?:password|passwd|pwd|token|access_token|refresh_token|api[_-]?key|secret|client_secret)["']?\s*[:=]\s*)(["']?)([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{16,})\2"#)
  private static let accountPair = try! NSRegularExpression(pattern: #"(?i)((?:账号|帐号|账户|用户名|(?<!(?-i:[A-Za-z0-9_]))(?:username|account))[ \t]*(?:[/／][ \t]*)?(?:密码|口令|password|passwd|pwd)[ \t]*(?:是|为)?[ \t]*[:：=][ \t\r\n]*)([^\s/／:：=]{1,128}(?:[ \t]*[/／][ \t]*|[ \t]+|\r?\n[ \t]*))([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{1,128})"#)
  private static let shortPassword = try! NSRegularExpression(pattern: #"(?i)((?:(?<!(?-i:[A-Za-z0-9_]))(?:password|passwd|pwd)(?!(?-i:[A-Za-z0-9_]))|密码|口令)["']?[ \t]*([:：=]|[为是][:：]?|\r?\n)[ \t]*)(["']?)([A-Za-z0-9_+/.=~%!@#$^&*?:\-]{4,128})(?=([㐀-鿿]?))\3"#)
  private static let loginFields = try! NSRegularExpression(pattern: #"(?i)([(<"']?https?\\?[ \t\r\n]*:[ \t\r\n]*//[^\s]+[ \t\r\n]+)((?!https?://)[^\s㐀-鿿]{1,64})([ \t\r\n]+)((?!https?://)[A-Za-z0-9_+/.=~%!@#$^&*?:\-]{8,128})"#)
  private static let singleWordLine = try! NSRegularExpression(pattern: #"(^|\n)([ \t]*)([^\s\n]+)([ \t]*)(?=\r?\n|$)"#)

  private static func replace(_ input: String, pattern re: NSRegularExpression,
                              transform: (NSTextCheckingResult, NSString) -> String?) -> (String, Int) {
    var output = input, count = 0
    let original = input as NSString
    for match in re.matches(in: input, range: NSRange(location: 0, length: original.length)).reversed() {
      if let replacement = transform(match, original), let range = Range(match.range, in: output) {
        output.replaceSubrange(range, with: replacement); count += 1
      }
    }
    return (output, count)
  }
  private static let privateKeyBoundary = try! NSRegularExpression(
    pattern: #"-----(?:BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----"#
  )
  private static let privateKeyWord = try! NSRegularExpression(pattern: #"(?<!\P{White_Space})[A-Za-z0-9+/=]{16,}(?!\P{White_Space})"#)
  private static let privateKeyMarker = "[已脱敏:私钥]"
  private static let adjacentPrivateKeyMarkers = try! NSRegularExpression(
    pattern: #"\[已脱敏:私钥\](?:\p{White_Space}*\[已脱敏:私钥\])+"#
  )
  private static let redactionMarker = try! NSRegularExpression(pattern: #"\[已脱敏:[^\]\r\n]+\]"#)

  /// One AX or OCR read. Field order doesn't matter, and fields keep their own rows.
  static func screenRead(_ fields: [[String]]) -> [[String]] {
    func hasBoundary(_ line: String) -> Bool {
      line.contains("PRIVATE KEY-----") &&
        privateKeyBoundary.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) != nil
    }
    guard fields.contains(where: { $0.contains(where: hasBoundary) }) else { return fields }
    return fields.map { rows in
      let lines = rows.flatMap { $0.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n") }
      return collapsePrivateKeyMarkerLines(lines.map(maskPrivateKeyRow))
    }
  }

  private static func maskPrivateKeyRow(_ line: String) -> String {
    let source = line as NSString
    var masked = ""
    var cursor = 0
    func maskWords(until end: Int) -> String {
      let part = source.substring(with: NSRange(location: cursor, length: end - cursor))
      return privateKeyWord.stringByReplacingMatches(in: part, range: NSRange(part.startIndex..., in: part),
                                                     withTemplate: privateKeyMarker)
    }
    let range = NSRange(location: 0, length: source.length)
    for boundary in privateKeyBoundary.matches(in: line, range: range) {
      masked += maskWords(until: boundary.range.location) + privateKeyMarker
      cursor = NSMaxRange(boundary.range)
    }
    masked += maskWords(until: source.length)
    return adjacentPrivateKeyMarkers.stringByReplacingMatches(in: masked, range: NSRange(masked.startIndex..., in: masked),
                                                              withTemplate: privateKeyMarker)
  }

  static func collapsePrivateKeyMarkerLines(_ rows: [String]) -> [String] {
    var collapsed: [String] = []
    for row in rows {
      let onlyMarkers = row.contains(privateKeyMarker) &&
        row.replacingOccurrences(of: privateKeyMarker, with: "").allSatisfy(\.isWhitespace)
      if !onlyMarkers { collapsed.append(row) }
      else if collapsed.last != privateKeyMarker { collapsed.append(privateKeyMarker) }
    }
    return collapsed
  }

  public static func screenMarkerCount(_ text: String) -> Int {
    redactionMarker.numberOfMatches(in: text, range: NSRange(text.startIndex..., in: text))
  }

  /// Count the markers in the final text and keep them whole when splitting records.
  static func screenBody(_ input: String) -> (text: String, replacements: [Range<String.Index>]) {
    let (text, _) = string(input)
    let replacements = redactionMarker.matches(in: text, range: NSRange(text.startIndex..., in: text)).map { match in
      String.Index(utf16Offset: match.range.location, in: text)..<String.Index(utf16Offset: NSMaxRange(match.range), in: text)
    }
    return (text, replacements)
  }

  public static func string(_ input: String) -> (text: String, count: Int) {
    // ICU 不支持 JS 的无限长 lookbehind，匹配时捕获前缀并原样保留。
    var (text, count) = replace(input, pattern: authorizationBasic) { m, s in
      s.substring(with: m.range(at: 1)) + "[已脱敏:Basic]"
    }
    // 一个密钥紧贴着另一个时，前一个遮掉后后一个才露出边界；重复到不再变化。
    var changed = true
    while changed {
      changed = false
      for (type, pattern) in patterns {
        let r = replace(text, pattern: pattern) { _, _ in "[已脱敏:\(type)]" }
        text = r.0; count += r.1
        if r.1 > 0 { changed = true }
      }
    }
    let mapKey = replace(text, pattern: mapToken) { m, s in
      s.substring(with: m.range(at: 1)) + "[已脱敏:地图密钥]"
    }
    text = mapKey.0; count += mapKey.1
    let bearer = replace(text, pattern: bearerToken) { m, s in
      // 只有一个普通英文单词（the token responsibilities）是叙述，不是凭据。
      let prefix = m.range(at: 1)
      let value = s.substring(with: NSRange(location: NSMaxRange(prefix), length: NSMaxRange(m.range) - NSMaxRange(prefix)))
      if value.range(of: #"^[A-Z]?[a-z]+(?:-[a-z]+)*\.?$"#, options: .regularExpression) != nil { return nil }
      return s.substring(with: prefix) + "[已脱敏:Bearer]"
    }
    text = bearer.0; count += bearer.1
    let basic = replace(text, pattern: standaloneBasic) { m, s in
      let value = s.substring(with: m.range(at: 2))
      guard value.utf8.count % 4 == 0, let data = Data(base64Encoded: value),
            let decoded = String(data: data, encoding: .utf8), decoded.contains(":"),
            !decoded.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 || $0.value == 0xfffd }) else { return nil }
      return s.substring(with: m.range(at: 1)) + "[已脱敏:Basic]"
    }
    text = basic.0; count += basic.1
    let url = replace(text, pattern: urlPassword) { m, s in
      s.substring(with: m.range(at: 1)) + "[已脱敏:URL密码]@"
    }
    text = url.0; count += url.1
    let urlCredentials = replace(text, pattern: urlUser) { m, s in
      s.substring(with: m.range(at: 1)) + "[已脱敏:URL凭据]@"
    }
    text = urlCredentials.0; count += urlCredentials.1
    let assignment = replace(text, pattern: assignedSecret) { m, s in
      let value = s.substring(with: m.range(at: 3)), quote = s.substring(with: m.range(at: 2))
      guard classes(value) >= 2, entropy(value) >= 3.5 else { return nil }
      return s.substring(with: m.range(at: 1)) + quote + "[已脱敏:赋值密钥]" + quote
    }
    text = assignment.0; count += assignment.1
    let pair = replace(text, pattern: accountPair) { m, s in
      s.substring(with: m.range(at: 1)) + "[已脱敏:账号密码]"
    }
    text = pair.0; count += pair.1
    let short = replace(text, pattern: shortPassword) { m, s in
      let separator = s.substring(with: m.range(at: 2))
      if m.range(at: 5).length > 0 && (separator == "是" || separator == "为") { return nil }
      let value = s.substring(with: m.range(at: 4)), quote = s.substring(with: m.range(at: 3))
      guard classes(value) >= 2 || matches(value, #"^\d+$"#) else { return nil }
      return s.substring(with: m.range(at: 1)) + quote + "[已脱敏:密码]" + quote
    }
    text = short.0; count += short.1
    let loginLine = replace(text, pattern: loginFields) { m, s in
      let url = s.substring(with: m.range(at: 1)), user = s.substring(with: m.range(at: 2))
      guard !matches(url, #"^(?:\([\s\S]+\)|<[\s\S]+>|"[\s\S]+"|'[\s\S]+')[ \t\r\n]+$"#),
            !matches(user, #"^(?:[-*+•]|[0-9]{1,9}[.)])$"#) else { return nil }
      guard classes(s.substring(with: m.range(at: 4))) >= 3 else { return nil }
      return url + user + s.substring(with: m.range(at: 3)) + "[已脱敏:密码]"
    }
    text = loginLine.0; count += loginLine.1
    let lines = replace(text, pattern: singleWordLine) { m, s in
      let start = max(0, m.range.location - 300), end = min(s.length, NSMaxRange(m.range) + 100)
      let nearby = s.substring(with: NSRange(location: start, length: end - start))
      guard clipboardPassword(s.substring(with: m.range(at: 3))), matches(nearby, #"(?i)账号|帐号|用户名|密码|口令|(?<!(?-i:[A-Za-z0-9_]))(?:password|login|sign in)(?!(?-i:[A-Za-z0-9_]))"#) else { return nil }
      return s.substring(with: m.range(at: 1)) + s.substring(with: m.range(at: 2)) + "[已脱敏:密码]" + s.substring(with: m.range(at: 4))
    }
    return (lines.0, count + lines.1)
  }
  private static func matches(_ value: String, _ pattern: String) -> Bool { value.range(of: pattern, options: .regularExpression) != nil }
  private static func classes(_ value: String) -> Int { ["[a-z]", "[A-Z]", "[0-9]", "[^A-Za-z0-9]"].filter { matches(value, $0) }.count }
  private static func entropy(_ value: String) -> Double {
    let groups = Dictionary(grouping: value, by: { $0 })
    return groups.values.reduce(0) { sum, g in let p = Double(g.count) / Double(value.count); return sum - p * log2(p) }
  }
  private static func clipboardPassword(_ value: String) -> Bool {
    guard (8...64).contains(value.count), matches(value, #"^[\x21-\x7e]+$"#) else { return false }
    let exclusions = [#"(?i)^(?:[a-z][a-z0-9+.-]*://|www\.)"#, #"^[^@]+@[^@]+\.[^@]+$"#,
      #"(?i)^(?:[a-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/])"#, #"^[^\\/:*?"<>|]+(?:[\\/][^\\/:*?"<>|]+)+$"#,
      #"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"#,
      #"\.[A-Za-z][A-Za-z0-9]{0,5}$"#, #"^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+$"#, #"^(?:[A-Za-z]+|[0-9]+)$"#]
    return !exclusions.contains { matches(value, $0) } && classes(value) >= 3
  }
  public static func record(_ input: Record) -> Record {
    var record = input, count = 0
    func redact(_ value: String) -> String { let r = string(value); count += r.count; return r.text }
    let candidate = input.body.trimmingCharacters(in: .whitespacesAndNewlines)
    let password = input.source == "mac.clipboard" && clipboardPassword(candidate) ? candidate : nil
    func mainText(_ value: String) -> String {
      let clean = redact(value)
      guard let password else { return clean }
      let parts = clean.components(separatedBy: password); count += parts.count - 1
      return parts.joined(separator: "[已脱敏:密码]")
    }
    record.title = mainText(record.title); record.body = mainText(record.body)
    if var context = record.context {
      context.app = context.app.map(redact); context.window = context.window.map(redact)
      context.url = context.url.map(redact); context.chat = context.chat.map(redact)
      context.extra = context.extra?.mapValues { value in
        if case .string(let s) = value { return .string(redact(s)) }; return value
      }
      record.context = context
    }
    record.people = record.people?.map(redact)
    // source_ref 不参与界面展示，但也可能由来源填写成包含密码的 URL。
    record.source_ref = record.source_ref.map(redact)
    record.redactions = (record.redactions ?? 0) + count
    if count > 0 && record.sensitivity == "normal" { record.sensitivity = "redacted" }
    return record
  }
}
