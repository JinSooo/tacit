import AppKit
import AudioStore
import CollectorCore
import CryptoKit
import SwiftUI

@MainActor final class WeChatImportWindow: NSObject, NSWindowDelegate, ObservableObject {
  enum State {
    case loading, notChat, onlyMedia, form(WeChatImportForm), saving, saved(WeChatImportCounts)
    case incomplete(WeChatImportSave, persistedIDs: Set<String>)
  }

  @Published private(set) var state: State = .loading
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
    let hosting = NSHostingController(rootView: AppLanguageScope { WeChatImportCard(model: self) })
    hosting.sizingOptions = []
    let panel = NSPanel(contentViewController: hosting)
    panel.styleMask = [.titled, .closable]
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
    resize()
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
    resize()
  }

  func choose(_ choice: WeChatImportMemory.Choice) {
    guard case .form(var form) = state else { return }
    form.choice = choice
    state = .form(form)
    resize()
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
    resize()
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
          self.resize()
        }
      }
    }
  }

  private func showReceipt(_ counts: WeChatImportCounts) {
    state = .saved(counts)
    resize()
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
    window = nil
    if case .incomplete = state { state = .loading }
    DispatchQueue.main.async { [weak self] in self?.presentNext() }
  }

  static let width: CGFloat = 460

  private func resize() { fitToContent() }

  /// Measures the card for the current state in a separate view, so the height follows the text in either
  /// language instead of fixed numbers per state. The window keeps its top edge while it grows or shrinks.
  private func fitToContent() {
    guard let window else { return }
    let probe = NSHostingView(rootView: AppLanguageScope { WeChatImportCard(model: self, fillsWindow: false) })
    let height = ceil(probe.fittingSize.height)
    guard height > 0, abs(height - (window.contentView?.frame.height ?? 0)) > 0.5 else { return }
    let top = window.frame.maxY
    window.setContentSize(NSSize(width: Self.width, height: height))
    if window.isVisible {
      let maximumTop = window.screen?.visibleFrame.maxY ?? top
      let minimumTop = (window.screen?.visibleFrame.minY ?? 0) + window.frame.height
      window.setFrameTopLeftPoint(NSPoint(x: window.frame.minX, y: min(maximumTop, max(top, minimumTop))))
    }
  }

  static func speakerHeight(_ form: WeChatImportForm) -> CGFloat {
    27 * CGFloat(min(form.batch.speakers.count + 1, 5))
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

private struct WeChatImportCard: View {
  @ObservedObject var model: WeChatImportWindow
  /// False when the window only measures the card to learn its height.
  var fillsWindow = true

  var body: some View {
    let content = VStack(alignment: .leading, spacing: 12) {
      switch model.state {
      case .loading, .saving:
        ProgressView().controlSize(.small).frame(maxWidth: .infinity)
      case .notChat:
        message(L10n.text(zh: "这不是微信聊天记录", en: "This isn’t WeChat chat history."))
      case .onlyMedia:
        message(L10n.text(zh: "这批只有图片或视频，没有可存的文字",
                          en: "This batch only contains photos or videos. There’s no text to save."))
      case .form(let form):
        formCard(form)
      case .saved(let counts):
        receipt(counts)
      case .incomplete(let save, let persistedIDs):
        retryCard(remaining: save.remainingRecords(persistedIDs: persistedIDs).count)
      }
    }
    .padding(24)
    .frame(width: WeChatImportWindow.width, alignment: .topLeading)
    .fixedSize(horizontal: false, vertical: true)
    .foregroundStyle(Palette.ink)
    .tint(Palette.accent)
    .font(.system(size: TextSize.body))
    if fillsWindow {
      content
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Palette.paper)
        .onExitCommand { model.close() }
    } else {
      content
    }
  }

  private func title(_ text: String) -> some View {
    Text(text).font(.system(size: TextSize.title, weight: .semibold))
  }

  private func message(_ text: String) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      title(text)
      HStack {
        Spacer()
        Button(L10n.text(zh: "关闭", en: "Close"), action: model.close)
          .keyboardShortcut(.defaultAction)
      }
    }
  }

  private func formCard(_ form: WeChatImportForm) -> some View {
    let count = form.batch.messages.count
    let n = Fmt.count(count)
    let range = timeRange(form.batch)
    return VStack(alignment: .leading, spacing: 12) {
      title(L10n.text(zh: "微信聊天记录 · \(n) 条 · \(range)",
                      en: "WeChat chat history · \(n) \(count == 1 ? "message" : "messages") · \(range)"))
      if form.asksWho {
        VStack(alignment: .leading, spacing: 4) {
          Text(L10n.text(zh: "哪位是你？", en: "Which name is yours?"))
          ScrollView {
            LazyVStack(spacing: 0) {
              ForEach(form.batch.speakers.indices, id: \.self) { index in
                let speaker = form.batch.speakers[index]
                speakerRow(speaker, choice: .owner(WeChatForward.speakerKey(speaker)), current: form.choice)
              }
              speakerRow(L10n.text(zh: "都不是", en: "None of these"), choice: .neither, current: form.choice)
            }
          }
          .frame(height: WeChatImportWindow.speakerHeight(form))
        }
      }
      if form.asksName {
        let label = L10n.text(zh: "聊天名称", en: "Chat name")
        VStack(alignment: .leading, spacing: 4) {
          Text(label)
          TextField(label, text: Binding(get: {
            form.enteredName ?? WeChatImportWindow.suggestedName(form)
          }, set: model.rename))
          .labelsHidden()
        }
      }
      HStack(spacing: 8) {
        Spacer()
        Button(L10n.text(zh: "取消", en: "Cancel"), action: model.close)
          .keyboardShortcut(.cancelAction)
        Button(L10n.text(zh: "存入", en: "Save"), action: model.save)
          .buttonStyle(.borderedProminent)
          .keyboardShortcut(.defaultAction)
          .disabled(!form.canSave)
      }
    }
  }

  private func speakerRow(_ speaker: String, choice: WeChatImportMemory.Choice,
                          current: WeChatImportMemory.Choice?) -> some View {
    let selected = choice == current
    return Button { model.choose(choice) } label: {
      HStack(spacing: 8) {
        Image(systemName: selected ? "largecircle.fill.circle" : "circle")
          .foregroundStyle(selected ? Palette.accent : Palette.muted)
          .accessibilityHidden(true)
        Text(speaker).lineLimit(1)
        Spacer()
      }
      .frame(height: 27)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private func receipt(_ counts: WeChatImportCounts) -> some View {
    let saved = Fmt.count(counts.saved), skipped = Fmt.count(counts.skipped), previous = Fmt.count(counts.previous)
    let previousText = L10n.text(zh: "\(previous) 条之前存过",
                                 en: "\(previous) \(counts.previous == 1 ? "message" : "messages") already saved")
    return VStack(alignment: .leading, spacing: 6) {
      if counts.saved == 0 {
        title(previousText)
      } else {
        title(L10n.text(zh: "已存入 \(saved) 条", en: "Saved \(saved) \(counts.saved == 1 ? "message" : "messages")"))
        if counts.skipped > 0 {
          Text(L10n.text(zh: "跳过 \(skipped) 条图片和视频",
                         en: "Skipped \(skipped) \(counts.skipped == 1 ? "photo or video" : "photos and videos")"))
        }
        if counts.previous > 0 { Text(previousText) }
      }
    }
    .accessibilityElement(children: .combine)
  }

  private func retryCard(remaining: Int) -> some View {
    let count = Fmt.count(remaining)
    return VStack(alignment: .leading, spacing: 12) {
      Text(L10n.text(zh: "有 \(count) 条消息没能存入。",
                     en: "Couldn’t save \(count) \(remaining == 1 ? "message" : "messages")."))
        .foregroundStyle(Palette.attention)
      HStack {
        Spacer()
        Button(L10n.text(zh: "重试", en: "Retry"), action: model.retry)
          .buttonStyle(.borderedProminent)
          .keyboardShortcut(.defaultAction)
      }
    }
  }

  private func timeRange(_ batch: WeChatForwardBatch) -> String {
    let dates = batch.messages.map(\.time)
    guard let first = dates.min(), let last = dates.max() else { return "" }
    // No-break spaces, and a word joiner after the dash (a break is otherwise allowed there), keep the date and
    // time range together when a long header wraps.
    let joined = { (text: String) in text.replacingOccurrences(of: " ", with: "\u{00A0}") }
    let start = joined(Fmt.dateTime(first))
    guard first != last else { return start }
    let end = joined(Calendar.current.isDate(first, inSameDayAs: last) ? ViewerFormat.clock(last) : Fmt.dateTime(last))
    return "\(start)\u{00A0}–\u{2060}\u{00A0}\(end)"
  }
}
