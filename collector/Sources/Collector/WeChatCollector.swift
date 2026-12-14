import AppKit
import CollectorCore

/// 微信对话（默认关闭）：读微信提供给读屏软件的文字，按行拆成一条条消息，后台也能读；读不到时，
/// 微信在最前面就截图识字。截图只在内存里，用完就丢。每条消息按（会话、发送人、内容、所属的时间分隔）算指纹作 source_ref，
/// 中枢按 (source, source_ref) 去重；这里再留一份最近的指纹，避免同一屏反复发送。
/// 只记正打开的聊天；没打开的会话、没往上翻的历史记不到。
final class WeChatCollector {
  static let bundleID = "com.tencent.xinWeChat"
  static let source = "mac.wechat"
  /// 截图识字至少隔这么久。
  private static let ocrInterval: TimeInterval = 8
  private static let ocrRepeatWindow: TimeInterval = 30
  /// 微信不在最前面时，至少隔这么久才再读一次。
  private static let backgroundInterval: TimeInterval = 15

  private let device: String
  private let ocr: OCRReader
  private let recentReads: WeChatRecentReads?
  private let send: ([Record]) -> Void
  private let queue = DispatchQueue(label: "tacit.wechat", qos: .utility)
  private let activityLock = NSLock()
  private var active = false
  private var generation = 0
  private var captureTask: Task<Void, Never>?
  // 以下只在 queue 上读写。
  private var seen: [String] = []
  private var seenSet: Set<String> = []
  private struct RecentMessage {
    let chat: String
    let fingerprint: String
    let text: String
    var lastSeen: Date
  }
  /// 最近记下的消息，按（会话、发送人、时间分隔）分组。
  private var recent: [String: [RecentMessage]] = [:]
  /// 同一个聊天名的几种读法合成一个（见 ChatNameResolver）。
  private var names = ChatNameResolver()
  private var times = WeChatTimes()
  private var speakers = WeChatSpeakers()
  private var lastPage: (pid: pid_t, page: WeChatPage)?
  private var axChats: [CGWindowID: (name: String, isGroup: Bool)] = [:]
  /// 正在截图，这时不再截第二张。
  private var running = false
  private var lastRead = Date.distantPast
  private var lastOCR = Date.distantPast
  private var frontSince: Date?
  /// 还分不清谁说的这一页截过几次图。画面没变就不一直截。
  private var looked: (front: Bool, count: Int)?
  // 只在主线程读写，给"上次运行"用。
  private(set) var last: Date?
  private(set) var lastSummary = ""

  init(device: String, ocr: OCRReader, recentReads: WeChatRecentReads? = nil, send: @escaping ([Record]) -> Void) {
    self.device = device; self.ocr = ocr; self.recentReads = recentReads; self.send = send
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

  /// 在主线程调用（采集节拍里）。
  func poll(pid: pid_t, front: Bool) {
    let generation = activityLock.withLock { self.generation }
    queue.async { [self] in
      let cpu = CPUMeter.now(); defer { CPUMeter.add("wechat", since: cpu) }
      let now = Date()
      frontSince = front ? frontSince ?? now : nil
      guard isCurrent(generation), front || now.timeIntervalSince(lastRead) >= Self.backgroundInterval else { return }
      lastRead = now
      switch settled(pid: pid) {
      case .idle: break
      case .page(let page):
        // 刚切到最前面，或者被看图窗口盖住时，聊天画面可能还没重画。
        let live = page.isMain && frontSince.map { now.timeIntervalSince($0) >= 2 } ?? false
        follow(page, pid: pid, front: front, live: live, generation: generation)
      case .shell:
        guard front, !running, ocr.granted, now.timeIntervalSince(lastOCR) >= Self.ocrInterval else { return }
        lastOCR = now
        recognize(pid: pid, generation: generation)
      }
    }
  }

  /// 内容变了就隔一会儿再读一次，两次一样才用：来新消息时，气泡、会话行和画面不是同时更新的。
  private func settled(pid: pid_t) -> WeChatPage.Read {
    let read = WeChatAXElement.read(pid: pid)
    guard case .page(let page) = read, lastPage?.pid != pid || lastPage?.page != page else { return read }
    Thread.sleep(forTimeInterval: 0.3)
    guard WeChatAXElement.read(pid: pid) == read else { return .idle }
    // 微信重开过，列表的序号从头算。
    if lastPage?.pid != pid {
      speakers = WeChatSpeakers()
      axChats.removeAll()
    }
    let windows = Self.windows(pid: pid)
    axChats = axChats.filter { entry in windows.contains { $0.id == entry.key } }
    if let id = Self.windowID(in: windows, frame: page.window) { axChats[id] = (page.chat, page.isGroup) }
    lastPage = (pid, page)
    looked = nil
    return read
  }

  private func isCurrent(_ generation: Int) -> Bool { activityLock.withLock { active && self.generation == generation } }

  /// 分得清的先记下，有分不清谁说的才截一次图。
  private func follow(_ page: WeChatPage, pid: pid_t, front: Bool, live: Bool, generation: Int) {
    let (view, complete) = speakers.view(page)
    deliver(view, list: page.list, method: "ax", generation: generation)
    let tries = looked.map { $0.front == front ? $0.count : 0 } ?? 0
    guard !complete, !running, tries < 3, ocr.granted else { return }
    looked = (front, tries + 1)
    running = true
    hold(ocr.capture(pid: pid, frame: page.window) { [self] shot in
      queue.async { [self] in
        defer { running = false }
        guard isCurrent(generation) else { return }
        guard let shot, shot.window.integral == page.window.integral, let image = page.crop(shot.image),
              case .page(let after) = WeChatAXElement.read(pid: pid), after == page,
              let lines = try? OCRReader.lines(in: image, size: page.area.size) else { return }
        speakers.learn(page, after: after, image: image, lines: lines, live: live)
        deliver(speakers.view(after).view, list: after.list, method: "ax", generation: generation)
      }
    }, generation: generation)
  }

  /// 读不到文字时截图识字。
  private func recognize(pid: pid_t, generation: Int) {
    running = true
    let known = lastPage?.pid == pid ? axChats : [:]
    hold(Task.detached(priority: .utility) { [self] in
      let windows = known.isEmpty ? [] : Self.windows(pid: pid)
      let shot = try? await ocr.capture(pid: pid, frame: nil, windowRank: WeChatLayout.windowRank)
      let lines = shot.flatMap { try? OCRReader.lines(in: $0.image, size: $0.window.size) }
      queue.async { [self] in
        defer { running = false }
        guard isCurrent(generation) else { return }
        var view: WeChatView?
        if let shot, let lines {
          let size = shot.window.size
          let complete = WeChatShortBubbleOCR.supplement(lines, image: shot.image, size: size)
          // 通过窗口位置核对截图前后的窗口编号，有重叠或换了窗口就不用旧名字。
          let axChat: (name: String, isGroup: Bool)? = Self.windowID(in: windows, frame: shot.window).flatMap { id in
            guard Self.windowID(in: Self.windows(pid: pid), frame: shot.window) == id,
                  let chat = known[id], let latest = axChats[id],
                  chat.name == latest.name, chat.isGroup == latest.isGroup else { return nil }
            return chat
          }
          view = WeChatLayout.parse(complete, width: size.width, height: size.height, image: shot.image, axChat: axChat)
        }
        deliver(view, list: nil, method: "ocr", generation: generation)
      }
    }, generation: generation)
  }

  private static func windows(pid: pid_t) -> [(id: CGWindowID, frame: CGRect)] {
    let windows = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]] ?? []
    return windows.compactMap { window in
      guard window[kCGWindowOwnerPID as String] as? pid_t == pid,
            window[kCGWindowLayer as String] as? Int == 0,
            let id = window[kCGWindowNumber as String] as? CGWindowID,
            let bounds = window[kCGWindowBounds as String] as? [String: Any],
            let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
      return (id, frame.integral)
    }
  }

  private static func windowID(in windows: [(id: CGWindowID, frame: CGRect)], frame: CGRect) -> CGWindowID? {
    let matches = windows.filter { $0.frame == frame.integral }
    return matches.count == 1 ? matches.first?.id : nil
  }

  /// 停用时取消还没截完的图。
  private func hold(_ task: Task<Void, Never>, generation: Int) {
    activityLock.withLock {
      if active, self.generation == generation { captureTask = task } else { task.cancel() }
    }
  }

  private func deliver(_ view: WeChatView?, list: WeChatListRow?, method: String, generation: Int) {
    let now = Date()
    // 停用或暂停后丢弃还没处理完的一页，重开也不会把上一轮补发。
    activityLock.lock()
    defer { activityLock.unlock() }
    guard active, self.generation == generation else { return }
    let fresh = view.map { records($0, now: now, list: list, method: method) } ?? []
    if !fresh.isEmpty { send(fresh) }
    DispatchQueue.main.async { [self] in
      activityLock.withLock {
        guard active, self.generation == generation else { return }
        last = now
        if let view, !fresh.isEmpty { lastSummary = "“\(view.chat)”新增 \(fresh.count) 条" } else { lastSummary = "" }
      }
    }
  }

  /// 只在 queue 上调用。
  func records(_ read: WeChatView, now: Date, list: WeChatListRow? = nil, method: String = "ocr") -> [Record] {
    let (chat, cluster) = method == "ax" || read.axName ? (read.chat, names.exact(read.chat)) : names.resolve(read)
    var view = read
    if chat != read.chat {
      // 单聊里对方就是会话名，跟着一起改。
      if !view.isGroup { view.messages = view.messages.map { m in var m = m; if m.sender == read.chat { m.sender = chat }; return m } }
      view.chat = chat
    }
    var out: [Record] = []
    let selected = read.sidebarName && chat == read.chat
    let screenshot = method == "ocr"
    let rows = times.date(view, chat: cluster, now: now, list: list, screenshot: screenshot).map { dated in
      let separator = WeChatLayout.minute(dated.separator)
      let local = WeChatLayout.fingerprint(chat: "#\(cluster)", message: dated.message, separator: separator)
      return (dated: dated, separator: separator, local: local)
    }
    // 同屏还有原句时，它身边的近似句是另一条；每条旧消息也最多解释这一屏的一个气泡。
    var used = Set(rows.map(\.local))
    for (dated, separator, local) in rows {
      let m = dated.message
      // 已写过相同名字就跳过。首次核对出不同名字时允许写一条，中枢才能把旧写法关联起来。
      let fp = WeChatLayout.fingerprint(chat: view.chat, message: m, separator: separator)
      let group = ["#\(cluster)", m.fromMe ? "\u{1}me" : (m.sender ?? ""), separator].joined(separator: "\u{0}")
      if seenSet.contains(fp) || (!selected && seenSet.contains(local)) {
        if let i = recent[group]?.lastIndex(where: { $0.fingerprint == local }) { recent[group]?[i].lastSeen = now }
        continue
      }
      if screenshot, let candidates = recent[group] {
        let matches = candidates.indices.filter { i in
          let previous = candidates[i]
          return !used.contains(previous.fingerprint) && (!selected || previous.chat == view.chat)
            && (0...Self.ocrRepeatWindow).contains(now.timeIntervalSince(previous.lastSeen))
            && WeChatLayout.sameRecentOCRText(previous.text, m.text)
        }
        if matches.count == 1, let i = matches.first {
          recent[group]?[i].lastSeen = now
          used.insert(candidates[i].fingerprint)
          continue
        }
      }
      remember(local); remember(fp)
      let message = RecentMessage(chat: view.chat, fingerprint: local, text: m.text, lastSeen: now)
      if let i = recent[group]?.firstIndex(where: { $0.fingerprint == local }) { recent[group]?[i] = message }
      else { recent[group, default: []].append(message) }
      if recent.count > 2000 { recent.removeAll() }
      recentReads?.add(chat: view.chat, text: m.text, fromMe: m.fromMe)
      let who = m.fromMe ? "我" : (m.sender ?? "")
      var extra: [String: ContextValue] = ["sender": .string(who), "from_me": .integer(m.fromMe ? 1 : 0), "group": .integer(view.isGroup ? 1 : 0)]
      extra["shown_time"] = .string(m.shownTime)
      if selected { extra["chat_name_source"] = .string("selected_row") }
      var record = Record(device: device, source: Self.source, kind: "event", start: dated.at,
                          context: RecordContext(app: Self.bundleID, chat: view.chat, extra: extra),
                          title: Text.clamp("微信 · \(view.chat) · \(who)", 200), body: m.text,
                          capture: Capture(method: method, confidence: screenshot ? 0.7 : nil), sourceRef: "fp:" + fp)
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
