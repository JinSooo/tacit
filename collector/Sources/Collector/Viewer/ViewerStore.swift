import AppKit
import SwiftUI
// 只引入用到的类型：CollectorCore 里有个叫 Observation 的结构体，会挡住 @Observable 宏展开要找的 Observation 模块。
import enum CollectorCore.CaptureFooterStatus
import enum CollectorCore.AgentTools
import struct CollectorCore.AuditRead
import struct CollectorCore.Project
import struct CollectorCore.LoginStartup
import struct CollectorCore.DistillRequestInfo
import struct CollectorCore.PageReloadStats
import struct CollectorCore.PendingItem
import struct CollectorCore.Speaker
import struct CollectorCore.DataSourceStatus
import enum CollectorCore.TimelineSetup
import enum CollectorCore.MaintenanceTask
import struct CollectorCore.MicrophoneChoice
import enum CollectorCore.UserFacingError
import enum CollectorCore.HistoryDeviceFilter
import enum CollectorCore.L10n
import struct CollectorCore.HubBinding
import struct CollectorCore.OperationRecorder
import enum CollectorCore.DiagnosticButton
import enum CollectorCore.TacitLink

enum CaptureSaveIssue: Equatable {
  case encryptedOnDisk, refusedOnDisk, retryingInMemory, saveFailed, unavailable

  var message: String {
    switch self {
    case .encryptedOnDisk:
      return L10n.text(zh: "记录已加密暂存到磁盘，等待送达", en: "Encrypted records are on disk, awaiting delivery")
    case .refusedOnDisk:
      return L10n.text(zh: "记录已加密暂存到磁盘，后台服务没有收下", en: "Encrypted records are on disk; the background service didn't accept them")
    case .retryingInMemory:
      return L10n.text(zh: "有记录暂存在内存中，正在重试保存", en: "Some records are held in memory while saving is retried")
    case .saveFailed:
      return L10n.text(zh: "有记录未能保存", en: "Some records couldn't be saved")
    case .unavailable:
      return L10n.text(zh: "暂时无法保存记录", en: "Records can't be saved right now")
    }
  }

  var needsAttention: Bool { self != .encryptedOnDisk }
}

/// 采集端自己的运行状态，由 AppDelegate 提供给窗口显示。只含计数和开关，不含内容。
struct CaptureSnapshot: Equatable {
  enum State: Equatable { case notStarted, recording, paused(Date), noPermission }
  struct Job: Equatable { var running = false; var text = "" }
  var state: State = .recording
  var queue = 0
  var sent = 0
  var saveIssue: CaptureSaveIssue?
  var hubError: String?
  /// 按注册表顺序显示的内置、已添加和已安装来源。
  var sources: [DataSourceStatus] = []
  var sessionCapture = SessionCapture()
  var installedExtensions: [ExtensionPlugin] = []
  var canDeleteExtensionRecords = false
  var audio: [String] = []
  var meetings: [MeetingProgress] = []
  var audioCapture = AudioCaptureReport()
  var needsSpeechModel = false
  /// 麦克风选项（与菜单栏子菜单一致）和当前设置值。
  var microphones: [MicrophoneChoice] = []
  var microphone = "builtin"
  var pluginsAvailable = false
  /// 采集端执行的维护任务（同步、导入）的状态。整理历史由 hub 的请求队列跟踪。
  var jobs: [MaintenanceTask: Job] = [:]

  func source(_ id: String) -> DataSourceStatus? { sources.first { $0.id == id } }
  var statusTitle: String {
    let displayState: CaptureFooterStatus.State
    switch state {
    case .notStarted: return L10n.text(zh: "还没开始记录", en: "Not recording yet")
    case .recording, .noPermission:
      if state == .noPermission && !canPause {
        displayState = .noPermission
        break
      }
      if let saveIssue, hasEnabledSource {
        return saveIssue == .encryptedOnDisk
          ? L10n.text(zh: "等待送达", en: "Awaiting delivery")
          : L10n.text(zh: "保存遇到问题", en: "Saving issue")
      }
      if audioInterrupted, let headline = audioCapture.headline() { return headline }
      displayState = .recording
    case .paused(let until): displayState = .paused(until)
    }
    return CaptureFooterStatus.title(state: displayState, enabledSources: sources.filter(\.enabled).count)
  }
  var recordingEnabled: Bool { source("audio")?.enabled ?? false }
  // Accessibility permission gates screen text only. Other sources, including
  // both audio inputs, can still be active and must remain pausable.
  var canPause: Bool {
    switch state {
    case .notStarted, .paused: return false
    case .recording: return hasEnabledSource
    case .noPermission: return sources.contains { $0.enabled && $0.id != "screen" }
    }
  }
  var needsScreenAccess: Bool { state == .noPermission && source("screen")?.enabled == true }
  var headlineNeedsAttention: Bool { (needsScreenAccess && !canPause) || needsCaptureAttention }
  var screenAccessAction: String { L10n.text(zh: "授权读取屏幕文字…", en: "Allow screen text…") }
  /// 数据源全关时本来就没在记录，不给暂停。
  var hasEnabledSource: Bool { sources.contains(where: \.enabled) }
  var canShowAgentReads: Bool { saveIssue == nil && !audioInterrupted && queue == 0 && state == .recording && hasEnabledSource }
}

enum CaptureAction {
  case pauseHour, pauseTomorrow, resume, requestAX
  case setSource(String, Bool), requestPermission(String), runSource(String)
  case setSessionEnabled(String, Bool)
  case refreshExtensions
  case maintenance(MaintenanceTask)
  case selectMicrophone(String)
}

/// A separate instance belongs to each surface. A window can close halfway through a count-up.
@MainActor @Observable final class AgentReadCounter {
  struct Input: Equatable {
    let day: Date
    let scope: Int
    let count: Int?
    let sampledAt: Date?
    var visible: Bool
    let canShow: Bool
    let reduced: Bool
  }

  struct Display: Equatable {
    struct CountUp: Equatable {
      let from: Int
      let start: Date
      var end: Date { start.addingTimeInterval(Motion.agentCountDuration) }
    }

    let count: Int
    var countUp: CountUp? = nil
    var rolls = false

    func value(at now: Date) -> Int {
      guard let countUp else { return count }
      let elapsed = now.timeIntervalSince(countUp.start) / Motion.agentCountDuration
      if elapsed <= 0 { return countUp.from }
      if elapsed >= 1 { return count }
      let eased = 1 - pow(1 - elapsed, 3)
      let value = Double(countUp.from) + Double(count - countUp.from) * eased
      return Int(exactly: value.rounded()) ?? count
    }
  }

  private(set) var display: Display?
  @ObservationIgnored private var input: Input?
  @ObservationIgnored private var lastShown: Int?
  @ObservationIgnored private var waitingForRefresh = false

  func update(_ next: Input, now: Date) {
    let old = input
    input = next
    let sameDayAndScope = old?.day == next.day && old?.scope == next.scope
    if !sameDayAndScope {
      display = nil
      lastShown = nil
      waitingForRefresh = false
    }

    guard next.visible && next.canShow else {
      if sameDayAndScope && old?.visible == true && old?.canShow == true, let display {
        let shown = display.value(at: now)
        lastShown = shown
        self.display = Display(count: shown)
      }
      waitingForRefresh = false
      return
    }

    let opening = old?.visible != true
    let count = next.count
    if opening, let lastShown, !next.reduced, count == lastShown || next.sampledAt == nil {
      // The first refresh after reopening may be the first time we learn the new count.
      waitingForRefresh = true
      display = Display(count: lastShown)
      return
    }
    if waitingForRefresh && next.sampledAt == old?.sampledAt && !next.reduced { return }

    let returning = opening || waitingForRefresh
    waitingForRefresh = false
    guard let count, count > 0 else {
      if let display, count == nil { lastShown = display.value(at: now) }
      display = nil
      if count == 0 { lastShown = nil }
      return
    }
    if returning, let lastShown, count > lastShown, !next.reduced {
      display = Display(count: count, countUp: .init(from: lastShown, start: now.addingTimeInterval(Motion.agentCountDelay)))
    } else if display?.count != count || (next.reduced && display?.countUp != nil) {
      let rolls = !returning && old?.canShow == true && !next.reduced && (display.map { count > $0.value(at: now) } ?? false)
      display = Display(count: count, rolls: rolls)
      lastShown = count
    }
  }

  func close(now: Date) {
    guard var input else { return }
    input.visible = false
    update(input, now: now)
  }
}

protocol CaptureControlling: AnyObject {
  func captureSnapshot() -> CaptureSnapshot
  func perform(_ action: CaptureAction)
  func pluginCommand(_ request: PluginRequest) async throws -> PluginResponse
}

enum Page: Hashable {
  case review, search, settings, project(String)
}

enum ViewerEntry {
  case timeline, settings, pending, backend
  case timelineDay(Date)
  case link(TacitLink)
  case record(String, Date)
  /// 面板暂停菜单里的“删除最近的记录…”：在主窗口弹侧栏同一个确认框。
  case recentDeletion
  /// 面板状态行的“AI 今天查了 N 次”：打开隐私页的“AI 读过什么”。
  case agentReads
}

enum Route: Hashable {
  case thread(String, anchor: DecisionAnchor? = nil)
  case project(String)
  case threadStory(String)
  case reviewRecord(String, focus: RecordSearchFocus? = nil)
  case markedQuote(record: String, link: QuoteMarkLink)
  case projectEvidenceRecord(project: String, record: String)
  case runtime
  case source(String)
  case settings(SettingsSubpage)
}

enum ViewerStack: Hashable {
  case reading, settings
}

struct RecordSearchFocus: Hashable {
  let version: String
  let query: String
  var project: String? = nil
  var participantLine: Int? = nil
  var citation: CitationFocus? = nil
  var mediaAtMs: Int? = nil
}

struct HistoryRecordFocus: Equatable {
  let record: String
  let search: RecordSearchFocus?
}

@MainActor @Observable final class ViewerStore {
  let api: HubAPI
  let dataSource: any ViewerDataSource
  let preferences: UserDefaults
  let editHints: EditHints
  /// 本机补写、修正记录时用的设备名（与采集端一致）。
  let device: String
  weak var controls: CaptureControlling?
  @ObservationIgnored weak var nativeReader: MacReader?
  @ObservationIgnored var nativePlace: MacReader.Place?

  var focusDeviceList = false
  var awaitingHistoryChoice = false
  var addingNote = false
  var mediaImport: MediaImportBatch? {
    didSet { if mediaImport !== oldValue { oldValue?.cancel() } }
  }
  /// Observable mirror of the main window's AppKit visibility for UI moments.
  var momentWindowVisible = false
  private(set) var readingPage: Page = .review
  private(set) var settingsPresented = false
  private var readingPath: [Route] = []
  private var settingsPath: [Route] = []
  private(set) var reading = ReadingSession()
  private var settingsReading = ReadingSession()
  /// 侧栏每一页各留一份，切走再回来还在原来的位置（滚动、展开、筛选、打开的详情）。
  /// 只留最近几页，看过的内容不一直占着内存。
  private struct ParkedPage {
    let page: Page
    let path: [Route]
    let session: ReadingSession
  }
  @ObservationIgnored private var parked: [ParkedPage] = []
  private static let parkedLimit = 6

  var settingsGroup: SettingsGroup {
    didSet {
      if oldValue != settingsGroup {
        preferences.set(settingsGroup.rawValue, forKey: SettingsGroup.preferenceKey)
        resetSettingsDetail()
      }
    }
  }

  var section: Page {
    get { settingsPresented ? .settings : readingPage }
    set {
      if newValue == .settings { showSettings(); return }
      openReading(newValue)
      closeSettings()
    }
  }

  private func openReading(_ page: Page) {
    guard readingPage != page else { return }
    deletedRecords = nil
    parked.append(.init(page: readingPage, path: readingPath, session: reading))
    let returning = parked.firstIndex { $0.page == page }.map { parked.remove(at: $0) }
    if parked.count > Self.parkedLimit { parked.removeFirst() }
    readingPage = page
    readingPath = returning?.path ?? []
    reading = returning?.session ?? ReadingSession()
  }

  /// 关窗、锁屏后，侧栏其他页只留看到哪，正文不留在内存里。
  func forgetParkedContent() {
    parked = parked.map { .init(page: $0.page, path: $0.path, session: $0.session.samePlace(keepingSelection: true)) }
  }

  private var activeStack: ViewerStack { settingsPresented ? .settings : .reading }
  var atSettingsRoot: Bool { settingsPath.isEmpty }
  var showsTimelineForMoments: Bool {
    section == .review && readingPath.isEmpty && !awaitingHistoryChoice && !addingNote && mediaImport == nil && recentDeletionRequest == nil
  }

  var path: [Route] {
    get { path(in: activeStack) }
    set { setPath(newValue, in: activeStack) }
  }

  private func path(in stack: ViewerStack) -> [Route] {
    stack == .settings ? settingsPath : readingPath
  }

  private func setPath(_ path: [Route], in stack: ViewerStack) {
    if !path.starts(with: self.path(in: stack)) {
      session(in: stack).discardDestinations(after: path)
    }
    if stack == .settings { settingsPath = path }
    else { readingPath = path }
  }

  func pathBinding(for stack: ViewerStack) -> Binding<[Route]> {
    // 切换设置分类或侧栏页面时，旧导航栈会回写空路径。不要让它关闭新页面刚打开的子页。
    let group = stack == .settings ? settingsGroup : nil
    let page = stack == .reading ? readingPage : nil
    return Binding(get: { self.path(in: stack) }, set: { path in
      guard self.activeStack == stack else { return }
      if let group, self.settingsGroup != group { return }
      if let page, self.readingPage != page { return }
      self.setPath(path, in: stack)
    })
  }

  func session(in stack: ViewerStack) -> ReadingSession {
    stack == .settings ? settingsReading : reading
  }

  func readingLocation(for route: Route, in stack: ViewerStack) -> ReadingSession.Location {
    let path = path(in: stack)
    let prefix = path.lastIndex(of: route).map { Array(path[...$0]) } ?? [route]
    return .init(stack: stack, path: prefix)
  }

  func closeDestination(at location: ReadingSession.Location) {
    let path = path(in: location.stack)
    guard !path.isEmpty, path == location.path else { return }
    setPath(Array(path.dropLast()), in: location.stack)
  }

  var settingsReturnTitle: String {
    switch readingPath.last {
    case .threadStory: return L10n.taskHistory
    case .reviewRecord, .projectEvidenceRecord, .markedQuote: return L10n.original
    case .project(let id): return project(id)?.name ?? L10n.project
    case .thread: return L10n.task
    case .runtime: return L10n.runLog
    case .source(let id): return AgentTools.session(source: id)?.label ?? capture.source(id)?.title ?? L10n.Settings.sources
    case .settings: return L10n.Settings.settings
    case nil: break
    }
    switch readingPage {
    case .review, .settings: return L10n.timeline
    case .search: return L10n.search
    case .project(let id): return project(id)?.name ?? L10n.project
    }
  }
  var projects: [Project] = []
  /// 侧栏右键和项目页“…”菜单共用一个确认框，放在根视图上，侧栏收起时也能弹出。
  var projectToRemove: Project?
  var projectEdit: ProjectEdit?
  /// 本机录音的补转服务；只有这台 Mac 自己录音时才有。
  @ObservationIgnored var recordingRecovery: (any RecordingRecoveryService)?
  @ObservationIgnored var conversationAudioOverride: ConversationAudioSource?

  func conversationAudio(on route: HubBinding.Route) -> ConversationAudioSource? {
    if let conversationAudioOverride { return conversationAudioOverride }
    guard let coordinator = recordingRecovery as? AudioCoordinator else { return nil }
    return ConversationAudioSource(config: coordinator.config, route: route)
  }

  /// 本机后台的准备状态，整个窗口共用一份：页面因为数据变了重建时，不再从“还没检查过”开始，
  /// 也不会因为后台一时忙、两秒没回话就把时间线换成首次安装的准备清单（2026-12-07 用户报告）。
  private(set) var backendSetup: AppSetup.ChecklistStep?
  private(set) var backendChecked = false
  @ObservationIgnored private var backendWatch = BackendWatch()
  /// 后台没回话、还在等它缓过来；这时检查得勤一些。
  var backendInDoubt: Bool { backendWatch.inDoubt }

  func noteBackend(_ step: AppSetup.ChecklistStep?, at now: Date = .now) {
    let shown = backendWatch.update(step, at: now)
    if backendSetup != shown { backendSetup = shown }
    if !backendChecked { backendChecked = true }
  }
  var removingProject = false
  var projectRemovalError: String?
  var pending: [PendingItem] = []
  var speakers: [Speaker] = []
  var sharedError: String?
  // The timeline observes these two parts separately. Counters and audio
  // status change on most polls without changing either part of the header.
  var capture = CaptureSnapshot() {
    didSet {
      if oldValue.meetings != capture.meetings { displayedMeetings = capture.meetings }
      if oldValue.sources != capture.sources {
        let pending = TimelineSetup.missingPermissions(in: capture.sources)
        if pending != displayedPermissions { displayedPermissions = pending }
      }
    }
  }
  private(set) var displayedMeetings = [MeetingProgress]()
  private(set) var displayedPermissions = TimelineSetup.missingPermissions(in: [])
  private(set) var extensions = ExtensionSettings()
  private var deviceNames: [String: String] = [:]
  private var registeredDeviceID: String?
  @ObservationIgnored private var retryDeviceNames = false
  @ObservationIgnored private var deviceNameRequest = 0

  /// nil 时跟随今天，手动选中以往日期时保留选择。
  var reviewDay: Date?
  /// 详细档就是“这一天的全部记录”：从页尾、“…”或别处进入，返回或点侧栏“时间线”回到简约。
  /// 不记住档位，工具栏里已经没有切换开关，记住了也没处改回去（docs/rules/reading-ui.md，2026-12-05）。
  var timelineDensity: TimelineDensity {
    get { showsDayRecords ? .detailed : .compact }
    set { showsDayRecords = newValue == .detailed }
  }
  private var showsDayRecords = false
  /// 删除最近的记录的确认框挂在主窗口根上：侧栏暂停菜单和菜单栏面板都从这里弹，侧栏收起时也弹得出来。
  var recentDeletionRequest: RecentDeletionSheet.Request?
  var segmentCutFlow: SegmentCutFlow?
  var segmentActionRequest: SegmentActionRequest?
  var segmentActionNotice: String?
  /// Segments whose deletion was confirmed; lists leave them out while the backend finishes.
  var deletingSegments: Set<String> = []
  var issueReportRequest: IssueReportRequest?
  @ObservationIgnored var localDiagnosticHistory: OperationRecorder?
  @ObservationIgnored var recordDiagnosticButton: (DiagnosticButton) -> Void = { _ in }

  func noteDiagnosticButton(_ button: DiagnosticButton) { recordDiagnosticButton(button) }
  var timelineSearch = ""
  /// 最近搜过、有结果的词，新的在前。只留在内存里，退出 Tacit 就没有。
  var recentSearches: [String] = []
  /// 刚删了几条最近记录，时间线上方说一声。换一天或换一页就收起。
  var deletedRecords: Int?
  /// ⌘F：切到搜索页并把光标放进搜索框。
  var wantsSearchFocus = false
  var timelinePendingExpanded = false
  let update = UpdateNotice()
  /// `/v1/status` 里 AI 工具今天读了几次、库里一共几条；主窗口开着时每分钟取一次，取不到就是 nil。
  var agentReadsToday: Int?
  private(set) var statusCountsSampledAt: Date?
  let sidebarReadCounter = AgentReadCounter()
  @ObservationIgnored private var statusRequest = 0
  @ObservationIgnored private var appliedStatusRequest = 0
  private(set) var firstAgentRead: AuditRead?
  @ObservationIgnored private var firstAgentReadRequestBinding: Int?
  @ObservationIgnored private var firstAgentReadOffered = false
  /// The page is rebuilt whenever data changes (`.id(revision)`), so the shown line is kept here until people leave
  /// the timeline or the day changes.
  @ObservationIgnored private(set) var presentedFirstAgentRead: AuditRead?
  var recordsTotal: Int?
  /// 本机自动备份开没开；nil 是还没读到。设置和时间线提醒共用。
  enum SystemSheet: String, Identifiable {
    case verifyHistory, cloudBackup, verifyBackup, restoreBackup
    var id: String { rawValue }
  }
  var systemSheet: SystemSheet?
  var autoBackup: AutoBackupState?
  /// 刚开了自动备份、这次还没复制密钥备份时，备份页提示下一步。
  var backupKeyHint = false
  /// 确认这台设备能管理当前后台（读得到只给管理设备的安全事件），“删除最近的记录”据此出现。
  let adminCheck = TimelineSecurityEventState()
  let activeDaysCache = ActiveDaysCache()
  /// 打开今天时间线时排的补整理：跨页面保留，避免来回切换重复请求。
  var catchUpRequest: DistillRequestInfo?
  @ObservationIgnored var catchUpRequestedAt: Date?
  @ObservationIgnored private var sharedRequest = 0
  @ObservationIgnored private var bindingRevision = 0
  private(set) var sessionImport: SessionImportJob?
  /// 进入详细时间线后要定位的原始记录。
  var historyFocus: HistoryRecordFocus?
  /// Cached content is valid only for this revision. Drop it synchronously,
  /// including the other stack, before a view can render or start its next read.
  /// Only the reader's place survives (see `ReadingSession.samePlace`).
  var revision = 0 {
    didSet {
      guard revision != oldValue else { return }
      nativePlace = nil
      nativeReader?.withdraw()
      firstAgentRead = nil
      let own = !suppressRevisionCallback
      PageReloads.note(own ? .ownEdit : externalClearReason)
      reading = reading.samePlace(keepingSelection: own)
      settingsReading = settingsReading.samePlace(keepingSelection: own)
      parked = parked.map { .init(page: $0.page, path: $0.path, session: $0.session.samePlace(keepingSelection: false)) }
      historyFocus = nil
      if !suppressRevisionCallback { onRevision?() }
    }
  }
  @ObservationIgnored private var suppressRevisionCallback = false
  /// 外部撤下正文的原因，只给诊断计数用。
  @ObservationIgnored private var externalClearReason: PageReloadStats.Reason = .syncRemoved
  @ObservationIgnored var onRevision: (() -> Void)?
  @ObservationIgnored var invalidatePanel: (() -> Void)?
  @ObservationIgnored var onDeviceSettingsUpdate: ((DeviceSettings?, String?) -> Void)?

  let loginStartup: LoginStartup?
  private let needsDirectConnection: () -> Bool
  var agentNeedsDirectConnection: Bool { needsDirectConnection() }
  var remoteBackend: RemoteBackendSettingsModel?
  var isRemoteBackend: Bool { remoteBackend?.isRemote == true }
  var canManageBackend: Bool { remoteBackend?.canManageBackend ?? true }
  var canReadLiveProjectEvidence: Bool {
    // Connection status in Settings is only refreshed while that page is open.
    // The evidence request checks connectivity itself.
    remoteBackend?.frozen != true
  }

  init(api: HubAPI, dataSource: (any ViewerDataSource)? = nil, device: String, controls: CaptureControlling?,
       loginStartup: LoginStartup? = nil, preferences: UserDefaults = .standard,
       agentNeedsDirectConnection: @escaping () -> Bool = { false }) {
    self.preferences = preferences
    self.editHints = EditHints(preferences: preferences)
    self.settingsGroup = SettingsGroup(preference: preferences.string(forKey: SettingsGroup.preferenceKey))
    // 升级前点过“详细”的人存着这个键；不再读它，顺手删掉。
    preferences.removeObject(forKey: TimelineDensity.preferenceKey)
    self.api = api
    self.dataSource = dataSource ?? HTTPViewerDataSource(api: api)
    self.device = device
    self.controls = controls
    self.loginStartup = loginStartup
    self.needsDirectConnection = agentNeedsDirectConnection
  }

  /// 派生内容（整理结果、事项、项目归属）变了时让页面原地重读：屏幕上的内容一直在，读到新的再换上。
  /// 撤下正文（`revision`）只留给原始记录被删、缓存整份重置这种隐私上必须马上撤的情况。
  private(set) var contentRefresh = 0
  @ObservationIgnored private var contentRefreshTask: Task<Void, Never>?
  struct ContentKey: Hashable { let revision: Int; let refresh: Int }
  var contentKey: ContentKey { .init(revision: revision, refresh: contentRefresh) }

  /// 补写只增加记录。保存确认后立刻重读，让新内容在表单收起时就位。
  /// 修正、删除和切换中枢仍走 revision，不能继续显示旧正文。
  func didAddNote() {
    contentRefreshTask?.cancel()
    activeDaysCache.clear()
    contentRefresh += 1
    onRevision?()
  }

  /// 同步常常一小批一小批到，合并成一次重读。
  func refreshContentSoon() {
    contentRefreshTask?.cancel()
    contentRefreshTask = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(800))
      guard !Task.isCancelled else { return }
      PageReloads.note(.contentRefresh)
      self?.contentRefresh += 1
    }
  }

  /// 远程下推同步到达后刷新侧栏项目。原始记录被删或缓存重置时递增 revision 撤下正文（不反触发本地写回调）；
  /// 只是整理结果有增删时原地重读，不再整页清空——以前每轮整理删掉几个旧事项都会让时间线空一下再出来（2026-12-07 用户报告）。
  func applyRemoteSync(dropContent: Bool, contentChanged: Bool, reset: Bool = false) {
    if dropContent {
      activeDaysCache.clear()
      invalidateAfterExternalChange(reset ? .syncReset : .syncRemoved)
    } else if contentChanged {
      PageReloads.note(.syncRefresh)
      refreshContentSoon()
    }
    let binding = bindingRevision
    Task {
      if let latestProjects = try? await dataSource.projects(), binding == bindingRevision {
        adoptProjects(latestProjects)
      }
    }
  }

  /// 读的过程中内容又变了（数据变了、整理有了新结果）：这次读到的结果和错误都作废，交给新的那次读。
  /// 晚到的旧请求（比如手动重试）既不能把新内容换回旧的，也不能用它的错误遮住新内容（2026-12-08 审查发现）。
  func whileCurrent<T>(_ load: () async throws -> T) async throws -> T {
    let key = contentKey
    do {
      let value = try await load()
      try Task.checkCancellation()
      guard contentKey == key else { throw CancellationError() }
      return value
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      guard contentKey == key else { throw CancellationError() }
      throw error
    }
  }

  /// 本机缓存整个清掉了（后台重置、换了后台）：读过的内容和侧栏的项目名一起撤下，再重新读。
  /// 不等之后的读取成功，读取失败时旧内容也不留在屏幕上。
  func discardAfterWipe() {
    projects = []
    applyRemoteSync(dropContent: true, contentChanged: true, reset: true)
  }

  func rememberSearch(_ text: String) {
    recentSearches.removeAll { $0 == text }
    // 接着打下去的词替掉前半截。
    if let last = recentSearches.first, text.hasPrefix(last) { recentSearches.removeFirst() }
    recentSearches = Array(([text] + recentSearches).prefix(6))
  }

  func resetForBindingChange() {
    nativePlace = nil
    systemSheet = nil
    mediaImport = nil
    sessionImport = nil
    segmentCutFlow?.close()
    segmentCutFlow = nil
    closeSegmentAction(notice: L10n.segmentConnectionChanged)
    bindingRevision += 1
    stopProjectCheck()
    sharedRequest += 1
    remoteBackend?.refreshContext()
    readingPage = .review
    resetReading()
    resetSettingsDetail()
    backendWatch = BackendWatch()
    backendSetup = nil
    backendChecked = false
    projects = []
    projectToRemove = nil
    projectEdit = nil
    removingProject = false
    projectRemovalError = nil
    pending = []
    speakers = []
    deviceNames = [:]
    registeredDeviceID = nil
    retryDeviceNames = false
    sharedError = nil
    extensions = ExtensionSettings()
    reviewDay = nil
    timelineSearch = ""
    recentSearches = []
    timelinePendingExpanded = false
    agentReadsToday = nil
    statusCountsSampledAt = nil
    presentedFirstAgentRead = nil
    recordsTotal = nil
    autoBackup = nil
    backupKeyHint = false
    recentDeletionRequest = nil
    catchUpRequest = nil
    catchUpRequestedAt = nil
    historyFocus = nil
    activeDaysCache.clear()
    invalidateAfterExternalChange(.backendChanged)
  }

  func clearViewerCacheState() {
    nativePlace = nil
    systemSheet = nil
    mediaImport = nil
    sessionImport = nil
    sharedRequest += 1
    bindingRevision += 1
    projects = []
    projectToRemove = nil
    projectEdit = nil
    resetReading()
    resetSettingsDetail()
    activeDaysCache.clear()
    invalidateAfterExternalChange(.syncReset)
  }

  private func invalidateAfterExternalChange(_ reason: PageReloadStats.Reason) {
    externalClearReason = reason
    suppressRevisionCallback = true
    revision += 1
    suppressRevisionCallback = false
  }

  func refreshShared() async {
    sharedRequest += 1
    let request = sharedRequest
    var projectError: String?
    do {
      let latestProjects = try await dataSource.projects()
      try Task.checkCancellation()
      guard request == sharedRequest else { return }
      adoptProjects(latestProjects)
    } catch is CancellationError {
      return
    } catch {
      guard request == sharedRequest else { return }
      projectError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
    do {
      async let q = api.pending()
      async let s = api.speakers()
      let latest = try await (q, s)
      try Task.checkCancellation()
      guard request == sharedRequest else { return }
      // 待确认多了或少了时，时间线顶部那一行和面板角标一起顺滑变化。
      let changed = pending.map(\.id) != latest.0.map(\.id)
      withAnimation(changed ? Motion.standard : nil) { (pending, speakers) = latest }
      sharedError = projectError
    } catch is CancellationError {
    } catch {
      guard request == sharedRequest else { return }
      sharedError = projectError ?? UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed)
    }
  }

  func didResolvePending(_ id: String) {
    sharedRequest += 1
    pending.removeAll { $0.id == id }
    if pending.isEmpty { timelinePendingExpanded = false }
    Task { await refreshShared() }
  }

  func refreshCapture() { if let c = controls?.captureSnapshot(), c != capture { capture = c } }
  func perform(_ action: CaptureAction) { controls?.perform(action); refreshCapture() }

  func importRecentSession(_ source: String) async {
    guard sessionImport?.running != true, let reader = controls as? SessionHistoryImporting,
          !capture.isPaused, let parent = capture.source("agent-sessions"), parent.enabled, parent.canRunNow,
          capture.sessionCapture.importPauses(for: source) != nil else { return }
    let binding = bindingRevision
    sessionImport = .init(source: source)
    let result = await reader.importRecentSession(source)
    guard binding == bindingRevision else { return }
    refreshCapture()
    sessionImport = .init(source: source, finished: Date(), receipt: result)
    if let result, result.accepted > 0 { refreshContentSoon() }
  }

  func project(_ id: String?) -> Project? { id.flatMap { id in projects.first { $0.id == id } } }

  func confirmProjectRemoval(_ project: Project) async {
    guard !removingProject else { return }
    projectRemovalError = nil
    removingProject = true
    defer { removingProject = false }
    do { try await removeProject(project.id) } catch { projectRemovalError = UserFacingError.message(for: error, fallback: L10n.Settings.settingsRequestFailed) }
  }

  func removeProject(_ id: String) async throws {
    try await api.removeProject(id)
    sharedRequest += 1
    removeProjectPages(id)
    // 移除项目不删任何原始记录，只是归属变了：通知缓存去取新的，页面原地重读，不清空正在看的内容（2026-12-07 用户报告移除后时间线先空一下）。
    onRevision?()
    refreshContentSoon()
    await refreshShared()
  }

  func editProject(_ edit: ProjectEdit, value: String) async throws {
    let binding = bindingRevision
    let id = edit.project.id
    let result: Project
    switch edit.kind {
    case .rename: result = try await api.renameProject(id, name: value)
    case .merge: result = try await api.mergeProject(id, into: value)
    }
    guard binding == bindingRevision else { throw CancellationError() }
    if let index = projects.firstIndex(where: { $0.id == result.id }) { projects[index] = result }
    else { projects.append(result) }
    if edit.kind == .merge {
      let showTarget = !settingsPresented && (readingPage == .project(id) || readingPath.contains(.project(id)))
      removeProjectPages(id)
      if showTarget { section = .project(result.id) }
    }
    sharedRequest += 1
    pending.removeAll { item in
      item.kind == "project" && item.payload.projectId == id ||
        edit.kind == .merge && item.kind == "merge" && (item.payload.a == id || item.payload.b == id)
    }
    if pending.isEmpty { timelinePendingExpanded = false }
    onRevision?()
    refreshContentSoon()
  }

  func setTaskStatus(_ id: String, to status: HubAPI.TaskStatus) async throws {
    let binding = bindingRevision
    _ = try await api.setTaskStatus(id, to: status)
    guard binding == bindingRevision else { throw CancellationError() }
    onRevision?()
    refreshContentSoon()
  }

  /// 读到新的项目列表。开着或存着的项目页对应的项目不在列表里时，先不换列表，隔一会儿再读一次：
  /// 同步中途缓存可能暂时缺这个项目（2026-12-07 审查发现），两次都缺同一个项目才算它被移除，它的页面回到时间线。
  private func adoptProjects(_ latest: [Project]) {
    let missing = projectPages(missingFrom: latest)
    guard !missing.isEmpty else {
      stopProjectCheck()
      projects = latest
      return
    }
    guard projectCheckID == nil else { return }
    let binding = bindingRevision, id = UUID()
    projectCheckID = id
    projectCheck = Task { [weak self] in
      defer { if self?.projectCheckID == id { self?.stopProjectCheck() } }
      try? await Task.sleep(for: Self.projectRecheckDelay)
      guard let self, !Task.isCancelled, binding == self.bindingRevision else { return }
      guard let again = try? await self.dataSource.projects(), !Task.isCancelled, binding == self.bindingRevision else { return }
      self.closeProjectPages(missing.intersection(self.projectPages(missingFrom: again)))
      // 这次才缺的项目按新列表重新核实。
      self.stopProjectCheck()
      self.adoptProjects(again)
    }
  }

  static var projectRecheckDelay: Duration = .seconds(3)
  @ObservationIgnored private var projectCheck: Task<Void, Never>?
  @ObservationIgnored private var projectCheckID: UUID?

  private func stopProjectCheck() {
    projectCheck?.cancel()
    projectCheck = nil
    projectCheckID = nil
  }

  /// 在这里移除项目是确定的，直接关掉它的页面。
  private func removeProjectPages(_ id: String) {
    projects.removeAll { $0.id == id }
    closeProjectPages([id])
  }

  private static func projectID(of page: Page) -> String? {
    if case .project(let id) = page { return id }
    return nil
  }

  private static func projectID(of route: Route) -> String? {
    switch route {
    case .project(let id), .projectEvidenceRecord(project: let id, record: _): id
    default: nil
    }
  }

  /// 开着或存着的页面里，项目已经不在这份列表里的。
  private func projectPages(missingFrom latest: [Project]) -> Set<String> {
    let kept = Set(latest.map(\.id))
    let pages = [readingPage] + parked.map(\.page)
    let routes = readingPath + parked.flatMap(\.path)
    return Set(pages.compactMap(Self.projectID(of:)) + routes.compactMap(Self.projectID(of:))).subtracting(kept)
  }

  private func closeProjectPages(_ removed: Set<String>) {
    guard !removed.isEmpty else { return }
    func gone(_ page: Page) -> Bool { Self.projectID(of: page).map(removed.contains) ?? false }
    func gone(_ route: Route) -> Bool { Self.projectID(of: route).map(removed.contains) ?? false }
    if gone(readingPage) || readingPath.contains(where: gone) {
      if settingsPresented {
        readingPage = .review
        readingPath = []
        reading = ReadingSession()
      } else { showReview() }
    }
    parked.removeAll { gone($0.page) || $0.path.contains(where: gone) }
  }

  /// 时间线正在看的那天。选回今天就继续跟随今天。
  func shownDay(today: Date) -> Binding<Date> {
    Binding(get: { self.reviewDay ?? today }, set: {
      self.reviewDay = $0 == today ? nil : $0
      self.historyFocus = nil
    })
  }

  func showReview(_ day: Date? = nil) {
    // 先换到时间线再收起详情：刚才那一页（比如搜索）打开的详情留在它自己那里。
    section = .review
    reviewDay = day.flatMap { Calendar.current.isDateInToday($0) ? nil : Calendar.current.startOfDay(for: $0) }
    setPath([], in: .reading)
    showsDayRecords = false
    timelinePendingExpanded = false
    historyFocus = nil
  }

  func showPending() {
    showReview()
    timelinePendingExpanded = !pending.isEmpty
  }

  /// 菜单栏面板里搜一句话：在搜索页列出结果，搜索框里就是这句话，可以接着改。
  func showSearch(_ text: String) {
    section = .search
    setPath([], in: .reading)
    timelineSearch = text
    wantsSearchFocus = true
  }

  /// Start at this product's records, even if a previous search was pinned to a project, a day or marked quotes.
  func showSourceRecords(_ source: String) {
    showSearch("")
    reading = ReadingSession()
    reading.state { TimelineSearchReading() }.filter.source = source
    nativeReader?.navigate(["page": "search", "source": source])
  }

  /// 弹出删除最近的记录的确认框；这台设备管不了当前后台时什么也不做。
  func requestRecentDeletion() {
    guard let binding = recentDeletionBinding else { recentDeletionRequest = nil; return }
    noteDiagnosticButton(.openRecentDeletion)
    recentDeletionRequest = .init(binding: binding)
  }

  func showDayRecords(_ day: Date, record: String? = nil, search: RecordSearchFocus? = nil) {
    showReview(day)
    showsDayRecords = true
    guard let record else { return }
    let target = Calendar.current.startOfDay(for: day)
    let review = reading.state { ReviewDayReading(day: target) }
    let focus = HistoryRecordFocus(record: record, search: search)
    review.changeDay(to: target)
    review.detailed.open(focus)
    historyFocus = focus
  }

  func showSettings(_ group: SettingsGroup? = nil) {
    focusDeviceList = false
    if let group { selectSettingsGroup(group) }
    else { resetSettingsDetail() }
    settingsPresented = true
  }

  /// List 挂载时会把已选中的分类写回来。只有切换分类才回到根页，
  /// 否则从侧栏计数、准备清单或备份提醒打开的子页会立刻被关掉。
  var settingsListSelection: Binding<SettingsGroup?> {
    Binding(get: { self.settingsGroup }, set: { group in
      guard self.settingsPresented, let group, group != self.settingsGroup else { return }
      self.selectSettingsGroup(group)
    })
  }

  func selectSettingsGroup(_ group: SettingsGroup) {
    if settingsGroup == group {
      resetSettingsDetail()
    } else {
      settingsGroup = group
    }
  }

  func closeSettings() {
    guard settingsPresented else { return }
    resetSettingsDetail()
    settingsPresented = false
  }

  private func resetSettingsDetail() {
    settingsPath = []
    settingsReading = ReadingSession()
  }

  private func resetReading() {
    readingPath = []
    reading = ReadingSession()
    parked = []
  }

  func showDeviceSettings() {
    showSettings(.devices)
    focusDeviceList = true
  }

  /// 打开某一页设置并直接进到它的下一级页面。
  func showSettings(_ group: SettingsGroup, page: SettingsSubpage) {
    showSettings(group)
    setPath([.settings(page)], in: .settings)
  }

  func openModelSettings() { showSettings(.ai, page: .models) }
  func openBackendSettings() { showSettings(.advanced, page: .backend) }

  func agentReadCountInput(at date: Date, visible: Bool, enabled: Bool = true, reduced: Bool) -> AgentReadCounter.Input {
    let calendar = Calendar.current
    let day = calendar.startOfDay(for: date)
    let count = statusCountsSampledAt.flatMap { calendar.isDate($0, inSameDayAs: day) ? agentReadsToday : nil }
    return .init(day: day, scope: bindingRevision, count: count, sampledAt: statusCountsSampledAt,
                 visible: visible, canShow: enabled && capture.canShowAgentReads, reduced: reduced)
  }

  /// 只取侧栏和时间线提醒要的两个计数；取不到时清成 nil，界面就不写。
  func refreshStatusCounts() async {
    struct Status: Decodable {
      struct Records: Decodable { let total: Int }
      let agentReadsToday: Int?
      let records: Records?
    }
    let binding = bindingRevision
    statusRequest += 1
    let request = statusRequest
    do {
      let status = try await api.get(Status.self, "/v1/status", device: .init("status.get"))
      try Task.checkCancellation()
      guard binding == bindingRevision, request > appliedStatusRequest else { return }
      appliedStatusRequest = request
      agentReadsToday = status.agentReadsToday
      statusCountsSampledAt = .now
      recordsTotal = status.records?.total
      await refreshFirstAgentRead()
    } catch is CancellationError {
    } catch {
      guard binding == bindingRevision, request > appliedStatusRequest else { return }
      appliedStatusRequest = request
      agentReadsToday = nil
      statusCountsSampledAt = .now
      recordsTotal = nil
    }
  }

  private func refreshFirstAgentRead() async {
    let binding = bindingRevision
    let viewerRevision = revision
    let now = Date.now
    let calendar = Calendar.current
    let today = calendar.startOfDay(for: now)
    guard (agentReadsToday ?? 0) > 0, !firstAgentReadOffered, !preferences.bool(forKey: FirstAgentRead.preferenceKey),
          firstAgentRead?.date.map({ calendar.isDate($0, inSameDayAs: today) }) != true,
          firstAgentReadRequestBinding != binding else { return }
    firstAgentReadRequestBinding = binding
    defer { if firstAgentReadRequestBinding == binding { firstAgentReadRequestBinding = nil } }
    guard let page = try? await api.audit(tool: nil, cursor: nil), !Task.isCancelled,
          binding == bindingRevision, viewerRevision == revision, calendar.isDate(.now, inSameDayAs: today) else { return }
    switch FirstAgentRead.select(page.reads, now: now, calendar: calendar) {
    case .previousDay: markFirstAgentReadSeen()
    case .today(let read): firstAgentRead = read
    case .none: break
    }
  }

  func offerFirstAgentRead(_ read: AuditRead) -> Bool {
    guard firstAgentRead?.id == read.id, !firstAgentReadOffered, !preferences.bool(forKey: FirstAgentRead.preferenceKey) else { return false }
    firstAgentReadOffered = true
    presentedFirstAgentRead = read
    return true
  }

  func retireFirstAgentRead() { presentedFirstAgentRead = nil }

  func markFirstAgentReadSeen() { preferences.set(true, forKey: FirstAgentRead.preferenceKey) }

  func deviceName(_ id: String) -> String { HistoryDeviceFilter.label(id, names: deviceNames) }

  func isOwnDevice(_ id: String) -> Bool { id == (registeredDeviceID ?? device) }

  func deviceFilterNames(_ ids: [String]) -> [String: String] {
    let missing = Set(ids).subtracting(deviceNames.keys)
    guard !missing.isEmpty else { return deviceNames }
    let fallback = Dictionary(uniqueKeysWithValues: missing.map { ($0, deviceName($0)) })
    let labels = HistoryDeviceFilter.distinctNames(fallback, reserving: Set(deviceNames.values))
    return deviceNames.merging(labels) { known, _ in known }
  }

  func adoptDeviceNames(_ settings: DeviceSettings) {
    deviceNameRequest += 1
    retryDeviceNames = false
    registeredDeviceID = settings.currentDeviceId
    let names = settings.displayNames
    if deviceNames != names { deviceNames = names }
  }

  func nameDevices(_ ids: [String]) async {
    guard ids.contains(where: { deviceNames[$0] == nil }) else { return }
    await refreshDeviceNames()
  }

  // Pick up edits made on another computer on the visible window's existing refresh cycle.
  func refreshDeviceNamesIfNeeded() async {
    guard !deviceNames.isEmpty || retryDeviceNames, section != .settings else { return }
    await refreshDeviceNames()
  }

  private func refreshDeviceNames() async {
    guard canManageBackend else { return }
    deviceNameRequest += 1
    let request = deviceNameRequest, binding = bindingRevision
    do {
      let settings = try await api.deviceSettings()
      guard !Task.isCancelled, request == deviceNameRequest, binding == bindingRevision, canManageBackend else { return }
      retryDeviceNames = false
      if let settings { adoptDeviceNames(settings) }
    } catch {
      guard !Task.isCancelled, request == deviceNameRequest, binding == bindingRevision, canManageBackend else { return }
      retryDeviceNames = true
    }
  }

  func speakerNames(_ ids: [String]) -> [String] {
    ids.map { id in speakers.first { $0.id == id }?.display ?? id }
  }
}


/// 时间线顶部的准备清单什么时候出现。这次运行里后台还没好过时照实显示（首次安装、正在启动）；
/// 好过以后，偶尔一两次没回话（刚移除项目、电脑刚睡醒时后台在忙）不算，连续 15 秒都不行才显示。
struct BackendWatch {
  static let grace: TimeInterval = 15
  private var seenReady = false
  private var troubleSince: Date?

  var inDoubt: Bool { troubleSince != nil }

  mutating func update(_ step: AppSetup.ChecklistStep?, at now: Date) -> AppSetup.ChecklistStep? {
    guard let step else {
      seenReady = true
      troubleSince = nil
      return nil
    }
    guard seenReady else { return step }
    let since = troubleSince ?? now
    troubleSince = since
    return now.timeIntervalSince(since) >= Self.grace ? step : nil
  }
}
