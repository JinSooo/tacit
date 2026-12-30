import AppKit
import enum CollectorCore.L10n
import struct CollectorCore.HubBinding
import enum CollectorCore.ViewerTime
import SwiftUI
import Observation
import struct CollectorCore.DistillHealth
import struct CollectorCore.DayDiary
import struct CollectorCore.HistoryRecord
import struct CollectorCore.HistorySegment
import struct CollectorCore.ConversationRef
import struct CollectorCore.HubThread
import struct CollectorCore.RecordDetail
import struct CollectorCore.ConversationDetail
import struct CollectorCore.EntityDetail
import struct CollectorCore.Evidence
import enum CollectorCore.Lane

/// The main reader is unmounted during Settings. Keep its navigation state and
/// loaded content in memory so its views and their tasks can actually disappear.
@MainActor final class ReadingSession {
  struct Location: Hashable {
    var stack: ViewerStack = .reading
    var path: [Route] = []
    var subpage: String? = nil

    func child(_ subpage: String) -> Self {
      .init(stack: stack, path: path, subpage: subpage)
    }
  }

  private struct Key: Hashable {
    let type: ObjectIdentifier
    let location: Location
  }
  private var states: [Key: AnyObject] = [:]

  func state<State: AnyObject>(_ location: Location = .init(), make: () -> State) -> State {
    let key = Key(type: ObjectIdentifier(State.self), location: location)
    if let state = states[key] as? State { return state }
    let state = make()
    states[key] = state
    return state
  }

  func discardDestinations(after path: [Route]) {
    states = states.filter { path.starts(with: $0.key.location.path) }
  }

  /// 数据变了（修正、删除、别的设备同步来）时换成的新会话：正文一条不留，只带走看到哪、展开了哪几段、筛了什么，
  /// 读者不会因为改了一句话就被扔回页首。
  func samePlace(keepingSelection: Bool) -> ReadingSession {
    let next = ReadingSession()
    next.states = states.compactMapValues { ($0 as? any ReadingPlace)?.samePlace(keepingSelection: keepingSelection) }
    next.isReturning = true
    return next
  }

  /// 换成新会话后还没回到原处。这时内容一次换到位：一行行长出来的动画会让位置停不准。
  fileprivate(set) var isReturning = false
}

struct ReturnsInPlace: ViewModifier {
  let stack: ViewerStack
  @Environment(ViewerStore.self) private var store
  func body(content: Content) -> some View {
    let session = store.session(in: stack)
    content.transaction { if session.isReturning { $0.animation = nil } }
      // 不记滚动位置的页面（设置里的下一级）不会报“到了”，过一会儿自己放开动画。
      .task(id: ObjectIdentifier(session)) {
        try? await Task.sleep(for: .seconds(2))
        if !Task.isCancelled { session.isReturning = false }
      }
  }
}

/// 能在清空正文后保留阅读位置的页面状态。`keepingSelection` 只在自己改动时为真：
/// 外面同步来的改动可能已经删掉了选中的那条。
@MainActor private protocol ReadingPlace: AnyObject {
  func samePlace(keepingSelection: Bool) -> Self
}

/// Use the clip view to store an exact reading offset on macOS 14 as well as newer systems.
@MainActor @Observable final class ReadingPosition {
  @ObservationIgnored fileprivate(set) var offset: CGFloat? {
    didSet {
      let past = Self.isPastTitle(offset)
      if past != isPastTitle { isPastTitle = past }
    }
  }
  /// 页首那行标题已经滚出去了。只在越过的那一刻变化，不随每一帧滚动重画。
  private(set) var isPastTitle: Bool
  private static func isPastTitle(_ offset: CGFloat?) -> Bool { (offset ?? 0) > 72 }

  init(offset: CGFloat? = nil) {
    self.offset = offset
    isPastTitle = Self.isPastTitle(offset)
  }
  convenience init(at position: ReadingPosition) { self.init(offset: position.offset) }
}

extension View {
  /// `ready` 为真时内容已经读好，可以回到上次的位置。
  func rememberReadingPosition(_ position: ReadingPosition, ready: Bool = true,
                               onUserScrollChanged: ((Bool) -> Void)? = nil, onSettled: (() -> Void)? = nil) -> some View {
    modifier(RememberedReadingPosition(position: position, ready: ready, onUserScrollChanged: onUserScrollChanged, onSettled: onSettled))
  }
}

private struct RememberedReadingPosition: ViewModifier {
  let position: ReadingPosition
  let ready: Bool
  let onUserScrollChanged: ((Bool) -> Void)?
  let onSettled: (() -> Void)?
  /// 回到原处之前先不露出来，免得先闪一下页首再跳下去。
  @State private var returning: Bool
  @Environment(ViewerStore.self) private var store: ViewerStore?

  init(position: ReadingPosition, ready: Bool, onUserScrollChanged: ((Bool) -> Void)?, onSettled: (() -> Void)?) {
    self.position = position
    self.ready = ready
    self.onUserScrollChanged = onUserScrollChanged
    self.onSettled = onSettled
    _returning = State(initialValue: (position.offset ?? 0) > 0)
  }

  func body(content: Content) -> some View {
    content
      .opacity(returning ? 0 : 1)
      .animation(Motion.quick, value: returning)
      .background(alignment: .topLeading) {
        ReadingPositionProbe(position: position, ready: ready, onUserScrollChanged: onUserScrollChanged) {
          returning = false
          store?.reading.isReturning = false
          store?.session(in: .settings).isReturning = false
          onSettled?()
        }
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
      }
      .task {
        // 读得慢时不能一直空着，先让加载状态出来。
        try? await Task.sleep(for: Motion.loadingDelay)
        returning = false
      }
  }
}

struct ReadingPositionProbe: NSViewRepresentable {
  let position: ReadingPosition
  let ready: Bool
  var onUserScrollChanged: ((Bool) -> Void)?
  var onSettled: () -> Void = {}

  func makeNSView(context: Context) -> Probe { Probe() }
  func updateNSView(_ view: Probe, context: Context) {
    view.onSettled = onSettled
    view.onUserScrollChanged = onUserScrollChanged
    view.configure(position, ready: ready)
  }
  static func dismantleNSView(_ view: Probe, coordinator: ()) { view.stop() }

  final class Probe: NSView {
    var onSettled: () -> Void = {}
    var onUserScrollChanged: ((Bool) -> Void)?
    private var trackingScroll = false
    private var userScrolling = false
    private var scrollSettling: Task<Void, Never>?
    private var position: ReadingPosition?
    private var ready = false
    private var restoring: CGFloat?
    private var settling: Task<Void, Never>?
    private var documentHeight: CGFloat = 0
    private var scheduled = false
    private weak var scrollView: NSScrollView?
    private var observations: [NSObjectProtocol] = []

    func configure(_ position: ReadingPosition, ready: Bool) {
      if self.position !== position {
        stopRestoring()
        self.position = position
        restoring = position.offset
      }
      self.ready = ready
      schedule()
    }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      if window == nil { stop() }
      else { schedule() }
    }

    func stop() {
      observations.forEach(NotificationCenter.default.removeObserver)
      observations = []
      scrollView = nil
      settling?.cancel()
      settling = nil
      scrollSettling?.cancel()
      scrollSettling = nil
      trackingScroll = false
      userScrolling = false
    }

    private func schedule() {
      guard !scheduled else { return }
      scheduled = true
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.scheduled = false
        self.connect()
      }
    }

    private func connect() {
      guard window != nil, let scroll = enclosingScrollView else { return }
      if scrollView !== scroll {
        stop()
        scrollView = scroll
        onUserScrollChanged?(false)
        let clip = scroll.contentView
        clip.postsBoundsChangedNotifications = true
        observe(NSView.boundsDidChangeNotification, object: clip) { $0.boundsChanged() }
        observe(NSScrollView.willStartLiveScrollNotification, object: scroll) {
          $0.trackingScroll = true
          $0.scrollSettling?.cancel()
          $0.setUserScrolling(true)
          $0.keepCurrentPosition()
        }
        observe(NSScrollView.didLiveScrollNotification, object: scroll) {
          $0.setUserScrolling(true)
          $0.keepCurrentPosition()
          // A legacy mouse may send only didLiveScroll.
          if !$0.trackingScroll { $0.settleUserScroll() }
        }
        observe(NSScrollView.didEndLiveScrollNotification, object: scroll) {
          $0.trackingScroll = false
          $0.settleUserScroll()
        }
        if let document = scroll.documentView {
          document.postsFrameChangedNotifications = true
          observe(NSView.frameDidChangeNotification, object: document) { $0.schedule() }
        }
      }
      restore()
    }

    private func observe(_ name: Notification.Name, object: NSView, change: @escaping (Probe) -> Void) {
      observations.append(NotificationCenter.default.addObserver(forName: name, object: object, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated {
          if let self { change(self) }
        }
      })
    }

    private func boundsChanged() {
      guard ready, let scroll = scrollView else { return }
      guard restoring == nil else { schedule(); return }
      // 离开页面时内容先变短，系统会把位置往上夹一截；那不是读者滚的，不记。
      let clip = scroll.contentView.bounds, height = scroll.documentView?.frame.height ?? 0
      let clamped = height < documentHeight && clip.maxY >= height - 1 && clip.minY < position?.offset ?? 0
      documentHeight = height
      if !clamped { position?.offset = clip.minY }
    }

    private func keepCurrentPosition() {
      stopRestoring()
      if let clip = scrollView?.contentView { position?.offset = clip.bounds.minY }
      onSettled()
    }

    private func setUserScrolling(_ scrolling: Bool) {
      guard let onUserScrollChanged, userScrolling != scrolling else { return }
      userScrolling = scrolling
      onUserScrollChanged(scrolling)
    }

    private func settleUserScroll() {
      guard userScrolling else { return }
      scrollSettling?.cancel()
      scrollSettling = Task { [weak self] in
        do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
        self?.setUserScrolling(false)
      }
    }

    private func restore() {
      guard ready, let scroll = scrollView else { return }
      guard let target = restoring else { onSettled(); return }
      PageReloads.note(.positionRestore)
      let clip = scroll.contentView
      var bounds = clip.bounds
      bounds.origin.y = target
      clip.scroll(to: clip.constrainBoundsRect(bounds).origin)
      scroll.reflectScrolledClipView(clip)
      if abs(clip.bounds.minY - target) < 1 {
        keepCurrentPosition()
        return
      }
      // A lazy list measures rows only when they come into view. Go as far as the
      // content allows without writing the clamp back, then continue as it grows.
      // If it stops growing, the content really did shrink: stay at the nearest point.
      settling?.cancel()
      settling = Task { [weak self] in
        do { try await Task.sleep(for: .milliseconds(200)) }
        catch { return }
        // A refresh can replace the list with a short loading view, or its
        // next layout can already be queued. Neither is a settled position.
        guard !Task.isCancelled, let self, self.ready, !self.scheduled else { return }
        self.keepCurrentPosition()
      }
    }

    private func stopRestoring() {
      restoring = nil
      settling?.cancel()
      settling = nil
    }
  }
}

@MainActor @Observable final class ReviewDayReading {
  let diary = Loader<DayDiary?>(animated: true)
  let records = Loader<[HistoryRecord]>(animated: true)
  var loadedRevision: Int?
  var expanded: String?
  /// 点开了的“零碎内容”折叠行。
  var openFolds: Set<String> = []
  var setup: (health: DistillHealth, minuteModel: ModelTierConfig?)?
  var setupTools: [AgentToolState]?
  let securityEvents = TimelineSecurityEventState()
  /// 这一天本机上没转写的录音。换天时换一份。
  private(set) var recovery = RecordingRecoveryDay()
  var viewedFailures = ViewedFailures()
  var day: Date {
    didSet { if day != oldValue { recovery = RecordingRecoveryDay() } }
  }
  var refresh = 0
  var activityIntervals: [DateInterval] = []
  var compactPosition = ReadingPosition()
  var detailed = HistoryPageReading()

  init(day: Date) { self.day = day }

  /// 翻日时等新内容齐了再换；从搜索定位时先换到正确的日期，原文可以独立读取。
  func changeDay(to target: Date) {
    guard day != target else { return }
    day = target
    loadedRevision = nil
    expanded = nil
    openFolds = []
    activityIntervals = []
    compactPosition = ReadingPosition()
    detailed = HistoryPageReading(device: detailed.device)
    diary.value = nil
    diary.error = nil
    records.value = nil
    records.error = nil
  }
}

extension ReviewDayReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> ReviewDayReading {
    let next = ReviewDayReading(day: day)
    next.expanded = expanded
    next.openFolds = openFolds
    // 准备清单要的状态不是正文，带过去，免得重建时那几行先消失再出现。
    next.setup = setup
    next.setupTools = setupTools
    next.viewedFailures = viewedFailures
    next.compactPosition = ReadingPosition(at: compactPosition)
    next.detailed = detailed.samePlace(keepingSelection: keepingSelection)
    return next
  }
}

@MainActor @Observable final class TimelineSegmentRecordsReading {
  // A loaded excerpt can change the row height by several screens in one update.
  let records = Loader<[HistoryRecord]>()
  /// 段里录音所在的几场对话（整理过的原文），展开时按发言人列出来。
  var conversations: [ConversationDetail] = []
  var showsBackgroundRecords = false
  var loadedKey: TimelineSegmentRecords.LoadKey?
}

extension TimelineSegmentRecordsReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> TimelineSegmentRecordsReading {
    let next = TimelineSegmentRecordsReading()
    next.showsBackgroundRecords = showsBackgroundRecords
    return next
  }
}

@MainActor @Observable final class TimelineSearchReading {
  struct Filter: Hashable {
    /// 两端各是当天的起点，都算在内；nil 是不限日期。
    var days: ClosedRange<Date>?
    var source: String?
    var project: String?
    var isActive: Bool { days != nil || source != nil || project != nil }

    func apply(to query: inout HubAPI.RecordQuery) {
      query.from = days.map { ViewerTime.dayQuery($0.lowerBound).from }
      query.to = days.map { ViewerTime.dayQuery($0.upperBound).to }
      query.source = source
    }

    /// 活动段按开始的那天、引用到的来源和所属项目筛。
    func matches(_ item: DayDiary.Item, calendar: Calendar = .current) -> Bool {
      if let source, !item.sources.contains(source) { return false }
      if let project, item.projectId != project { return false }
      guard let days else { return true }
      return item.start.map { days.contains(calendar.startOfDay(for: $0)) } ?? false
    }
  }

  var filter = Filter()
  var markedOnly = false
  func clearFilters() {
    filter = .init()
    markedOnly = false
  }
  /// 有没有标过重点原话，只用来决定“只看重点”出不出现，不留内容。
  var hasMarks = false
  struct Results {
    let filter: Filter
    let query: String
    /// 读到这批结果时的数据版本；删除、修正之后旧结果不再显示。
    let revision: Int
    let refresh: Int
    let binding: HubBinding.Route
    let segments: [HubAPI.TimelineResult.Day]
    var labeledProjectDays: Set<String>
    let records: [HistoryRecord]
    let segmentCursor: String?
    let recordCursor: String?
    let incomplete: TimelineSearchBatch.Part?
    let rows: [SearchResultRow]
    var hasMore: Bool { segmentCursor != nil || recordCursor != nil }
    let offline: Bool
    var showsLocalScope: Bool { offline && !rows.isEmpty }
    var noMatches: Bool { rows.isEmpty && !hasMore && incomplete == nil && !offline }
    var retryTerms: [String] {
      guard noMatches else { return [] }
      let parts = query.precomposedStringWithCanonicalMapping.split(maxSplits: 4, whereSeparator: \.isWhitespace)
      let term = #/\p{L}[\p{L}\p{Nd}]{1,19}/#
      guard (2...4).contains(parts.count), let first = parts.first, first.wholeMatch(of: term) != nil,
            parts.allSatisfy({ $0.wholeMatch(of: #/[\p{L}\p{Nd}]{1,20}/#) != nil }),
            parts.contains(where: { $0.lowercased() != first.lowercased() }) else { return [] }
      var seen = Set<String>()
      return parts.compactMap { word in
        guard word.wholeMatch(of: term) != nil, seen.insert(word.lowercased()).inserted else { return nil }
        return String(word)
      }
    }
    var emptyMessage: String? {
      guard rows.isEmpty, !hasMore, incomplete == nil else { return nil }
      return offline ? L10n.text(zh: "这台 Mac 上没找到匹配的记录。联网后再试。", en: "No matches on this Mac. Try again when connected.")
        : L10n.noMatchingActivitiesOrRecords
    }
    var missingFirstPage: Bool {
      incomplete == .timeline && segmentCursor == nil || incomplete == .records && recordCursor == nil
    }

    init(filter: Filter, query: String, revision: Int, refresh: Int, binding: HubBinding.Route,
         segments: [HubAPI.TimelineResult.Day], labeledProjectDays: Set<String>, records: [HistoryRecord],
         segmentCursor: String?, recordCursor: String?, incomplete: TimelineSearchBatch.Part? = nil, offline: Bool = false) {
      self.offline = offline
      self.filter = filter; self.query = query; self.revision = revision; self.refresh = refresh
      self.binding = binding; self.incomplete = incomplete
      self.segments = segments; self.labeledProjectDays = labeledProjectDays; self.records = records
      self.segmentCursor = segmentCursor; self.recordCursor = recordCursor
      rows = SearchResultRow.rows(segments: segments, records: records, query: query)
    }
  }

  var result: Results?
  func visibleResult(revision: Int, binding: HubBinding.Route?) -> Results? {
    guard let result, result.revision == revision, result.binding == binding else { return nil }
    return result
  }

  /// 重查从两路的第一页开始，不能复用本机游标或被同一次查询的缓存短路。
  func restartLocalSearch(query: String, revision: Int, binding: HubBinding.Route?) -> Bool {
    guard !markedOnly, let page = visibleResult(revision: revision, binding: binding),
          page.offline, page.query == query, page.filter == filter else { return false }
    result = nil
    return true
  }

  var expanded: String?
  // Keep a keyboard return point only while these results are live. Never
  // carry it or the extra hits across a lock or a change of record version.
  var revealedMatches: Set<String> = []
  var returnToHit: String?
  fileprivate(set) var position = ReadingPosition()
}

extension TimelineSearchReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> TimelineSearchReading {
    let next = TimelineSearchReading()
    next.position = .init(at: position)
    next.filter = filter
    next.markedOnly = markedOnly
    next.expanded = expanded
    return next
  }
}

@MainActor @Observable final class ProjectReading {
  var overview: (revision: Int, brief: String)?
  let context = Loader<[HubThread]>(animated: true)
  let timeline = Loader<HubAPI.TimelineResult>(animated: true)
  var expandedThread: String?
  var loadedMore = false
  var expandedSegment: String?
  var loadedRevision: Int?
  var loadedRefresh: Int?
  var contextRevision: Int?
  fileprivate(set) var position = ReadingPosition()
}

extension ProjectReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> ProjectReading {
    let next = ProjectReading()
    next.position = .init(at: position)
    next.expandedThread = expandedThread
    next.expandedSegment = expandedSegment
    return next
  }
}

@MainActor @Observable final class HistoryPageReading {
  enum Selection: Hashable { case segment(String), record(String, search: RecordSearchFocus? = nil) }
  struct Activity: Equatable {
    let segments: [HistorySegment]
    let conversations: [ConversationRef]
    let missing: [HistoryRecord]
  }
  struct LoadKey: Equatable {
    let refresh: Int
    let revision: Int
    let missing: [String]
  }


  typealias Groups = (segments: [HistorySegment], conversations: [ConversationRef])
  struct GroupRead {
    let day: Date
    let revision: Int
    let refresh: Int
    let content: Int
    let result: Result<Groups, Error>
  }
  // 仅供这次跳转读取一次。换天时整个阅读状态会更换。
  @ObservationIgnored var incoming: GroupRead?

  func takeGroups(on day: Date, key: LoadKey, content: Int) -> Result<Groups, Error>? {
    defer { incoming = nil }
    guard let incoming, incoming.day == day, incoming.revision == key.revision,
          incoming.refresh == key.refresh, incoming.content == content else { return nil }
    return incoming.result
  }

  let activity = Loader<Activity>(animated: true)
  var loadedKey: LoadKey?
  var selection: Selection?
  var expanded: Set<String> = []
  var brush: ClosedRange<Date>?
  var lane: Lane?
  var device: String?
  var hasFilter: Bool { lane != nil || device != nil || brush != nil }

  /// The chart owns its time range. Clearing toolbar filters must leave it intact.
  enum ToolbarFilter { case source, device }

  func clearToolbarFilter(_ filter: ToolbarFilter? = nil) {
    if filter != .device { lane = nil }
    if filter != .source { device = nil }
  }
  fileprivate(set) var position = ReadingPosition()
  fileprivate(set) var inspector = ReadingSession()

  init(device: String? = nil) { self.device = device }

  func open(_ focus: HistoryRecordFocus) {
    lane = nil
    device = nil
    brush = nil
    position = ReadingPosition()
    selection = .record(focus.record, search: focus.search)
  }
}

extension HistoryPageReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> HistoryPageReading {
    let next = HistoryPageReading(device: device)
    next.position = .init(at: position)
    next.inspector = inspector.samePlace(keepingSelection: keepingSelection)
    next.selection = keepingSelection ? selection : nil
    next.expanded = expanded
    next.brush = brush
    next.lane = lane
    return next
  }
}

@MainActor @Observable final class RecordReading {
  var loadedBinding: HubBinding.Route?
  var detail: RecordDetail?
  var conversation: ConversationDetail?
  /// 聊天里这句话和它前后的几句，以及在其中改看的另一句。
  var chat: [HistoryRecord] = []
  var message: String?
  var error: String?
  var loadedRevision: Int?
  var showOriginal: Bool?
  fileprivate(set) var position = ReadingPosition()
}

extension RecordReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> RecordReading {
    let next = RecordReading()
    next.position = .init(at: position)
    next.message = message
    next.showOriginal = showOriginal
    return next
  }
}

@MainActor @Observable final class TaskReading {
  let detail = Loader<EntityDetail>()
  let evidence = Loader<[Evidence]>()
  fileprivate(set) var position = ReadingPosition()
  var loadedRevision: Int?
  var loadedRefresh: Int?
  var evidenceRefresh: Int?
  var showsEvidence = false
  var locatedDecision = false
  var followsAnchor = true
  var openedDecision: String?
  var expandedFollowUp: String?
}

extension TaskReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> TaskReading {
    let next = TaskReading()
    next.position = .init(at: position)
    next.showsEvidence = showsEvidence
    next.locatedDecision = locatedDecision
    if keepingSelection {
      next.followsAnchor = followsAnchor
      next.openedDecision = openedDecision
      next.expandedFollowUp = expandedFollowUp
    }
    return next
  }
}

@MainActor @Observable final class StoryReading {
  let title = Loader<String>(animated: true)
  fileprivate(set) var position = ReadingPosition()
  var loadedRevision: Int?
  var loadedRefresh: Int?
}

extension StoryReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> StoryReading {
    let next = StoryReading()
    next.position = .init(at: position)
    return next
  }
}

@MainActor @Observable final class StoryUpdatesReading {
  let story = Loader<[HubAPI.TimelineResult.Day]>(animated: true)
  var loadedRevision: Int?
  var loadedRefresh: Int?
  var expandedRecord: String?
}

extension StoryUpdatesReading: ReadingPlace {
  fileprivate func samePlace(keepingSelection: Bool) -> StoryUpdatesReading {
    let next = StoryUpdatesReading()
    next.expandedRecord = expandedRecord
    return next
  }
}
