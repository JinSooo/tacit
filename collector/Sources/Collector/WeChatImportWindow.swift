import AppKit
import AudioStore
import CollectorCore
import CryptoKit
import SwiftUI

@MainActor final class WeChatImportWindow: NSObject, NSWindowDelegate {
  enum State {
    case loading, notChat, onlyMedia, form(WeChatImportForm), saving, saved(WeChatImportCounts)
    case incomplete(WeChatImportSave, persistedIDs: Set<String>)
  }

  private(set) var state: State = .loading { didSet { publish() } }
  private var surface: NSHSurface?
  private var ticket = 0
  private var window: NSPanel?
  private var ready = false
  private var pending: [[WeChatForwardMessage]?] = []
  private var reading = 0
  private let archiveReader = WeChatImportArchiveReader()
  private var memory: WeChatImportMemory?
  private let memoryFile: WeChatImportMemoryFile
  private let device: String
  private let recentReads: () -> [WeChatRecentReads.Entry]
  private let enqueue: ([Record], _ retrying: Bool, @escaping (Set<String>) -> Void) -> Void

  init(dataDirectory: URL, device: String, recentReads: @escaping () -> [WeChatRecentReads.Entry] = { [] },
       memoryKey: @escaping () throws -> SymmetricKey = AudioStore.loadKey,
       enqueue: @escaping ([Record], _ retrying: Bool, @escaping (Set<String>) -> Void) -> Void) {
    self.memoryFile = WeChatImportMemoryFile(directory: dataDirectory, key: memoryKey)
    self.device = device
    self.recentReads = recentReads
    self.enqueue = enqueue
  }

  var hasPending: Bool { reading > 0 || !pending.isEmpty }

  func receive(_ urls: [URL]) {
    if let window, ready {
      window.makeKeyAndOrderFront(nil)
      NSApp.activate()
    }
    reading += urls.count
    archiveReader.read(urls) { [weak self] messages in
      guard let self else { return }
      self.reading -= 1
      self.pending.append(messages)
      self.presentNext()
    }
  }

  func start() {
    ready = true
    presentNext()
  }

  private func presentNext() {
    guard ready, window == nil, !pending.isEmpty else { return }
    if case .saving = state { return }
    let messages = pending.removeFirst()
    state = .loading
    ticket += 1
    let next = NSHSurface(params: NSHDialog.parameters("wechat"), control: { _ in AnyView(EmptyView()) }) { [weak self] name, args in
      guard let self else { throw NSHFailure.cancelled }
      try self.handle(name, args)
      return nil
    }
    surface = next
    let panel = NSPanel(contentRect: .init(x: 0, y: 0, width: Self.width, height: 156),
                        styleMask: [.titled, .closable], backing: .buffered, defer: false)
    panel.appearance = ViewerAppearance.saved(in: .standard).windowAppearance
    panel.contentView = next.view
    panel.title = L10n.text(zh: "微信聊天记录", en: "WeChat chat history")
    panel.titleVisibility = .hidden
    panel.titlebarAppearsTransparent = true
    panel.titlebarSeparatorStyle = .none
    // The transparent title bar shows the window background; paper keeps it one surface with the content.
    panel.backgroundColor = NSColor(Palette.paper)
    panel.isReleasedWhenClosed = false
    // Panels hide when their app deactivates. Tacit has no Dock icon to bring this one back,
    // so it stays visible while the user looks things up in WeChat.
    panel.hidesOnDeactivate = false
    panel.delegate = self
    window = panel
    panel.center()
    panel.makeKeyAndOrderFront(nil)
    NSApp.activate()
    Task { @MainActor [weak self, weak panel] in
      guard let self, let panel, self.window === panel else { return }
      self.show(messages)
    }
  }

  private func show(_ messages: [WeChatForwardMessage]?) {
    let remembered = memory ?? memoryFile.load()
    memory = remembered
    switch WeChatImportDecision(messages: messages, memory: remembered, reads: recentReads()) {
    case .notChat: state = .notChat
    case .onlyMedia: state = .onlyMedia
    case .form(let form): state = .form(form)
    case .autoSave(let form): persist(form)
    case .saved(let counts): showReceipt(counts)
    }
  }

  func choose(_ choice: WeChatImportMemory.Choice) {
    guard case .form(var form) = state else { return }
    form.choice = choice
    state = .form(form)
  }

  func rename(_ name: String) {
    guard case .form(var form) = state else { return }
    form.enteredName = name
    state = .form(form)
  }

  func save() {
    guard case .form(let form) = state, form.canSave else { return }
    persist(form)
  }

  private func persist(_ form: WeChatImportForm) {
    persist(WeChatImportSave(form: form, name: form.chatName(suggested: Self.suggestedName(form)), device: device))
  }

  func retry() {
    guard case .incomplete(let save, let persistedIDs) = state else { return }
    persist(save, persistedIDs: persistedIDs, retrying: true)
  }

  private func persist(_ save: WeChatImportSave, persistedIDs: Set<String> = [], retrying: Bool = false) {
    state = .saving
    enqueue(save.remainingRecords(persistedIDs: persistedIDs), retrying) { [weak self] confirmedIDs in
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        let confirmed = persistedIDs.union(confirmedIDs)
        let updated = save.memory(persistedIDs: confirmed)
        self.memory = updated
        try? self.memoryFile.save(updated)
        let counts = save.receipt(persistedIDs: confirmed)
        if counts.saved == save.records.count {
          self.showReceipt(counts)
        } else if self.window == nil {
          self.state = .loading
          self.presentNext()
        } else {
          self.state = .incomplete(save, persistedIDs: confirmed)
            }
      }
    }
  }

  private func showReceipt(_ counts: WeChatImportCounts) {
    state = .saved(counts)
    guard let panel = window else { presentNext(); return }
    Task { @MainActor [weak self, weak panel] in
      try? await Task.sleep(for: .milliseconds(1200))
      guard let self, let panel, self.window === panel else { return }
      self.close()
    }
  }

  func close() { window?.close() }

  func windowWillClose(_ notification: Notification) {
    guard notification.object as? NSWindow === window else { return }
    surface?.stop()
    surface = nil
    window = nil
    if case .saving = state { } else { state = .loading }
    DispatchQueue.main.async { [weak self] in self?.presentNext() }
  }

  static let width: CGFloat = 460

  /// Send speaker labels and counts, never the messages, file URL or import memory.
  func publish() {
    guard let surface else { return }
    var view: NSHSurface.Object = ["ticket": ticket]
    if WindowVisibility.sessionLocked {
      view["state"] = "loading"
    } else {
      switch state {
      case .notChat: view["state"] = "notChat"
      case .onlyMedia: view["state"] = "onlyMedia"
      case .loading: view["state"] = "loading"
      case .saving: view["state"] = "saving"
      case .form(let form):
        let speakers = form.batch.speakers
        let dates = form.batch.messages.map(\.time)
        view["state"] = "form"
        view["count"] = dates.count
        view["first"] = (dates.min() ?? .now).timeIntervalSince1970 * 1000
        view["last"] = (dates.max() ?? .now).timeIntervalSince1970 * 1000
        if form.asksWho {
          view["speakers"] = speakers
          switch form.choice {
          case .neither: view["choice"] = speakers.count
          case .owner(let key): view["choice"] = speakers.firstIndex { WeChatForward.speakerKey($0) == key }
          case nil: break
          }
        }
        if form.asksName { view["suggested"] = form.enteredName ?? Self.suggestedName(form) }
        view["canSave"] = form.canSave
      case .saved(let counts):
        view["state"] = "saved"
        view["saved"] = counts.saved
        view["skipped"] = counts.skipped
        view["previous"] = counts.previous
      case .incomplete(let save, let ids):
        view["state"] = "retry"
        view["remaining"] = save.remainingRecords(persistedIDs: ids).count
      }
    }
    surface.send("mac-chat", view)
  }

  private func handle(_ name: String, _ args: NSHSurface.Object) throws {
    if name == "mac_chat_ready" { publish(); return }
    if name == "mac_chat_fit", let height = args["height"] as? Double, height.isFinite {
      fit(height)
      return
    }
    guard name == "mac_chat_action", !WindowVisibility.sessionLocked, ticket == args["ticket"] as? Int,
          let action = args["action"] as? NSHSurface.Object else { throw NSHFailure.denied }
    switch action["type"] as? String {
    case "choose":
      guard case .form(let form) = state, form.asksWho, let i = action["choice"] as? Int,
            (0...form.batch.speakers.count).contains(i) else { throw NSHFailure.invalid }
      let speakers = form.batch.speakers
      choose(i == speakers.count ? .neither : .owner(WeChatForward.speakerKey(speakers[i])))
    case "save":
      guard case .form(let form) = state, form.canSave else { throw NSHFailure.invalid }
      if form.asksName, let text = action["name"] as? String { rename(text) }
      save()
    case "close": close()
    case "retry": retry()
    default: throw NSHFailure.invalid
    }
  }

  /// Match the measured NSH content and keep the top edge stationary when
  /// choosing a speaker reveals the name field. Oversize lists remain scrollable.
  private func fit(_ measured: CGFloat) {
    let height = min(max(ceil(measured), 116), 480)
    guard let window, abs(height - (window.contentView?.frame.height ?? 0)) > 0.5 else { return }
    let top = window.frame.maxY
    window.setContentSize(NSSize(width: Self.width, height: height))
    if window.isVisible {
      let screen = window.screen?.visibleFrame
      let minimum = (screen?.minY ?? 0) + window.frame.height
      window.setFrameTopLeftPoint(.init(x: window.frame.minX, y: min(screen?.maxY ?? top, max(top, minimum))))
    }
  }

  static func suggestedName(_ form: WeChatImportForm) -> String {
    if let chat = form.hint.chat { return chat }
    let speakers = form.nameSpeakers
    let names = speakers.prefix(3).joined(separator: L10n.text(zh: "、", en: ", "))
    guard speakers.count > 3 else { return names }
    let count = Fmt.count(speakers.count)
    return L10n.text(zh: "\(names)等 \(count) 人", en: "\(names) and others (\(count) people)")
  }
}
