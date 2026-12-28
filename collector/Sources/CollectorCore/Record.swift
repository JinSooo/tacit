import Foundation

// 与 schema/record.schema.json 对应的子集；采集端只产出这些字段。

public enum ContextValue: Codable, Equatable {
  case string(String)
  case integer(Int64)

  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if let n = try? c.decode(Int64.self) { self = .integer(n) }
    else { self = .string(try c.decode(String.self)) }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .string(let s): try c.encode(s)
    case .integer(let n): try c.encode(n)
    }
  }
}

public struct RecordContext: Codable, Equatable {
  public var app: String?
  public var window: String?
  public var url: String?
  /// 会话名（微信等聊天）。中枢按它把记录切成按会话的片段。
  public var chat: String?
  public var extra: [String: ContextValue]?
  public init(app: String? = nil, window: String? = nil, url: String? = nil, chat: String? = nil,
              extra: [String: ContextValue]? = nil) {
    self.app = app; self.window = window; self.url = url; self.chat = chat
    self.extra = extra
  }
}

public struct Capture: Codable, Equatable {
  public var method: String
  public var confidence: Double?
  public init(method: String, confidence: Double? = nil) { self.method = method; self.confidence = confidence }
}

public struct Record: Codable, Equatable {
  public var id: String
  public var schema: Int
  public var device: String
  public var source: String
  public var source_ref: String?
  public var people: [String]?
  public var kind: String
  public var t_start: String
  public var t_end: String?
  public var context: RecordContext?
  public var title: String
  public var body: String
  public var capture: Capture
  public var sensitivity: String
  public var redactions: Int?

  public init(device: String, source: String, kind: String, start: Date, end: Date? = nil,
              context: RecordContext?, title: String, body: String, capture: Capture,
              sourceRef: String? = nil, people: [String]? = nil) {
    self.id = ULID.make(start)
    self.schema = 1
    self.device = device
    self.source = source
    self.source_ref = sourceRef
    self.people = people
    self.kind = kind
    self.t_start = LocalTime.iso(start)
    self.t_end = end.map { LocalTime.iso($0) }
    self.context = context
    self.title = Text.clamp(title, 200)
    self.body = body
    self.capture = capture
    self.sensitivity = "normal"
  }
}

public enum ULID {
  static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
  // 同一毫秒内按生成顺序递增（monotonic ULID），按 id 排序取"最新"时不会排反。
  // 按时间记住最近一次的随机部分：用记录开始时间和当前时间交替生成时也能各自递增。
  nonisolated(unsafe) private static var recent: [UInt64: [Int]] = [:]
  nonisolated(unsafe) private static var order: [UInt64] = []
  private static let lock = NSLock()

  public static func make(_ date: Date = Date()) -> String {
    let time = UInt64(max(0, date.timeIntervalSince1970 * 1000))
    lock.lock(); defer { lock.unlock() }
    var rand: [Int]
    if let last = recent[time] {
      rand = last
      var i = rand.count - 1
      while i >= 0 && rand[i] == 31 { rand[i] = 0; i -= 1 }
      precondition(i >= 0, "同一毫秒内的 ULID 用尽")
      rand[i] += 1
    } else {
      rand = (0..<16).map { _ in Int.random(in: 0..<32) }
      rand[0] %= 16
    }
    // 最近用过的时间排到最后，淘汰最久没用的。
    if recent.updateValue(rand, forKey: time) != nil { order.removeAll { $0 == time } }
    order.append(time)
    if order.count > 256 { recent.removeValue(forKey: order.removeFirst()) }
    var t = time
    var ts = [Character](repeating: "0", count: 10)
    for i in (0..<10).reversed() { ts[i] = alphabet[Int(t % 32)]; t /= 32 }
    return String(ts) + String(rand.map { alphabet[$0] })
  }
}

public enum LocalTime {
  private static let lock = NSLock()
  private static let formatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  /// RFC 3339，带本地时区偏移，例如 2026-11-08T14:02:10+08:00
  public static func iso(_ date: Date, timeZone: TimeZone = .current) -> String {
    // 每次读聊天都要逐行格式化时间。重复设置同一时区也会让 Foundation 重建格式器。
    lock.withLock {
      if formatter.timeZone != timeZone { formatter.timeZone = timeZone }
      return formatter.string(from: date)
    }
  }

  /// 只认 `YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM)`；其他写法返回 nil 交给格式器。
  /// ISO8601DateFormatter 解析一次约 36µs，采集端扫描对话时每个时间戳都要解析，会拖慢音频队列。
  static func fastRFC3339(_ text: String) -> Date? {
    let b = Array(text.utf8)
    func num(_ i: Int, _ n: Int) -> Int? {
      guard i + n <= b.count else { return nil }
      var v = 0
      for c in b[i..<(i + n)] { guard c >= 48 && c <= 57 else { return nil }; v = v * 10 + Int(c - 48) }
      return v
    }
    guard b.count >= 20, b[4] == 45, b[7] == 45, b[10] == 84, b[13] == 58, b[16] == 58,
          let y = num(0, 4), let mo = num(5, 2), let d = num(8, 2), let h = num(11, 2), let mi = num(14, 2), let s = num(17, 2),
          y >= 1900, (1...12).contains(mo), d >= 1, h < 24, mi < 60, s < 60 else { return nil }
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)
    guard d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] else { return nil }
    var i = 19, fraction = 0.0
    if b[i] == 46 {
      var scale = 0.1; i += 1; let start = i
      while i < b.count, b[i] >= 48 && b[i] <= 57 { fraction += Double(b[i] - 48) * scale; scale /= 10; i += 1 }
      guard i > start else { return nil }
    }
    guard i < b.count else { return nil }
    var offset = 0
    if b[i] == 90 { i += 1 }
    else if b[i] == 43 || b[i] == 45, i + 6 == b.count, b[i + 3] == 58, let oh = num(i + 1, 2), let om = num(i + 4, 2), oh < 24, om < 60 {
      offset = (oh * 3600 + om * 60) * (b[i] == 43 ? 1 : -1); i += 6
    } else { return nil }
    guard i == b.count else { return nil }
    // 公历日期转 Unix 天数（Howard Hinnant 的 days_from_civil）。
    let yy = mo <= 2 ? y - 1 : y
    let era = (yy >= 0 ? yy : yy - 399) / 400, yoe = yy - era * 400
    let doy = (153 * (mo > 2 ? mo - 3 : mo + 9) + 2) / 5 + d - 1
    let days = era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468
    return Date(timeIntervalSince1970: Double(days * 86400 + h * 3600 + mi * 60 + s - offset) + fraction)
  }
}

public enum Text {
  /// 文本区兜底取尾部时同样不能留下凭据尾巴。
  public static func captureSuffix(_ text: String, limit: Int) -> String {
    guard text.count > limit else { return text }
    var start = text.index(text.endIndex, offsetBy: -max(0, limit))
    let ascii: (Character) -> Bool = { c in c.unicodeScalars.allSatisfy { $0.value > 32 && $0.value < 127 } }
    if start > text.startIndex, ascii(text[text.index(before: start)]) {
      while start < text.endIndex, ascii(text[start]) { start = text.index(after: start) }
    }
    if let re = try? NSRegularExpression(pattern: "-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----") {
      for match in re.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
        guard let begin = Range(match.range, in: text), let kind = Range(match.range(at: 1), in: text), begin.lowerBound < start else { continue }
        guard let end = text[begin.upperBound...].range(of: "-----END \(text[kind])-----") else { return "" }
        if end.upperBound > start { start = end.upperBound }
      }
    }
    return String(text[start...])
  }
  /// 采集截断不保留半个 ASCII 凭据或没有尾标记的私钥块；完整值仍由入库规则脱敏。
  public static func capturePrefix(_ text: String, limit: Int, suffix: String = "…[已截断]") -> String {
    guard text.count > limit else { return text }
    var end = text.index(text.startIndex, offsetBy: max(0, limit))
    let asciiToken: (Character) -> Bool = { c in c.unicodeScalars.allSatisfy { $0.value > 32 && $0.value < 127 } }
    if end < text.endIndex, asciiToken(text[end]) {
      while end > text.startIndex, asciiToken(text[text.index(before: end)]) { end = text.index(before: end) }
    }
    let prefix = String(text[..<end])
    if let re = try? NSRegularExpression(pattern: "-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----"),
       let match = re.matches(in: prefix, range: NSRange(prefix.startIndex..., in: prefix)).last,
       let kindRange = Range(match.range(at: 1), in: prefix), let begin = Range(match.range, in: prefix),
       prefix[begin.upperBound...].range(of: "-----END \(prefix[kindRange])-----") == nil {
      return String(prefix[..<begin.lowerBound]) + suffix
    }
    return prefix + suffix
  }

  /// 压成一行并按字符数截断。
  public static func clamp(_ s: String, _ max: Int) -> String {
    let one = s.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
    let v = one.isEmpty ? "（无标题）" : one
    return v.count <= max ? v : capturePrefix(v, limit: max - 1, suffix: "…")
  }

  /// 拆成去掉首尾空白的非空行。
  public static func lines(_ s: String) -> [String] {
    s.split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }
  }

  public static func duration(_ seconds: TimeInterval) -> String {
    let s = Int(seconds.rounded())
    if s < 60 { return "\(s) 秒" }
    if s < 3600 { return "\(s / 60) 分钟" }
    let m = (s % 3600) / 60
    return m == 0 ? "\(s / 3600) 小时" : "\(s / 3600) 小时 \(m) 分钟"
  }
}
