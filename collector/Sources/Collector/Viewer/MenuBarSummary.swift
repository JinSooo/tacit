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
  private weak var animatedButton: NSStatusBarButton?
  private static let written = StatusIconArt.summaryImage(lines: 3)
  private static let writing = (1...21).map { StatusIconArt.summaryImage(lines: CGFloat($0) / 7) }
  private static let fading = (1...9).map { StatusIconArt.summaryImage(lines: 3, opacity: 1 - CGFloat($0) / 10) }
  private static let idle = StatusIconArt.image(.recording)
  private static let paused = StatusIconArt.image(.paused)
  private static let warning = StatusIconArt.image(.warning)

  func show(on button: NSStatusBarButton, capture: StatusIconArt.State, summarizing: Bool,
            reduced: Bool = Motion.reduced) {
    let showSummary = capture == .recording && summarizing
    let label = showSummary ? "Tacit" + L10n.comma + L10n.summarizing : "Tacit"
    if button.accessibilityLabel() != label { button.setAccessibilityLabel(label) }
    guard showSummary, !reduced else {
      stop()
      // AppKit snapshots the status item even for a visually identical
      // assignment. Reuse its template until the displayed state changes.
      let image: NSImage = switch capture {
      case .recording: showSummary ? Self.written : Self.idle
      case .paused: Self.paused
      case .warning: Self.warning
      }
      if button.image !== image { button.image = image }
      return
    }
    guard animatedButton !== button || animation == nil else { return }
    stop()
    animatedButton = button
    if button.image !== Self.idle { button.image = Self.idle }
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
    animatedButton = nil
  }
}
