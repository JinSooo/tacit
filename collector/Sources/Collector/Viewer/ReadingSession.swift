import AppKit
import struct CollectorCore.HubBinding
import enum CollectorCore.ViewerTime
import SwiftUI
import Observation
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
}

/// Use the clip view to store an exact reading offset on macOS 14 as well as newer systems.
@MainActor final class ReadingPosition {
  fileprivate(set) var offset: CGFloat?

  init(offset: CGFloat? = nil) { self.offset = offset }
}

extension View {
  func rememberReadingPosition(_ position: ReadingPosition, ready: Bool = true) -> some View {
    background(alignment: .topLeading) {
      ReadingPositionProbe(position: position, ready: ready)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }
  }
}

struct ReadingPositionProbe: NSViewRepresentable {
  let position: ReadingPosition
  let ready: Bool

  func makeNSView(context: Context) -> Probe { Probe() }
  func updateNSView(_ view: Probe, context: Context) { view.configure(position, ready: ready) }
  static func dismantleNSView(_ view: Probe, coordinator: ()) { view.stop() }

  final class Probe: NSView {
    private var position: ReadingPosition?
    private var ready = false
    private var restoring: CGFloat?
    private var restorationTimeout: Task<Void, Never>?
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
      restorationTimeout?.cancel()
      restorationTimeout = nil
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
        let clip = scroll.contentView
        clip.postsBoundsChangedNotifications = true
        observe(NSView.boundsDidChangeNotification, object: clip) { $0.boundsChanged() }
        observe(NSScrollView.willStartLiveScrollNotification, object: scroll) { $0.keepCurrentPosition() }
        // A legacy mouse may send only didLiveScroll.
        observe(NSScrollView.didLiveScrollNotification, object: scroll) { $0.keepCurrentPosition() }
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
      guard ready, let clip = scrollView?.contentView else { return }
      if restoring == nil { position?.offset = clip.bounds.minY }
      else { schedule() }
    }

    private func keepCurrentPosition() {
      stopRestoring()
      if let clip = scrollView?.contentView { position?.offset = clip.bounds.minY }
    }

    private func restore() {
      guard ready, let target = restoring, let scroll = scrollView else { return }
      let clip = scroll.contentView
      var bounds = clip.bounds
      bounds.origin.y = target
      let allowed = clip.constrainBoundsRect(bounds).origin
      if abs(allowed.y - target) < 1 {
        clip.scroll(to: allowed)
        scroll.reflectScrolledClipView(clip)
        if abs(clip.bounds.minY - target) < 1 {
          position?.offset = clip.bounds.minY
          stopRestoring()
          return
        }
      }

      // Lazy content can briefly be too short. Wait for layout to make the
      // target reachable without scrolling part-way or writing the clamp back.
      // If the content really did shrink, keep the new position after it settles.
      if restorationTimeout == nil {
        restorationTimeout = Task { [weak self] in
          do { try await Task.sleep(for: .seconds(2)) }
          catch { return }
          self?.keepCurrentPosition()
        }
      }
    }

    private func stopRestoring() {
      restoring = nil
      restorationTimeout?.cancel()
      restorationTimeout = nil
    }
  }
}

@MainActor @Observable final class ReviewDayReading {
  let diary = Loader<DayDiary?>(animated: true)
  let records = Loader<[HistoryRecord]>(animated: true)
  var loadedRevision: Int?
  var expanded: String?
  var setup: (readiness: SetupReadiness, minuteModel: ModelTierConfig?)?
  var backendSetup: AppSetup.ChecklistStep?
  var backendChecked = false
  let securityEvents = TimelineSecurityEventState()
  var day: Date
  var refresh = 0
  var activityIntervals: [DateInterval] = []
  var compactPosition = ReadingPosition()
  var detailed = HistoryPageReading()

  init(day: Date) { self.day = day }
}

@MainActor @Observable final class TimelineSegmentRecordsReading {
  let records = Loader<[HistoryRecord]>(animated: true)
  var showsBackgroundRecords = false
  var loadedKey: TimelineSegmentRecords.LoadKey?
}

@MainActor @Observable final class TimelineSearchReading {
  struct Filter: Hashable {
    var firstDay: Date
    var lastDay: Date
    var source = ""

    init(day: Date = Date()) {
      firstDay = Calendar.current.startOfDay(for: day)
      lastDay = firstDay
    }

    func apply(to query: inout HubAPI.RecordQuery) {
      query.from = ViewerTime.dayQuery(firstDay).from
      query.to = ViewerTime.dayQuery(lastDay).to
      query.source = source.isEmpty ? nil : source
    }
  }

  var filter: Filter?
  var markedOnly = false
  struct Results {
    let filter: Filter?
    let query: String
    /// 读到这批结果时的数据版本；删除、修正之后旧结果不再显示。
    let revision: Int
    let segments: [HubAPI.TimelineResult.Day]
    let labeledProjectDays: Set<String>
    let records: [HistoryRecord]
    let segmentCursor: String?
    let recordCursor: String?
    var hasMore: Bool { segmentCursor != nil || recordCursor != nil }
  }

  var result: Results?
  var expanded: String?
  let position = ReadingPosition()
}

@MainActor @Observable final class ProjectReading {
  var overview: (revision: Int, brief: String)?
  let context = Loader<[HubThread]>(animated: true)
  let timeline = Loader<HubAPI.TimelineResult>(animated: true)
  var expandedThread: String?
  var loadedMore = false
  var expandedSegment: String?
  var loadedRevision: Int?
  var contextRevision: Int?
  let position = ReadingPosition()
}

@MainActor @Observable final class HistoryPageReading {
  enum Selection: Hashable { case segment(String), record(String, search: RecordSearchFocus? = nil) }
  struct Activity {
    let segments: [HistorySegment]
    let conversations: [ConversationRef]
    let missing: [HistoryRecord]
  }
  struct LoadKey: Equatable {
    let refresh: Int
    let revision: Int
    let missing: [String]
  }

  let activity = Loader<Activity>(animated: true)
  var loadedKey: LoadKey?
  var selection: Selection?
  var expanded: Set<String> = []
  var brush: ClosedRange<Date>?
  var lane: Lane?
  var device: String?
  let position = ReadingPosition()
  let inspector = ReadingSession()
}

@MainActor @Observable final class RecordReading {
  var loadedBinding: HubBinding.Route?
  var detail: RecordDetail?
  var conversation: ConversationDetail?
  var error: String?
  var loadedRevision: Int?
  var showOriginal: Bool?
  let position = ReadingPosition()
}

@MainActor @Observable final class ReviewItemReading {
  let item = Loader<DayDiary.Item?>()
  var loadedRevision: Int?
  let position = ReadingPosition()
}

@MainActor @Observable final class TaskReading {
  let detail = Loader<EntityDetail>()
  let evidence = Loader<[Evidence]>()
  let position = ReadingPosition()
  var loadedRevision: Int?
  var depth = 1
}

@MainActor @Observable final class StoryReading {
  let title = Loader<String>(animated: true)
  let position = ReadingPosition()
  var loadedRevision: Int?
}

@MainActor @Observable final class StoryUpdatesReading {
  let story = Loader<[HubAPI.TimelineResult.Day]>(animated: true)
  var loadedRevision: Int?
  var expandedRecord: String?
}
