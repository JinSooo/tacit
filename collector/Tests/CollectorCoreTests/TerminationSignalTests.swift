import XCTest
import Darwin
@testable import CollectorCore

final class TerminationSignalTests: XCTestCase {
  func testSIGTERMRunsCleanup() {
    let called = expectation(description: "SIGTERM cleanup")
    let watcher = TerminationSignal(queue: DispatchQueue(label: "test.termination")) { called.fulfill() }
    kill(getpid(), SIGTERM)
    wait(for: [called], timeout: 2)
    withExtendedLifetime(watcher) {}
  }

  func testSIGTERMInvokesFallbackWhenTargetQueueIsBlocked() {
    let blockedQueue = DispatchQueue(label: "test.termination.blocked")
    let entered = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let fallbackCalled = expectation(description: "fallback called while target queue is blocked")

    blockedQueue.async {
      entered.signal()
      _ = release.wait(timeout: .now() + 5)
    }
    XCTAssertEqual(entered.wait(timeout: .now() + 2), .success)

    let watcher = TerminationSignal(queue: blockedQueue, fallbackTimeout: 0.1, fallback: {
      fallbackCalled.fulfill()
    }) {}
    kill(getpid(), SIGTERM)
    wait(for: [fallbackCalled], timeout: 2)
    release.signal()
    withExtendedLifetime(watcher) {}
  }

  func testWatchdogFiresAndCanBeCancelled() {
    let fired = expectation(description: "watchdog fires")
    let watchdog = TerminationWatchdog()
    watchdog.arm(after: 0.05) { fired.fulfill() }
    wait(for: [fired], timeout: 2)

    let cancelled = expectation(description: "cancelled watchdog does not fire")
    cancelled.isInverted = true
    let second = TerminationWatchdog()
    second.arm(after: 0.1) { cancelled.fulfill() }
    second.cancel()
    wait(for: [cancelled], timeout: 0.25)
  }
}
