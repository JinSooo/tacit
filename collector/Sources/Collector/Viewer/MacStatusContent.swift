import AppKit
import CollectorCore

/// Transient menu-bar surface. The panel owns its reader until AppKit has
/// finished closing. It cannot navigate the workspace or use its playback.
@MainActor final class MacStatusContent {
  typealias Object = MacReader.Object
  final class Cache {
    var route: String?
    var revision = -1
    var snapshot: Object?
    func clear() { route = nil; snapshot = nil; revision = -1 }
  }
  private let cache: Cache
  private let reader: MacReader
  private var timer: Task<Void, Never>?
  private let open: (ViewerEntry) -> Void
  private let dismiss: () -> Void
  private let fit: (CGSize) -> Void
  private var epoch = 0
  private var revision: Int
  private var height: CGFloat
  private var active = true

  init(store: ViewerStore, height: CGFloat, cache: Cache = Cache(), open: @escaping (ViewerEntry) -> Void,
       dismiss: @escaping () -> Void, fit: @escaping (CGSize) -> Void) {
    self.reader = MacReader(store: store)
    self.cache = cache
    self.open = open
    self.dismiss = dismiss
    self.fit = fit
    self.height = height
    revision = store.revision
  }

  func install(in panel: NSPanel) -> CGSize {
    let size = CGSize(width: MenuBarPanel.width, height: height)
    let host = reader.start(panel: self)
    host.frame = CGRect(origin: .zero, size: size)
    host.autoresizingMask = [.width, .height]
    panel.appearance = ViewerAppearance.saved(in: reader.store.preferences).windowAppearance
    panel.contentView = StatusPanel.backdrop(around: host)
    timer = Task { [weak self] in
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(2)) } catch { return }
        guard let self, active else { return }
        let store = self.reader.store
        store.refreshCapture()
        if store.revision != revision { self.invalidate() }
        self.reader.update()
      }
    }
    return size
  }

  func invalidate() {
    cache.clear()
    epoch += 1
    revision = reader.store.revision
    reader.send("panel-cache-invalidated")
  }

  func stop() {
    active = false
    timer?.cancel()
    timer = nil
    reader.stop()
  }

  func handle(_ command: String, _ args: Object) throws -> Any? {
    guard active else { throw NSHFailure.cancelled }
    switch command {
    case "panel_audio_level": return LiveAudioLevel.shared.currentLevel
    case "panel_fit":
      guard let next = args["height"] as? CGFloat, next.isFinite, next > 0 else { throw NSHFailure.invalid }
      height = min(ceil(next), 2400)
      fit(CGSize(width: MenuBarPanel.width, height: height))
    case "panel_cached_reads", "panel_store_reads":
      guard let route = args["route"] as? String, !WindowVisibility.sessionLocked,
            reader.binding == reader.store.api.currentBinding, revision == reader.store.revision else { throw NSHFailure.changed }
      if command == "panel_cached_reads" {
        if route != cache.route || revision != cache.revision { cache.clear() }
        return ["epoch": epoch, "data": cache.snapshot as Any? ?? NSNull()] as Object
      }
      guard args["epoch"] as? Int == epoch, let snapshot = args["data"] as? Object else { return false }
      cache.route = route
      cache.revision = revision
      cache.snapshot = snapshot
      return true
    case "panel_dismiss": dismiss()
    case "panel_open_target":
      let store = reader.store
      guard let binding = reader.binding, store.api.currentBinding == binding,
            let target = args["target"] as? Object else { throw NSHFailure.changed }
      switch target["page"] as? String {
      case "record":
        guard let id = target["id"] as? String, let day = target["date"] as? String,
              let date = TimelineDay.date(day) else { throw NSHFailure.invalid }
        open(.record(id, date))
      case "settings": open(.settings)
      case "backend": open(.backend)
      case "timeline": open(.timeline)
      case "agentReads": open(.agentReads)
      case "pending": open(.pending)
      case "recentDeletion":
        guard target["generation"] as? Int == binding.generation else { throw NSHFailure.changed }
        open(.recentDeletion)
      default: throw NSHFailure.invalid
      }
    default: throw NSHFailure.invalid
    }
    return nil
  }
}
