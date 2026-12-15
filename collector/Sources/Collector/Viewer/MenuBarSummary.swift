import AppKit
import CollectorCore
import notify

/// Paired with hub/src/llm/mac-summary.ts. No polling, record content or network traffic.
@MainActor final class LocalSummaryActivity {
  private var token = NOTIFY_TOKEN_INVALID
  private var worker: DispatchSourceProcess?
  private let changed: () -> Void
  var active: Bool { worker != nil }

  init(changed: @escaping () -> Void) { self.changed = changed }

  func observe(_ directory: URL) {
    guard token == NOTIFY_TOKEN_INVALID else { return }
    var info = stat()
    guard stat(directory.path, &info) == 0 else { return }
    let name = "user.uid.\(getuid()).top.jinso.tacit.summary.\(info.st_dev).\(info.st_ino)"
    var registered = NOTIFY_TOKEN_INVALID
    guard notify_register_dispatch(name, &registered, .main, { [weak self] token in
      MainActor.assumeIsolated {
        guard let self, self.token == token else { return }
        self.refresh()
      }
    }) == NOTIFY_STATUS_OK else { return }
    token = registered
    refresh()
  }

  private func refresh() {
    guard token != NOTIFY_TOKEN_INVALID else { return }
    var owner: UInt64 = 0
    guard notify_get_state(token, &owner) == NOTIFY_STATUS_OK, let pid = pid_t(exactly: owner),
          pid > 0, kill(pid, 0) == 0 else { clear(); return }
    guard worker?.handle != UInt(pid) else { return }
    // A crash can't send a final notification. Follow the lifetime of this worker.
    worker?.cancel()
    let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
    source.setEventHandler { [weak self] in
      MainActor.assumeIsolated {
        guard let self, self.worker?.handle == UInt(pid) else { return }
        self.clear()
      }
    }
    worker = source
    source.resume()
    changed()
  }

  private func clear() {
    guard let worker else { return }
    worker.cancel()
    self.worker = nil
    changed()
  }

  func stop() {
    if token != NOTIFY_TOKEN_INVALID { notify_cancel(token); token = NOTIFY_TOKEN_INVALID }
    clear()
  }
}

@MainActor final class MenuBarIcon {
  private var animation: Task<Void, Never>?
  private static let written = StatusIconArt.summaryImage(lines: 3)
  private static let writing = (1...21).map { StatusIconArt.summaryImage(lines: CGFloat($0) / 7) }
  private static let fading = (1...9).map { StatusIconArt.summaryImage(lines: 3, opacity: 1 - CGFloat($0) / 10) }
  private static let idle = StatusIconArt.image(.recording)

  func show(on button: NSStatusBarButton, capture: StatusIconArt.State, summarizing: Bool,
            reduced: Bool = Motion.reduced) {
    let showSummary = capture == .recording && summarizing
    button.setAccessibilityLabel(showSummary ? "Tacit" + L10n.comma + L10n.summarizing : "Tacit")
    guard showSummary, !reduced else {
      stop()
      button.image = showSummary ? Self.written : StatusIconArt.image(capture)
      return
    }
    guard animation == nil else { return }
    button.image = Self.idle
    animation = Task { @MainActor [weak button] in
      do {
        try await Task.sleep(for: Motion.loadingDelay)
        while !Task.isCancelled, let button {
          for image in Self.writing {
            button.image = image
            try await Task.sleep(for: .milliseconds(65))
          }
          try await Task.sleep(for: .milliseconds(650))
          for image in Self.fading {
            button.image = image
            try await Task.sleep(for: .milliseconds(65))
          }
          button.image = Self.idle
          try await Task.sleep(for: .milliseconds(500))
        }
      } catch { /* Cancelled on completion, pause, permission change or exit. */ }
    }
  }

  func stop() {
    animation?.cancel()
    animation = nil
  }
}
