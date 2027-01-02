import AppKit
import SwiftUI
import CollectorCore

/// 阅读页的标题栏不写标题，旁白仍要念得出这是哪一页。
private final class ReaderWindow: NSWindow {
  var page: () -> String = { "" }
  override func accessibilityTitle() -> String? { title.isEmpty ? page() : title }
}

/// 主窗口。采集端平时只在菜单栏；打开窗口时临时出现在 Dock 和 ⌘Tab 里，关掉窗口后退回菜单栏。
@MainActor final class ViewerWindow: NSObject, NSWindowDelegate, NSMenuItemValidation, NSMenuDelegate {
  let store: ViewerStore
  var onClose: (() -> Void)?
  private var window: NSWindow?
  private static let developmentIcon = AppIconArt.image(size: 512)

  init(store: ViewerStore) {
    self.store = store
    super.init()
    // "开始听写"的标题每次校验都会被 AppKit 按"开始/停止"重写成英文，改不住；不在编辑菜单里列出，
    // 听写仍可用系统快捷键启动。
    UserDefaults.standard.register(defaults: ["NSDisabledDictationMenuItem": true])
    LiveScroll.install()
    NotificationCenter.default.addObserver(self, selector: #selector(displayChanged),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
  }

  func showOnLaunch(source: DiagnosticLog.LaunchSource, firstPreparedAt: Date?) {
    show()
    guard firstPreparedAt == nil, store.awaitingHistoryChoice else { return }
    // App activation is cooperative. Let AppKit attach the welcome sheet first,
    // then reveal it once without taking keyboard focus or retrying later.
    DispatchQueue.main.async { [weak self] in
      guard let self, let window, window.isVisible, !window.isMiniaturized,
            !NSApp.isActive, !NSApp.isHidden,
            LaunchWindowPolicy.canRaiseWelcome(source: source, firstPreparedAt: firstPreparedAt,
              awaitingHistoryChoice: store.awaitingHistoryChoice,
              frontmostID: NSWorkspace.shared.frontmostApplication?.bundleIdentifier) else { return }
      window.orderFrontRegardless()
    }
  }

  func show(_ entry: ViewerEntry? = nil) {
    if entry != nil { store.nativePlace = nil }
    switch entry {
    case .timeline: store.showReview()
    case .timelineDay(let day): store.showReview(day)
    case .link(let link): store.show(link)
    case .settings: store.showSettings()
    case .backend: store.openBackendSettings()
    case .pending: store.showPending(); store.timelinePendingExpanded = true
    case .record(let id, let date):
      store.showDayRecords(date, record: id)
    case .recentDeletion: store.requestRecentDeletion()
    case .agentReads: store.showSettings(.privacy, page: .audit)
    case nil:
      if window == nil && store.settingsPresented { store.closeSettings() }
    }
    if let entry, let active = store.nativeReader {
      switch entry {
      case .recentDeletion: break
      default: active.navigate(MacReader.Location(store).json)
      }
    }
    if window == nil { window = makeWindow() }
    if NSApp.activationPolicy() != .regular { NSApp.setActivationPolicy(.regular) }
    // 打包的应用用包里的图标（macOS 26 起随外观切换深色、染色）；只有直接跑源码时没有图标，才自己画一个。
    if Bundle.main.object(forInfoDictionaryKey: "CFBundleIconName") == nil { NSApp.applicationIconImage = Self.developmentIcon }
    rebuildMenu()
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate()
    if let window {
      WindowVisibility.update(window)
      if window.attachedSheet == nil, let app = store.controls as? AppDelegate,
         app.enabled("screen"), store.api.currentBinding.map({ $0.remote == nil }) == true,
         UserDefaults.standard.object(forKey: VisualOptions.saveKey) == nil {
        VisualRetentionSettings.askBeforeUpgradeStorage(on: window)
      }
    }
  }

  func rebuildMenu() {
    guard window != nil else { return }
    NSApp.mainMenu = makeMenu()
    DispatchQueue.main.async { if let m = NSApp.mainMenu { Self.localizeSystemItems(m) } }
  }

  /// 换一份全新的根视图，丢掉旧后台留下的页面状态。只换视图、不换窗口内容控制器：
  /// 换控制器会让系统按新内容重算窗口大小，切换后台后窗口忽大忽小（2026-11-24 虚拟机联调发现）。
  func replaceRoot() {
    store.nativeReader?.stop()
    rootGeneration += 1
    hosting?.rootView = Self.root(store, rootGeneration)
  }

  private var hosting: NSHostingController<AnyView>?
  private var rootGeneration = 0
  static let minimumContentSize = NSSize(width: 1080, height: 640)

  private static func root(_ store: ViewerStore, _ generation: Int, opening: Bool = false) -> AnyView {
    // Only an explicit opening can start the engine early. A binding
    // change, locked screen or pending restore must wait for the new root.
    let prepared = opening && !store.awaitingHistoryChoice && !WindowVisibility.sessionLocked
      ? MacReader(store: store) : nil
    _ = prepared?.start(opening: true)
    return AnyView(
      AppLanguageScope { ViewerAppearanceScope { RootView(prepared: prepared).environment(store).id(generation) } }
        .defaultAppStorage(store.preferences)
    )
  }

  /// 保存的位置可能来自更大的屏幕，打开时收进当前屏幕的可见区域。
  static func fit(_ frame: NSRect, in visible: NSRect) -> NSRect {
    let width = min(frame.width, visible.width), height = min(frame.height, visible.height)
    let x = min(max(frame.minX, visible.minX), visible.maxX - width)
    let y = min(max(frame.minY, visible.minY), visible.maxY - height)
    return NSRect(x: x, y: y, width: width, height: height)
  }

  // A display with a smaller work area must still expose both ends of the
  // toolbar. AppKit resets contentMinSize when installing a view controller.
  static func constrain(_ window: NSWindow, in visible: NSRect) {
    let minimum = NSSize(width: min(minimumContentSize.width, visible.width),
                         height: min(minimumContentSize.height, visible.height))
    // With fullSizeContentView the minimum frame includes the title bar.
    // Merely increasing minSize does not grow a restored frame on AppKit.
    if window.minSize != minimum { window.minSize = minimum }
    var frame = window.frame
    frame.size.width = max(frame.width, minimum.width)
    frame.size.height = max(frame.height, minimum.height)
    let target = fit(frame, in: visible)
    if target != window.frame { window.setFrame(target, display: false) }
  }

  @objc private func displayChanged() {
    guard let window, !window.styleMask.contains(.fullScreen),
          let visible = (window.screen ?? NSScreen.main)?.visibleFrame else { return }
    Self.constrain(window, in: visible)
  }

  func windowDidChangeScreen(_ notification: Notification) {
    // Moving between two normal screens must not snap a straddling window.
    guard let window, let visible = window.screen?.visibleFrame,
          window.minSize != Self.minimumContentSize ||
          visible.width < Self.minimumContentSize.width || visible.height < Self.minimumContentSize.height else { return }
    displayChanged()
  }

  static func install(_ hosting: NSHostingController<AnyView>, in w: NSWindow) {
    // A root NSHostingView writes its own contentMinSize during every
    // constraints update, even with sizingOptions = []. Keep AppKit in
    // charge of the bounds while retaining SwiftUI's sheet presentation.
    let container = NSViewController()
    container.view = NSView(frame: w.contentView?.bounds ?? w.contentLayoutRect)
    container.addChild(hosting)
    hosting.view.frame = container.view.bounds
    hosting.view.autoresizingMask = [.width, .height]
    container.view.addSubview(hosting.view)
    w.contentViewController = container
  }

  private func makeWindow() -> NSWindow {
    let hosting = NSHostingController(rootView: Self.root(store, rootGeneration, opening: true))
    hosting.sceneBridgingOptions = []
    // 窗口大小只由用户和上次保存的位置决定，不随 SwiftUI 内容的理想尺寸变化。
    hosting.sizingOptions = []
    self.hosting = hosting
    let w = ReaderWindow(contentRect: NSRect(x: 0, y: 0, width: 1360, height: 880),
                         styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                         backing: .buffered, defer: true)
    w.appearance = ViewerAppearance.saved(in: store.preferences).windowAppearance
    w.page = { [store] in store.nativeReader?.title ?? store.settingsReturnTitle }
    w.toolbarStyle = .unified
    // Let AppKit lay out the traffic lights and titlebar drag region at
    // unified toolbar height. NSH supplies the controls, not a second title.
    let toolbar = NSToolbar(identifier: "Tacit.Reader")
    toolbar.displayMode = .iconOnly
    toolbar.allowsUserCustomization = false
    w.toolbar = toolbar
    w.titlebarAppearsTransparent = true
    w.titlebarSeparatorStyle = .none
    // The NSH toolbar displays the page title. Embedded settings must not
    // leave another title next to the traffic lights after navigation.
    w.titleVisibility = .hidden
    w.title = ""
    w.isReleasedWhenClosed = false
    w.delegate = self
    if !w.setFrameUsingName("RecordAnythingMain") { w.center() }
    // 设自动保存名会再套一次保存的位置（换过分辨率时系统还会按比例放大），所以最后再收进屏幕。
    w.setFrameAutosaveName("RecordAnythingMain")
    let visible = (w.screen ?? NSScreen.main)?.visibleFrame
    if let visible { w.setFrame(Self.fit(w.frame, in: visible), display: false) }
    // Mount NSH at the restored size. Installing a controller in the
    // initializer would first lay out the full page at its fitting size.
    Self.install(hosting, in: w)
    if let visible { Self.constrain(w, in: visible) } else { w.minSize = Self.minimumContentSize }
    return w
  }

  func windowWillClose(_ notification: Notification) {
    store.mediaImport = nil
    store.systemSheet = nil
    store.nativeReader?.stop()
    hosting?.rootView = AnyView(EmptyView())
    hosting = nil
    WindowVisibility.close()
    window?.delegate = nil
    window = nil
    onClose?()
    DispatchQueue.main.async { [weak self] in
      guard self?.window == nil else { return }
      NSApp.setActivationPolicy(.accessory)
    }
  }

  func windowDidChangeOcclusionState(_ notification: Notification) {
    if let window { WindowVisibility.update(window) }
    store.nativeReader?.visibility(gained: false)
  }

  func windowDidBecomeKey(_ notification: Notification) {
    // 从系统设置返回时没有授权回调，设置和准备清单共用这份状态。
    store.refreshCapture()
    store.nativeReader?.visibility(gained: true)
  }

  // MARK: 菜单

  private func makeMenu() -> NSMenu {
    let main = NSMenu()
    func submenu(_ title: String, _ items: [NSMenuItem]) {
      let m = NSMenu(title: title)
      m.delegate = self
      items.forEach(m.addItem)
      let host = NSMenuItem(title: title, action: nil, keyEquivalent: ""); host.submenu = m
      main.addItem(host)
    }
    func item(_ title: String, _ sel: Selector?, _ key: String = "", _ mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil, tag: Int = 0) -> NSMenuItem {
      let i = NSMenuItem(title: title, action: sel, keyEquivalent: key); i.keyEquivalentModifierMask = mods; i.target = target; i.tag = tag; return i
    }
    // ⌘Q 只关窗口，不改变采集状态。真正退出走菜单栏图标里的“退出”。
    submenu("Tacit", [
      item(L10n.text(zh: "关于 Tacit", en: "About Tacit"), #selector(NSApplication.orderFrontStandardAboutPanel(_:)), target: NSApp),
      .separator(),
      item(L10n.text(zh: "设置…", en: "Settings…"), #selector(go(_:)), ",", target: self, tag: 3),
      .separator(),
      item(L10n.text(zh: "隐藏 Tacit", en: "Hide Tacit"), #selector(NSApplication.hide(_:)), "h", target: NSApp),
      .separator(),
      item(closeWindowTitle, #selector(closeWindow), "q", target: self),
    ])
    submenu(L10n.text(zh: "文件", en: "File"), [
      item(L10n.addANoteMenu, #selector(addNote), "n", target: self),
      item(MediaWords.menu, #selector(importMedia), target: self),
      .separator(),
      item(L10n.text(zh: "关闭", en: "Close"), #selector(NSWindow.performClose(_:)), "w"),
    ])
    // AppKit rewrites standard undo/redo titles in English because the bundle has no zh-Hans localization.
    let undoItems = AppLanguage.current == .zh ? [
      item("撤销", #selector(undoInFocus(_:)), "z", target: self),
      item("重做", #selector(redoInFocus(_:)), "z", [.command, .shift], target: self),
    ] : [
      item("Undo", NSSelectorFromString("undo:"), "z"),
      item("Redo", NSSelectorFromString("redo:"), "z", [.command, .shift]),
    ]
    submenu(L10n.text(zh: "编辑", en: "Edit"), undoItems + [.separator(),
      item(L10n.text(zh: "剪切", en: "Cut"), #selector(NSText.cut(_:)), "x"), item(L10n.text(zh: "复制", en: "Copy"), #selector(NSText.copy(_:)), "c"),
      item(L10n.text(zh: "粘贴", en: "Paste"), #selector(NSText.paste(_:)), "v"), item(L10n.text(zh: "全选", en: "Select All"), #selector(NSText.selectAll(_:)), "a"),
      .separator(),
      item(L10n.text(zh: "查找…", en: "Find…"), #selector(find), "f", target: self),
    ])
    // ⌘= 和 ⌘+ 在美式键盘上是同一个键，隐藏的一项让不按 Shift 也能放大。
    let zoomInAlias = item(L10n.text(zh: "放大", en: "Zoom In"), #selector(textSize(_:)), "=", target: self, tag: 1)
    zoomInAlias.isHidden = true
    zoomInAlias.allowsKeyEquivalentWhenHidden = true
    submenu(L10n.text(zh: "显示", en: "View"), [
      item(L10n.text(zh: "切换侧栏", en: "Toggle Sidebar"), #selector(toggleSidebar), "s", [.control, .command], target: self),
      .separator(),
      item(L10n.text(zh: "实际大小", en: "Actual Size"), #selector(textSize(_:)), "0", target: self, tag: 0),
      item(L10n.text(zh: "放大", en: "Zoom In"), #selector(textSize(_:)), "+", target: self, tag: 1),
      zoomInAlias,
      item(L10n.text(zh: "缩小", en: "Zoom Out"), #selector(textSize(_:)), "-", target: self, tag: -1),
    ])
    submenu(L10n.text(zh: "前往", en: "Go"), [
      item(L10n.text(zh: "时间线", en: "Timeline"), #selector(go(_:)), "1", target: self, tag: 0),
      item(L10n.text(zh: "搜索", en: "Search"), #selector(go(_:)), "2", target: self, tag: 1),
      .separator(),
      item(L10n.text(zh: "前一天", en: "Previous Day"), #selector(turnDay(_:)), "[", target: self, tag: -1),
      item(L10n.text(zh: "后一天", en: "Next Day"), #selector(turnDay(_:)), "]", target: self, tag: 1),
      item(L10n.today, #selector(turnDay(_:)), "t", target: self),
    ])
    submenu(L10n.text(zh: "窗口", en: "Window"), [
      item(L10n.text(zh: "最小化", en: "Minimize"), #selector(NSWindow.performMiniaturize(_:)), "m"), item(L10n.text(zh: "缩放", en: "Zoom"), #selector(NSWindow.performZoom(_:))),
    ])
    return main
  }

  @objc func go(_ sender: NSMenuItem) {
    switch sender.tag {
    case 0: store.showReview()
    case 1: store.section = .search; store.path = []
    case 3: store.showSettings()
    default: return
    }
    store.nativeReader?.navigate(MacReader.Location(store).json)
  }
  private var closeWindowTitle: String {
    let capture = store.capture
    if capture.isPaused {
      return L10n.text(zh: "关闭窗口（保持暂停）", en: "Close Window and Stay Paused")
    }
    if store.awaitingHistoryChoice || !capture.canPause || capture.needsCaptureAttention ||
       (capture.recordingEnabled && !capture.showsListeningMark) {
      return L10n.text(zh: "关闭窗口（后台运行）", en: "Close Window and Keep Tacit Running")
    }
    return L10n.text(zh: "关闭窗口（继续在后台记录）", en: "Close Window and Keep Recording")
  }

  @objc func closeWindow() { window?.performClose(nil) }
  /// 显示菜单的文字大小：0 回到标准，1 大一档，-1 小一档。只改变阅读页，记住上次的选择。
  @objc func textSize(_ sender: NSMenuItem) {
    let current = ReadingTextSize(preference: store.preferences.string(forKey: ReadingTextSize.preferenceKey))
    let next: ReadingTextSize? = switch sender.tag {
    case 1: current.larger
    case -1: current.smaller
    default: .standard
    }
    if let next, next != current { store.preferences.set(next.rawValue, forKey: ReadingTextSize.preferenceKey) }
  }
  @objc func toggleSidebar() { store.nativeReader?.send("mac-sidebar") }
  @objc func addNote() { store.nativeReader?.send("mac-note") }
  @objc func importMedia() { store.beginMediaImport() }
  @objc func find() {
    store.section = .search
    store.wantsSearchFocus = true
    store.nativeReader?.navigate(["page": "search", "find": true])
  }
  @objc func turnDay(_ sender: NSMenuItem) {
    if let reader = store.nativeReader { reader.send("mac-turn-day", sender.tag); return }
    let today = Calendar.current.startOfDay(for: .now)
    let day = store.shownDay(today: today)
    if sender.tag == 0 { day.wrappedValue = today } else { day.shiftDay(by: sender.tag, through: today) }
  }

  /// AppKit 自己往编辑、窗口菜单里插的项按应用语言（英文）命名，打开菜单前改成中文。
  static let systemItemTitles: [String: String] = [
    "startDictation:": "开始听写…", "orderFrontCharacterPalette:": "表情与符号", "closeAll:": "全部关闭",
    "_handleInsertFromContactsCommand:": "联系人…", "_handleInsertFromPasswordsCommand:": "密码…",
    "_handleInsertFromCreditCardsCommand:": "信用卡…",
  ]
  nonisolated func menuNeedsUpdate(_ menu: NSMenu) {
    MainActor.assumeIsolated {
      if let close = menu.items.first(where: { $0.action == #selector(closeWindow) }) {
        // Status menu actions and pause expiry can precede the viewer's next poll.
        store.refreshCapture()
        close.title = closeWindowTitle
      }
      Self.localizeSystemItems(menu)
    }
  }
  static func localizeSystemItems(_ menu: NSMenu) {
    guard AppLanguage.current == .zh else { return }
    for item in menu.items {
      // 有的项（听写）动作名和标识不同，两个都查。
      let keys = [item.action.map(NSStringFromSelector), item.identifier?.rawValue].compactMap { $0 }
      if let title = keys.lazy.compactMap({ systemItemTitles[$0] }).first { item.title = title }
      if item.identifier?.rawValue == "_NSMenuItemAutoFillIdentifier" { item.title = "自动填充" }
      if let sub = item.submenu, sub.delegate == nil { localizeSystemItems(sub) }
    }
  }

  /// 撤销、重做交给当前焦点所在控件的撤销管理器（包括补写、修正这些弹出窗口里的输入框）。
  private var focusedUndoManager: UndoManager? { NSApp.keyWindow?.firstResponder?.undoManager }
  func validateMenuItem(_ item: NSMenuItem) -> Bool {
    if store.nativeReader?.modal == true,
       [#selector(addNote), #selector(importMedia), #selector(find), #selector(go(_:)), #selector(turnDay(_:))].contains(where: { $0 == item.action }) { return false }
    switch item.action {
    case #selector(undoInFocus(_:)): return focusedUndoManager?.canUndo ?? false
    case #selector(redoInFocus(_:)): return focusedUndoManager?.canRedo ?? false
    // 弹窗开着时不能在它下面换页、换天。
    case #selector(addNote): return !store.settingsPresented && window?.attachedSheet == nil
    case #selector(importMedia): return window?.attachedSheet == nil && store.canBeginMediaImport
    case #selector(find), #selector(go(_:)): return window?.attachedSheet == nil
    case #selector(textSize(_:)):
      let current = ReadingTextSize(preference: store.preferences.string(forKey: ReadingTextSize.preferenceKey))
      return switch item.tag {
      case 1: current.larger != nil
      case -1: current.smaller != nil
      default: current != .standard
      }
    case #selector(turnDay(_:)):
      if item.tag < 0 && !store.path.isEmpty { return window?.attachedSheet == nil }
      return store.section == .review && store.path.isEmpty && window?.attachedSheet == nil && (item.tag < 0 || store.reviewDay != nil)
    default: return true
    }
  }
  @objc func undoInFocus(_ sender: NSMenuItem) { focusedUndoManager?.undo() }
  @objc func redoInFocus(_ sender: NSMenuItem) { focusedUndoManager?.redo() }
}


// The locale changes immediately, and rebuilding localized views also updates strings from shared formatters.
struct AppLanguageScope<Content: View>: View {
  @ObservedObject private var language = LanguageStore.shared
  @ViewBuilder var content: () -> Content

  var body: some View {
    let resolved = language.resolved
    content()
      .environmentObject(language)
      .environment(\.locale, resolved.locale())
      .id(resolved)
  }
}
