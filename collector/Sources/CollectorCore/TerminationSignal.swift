import Foundation
import Darwin

/// 退出兜底看门狗：在独立后台队列计时，即使主线程卡死或 exit(0) 的静态析构阻塞，
/// 到时仍会执行退路（默认 `_exit(0)`，避免菜单栏图标常驻转圈且不触发 launchd 重启）。
public final class TerminationWatchdog: @unchecked Sendable {
  private let queue = DispatchQueue(label: "record-anything.termination-watchdog", qos: .userInitiated)
  private let lock = NSLock()
  private var timer: DispatchSourceTimer?
  private var armed = false

  public init() {}

  public func arm(after timeout: TimeInterval, action: @escaping @Sendable () -> Void = { _exit(0) }) {
    lock.lock()
    guard !armed else { lock.unlock(); return }
    armed = true
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + max(0, timeout))
    timer.setEventHandler {
      timer.cancel()
      action()
    }
    self.timer = timer
    lock.unlock()
    timer.resume()
  }

  public func cancel() {
    lock.lock()
    let current = timer
    timer = nil
    armed = false
    lock.unlock()
    current?.cancel()
  }

  deinit { cancel() }
}

/// launchd 的 SIGTERM 在独立队列接收后交回目标队列复用 AppKit 的正常退出收尾；
/// 即使主线程已卡死，仍可在超时后走兜底退出。
public final class TerminationSignal: @unchecked Sendable {
  private let signalQueue = DispatchQueue(label: "record-anything.termination-signal", qos: .userInitiated)
  private let source: DispatchSourceSignal
  private let watchdog = TerminationWatchdog()

  public init(queue: DispatchQueue = .main,
              fallbackTimeout: TimeInterval? = nil,
              fallback: (@Sendable () -> Void)? = nil,
              handler: @escaping () -> Void) {
    signal(SIGTERM, SIG_IGN)
    source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: signalQueue)
    let watchdog = self.watchdog
    source.setEventHandler {
      if let fallbackTimeout, let fallback {
        watchdog.arm(after: fallbackTimeout, action: fallback)
      }
      queue.async(execute: handler)
    }
    source.resume()
  }

  deinit {
    source.cancel()
    watchdog.cancel()
  }
}
