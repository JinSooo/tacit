import Foundation
import CryptoKit

/// 一次对前台窗口的观察。
public struct Observation {
  public var time: Date
  public var bundleID: String
  public var appName: String
  public var window: String
  public var url: String?
  public var lines: [String]
  /// 同一窗口中同一辅助功能位置的可编辑文字。
  public var editable: [[Int]: [String]]
  public var method: String   // "ax" | "ocr" | "none"

  public init(time: Date, bundleID: String, appName: String, window: String, url: String? = nil,
              lines: [String] = [], editable: [[Int]: [String]] = [:], method: String = "ax") {
    self.time = time; self.bundleID = bundleID; self.appName = appName; self.window = window
    self.url = url; self.lines = lines; self.editable = editable; self.method = method
  }

  /// 同一应用、同一窗口标题、同一 URL 算同一段。
  public var key: String { [bundleID, window, url ?? ""].joined(separator: "\u{1F}") }
}

/// 把连续的观察合并成活动片段（mac.screen 时段记录）。
/// 规则：换应用/窗口/URL、空闲超过 idleLimit、时长达到 maxSpan、缓冲正文超过 maxBody 的 4 倍时结束当前段。
/// 段结束时先脱敏，再按 maxBody 切成记录。
/// 切走后先把原段留住：切去的窗口不足 minSpan 就回来，算原段继续（插段本来就不写）；切去的窗口满 minSpan 才写出原段。
/// 否则短暂瞄一眼别的窗口会把同一个窗口拆成两条记录（2026-11-17 一天 105 对，2026-11-18 决定）。
public final class Segmenter {
  public struct Config {
    public var idleLimit: TimeInterval = 120
    public var maxSpan: TimeInterval = 3600
    public var maxBody = 100_000
    /// 快速切换时短于这个时长的前窗不写入。手动结束时仍可保留有内容的短段。
    public var minSpan: TimeInterval = 15
    public init() {}
  }

  fileprivate struct ScreenRead {
    let lines: [String]
    let editable: [[Int]: [String]]
    let privateLines: Set<SHA256.Digest>

    init(lines: [String], editable: [[Int]: [String]]) {
      func needsScan(_ rows: [String]) -> Bool {
        rows.contains { $0.contains("PRIVATE KEY-----") || $0.contains("\n") }
      }
      guard needsScan(lines) || editable.values.contains(where: needsScan) else {
        self.lines = lines
        self.editable = editable
        self.privateLines = []
        return
      }
      let positions = editable.keys.sorted { $0.lexicographicallyPrecedes($1) }
      let fields = [lines] + positions.map { editable[$0]! }
      let flattened = fields.map { $0.flatMap { $0.components(separatedBy: "\n") } }
      let (safeRows, privateLines) = RecordRedaction.screenRead(flattened.flatMap { $0 })
      var remaining = safeRows[...]
      let sanitized = flattened.map { rows in
        let field = remaining.prefix(rows.count).filter { !$0.isEmpty }
        remaining.removeFirst(rows.count)
        return field
      }
      self.lines = sanitized[0]
      self.editable = Dictionary(uniqueKeysWithValues: zip(positions, sanitized.dropFirst()))
      self.privateLines = privateLines
    }
  }

  struct Current {
    var id = UUID()
    var key: String
    var start: Date
    var last: Date
    var bundleID: String
    var appName: String
    var window: String
    var url: String?
    var lines: [String] = []
    var seen = Set<String>()
    var privateLines = Set<SHA256.Digest>()
    var editable: [[Int]: [String]] = [:]
    var bufferedChars = 0
    var methods: Set<String> = []

    private static func size(_ lines: [String]) -> Int {
      lines.reduce(0) { $0 + $1.unicodeScalars.count + 1 }
    }

    mutating func hidePrivateLines(_ digests: Set<SHA256.Digest>) {
      let new = digests.subtracting(privateLines)
      guard !new.isEmpty else { return }
      privateLines.formUnion(new)
      // A footer can identify a line that an earlier read saw by itself.
      func hides(_ line: String) -> Bool {
        RecordRedaction.screenPrivateLineDigest(line).map(new.contains) ?? false
      }
      lines.removeAll(where: hides)
      seen = Set(lines)
      editable = editable.mapValues { $0.filter { !hides($0) } }.filter { !$0.value.isEmpty }
      bufferedChars = Self.size(lines) + editable.values.reduce(0) { $0 + Self.size($1) }
    }

    fileprivate mutating func append(_ read: ScreenRead, method: String) {
      hidePrivateLines(read.privateLines)
      let hidden = privateLines
      func keeps(_ line: String) -> Bool {
        guard !hidden.isEmpty, let digest = RecordRedaction.screenPrivateLineDigest(line) else { return true }
        return !hidden.contains(digest)
      }
      for line in read.lines where keeps(line) && seen.insert(line).inserted {
        lines.append(line)
        bufferedChars += line.unicodeScalars.count + 1
        methods.insert(method)
      }
      for (position, rows) in read.editable {
        if let previous = editable.removeValue(forKey: position) { bufferedChars -= Self.size(previous) }
        let latest = rows.filter(keeps)
        if !latest.isEmpty {
          editable[position] = latest
          bufferedChars += Self.size(latest)
        }
      }
    }
  }

  public let device: String
  public var config: Config
  var current: Current?
  /// 切走后暂留的上一段，等切去的窗口满 minSpan 或空闲超时再写出。
  var held: Current?

  public init(device: String, config: Config = Config()) {
    self.device = device; self.config = config
  }

  public var currentKey: String? { current?.key }
  public var currentID: UUID? { current?.id }

  public func observe(_ observation: Observation) -> [Record] {
    var o = observation
    if !ScreenTextPolicy.keepsText(bundleID: o.bundleID) {
      o.url = nil
      o.lines = []
      o.editable = [:]
    }
    let read = ScreenRead(lines: o.lines, editable: o.editable)
    if current?.key == o.key { current?.hidePrivateLines(read.privateLines) }
    if held?.key == o.key { held?.hidePrivateLines(read.privateLines) }
    var out: [Record] = []
    if let h = held {
      let detour = current.map { ($0.key == o.key ? o.time : $0.last).timeIntervalSince($0.start) } ?? 0
      if detour >= config.minSpan || o.time.timeIntervalSince(h.last) > config.idleLimit { out += emit(h); held = nil }
    }
    if let c = current {
      let stale = o.time.timeIntervalSince(c.last) > config.idleLimit
      if c.key != o.key && !stale {
        current = nil
        if let h = held, h.key == o.key { current = h; held = nil }
        else if c.last.timeIntervalSince(c.start) >= config.minSpan { held = c }
        // 不足 minSpan 的插段不写，暂留的原段继续等。
      } else if stale || o.time.timeIntervalSince(c.start) >= config.maxSpan {
        out += close(switching: c.key != o.key)
      }
    }
    if current == nil { current = begin(o) }
    current!.last = o.time
    out += append(read, method: o.method)
    return out
  }

  /// OCR 是异步的，结果只能写入发起识字的那一段。
  public func appendIfCurrent(key: String, segmentID: UUID, lines: [String], method: String) -> [Record] {
    guard let c = current, c.key == key, c.id == segmentID,
          ScreenTextPolicy.keepsText(bundleID: c.bundleID) else { return [] }
    return append(ScreenRead(lines: lines, editable: [:]), method: method)
  }

  /// 空闲、锁屏、暂停、退出时调用。
  public func flush() -> [Record] {
    let earlier = held.map { emit($0) } ?? []
    held = nil
    return earlier + close()
  }

  func begin(_ o: Observation) -> Current {
    Current(key: o.key, start: o.time, last: o.time, bundleID: o.bundleID, appName: o.appName,
            window: o.window, url: o.url)
  }

  private func append(_ read: ScreenRead, method: String) -> [Record] {
    current?.append(read, method: method)
    // 正文末尾没有换行。正文和私钥正文的指纹均有缓冲上限。
    let cap = min(max(1, config.maxBody), Int.max / 4) * 4
    guard let c = current, c.bufferedChars - 1 > cap || c.privateLines.count > cap / SHA256.Digest.byteCount else { return [] }
    current = Current(key: c.key, start: c.last, last: c.last, bundleID: c.bundleID,
                      appName: c.appName, window: c.window, url: c.url)
    return emit(c)
  }

  func close(switching: Bool = false) -> [Record] {
    guard let c = current else { return [] }
    current = nil
    return emit(c, switching: switching)
  }

  func emit(_ c: Current, switching: Bool = false) -> [Record] {
    let duration = c.last.timeIntervalSince(c.start)
    if duration < config.minSpan && (switching || (c.lines.isEmpty && c.editable.isEmpty)) { return [] }
    var lines = c.lines, seen = c.seen
    for position in c.editable.keys.sorted(by: { $0.lexicographicallyPrecedes($1) }) {
      for line in c.editable[position] ?? [] where seen.insert(line).inserted { lines.append(line) }
    }
    let (body, replacements) = RecordRedaction.screenBody(lines.joined(separator: "\n"))
    // 只要有 OCR 参与就标 ocr：这段文字可能有识别错误，下游要知道。
    let usedOCR = c.methods.contains("ocr")
    let windowName = c.window.isEmpty ? "无标题" : c.window

    let scalars = body.unicodeScalars
    var start = scalars.startIndex, remaining = replacements[...]
    var records: [Record] = []
    repeat {
      var end = scalars.index(start, offsetBy: max(1, config.maxBody), limitedBy: scalars.endIndex) ?? scalars.endIndex
      if end < scalars.endIndex, scalars[end] != "\n",
         let newline = scalars[start..<end].lastIndex(of: "\n"), newline > start {
        end = newline
      }
      var redactions = 0
      while let replacement = remaining.first, replacement.lowerBound < end {
        if end < replacement.upperBound {
          if replacement.lowerBound > start { end = replacement.lowerBound; break }
          end = replacement.upperBound
        }
        redactions += 1
        remaining.removeFirst()
      }
      var record = Record(
        device: device, source: "mac.screen", kind: "span", start: c.start, end: c.last,
        context: RecordContext(app: c.bundleID, window: c.window.isEmpty ? nil : c.window, url: c.url),
        // 时长由起止时间表达，网页单独显示，不重复写进标题。
        title: "\(c.appName) · \(windowName)", body: String(body[start..<end]),
        capture: Capture(method: usedOCR ? "ocr" : "ax", confidence: usedOCR ? 0.7 : nil)
      )
      if redactions > 0 { record.redactions = redactions; record.sensitivity = "redacted" }
      records.append(record)
      start = end < scalars.endIndex && scalars[end] == "\n" ? scalars.index(after: end) : end
    } while start < scalars.endIndex
    return records
  }
}
