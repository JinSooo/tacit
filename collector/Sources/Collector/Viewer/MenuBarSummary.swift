import AppKit
import CollectorCore

/// Paired with hub/src/llm/mac-summary.ts. No polling, record content or network traffic.
@MainActor final class LocalSummaryActivity {
  private let notification = LocalNotification("summary")
  private var worker: DispatchSourceProcess?
  private let changed: () -> Void
  var active: Bool { worker != nil }

  init(changed: @escaping () -> Void) { self.changed = changed }

  func observe(_ directory: URL) {
    if notification.observe(directory, posted: { [weak self] in self?.refresh() }) { refresh() }
  }

  private func refresh() {
    guard let owner = notification.value, let pid = pid_t(exactly: owner),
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
    notification.stop()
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
