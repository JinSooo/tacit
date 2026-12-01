import AppKit
import CollectorCore

/// 微信对话（默认关闭）：微信在前台时定期截它的窗口，只读聊天区，按版面拆成一条条消息。
/// 截图只在内存里，识别完就丢。每条消息按（会话、发送人、内容、最近的时间分隔）算指纹作 source_ref，
/// 中枢按 (source, source_ref) 去重；这里再留一份最近的指纹，避免同一屏反复发送。
/// 只记屏幕上看过的消息；没打开的会话、没往上翻的历史记不到。
final class WeChatCollector {
  static let bundleID = "com.tencent.xinWeChat"
  static let source = "mac.wechat"
  /// 同一窗口至少隔这么久才再截一次。
  static let interval: TimeInterval = 8

  private let device: String
  private let ocr: OCRReader
  private let send: ([Record]) -> Void
  private let queue = DispatchQueue(label: "tacit.wechat", qos: .utility)
  private let activityLock = NSLock()
  private var active = false
  private var generation = 0
  private var captureTask: Task<Void, Never>?
  // 以下只在 queue 上读写。
  private var seen: [String] = []
  private var seenSet: Set<String> = []
  /// 最近记下的消息，按（会话、发送人、时间分隔）分组，指纹没对上时比内容是否只差一两个字。
  private var recent: [String: [(chat: String, text: String)]] = [:]
  /// 同一个聊天名的几种读法合成一个（见 ChatNameResolver）。
  private var names = ChatNameResolver()
  private var running = false
  private var lastRun = Date.distantPast
  // 只在主线程读写，给"上次运行"用。
  private(set) var last: Date?
  private(set) var lastSummary = ""

  init(device: String, ocr: OCRReader, send: @escaping ([Record]) -> Void) {
    self.device = device; self.ocr = ocr; self.send = send
  }

  func setActive(_ value: Bool) {
    activityLock.withLock {
      guard active != value else { return }
      active = value
      generation += 1
      if !active {
        captureTask?.cancel()
        captureTask = nil
      }
    }
  }

  /// 在主线程调用（采集节拍里，微信在前台时）。
  func poll(pid: pid_t, frame: CGRect?) {
    let generation = activityLock.withLock { self.generation }
    queue.async { [self] in
      activityLock.lock()
      defer { activityLock.unlock() }
      guard active, self.generation == generation, !running,
            Date().timeIntervalSince(lastRun) >= Self.interval, ocr.granted else { return }
      running = true; lastRun = Date()
      captureTask = ocr.recognizeLines(pid: pid, frame: frame, windowRank: WeChatLayout.windowRank) { [self] lines, size, _, image in
        queue.async { [self] in
          defer { running = false }
          guard activityLock.withLock({ active && self.generation == generation }) else { return }
          let now = Date()
          let complete = image.map { WeChatShortBubbleOCR.supplement(lines, image: $0, size: size) } ?? lines
          let view = size.width > 0 ? WeChatLayout.parse(complete, width: size.width, height: size.height, image: image) : nil
          // 停用或暂停后丢弃仍在识字的帧，重开也不会把上一轮补发。
          activityLock.lock()
          defer { activityLock.unlock() }
          guard active, self.generation == generation else { return }
          captureTask = nil
          let fresh = view.map { records($0, now: now) } ?? []
          if !fresh.isEmpty { send(fresh) }
          DispatchQueue.main.async {
            self.activityLock.withLock {
              guard self.active, self.generation == generation else { return }
              self.last = now
              if let view, !fresh.isEmpty { self.lastSummary = "“\(view.chat)”新增 \(fresh.count) 条" }
              else { self.lastSummary = "" }
            }
          }
        }
      }
    }
  }

  /// 只在 queue 上调用。
  func records(_ read: WeChatView, now: Date) -> [Record] {
    let (chat, cluster) = names.resolve(read)
    var view = read
    if chat != read.chat {
      // 单聊里对方就是会话名，跟着一起改。
      if !view.isGroup { view.messages = view.messages.map { m in var m = m; if m.sender == read.chat { m.sender = chat }; return m } }
      view.chat = chat
    }
    var out: [Record] = []
    // 微信从上到下按时间排。漏了“昨天”的旧标签，即使下午再读，也不能晚于下方早晨的消息。
    var latest = now.addingTimeInterval(60)
    let dated = view.messages.reversed().compactMap { m -> (WeChatMessage, Date)? in
      guard let at = WeChatLayout.resolve(m.shownTime, now: now), at <= latest else { return nil }
      latest = at
      return (m, at)
    }
    let selected = read.sidebarName && chat == read.chat
    for (m, at) in dated.reversed() {
      // 已写过相同名字就跳过。首次核对出不同名字时允许写一条，中枢才能把旧写法关联起来。
      let local = WeChatLayout.fingerprint(chat: "#\(cluster)", message: m)
      let fp = WeChatLayout.fingerprint(chat: view.chat, message: m)
      guard !seenSet.contains(fp), selected || !seenSet.contains(local) else { continue }
      remember(local); remember(fp)
      let group = ["#\(cluster)", m.fromMe ? "\u{1}me" : (m.sender ?? ""), m.shownTime].joined(separator: "\u{0}")
      if recent[group, default: []].contains(where: { previous in
        (!selected || previous.chat == view.chat) && WeChatLayout.sameText(previous.text, m.text)
      }) { continue }
      recent[group, default: []].append((view.chat, m.text))
      if recent.count > 2000 { recent.removeAll() }
      let who = m.fromMe ? "我" : (m.sender ?? "")
      var extra: [String: ContextValue] = ["sender": .string(who), "from_me": .integer(m.fromMe ? 1 : 0), "group": .integer(view.isGroup ? 1 : 0)]
      extra["shown_time"] = .string(m.shownTime)
      if selected { extra["chat_name_source"] = .string("selected_row") }
      var record = Record(device: device, source: Self.source, kind: "event", start: at,
                          context: RecordContext(app: Self.bundleID, chat: view.chat, extra: extra),
                          title: Text.clamp("微信 · \(view.chat) · \(who)", 200), body: m.text,
                          capture: Capture(method: "ocr", confidence: 0.7), sourceRef: "fp:" + fp)
      let count = RecordRedaction.screenMarkerCount(m.text)
      if count > 0 { record.redactions = count; record.sensitivity = "redacted" }
      out.append(record)
    }
    return out
  }

  private func remember(_ fp: String) {
    guard seenSet.insert(fp).inserted else { return }
    seen.append(fp)
    if seen.count > 5000 { for old in seen.prefix(1000) { seenSet.remove(old) }; seen.removeFirst(1000) }
  }
}
