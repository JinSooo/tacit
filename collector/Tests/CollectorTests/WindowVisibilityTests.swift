import Foundation
import Testing
@testable import Collector

// 子任务会继承页面任务的局部值。已经离开的页面不应被原先的计时任务留到下次刷新。
private final class RefreshLifetime: Sendable {
  @TaskLocal static var current: RefreshLifetime?
}

@MainActor @Test func windowRefreshStopsTheTimerWhenAPageLeaves() async throws {
  for shown in [true, false] {
    let refresh = WindowRefresh()
    refresh.setVisible(shown)
    weak var lifetime: RefreshLifetime?
    let ready = AsyncStream.makeStream(of: Void.self)
    let page = Task { @MainActor in
      await RefreshLifetime.$current.withValue(RefreshLifetime()) {
        lifetime = RefreshLifetime.current
        ready.continuation.yield()
        await refresh.pause(.seconds(30))
      }
    }
    var started = ready.stream.makeAsyncIterator()
    _ = await started.next()
    #expect(lifetime != nil)
    page.cancel()
    await page.value
    let deadline = ContinuousClock.now + .seconds(1)
    while lifetime != nil, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    #expect(lifetime == nil)
    refresh.setVisible(true)
  }
}

@MainActor @Test func windowRefreshWaitsForTheNextReveal() async throws {
  let refresh = WindowRefresh()
  refresh.setVisible(true)
  let ready = AsyncStream.makeStream(of: Void.self)
  var refreshed = false
  let page = Task { @MainActor in
    ready.continuation.yield()
    await refresh.pause(.seconds(30))
    if !Task.isCancelled { refreshed = true }
  }
  var started = ready.stream.makeAsyncIterator()
  _ = await started.next()
  refresh.setVisible(false)
  refresh.setVisible(true)
  refresh.setVisible(false)
  try await Task.sleep(for: .milliseconds(20))
  #expect(!refreshed)
  refresh.setVisible(true)
  let deadline = ContinuousClock.now + .seconds(1)
  while !refreshed, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
  #expect(refreshed)
  page.cancel()
  await page.value
}
