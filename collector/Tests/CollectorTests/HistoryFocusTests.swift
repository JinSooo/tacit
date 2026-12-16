import AppKit
import os
import SwiftUI
import Testing
@testable import Collector
@testable import CollectorCore

/// Keep the full day's response pending until the inspector can be read. Then check the
/// live scroll view, since a correct selection alone can still leave the list at night.
@MainActor
private struct FocusDay: View {
  let day: ReviewDayReading

  var body: some View {
    HistoryPage(reading: day.detailed, day: day.day, diary: nil, dayRecords: day.records.value,
                dayError: day.records.error, refresh: day.refresh, retryDay: { day.refresh += 1 }) { _ in Color.clear.frame(height: 60) }
  }
}

enum FocusInteraction: CaseIterable { case wait, retry, close, scroll, selectAnother }

@Test(arguments: FocusInteraction.allCases)
@MainActor func historyFocusReadsBeforeTheDayAndYieldsToTheReader(_ action: FocusInteraction) async throws {
  _ = NSApplication.shared
  let suite = "HistoryFocusTests.\(UUID())"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let day = try #require(TimelineDay.date("2026-08-06"))
  let earlier = try #require(TimelineDay.date("2026-07-12"))
  let reading = store.reading.state { ReviewDayReading(day: earlier) }
  reading.records.value = try await store.dataSource.day(earlier)
  reading.loadedRevision = store.revision
  reading.detailed.device = "other-device"
  reading.detailed.selection = .record("previous")
  store.showSearch("港口")
  let id = "r-2026-08-06-0"
  let search = RecordSearchFocus(version: id, query: "港口")
  store.showDayRecords(day, record: id, search: search)
  #expect(reading.day == day)
  #expect(reading.records.value == nil)
  #expect(!reading.detailed.hasFilter)
  #expect(reading.detailed.selection == .record(id, search: search))

  let size = NSRect(x: 0, y: 0, width: 1180, height: 540)
  let window = NSWindow(contentRect: size, styleMask: .borderless, backing: .buffered, defer: false)
  let host = NSHostingView(rootView: FocusDay(day: reading).environment(store))
  window.contentView = host
  host.frame = size
  defer { window.contentView = nil }
  func waitUntil(_ ready: () -> Bool) async throws {
    for _ in 0..<150 {
      host.layoutSubtreeIfNeeded()
      if ready() { return }
      try await Task.sleep(for: .milliseconds(10))
    }
  }
  let detail = reading.detailed.inspector.state(.init(subpage: "\(id)/\(id)/港口")) { RecordReading() }
  try await waitUntil { detail.detail != nil }
  #expect(detail.detail?.record.id == id)

  func scrollView(in view: NSView) -> NSScrollView? {
    (view as? NSScrollView) ?? view.subviews.lazy.compactMap { scrollView(in: $0) }.first
  }
  func bottomIsVisible(_ scroll: NSScrollView) -> Bool {
    guard let height = scroll.documentView?.frame.height, height > size.height else { return false }
    return scroll.contentView.bounds.maxY >= height - 2
  }
  let other = "r-2026-08-06-21"
  let shouldReveal = action == .wait || action == .retry
  switch action {
  case .wait: break
  case .retry:
    reading.records.error = "Test failure"
    host.layoutSubtreeIfNeeded()
    await Task.yield()
    #expect(store.historyFocus?.record == id)
    reading.refresh += 1
    reading.records.error = nil
  case .close: reading.detailed.selection = nil
  case .scroll:
    let scroll = try #require(scrollView(in: host))
    NotificationCenter.default.post(name: NSScrollView.didLiveScrollNotification, object: scroll)
    #expect(store.historyFocus == nil)
  case .selectAnother: reading.detailed.selection = .record(other)
  }
  reading.records.value = try await store.dataSource.day(day)
  try await waitUntil {
    guard reading.detailed.loadedKey != nil, let scroll = scrollView(in: host) else { return false }
    return shouldReveal ? bottomIsVisible(scroll) : (scroll.documentView?.frame.height ?? 0) > size.height
  }
  let scroll = try #require(scrollView(in: host))
  #expect(store.historyFocus == nil)
  switch action {
  case .wait, .retry: #expect(bottomIsVisible(scroll))
  case .close: #expect(reading.detailed.selection == nil)
  case .scroll: #expect(reading.detailed.selection == .record(id, search: search))
  case .selectAnother: #expect(reading.detailed.selection == .record(other))
  }
  if !shouldReveal { #expect(scroll.contentView.bounds.minY < 2) }
}

private final class FailingDiaryProtocol: ViewerFixtureProtocol, @unchecked Sendable {
  override func startLoading() {
    guard let url = request.url, url.path.hasPrefix("/v1/days/2026-08-") else { super.startLoading(); return }
    let status = url.lastPathComponent == "2026-08-06" ? 503 : 401
    let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocolDidFinishLoading(self)
  }
}

/// Hold the setup check until the records and their groups are visible.
private final class HeldSetupProtocol: ViewerFixtureProtocol, @unchecked Sendable {
  static let pending = OSAllocatedUnfairLock<HeldSetupProtocol?>(initialState: nil)

  override func startLoading() {
    guard request.url?.path == "/v1/status" else { super.startLoading(); return }
    Self.pending.withLock { $0 = self }
  }

  func reply() { super.startLoading() }
}

/// Neither an unavailable overview nor a slow setup check should hide an authorized day.
@Test(arguments: ["2026-08-06", "2026-08-07", "2026-08-08"])
@MainActor func historyFocusLoadsAuthorizedRecordsIndependentlyOfSetupAndOverview(_ date: String) async throws {
  _ = NSApplication.shared
  let suite = "HistoryFocusTests.\(UUID())"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let waitingForSetup = date == "2026-08-08"
  let api = waitingForSetup ? HeldSetupProtocol.api() : FailingDiaryProtocol.api()
  let store = ViewerStore(api: api, device: "fictional-mac", controls: nil, preferences: preferences)
  // 模拟已就绪的后台。独立的健康探测不走测试 URLProtocol，
  // 不能让虚构域名的一次失败把正在测的详细档切回安装清单。
  store.noteBackend(nil)
  let target = try #require(TimelineDay.date(date))
  let id = "r-\(date)-0"
  store.showDayRecords(target, record: id)
  let day = store.reading.state { ReviewDayReading(day: target) }
  let size = NSRect(x: 0, y: 0, width: 1180, height: 540)
  let window = NSWindow(contentRect: size, styleMask: .borderless, backing: .buffered, defer: false)
  let host = NSHostingView(rootView: ReviewPage().environment(store))
  window.contentView = host
  host.frame = size
  defer { window.contentView = nil }
  defer {
    if waitingForSetup {
      let request = HeldSetupProtocol.pending.withLock { pending in
        defer { pending = nil }
        return pending
      }
      #expect(request != nil)
      request?.reply()
    }
  }
  for _ in 0..<150 {
    if day.loadedRevision == store.revision, !waitingForSetup || day.detailed.loadedKey != nil { break }
    host.layoutSubtreeIfNeeded()
    try await Task.sleep(for: .milliseconds(10))
  }
  #expect(store.backendSetup == nil)
  #expect(day.loadedRevision == store.revision)
  if waitingForSetup {
    #expect(day.detailed.loadedKey != nil)
    #expect(store.historyFocus == nil)
  } else {
    #expect(day.diary.error != nil)
  }
  if date != "2026-08-07" {
    #expect(day.records.value?.contains { $0.id == id } == true)
    #expect(day.records.error == nil)
  } else {
    #expect(day.records.value == nil)
    #expect(day.records.error != nil)
  }
}

private final class FocusChatProtocol: ViewerFixtureProtocol, @unchecked Sendable {
  static let reads = OSAllocatedUnfairLock<[String]>(initialState: [])
  static func row(_ id: String) -> Data {
    let body = id < "message-040" ? "" : "Message \(id)"
    return Data("""
      {"id":"\(id)","source":"mac.wechat","t_start":"2026-08-06T10:00:00Z","context":{"chat":"Harbor"},"body":"\(body)"}
      """.utf8)
  }
  override func startLoading() {
    guard let url = request.url, url.path.hasPrefix("/v1/records/message-") else { super.startLoading(); return }
    Self.reads.withLock { $0.append(url.lastPathComponent) }
    let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Self.row(url.lastPathComponent))
    client?.urlProtocolDidFinishLoading(self)
  }
}

/// Observe real body requests. A search near the end needs only the surrounding messages.
/// A window of titles alone must still expose the readable part of that chat.
@Test @MainActor func aChatKeepsTheSelectedWindowAndFindsTextBeyondEmptyTitles() async throws {
  _ = NSApplication.shared
  let suite = "ChatFocusTests.\(UUID())"
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: FocusChatProtocol.api(), device: "fictional-mac", controls: nil, preferences: preferences)
  let rows = try (0..<120).reversed().map { index in
    var row = try HubJSON.decoder().decode(HistoryRecord.self, from: FocusChatProtocol.row(String(format: "message-%03d", index)))
    row.body = nil
    return row
  }
  for id in ["message-084", "message-000"] {
    FocusChatProtocol.reads.withLock { $0.removeAll() }
    var reads: [String]?
    let chat = SegmentChat(records: rows, selected: id, awaited: .constant(id), arrived: {
      reads = FocusChatProtocol.reads.withLock { $0 }
    }) { _ in }
    let size = NSRect(x: 0, y: 0, width: 640, height: 540)
    let window = NSWindow(contentRect: size, styleMask: .borderless, backing: .buffered, defer: false)
    let host = NSHostingView(rootView: chat.environment(store))
    window.contentView = host
    host.frame = size
    defer { window.contentView = nil }
    for _ in 0..<150 where reads == nil {
      host.layoutSubtreeIfNeeded()
      try await Task.sleep(for: .milliseconds(10))
    }
    let received = try #require(reads)
    let expected = id == "message-084" ? 64..<104 : 0..<120
    #expect(received.sorted() == expected.map { String(format: "message-%03d", $0) })
  }
}
