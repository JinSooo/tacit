import AppKit

/// 关窗时释放阅读引擎。最小化或被完全遮住时，页面暂停刷新，重新露出时补一轮。
@MainActor enum WindowVisibility {
  private static let refresh = WindowRefresh()
  static var visible: Bool { refresh.visible && !sessionLocked }
  enum Obstruction: Hashable { case lock, sleep, screen, session }
  private static var obstructions: Set<Obstruction> = []
  static var sessionLocked: Bool { !obstructions.isEmpty }
  static func obstruct(_ reason: Obstruction, active: Bool) {
    if active { obstructions.insert(reason) } else { obstructions.remove(reason) }
  }
  static var onChange: ((Bool) -> Void)?

  static func update(_ window: NSWindow) {
    let next = window.isVisible && !window.isMiniaturized && window.occlusionState.contains(.visible)
    publish(next)
  }

  static func close() { publish(false) }

  private static func publish(_ next: Bool) {
    guard next != refresh.visible else { return }
    refresh.setVisible(next)
    onChange?(next)
  }

  static func pause(_ interval: Duration) async {
    await refresh.pause(interval)
  }
}

@MainActor final class WindowRefresh {
  private(set) var visible = false
  private var timers: [UUID: Task<Void, Never>] = [:]
  private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]

  func setVisible(_ next: Bool) {
    visible = next
    guard visible else {
      // 当前间隔已经失效。窗口重新露出时会刷新，原定时间不必再醒一次。
      for timer in timers.values { timer.cancel() }
      return
    }
    let ready = waiters.values
    waiters = [:]
    ready.forEach { $0.resume() }
  }

  func pause(_ interval: Duration) async {
    guard !Task.isCancelled else { return }
    let id = UUID()
    if visible {
      let timer = Task<Void, Never> { try? await Task.sleep(for: interval) }
      timers[id] = timer
      await withTaskCancellationHandler {
        await timer.value
      } onCancel: {
        timer.cancel()
      }
      timers[id] = nil
    }
    // 醒来前窗口可能又被遮住。页面离开时也要能结束等待。
    while !visible && !Task.isCancelled {
      await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
          if visible || Task.isCancelled { continuation.resume() } else { waiters[id] = continuation }
        }
      } onCancel: {
        Task { @MainActor in self.waiters.removeValue(forKey: id)?.resume() }
      }
    }
  }
}
