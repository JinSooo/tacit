import AppKit
import SwiftUI
import CollectorCore

struct RootView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var segmentActionMessage: String?
  @State private var welcomeSheetVisible = false
  @AppStorage("viewer.sidebarVisible") private var sidebarVisible = true

  private var columnVisibility: Binding<NavigationSplitViewVisibility> {
    Binding(get: { sidebarVisible ? .all : .detailOnly },
            set: { sidebarVisible = $0 != .detailOnly })
  }

  private var sidebarAction: String { sidebarVisible ? L10n.hideSidebar : L10n.showSidebar }

  private var workspace: some View {
    NavigationSplitView(columnVisibility: columnVisibility) {
      Sidebar()
        .navigationSplitViewColumnWidth(min: Sidebar.minimumWidth, ideal: 228, max: 300)
    } detail: {
      // macOS 会给推入的页面单独建宿主。渐隐要和对应的页面一起放进去，滚上来的文字才不会穿过透明工具栏。
      Group {
        if store.settingsPresented {
          NavigationStack(path: store.pathBinding(for: .settings)) {
            SettingsPage()
              .paperTopEdge()
              .toolbar { sidebarToggle; compactSettingsNavigation }
              .navigationDestination(for: Route.self) { route in
                destination(route, in: .settings)
                  .id(DestinationIdentity(route: route, revision: store.revision)).modifier(ReturnsInPlace(stack: .settings))
                  .paperTopEdge()
                  .toolbar { sidebarToggle; compactSettingsNavigation }
              }
          }
          .id(store.settingsGroup)
        } else {
          NavigationStack(path: store.pathBinding(for: .reading)) {
            // Remount view-local loaders, sheets and inspectors with the new session.
            page(store.readingPage).id(store.revision).modifier(ReturnsInPlace(stack: .reading))
              .paperTopEdge()
              .toolbar { sidebarToggle; compactReadingNavigation }
              .navigationDestination(for: Route.self) { route in
                destination(route, in: .reading)
                  .id(DestinationIdentity(route: route, revision: store.revision)).modifier(ReturnsInPlace(stack: .reading))
                  .paperTopEdge()
                  .toolbar { sidebarToggle; compactReadingNavigation }
              }
          }
          // A stack that stays while its page changes closes the detail that page was opened with.
          .id(store.readingPage)
        }
      }
    }
  }

  var body: some View {
    ZStack {
      // Committing the choice starts the native dismissal. Keep the timeline
      // and its capture status covered until the sheet has actually left.
      if store.awaitingHistoryChoice || welcomeSheetVisible {
        WelcomeSurface().ignoresSafeArea().zIndex(1).transition(.opacity)
      } else {
        workspace.transition(.identity)
      }
    }
    .sheet(isPresented: Binding(get: { store.awaitingHistoryChoice }, set: { _ in }),
           onDismiss: { withAnimation(Motion.fade) { welcomeSheetVisible = false } }) {
      if let app = store.controls as? AppDelegate {
        RestoreBackupSheet(config: app.config, restore: app.restoreHistory, completed: {
          store.clearViewerCacheState()
        }, finishInitial: app.finishInitialHistoryChoice,
           downloadsSpeechModel: store.capture.recordingEnabled && store.capture.needsSpeechModel)
          .onAppear { welcomeSheetVisible = true }
      }
    }
    .sheet(isPresented: Binding(get: { store.addingNote }, set: { store.addingNote = $0 })) {
      NoteSheet(onSaved: store.didAddNote)
    }
    .modifier(MediaImportPresentation(store: store))
    .sheet(item: Binding(get: { store.recentDeletionRequest }, set: { store.recentDeletionRequest = $0 })) { request in
      RecentDeletionSheet(binding: request.binding)
    }
    .segmentCutPresentation(store)
    .sheet(item: Binding(get: { store.segmentActionRequest }, set: { store.segmentActionRequest = $0 }), onDismiss: {
      segmentActionMessage = store.segmentActionNotice
      store.segmentActionNotice = nil
    }) { request in
      SegmentActionSheet(request: request)
    }
    // A deletion that finishes after its sheet closed reports here.
    .onChange(of: store.segmentActionNotice) { _, notice in
      guard let notice, store.segmentActionRequest == nil else { return }
      segmentActionMessage = notice
      store.segmentActionNotice = nil
    }
    .alert(segmentActionMessage ?? "", isPresented: Binding(
      get: { segmentActionMessage != nil }, set: { if !$0 { segmentActionMessage = nil } }
    )) { Button(L10n.gotIt) { segmentActionMessage = nil } }
    .onChange(of: store.api.currentBinding) { _, binding in
      if let request = store.segmentActionRequest, request.target.binding != binding {
        store.closeSegmentAction(notice: L10n.segmentConnectionChanged)
      }
    }
    .sheet(item: Binding(get: { store.issueReportRequest }, set: { store.issueReportRequest = $0 })) { request in
      IssueReportSheet(request: request)
    }
    .onChange(of: store.recentDeletionBinding) { _, binding in
      if store.recentDeletionRequest?.binding != binding { store.recentDeletionRequest = nil }
    }
    .toolbar(removing: .sidebarToggle)
    .sheet(item: Binding(get: { store.projectEdit }, set: { store.projectEdit = $0 })) { edit in
      ProjectEditSheet(edit: edit)
    }
    .projectRemovalConfirmation(
      isPresented: Binding(get: { store.projectToRemove != nil }, set: { if !$0 { store.projectToRemove = nil } }),
      presenting: store.projectToRemove, name: { $0.name }
    ) { project in
      Task { await store.confirmProjectRemoval(project) }
    }
    .background(BehindWindowMaterial().ignoresSafeArea())
    .background {
      AgentReadCountObserver(counter: store.sidebarReadCounter, visible: store.momentWindowVisible, enabled: sidebarVisible)
    }
    .tint(accent)
    .accentColor(accent)
    .onAppear { store.momentWindowVisible = WindowVisibility.visible }
    // Leaving the timeline ends the first-read line for this run; a rebuilt page keeps it.
    .onChange(of: store.showsTimelineForMoments) { _, shows in if !shows { store.retireFirstAgentRead() } }
    .onReceive(NotificationCenter.default.publisher(for: NSWindow.didChangeOcclusionStateNotification)
      .receive(on: DispatchQueue.main)) { _ in
        // The window delegate has already updated WindowVisibility by this point.
        let visible = WindowVisibility.visible
        if store.momentWindowVisible != visible { store.momentWindowVisible = visible }
        // While a window is first displayed SwiftUI can skip the observer's onChange; feed the counter directly.
        store.sidebarReadCounter.update(store.agentReadCountInput(at: .now, visible: visible, enabled: sidebarVisible,
                                                                  reduced: Motion.reduced), now: .now)
      }
    .task {
      while !Task.isCancelled {
        store.refreshCapture()
        await WindowVisibility.pause(.seconds(2))
      }
    }
    .task {
      while !Task.isCancelled {
        await store.refreshShared()
        await store.refreshDeviceNamesIfNeeded()
        await WindowVisibility.pause(.seconds(60))
      }
    }
    .task {
      // 侧栏“AI 今天查了 N 次”、时间线备份提醒和“删除最近的记录”要的状态。
      while !Task.isCancelled {
        await store.refreshStatusCounts()
        await store.adminCheck.refresh(using: store.api)
        await WindowVisibility.pause(.seconds(60))
      }
    }
  }

  // 导航栈切换页面时会替换工具栏。根页和推入的详情都保留此项，避免标题栏高度变化。
  private var sidebarToggle: some ToolbarContent {
    ToolbarItem(placement: .navigation) {
      // 侧栏开合交给系统自己的分栏动画；再套一层 SwiftUI 动画会逐帧重排整页。
      Button { sidebarVisible.toggle() } label: { PhIcon("sidebar-simple", size: PhIcon.toolbar) }
        .help(sidebarAction)
        .accessibilityLabel(sidebarAction)
        .accessibilityValue(sidebarVisible ? L10n.expanded : L10n.collapsed)
        .keyboardShortcut("s", modifiers: [.control, .command])
    }
  }

  @ToolbarContentBuilder private var compactReadingNavigation: some ToolbarContent {
    if !sidebarVisible {
      ToolbarItem(placement: .navigation) { ReadingCaptureStatus() }
      ToolbarItemGroup(placement: .primaryAction) {
        Button { store.showSearch(store.timelineSearch) } label: {
          PhIcon("magnifying-glass", size: PhIcon.toolbar)
        }
        .help(L10n.search).accessibilityLabel(L10n.search)

        projectsMenu
      }
      ToolbarItem(placement: .primaryAction) {
        Button { store.showSettings() } label: { PhIcon("gear-six", size: PhIcon.toolbar) }
          .help(L10n.Menu.settings).accessibilityLabel(L10n.Menu.settings)
      }
    }
  }

  private var projectsMenu: some View {
    Menu {
      let (recent, older) = Project.byRecency(store.projects, now: .now)
      ForEach(recent) { projectButton($0) }
      if !older.isEmpty {
        Menu(L10n.earlier) { ForEach(older) { projectButton($0) } }
      }
    } label: {
      PhIcon("folder", size: PhIcon.toolbar, label: L10n.projects)
    }
    .menuIndicator(.hidden)
    .help(L10n.projects)
    .disabled(store.projects.isEmpty)
  }

  private func projectButton(_ project: Project) -> some View {
    Button(project.name) { store.section = .project(project.id) }
  }

  @ToolbarContentBuilder private var compactSettingsNavigation: some ToolbarContent {
    ToolbarItem(placement: .navigation) {
      if !sidebarVisible, store.atSettingsRoot { SettingsReturnButton() }
    }
    ToolbarItem(placement: .primaryAction) {
      if !sidebarVisible {
        Menu {
          ForEach(SettingsGroup.allCases) { group in
            Button { store.selectSettingsGroup(group) } label: {
              if group == store.settingsGroup { Label(group.title, systemImage: "checkmark") }
              else { Text(group.title) }
            }
          }
        } label: {
          PhIcon("list-bullets", size: PhIcon.toolbar, label: L10n.settingsCategories)
        }
        .help(L10n.settingsCategories)
        .accessibilityValue(store.settingsGroup.title)
      }
    }
  }

  @ViewBuilder private func page(_ section: Page) -> some View {
    switch section {
    case .review: ReviewPage()
    case .search: TimelineSearchPage()
    case .settings: EmptyView()
    case .project(let id): ProjectPage(id: id).id(id)
    }
  }

  @ViewBuilder private func destination(_ route: Route, in stack: ViewerStack) -> some View {
    let location = store.readingLocation(for: route, in: stack)
    switch route {
    case .thread(let id, let anchor): ThreadPage(id: id, store: store, location: location, anchor: anchor)
    case .project(let id): ProjectPage(id: id, location: location)
    case .threadStory(let id): ThreadStoryPage(id: id, location: location)
    case .reviewRecord(let id, let focus):
      let state = store.session(in: stack).state(location) { RecordReading() }
      RecordInspector(id: id, reading: state, search: focus) { _ in
        store.closeDestination(at: location)
      }
      .navigationTitle("")
      .toolbar { BackButton() }
    case .markedQuote(let id, let link):
      let state = store.session(in: stack).state(location) { RecordReading() }
      RecordInspector(id: id, reading: state, marked: link) { _ in
        store.closeDestination(at: location)
      }
      .navigationTitle("")
      .toolbar { BackButton() }
    case .projectEvidenceRecord(let project, let id):
      LiveEvidenceInspector(id: id, project: project) {
        store.closeDestination(at: location)
      }
      .navigationTitle("")
      .toolbar { BackButton() }
    case .runtime: RuntimePage().toolbar { BackButton() }
    case .source(let id): SourceDetailPage(id: id).toolbar { BackButton() }
    case .settings(let page): SettingsSubpageView(page: page).toolbar { BackButton() }
    }
  }
}

/// Replacing the top of the path with another page of the same kind keeps its place in the view tree. Without the route
/// here the new page would inherit the old one's state and its finished loader.
private struct DestinationIdentity: Hashable {
  let route: Route
  let revision: Int
}

private struct ReadingCaptureStatus: View {
  @Environment(ViewerStore.self) private var store

  var body: some View {
    if let title {
      let capture = store.capture
      Menu {
        if case .paused = capture.state {
          Button(L10n.Menu.resume) { store.perform(.resume) }
        }
        if capture.canPause { CapturePauseMenuItems() }
        if capture.needsScreenAccess {
          Button(capture.screenAccessAction) { store.perform(.requestAX) }
        }
        RecentDeletionMenuItem()
      } label: {
        HStack(spacing: 8) {
          Circle()
            .fill(capture.state == .noPermission || capture.needsCaptureAttention
                  ? Palette.attention : Palette.muted)
            .frame(width: 6, height: 6)
          Text(title).font(.system(size: TextSize.caption))
        }
        .accessibilityLabel(title)
      }
      .menuIndicator(.hidden)
    }
  }

  private var title: String? {
    guard !store.awaitingHistoryChoice else { return nil }
    let capture = store.capture
    if capture.needsScreenAccess && !capture.audioInterrupted && capture.saveIssue == nil {
      return capture.canPause ? L10n.text(zh: "屏幕文字未授权", en: "Screen text needs access") : L10n.permissionNeeded
    }
    if capture.state != .recording || !capture.hasEnabledSource || capture.saveIssue != nil || capture.audioInterrupted {
      return capture.statusTitle
    }
    if capture.hubError != nil { return L10n.Settings.connectionInterrupted }
    return nil
  }
}

private struct CapturePauseMenuItems: View {
  @Environment(ViewerStore.self) private var store

  var body: some View {
    Button(L10n.Menu.pauseHour) { store.perform(.pauseHour) }
    Button(L10n.Menu.pauseTomorrow) { store.perform(.pauseTomorrow) }
  }
}

private struct RecentDeletionMenuItem: View {
  @Environment(ViewerStore.self) private var store

  var body: some View {
    if store.recentDeletionBinding != nil {
      Divider()
      Button(L10n.Settings.deleteRecentRecords, role: .destructive) { store.requestRecentDeletion() }
    }
  }
}

extension View {
  /// Only react to crossing the viewport boundary, even during a long scroll.
  func onMomentViewportChange(_ update: @escaping (Bool) -> Void) -> some View {
    onGeometryChange(for: Bool.self) { proxy in
      guard let scrollBounds = proxy.bounds(of: .scrollView) else { return false }
      let visible = CGRect(origin: .zero, size: scrollBounds.size).intersection(proxy.frame(in: .scrollView))
      return !visible.isEmpty
    } action: { update($0) }
  }
}

struct AgentReadCountObserver: View {
  @Environment(ViewerStore.self) private var store
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let counter: AgentReadCounter
  let visible: Bool
  var enabled = true

  var body: some View {
    TimelineView(.everyMinute) { clock in
      let input = store.agentReadCountInput(at: clock.date, visible: visible, enabled: enabled, reduced: reduceMotion || Motion.reduced)
      Color.clear.onChange(of: input, initial: true) { _, next in counter.update(next, now: .now) }
    }
    .allowsHitTesting(false)
  }
}

struct AgentReadCountText: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let display: AgentReadCounter.Display
  @State private var finished: AgentReadCounter.Display.CountUp?

  var body: some View {
    let running = display.countUp != nil && display.countUp != finished && !reduceMotion && !Motion.reduced
    TimelineView(.animation(paused: !running)) { clock in
      let value = running ? display.value(at: clock.date) : display.count
      Text(L10n.Settings.agentReadsToday(value))
        .rollingNumber(value)
        .transaction {
          if running || !display.rolls {
            $0.disablesAnimations = true
            $0.animation = nil
          }
        }
    }
    .task(id: display.countUp) {
      guard let run = display.countUp else { return }
      do { try await Task.sleep(for: .seconds(max(0, run.end.timeIntervalSinceNow))) } catch { return }
      finished = run
    }
  }
}

struct Sidebar: View {
  static let minimumWidth: CGFloat = 200
  // 行高 28，列表在行与行之间另加约 8pt，一行约 36pt。选中底上下各多铺 3pt 到这段空隙里，
  // 文字上下留白够、行距又不被撑开（2026-12-13 用户反馈）。
  static let rowHeight: CGFloat = 28
  static let selectionOverhang: CGFloat = 3
  @Environment(ViewerStore.self) private var store
  @AppStorage("viewer.projectsExpanded") private var projectsExpanded = true
  @State private var olderExpanded = false

  var body: some View {
    Group {
      if store.settingsPresented { settingsNavigation }
      else { readingNavigation }
    }
    .listStyle(.sidebar)
    .background(Palette.fill.opacity(0.64).ignoresSafeArea())
    .safeAreaInset(edge: .bottom, spacing: 0) {
      VStack(alignment: .leading, spacing: 8) {
        if let error = store.projectRemovalError {
          Text(error).font(.system(size: TextSize.caption)).foregroundStyle(Palette.attention)
            .padding(.horizontal, 12)
            .transition(.notice)
        }
        CaptureFooter()
      }
      .animation(Motion.standard, value: store.projectRemovalError)
    }
  }

  private var settingsNavigation: some View {
    List(selection: store.settingsListSelection) {
      Section { SettingsReturnButton() }
      Section {
        ForEach(SettingsGroup.allCases) { group in
          SidebarLabel(title: group.title, icon: group.icon, lines: 2, selected: store.settingsGroup == group).tag(group)
        }
      }
    }
  }

  private var readingNavigation: some View {
    let (recent, older) = Project.byRecency(store.projects, now: .now)
    return List(selection: Binding(get: { store.readingPage }, set: { if let s = $0, !store.settingsPresented { store.section = s } })) {
      Section {
        SidebarLabel(title: L10n.timeline, icon: "clock-counter-clockwise", selected: store.readingPage == .review).tag(Page.review)
        SidebarLabel(title: L10n.search, icon: "magnifying-glass", selected: store.readingPage == .search).tag(Page.search)
      }
      if !store.projects.isEmpty {
        Section(isExpanded: $projectsExpanded) {
          ForEach(recent) { projectRow($0) }
          if !older.isEmpty {
            // 一周没有活动的收进“更早”，有新活动自动回到上面；选中的项目在里面时保持展开。
            // 和项目行同一列对齐（系统折叠组的箭头会顶到最左、内容再缩一层，看着像另一种控件）。
            let open = olderExpanded || older.contains { store.section == .project($0.id) }
            Button { Motion.animate { olderExpanded = !open } } label: {
              Label {
                Text(L10n.earlier).lineLimit(1)
              } icon: {
                DisclosureChevron(expanded: open, size: 16, sideways: true).foregroundStyle(Palette.muted).frame(width: 16)
              }
                .foregroundStyle(Palette.muted).sidebarRow()
            }
            .buttonStyle(.plain)
            if open { ForEach(older) { projectRow($0).transition(.reveal) } }
          }
        } header: {
          Text(L10n.projects).font(.system(size: TextSize.caption, weight: .medium)).foregroundStyle(Palette.muted)
        }
      }
    }
  }

  // 还没确认的项目用虚线文件夹，和待确认里"新项目"同一个图标。
  private func projectRow(_ p: Project) -> some View {
    SidebarLabel(title: p.name, icon: p.confirmed.value ? "folder" : "folder-dashed", selected: store.readingPage == .project(p.id))
      .accessibilityValue(p.confirmed.value ? "" : L10n.unconfirmedProjectStatus)
      .help(p.confirmed.value ? p.name : L10n.unconfirmedProject(p.name))
      .contextMenu {
        ProjectMenuActions(project: p)
      }
      .tag(Page.project(p.id))
  }
}

private struct SettingsReturnButton: View {
  @Environment(ViewerStore.self) private var store

  var body: some View {
    Button(action: store.closeSettings) {
      SidebarLabel(title: L10n.returnToPage(store.settingsReturnTitle), icon: "caret-left", lines: 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .help(L10n.returnToPage(store.settingsReturnTitle))
  }
}

private extension View {
  // 行本身提供留白，选中、悬停和点击都用同一块区域。较长的两行标题可以继续长高。
  func sidebarRow() -> some View {
    padding(.horizontal, 4)
      .frame(maxWidth: .infinity, minHeight: Sidebar.rowHeight, alignment: .leading)
      .contentShape(Rectangle())
  }
}

/// 侧栏默认图标偏大，压到和正文差不多的视觉重量。
struct SidebarLabel: View {
  let title: String
  let icon: String
  var lines = 1
  var selected = false
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    Label {
      Text(title).lineLimit(lines).fixedSize(horizontal: false, vertical: true)
        .fontWeight(selected ? .semibold : .regular)
        .foregroundStyle(SidebarInk(selected: selected, icon: false))
    } icon: {
      PhIcon(icon, size: 16).foregroundStyle(SidebarInk(selected: selected, icon: true)).frame(width: 16)
    }
    .sidebarRow()
    .background {
      SidebarSelectionStyle(native: contrast == .increased)
      if selected && contrast == .standard {
        RoundedRectangle(cornerRadius: Radius.control, style: .continuous).fill(Palette.sidebarSelection)
          .padding(.vertical, -Sidebar.selectionOverhang)
      }
    }
  }

  /// 高对比度下保留系统选中底和反白图标。
  private struct SidebarInk: ShapeStyle {
    let selected: Bool
    let icon: Bool

    func resolve(in env: EnvironmentValues) -> some ShapeStyle {
      if env.colorSchemeContrast == .increased { return AnyShapeStyle(.primary) }
      if icon { return AnyShapeStyle(selected ? env.viewerAccent : Palette.muted) }
      return AnyShapeStyle(Palette.ink)
    }
  }
}

/// Only replace AppKit's blue row fill. List still owns focus, arrow keys and VoiceOver selection.
private struct SidebarSelectionStyle: NSViewRepresentable {
  let native: Bool
  func makeNSView(context: Context) -> Probe { Probe() }
  func updateNSView(_ view: Probe, context: Context) {
    view.native = native
    view.apply()
  }

  final class Probe: NSView {
    var native = false
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      apply()
    }
    func apply() {
      guard let table = enclosingScrollView?.documentView as? NSTableView else { return }
      let style: NSTableView.SelectionHighlightStyle = native ? .regular : .none
      if table.selectionHighlightStyle != style { table.selectionHighlightStyle = style }
    }
  }
}

/// 暂停时只让底色从状态点展开，标题、右侧操作和下方的错误说明都不跟着缩放。
struct CaptureHeadline: View {
  let title: String
  let dot: Color
  let paused: Bool
  var listening = false
  var warning = false
  @Environment(\.accessibilityReduceMotion) private var reduced

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Group {
        if listening {
          ListeningMark(size: 16)
        } else if paused {
          HStack(spacing: 2) {
            Capsule().frame(width: 2, height: 8)
            Capsule().frame(width: 2, height: 8)
          }.foregroundStyle(Palette.muted)
        } else {
          Circle().fill(dot).frame(width: 8, height: 8)
        }
      }
      .frame(width: 16, height: 16)
      .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4.5 }
      .accessibilityHidden(true)
      Text(title).font(.system(size: TextSize.body, weight: .semibold))
        .foregroundStyle(warning ? Palette.attention : Palette.ink)
        .fixedSize(horizontal: false, vertical: true)
    }
    .transaction { $0.animation = nil }
    .background(alignment: .leading) {
      CapsuleSurround(progress: paused ? 1 : 0)
        .fill(Palette.ink.opacity(paused ? 0.085 : 0))
        .animation(reduced || warning || Motion.keyboardInput ? nil : Motion.standard, value: paused)
        .allowsHitTesting(false).accessibilityHidden(true)
    }
  }

  struct CapsuleSurround: Shape {
    var progress: Double
    var animatableData: Double {
      get { progress }
      set { progress = newValue }
    }
    func path(in rect: CGRect) -> Path {
      let t = min(1, max(0, progress))
      let height = rect.height + 4
      let start = 8 - height / 2
      let width = height + t * max(0, rect.width + 6 - start - height)
      return Path(roundedRect: CGRect(x: start, y: -2, width: width, height: height),
                  cornerRadius: height / 2, style: .continuous)
    }
  }
}

struct CaptureFooter: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store

  // 圆点和标题分别与导航图标、名称对齐。第二行使用整行宽度，不与右侧的操作争空间。
  private let textInset: CGFloat = 26

  var body: some View {
    // The source snapshot can look active before the first-run choice starts capture.
    if !store.awaitingHistoryChoice { controls }
  }

  private var controls: some View {
    let c = store.capture
    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 0) {
        CaptureHeadline(title: title, dot: dot, paused: c.isPaused, warning: c.headlineNeedsAttention)
          .lineLimit(2)
        Spacer(minLength: 4)
        if c.canPause || c.isPaused { control.padding(.trailing, 4) }
        settingsButton
      }
      Group {
        if c.canShowAgentReads, let display = store.sidebarReadCounter.display {
          Button { store.showSettings(.privacy, page: .audit) } label: {
            // 用页脚已有的底部留白扩展点击范围，不挤压上面的录音操作。
            AgentReadCountText(display: display)
              .padding(.bottom, 10)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .padding(.bottom, -10)
          .help(L10n.Settings.seeWhatAIHasRead)
        } else if let subtitle {
          Text(subtitle)
        } else if !c.needsScreenAccess || !c.canPause {
          // Keep Pause and Resume under the same pointer when the time goes
          // away. Measure one line with the actual caption font.
          Text(verbatim: " ").hidden()
        }
      }
      .font(.system(size: TextSize.caption))
      .foregroundStyle(c.needsCaptureAttention ? Palette.attention : Palette.muted)
      .lineLimit(c.state == .noPermission || c.saveIssue != nil || c.audioInterrupted ? nil : 2)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.leading, textInset)
      .padding(.top, 2)

      if c.needsScreenAccess {
        if c.needsCaptureAttention && c.canPause {
          Divider().padding(.leading, textInset).padding(.top, 8)
        }
        Button(c.canPause ? c.screenAccessAction : L10n.grantAccess) { store.perform(.requestAX) }
          .buttonStyle(.accentLink).fixedSize(horizontal: false, vertical: true)
          .font(.system(size: TextSize.caption))
          .padding(.leading, textInset).padding(.top, c.canPause && subtitle == nil ? 2 : 6)
      }
    }
    .padding(.leading, 24).padding(.trailing, 16).padding(.vertical, 12)
    // Split view probes at zero width. Measure long warnings at the narrowest real column
    // so a character per line cannot inflate the minimum height beyond the window.
    .frame(minWidth: Sidebar.minimumWidth)
    .animation(Motion.quick, value: store.settingsPresented)
  }

  private var settingsAction: String {
    store.settingsPresented ? L10n.returnToPage(store.settingsReturnTitle) : L10n.Menu.settings
  }

  private var settingsButton: some View {
    Button {
      if store.settingsPresented { store.closeSettings() }
      else { store.showSettings() }
    } label: { PhIcon("gear-six", size: 16).frame(width: 28, height: 28).contentShape(Rectangle()) }
      .buttonStyle(.plain)
      .foregroundStyle(store.settingsPresented ? accent : Palette.muted)
      .help(settingsAction).accessibilityLabel(settingsAction)
  }

  @ViewBuilder var control: some View {
    switch store.capture.state {
    case .recording, .noPermission:
      if store.capture.canPause {
        Menu {
          CapturePauseMenuItems()
          RecentDeletionMenuItem()
        } label: { PhIcon("pause-circle", size: 18, label: L10n.pauseRecording).frame(width: 28, height: 28).contentShape(Rectangle()) }
          .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
          .foregroundStyle(Palette.muted)
          .help(L10n.pauseRecording)
      }
    case .paused:
      Button { store.perform(.resume) } label: { PhIcon("play", size: 16).frame(width: 28, height: 28).contentShape(Rectangle()) }
        .buttonStyle(.plain).foregroundStyle(accent)
        .help(L10n.Menu.resume).accessibilityLabel(L10n.Menu.resume)
    case .notStarted: EmptyView()
    }
  }

  var dot: Color {
    if !store.capture.hasEnabledSource { return Palette.faint }
    switch store.capture.state {
    case .recording, .noPermission: return Palette.attention
    case .notStarted, .paused: return Palette.faint
    }
  }
  /// 侧栏窄，“需要辅助功能权限”加上授权按钮放不下一行，会截断或从词中间折开（2026-11-25 虚拟机实测），
  /// 所以缺权限时标题只写“需要授权”，缺的是哪项放到下面一行。
  /// 暂停同理：“已暂停到 10:47”在默认宽度下就放不下，英文更长，标题只写“已暂停”，到几点放到下面一行。
  var title: String {
    let c = store.capture
    if c.needsScreenAccess && !c.canPause { return L10n.permissionNeeded }
    if case .paused = c.state { return L10n.recordingPaused }
    if c.hasEnabledSource, c.saveIssue?.needsAttention == true {
      return L10n.text(zh: "保存异常", en: "Save issue")
    }
    if c.audioInterrupted, c.saveIssue == nil, let headline = c.audioCapture.headline(compact: true) { return headline }
    return c.statusTitle
  }

  var subtitle: String? {
    let c = store.capture
    if c.state == .notStarted { return nil }
    if let issue = c.saveIssue { return issue.message }
    if case .paused(let until) = c.state { return L10n.pausedUntil(ViewerFormat.clock(until)) }
    if let guidance = c.audioGuidance { return guidance }
    if c.queue > 0 { return L10n.Menu.queued(c.queue) }
    if c.needsScreenAccess && !c.canPause { return L10n.accessibilityPermission }
    guard c.state == .recording else { return nil }
    return CaptureFooterSubtitle.recording(enabledSources: c.sources.filter(\.enabled).count, agentReadsToday: nil)
  }
}

/// Keep the principal slot filled so primary actions stay trailing, including macOS 14.
struct PrincipalSlot<Content: View>: ToolbarContent {
  @ViewBuilder let content: Content

  var body: some ToolbarContent {
    if #available(macOS 26.0, *) {
      ToolbarItem(placement: .principal) { content }.sharedBackgroundVisibility(.hidden)
    } else {
      ToolbarItem(placement: .principal) { content }
    }
  }
}

struct QuietPageTitle: ViewModifier {
  func body(content: Content) -> some View {
    content.navigationTitle("")
      .toolbar { PrincipalSlot { Color.clear.frame(width: 1, height: 1).accessibilityHidden(true) } }
  }
}

private struct LiveEvidenceInspector: View {
  let id: String
  let project: String
  let close: () -> Void
  @State private var reading = RecordReading()

  var body: some View {
    RecordInspector(id: id, reading: reading, pendingProject: project) { _ in close() }
  }
}


extension View {
  func projectRemovalConfirmation<Item>(
    isPresented: Binding<Bool>, presenting item: Item?, name: (Item) -> String,
    remove: @escaping (Item) -> Void
  ) -> some View {
    alert(L10n.removeProjectPrompt(item.map(name) ?? ""), isPresented: isPresented, presenting: item) { item in
      Button(L10n.remove, role: .destructive) { remove(item) }
      Button(L10n.cancel, role: .cancel) {}
    } message: { _ in
      Text(L10n.projectRemovalExplanation)
    }
  }
}
