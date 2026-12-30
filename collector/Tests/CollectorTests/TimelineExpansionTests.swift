import AppKit
import os
import SwiftUI
import Testing
import CollectorCore
@testable import Collector

/// Exercise the real day scroll view with a detail taller than its viewport.
/// Scrolling must not change the measured height or prevent the next collapse.
@MainActor @Test func timelineExpansionWithLongMeetingAndMixedMessages() async throws {
  _ = NSApplication.shared
  let suite = "TimelineExpansion.\(UUID())"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  let day = try #require(TimelineDay.date("2026-08-06"))
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil, preferences: defaults)
  store.noteBackend(nil)
  store.reviewDay = day
  let reading = store.reading.state { ReviewDayReading(day: day) }
  let frame = NSRect(x: 0, y: 0, width: 960, height: 440)
  let window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
  let host = NSHostingView(rootView: ReviewPage().environment(store))
  window.contentView = host
  defer { window.contentView = nil }
  func settle() async throws {
    for _ in 0..<4 {
      host.layoutSubtreeIfNeeded()
      try await Task.sleep(for: .milliseconds(15))
    }
  }
  for _ in 0..<40 where reading.loadedRevision == nil { try await settle() }
  let diary = try #require(reading.diary.value ?? nil)
  let item = try #require(diary.detail?.reviewedItems?.first)
  let date = TimelineDay.key(day)
  let location = ReadingSession.Location(subpage: "records//\(item.key(on: date))/\(item.timelineRowKey)")
  let state = store.reading.state(location) { TimelineSegmentRecordsReading() }
  let start = "2026-08-06T09:27:00+08:00", end = "2026-08-06T10:14:00+08:00"
  let decoder = HubJSON.decoder()
  let turns = (0..<600).map { ["speaker":"A", "at":start, "text":"虚构的展馆计划 \($0)"] }
  let wire: [String: Any] = ["id":"scene", "record_ids":["a"], "start":start, "end":end,
                             "state":"ready", "points":[], "turns":turns]
  let scene = try decoder.decode(ConversationDetail.self, from: JSONSerialization.data(withJSONObject: wire))
  func record(_ id: String, _ source: String, _ body: String) throws -> HistoryRecord {
    let fields: [String: Any] = ["id":id,"source":source,"t_start":start,"t_end":end,"body":body,
                                 "context":["chat":"展览群"],"title":"样例"]
    return try decoder.decode(HistoryRecord.self, from: JSONSerialization.data(withJSONObject: fields))
  }
  let audio = try record("a", "mac.audio", "样例")
  let preview = SpeechExcerpt.turns(scene, within: [audio])
  #expect(preview.count == SpeechExcerpt.limit + 1)
  #expect(preview.first?.text == turns.first?["text"])
  let chat = try (0..<20).map { try record("c\($0)", "mac.wechat", "展厅编号 \($0)") }
  let reply = String(repeating: "[我] 怎么布展？\n\n[AI] **方案** " + String(repeating: "展厅 ", count: 120) + "\n\n", count: 30)
  state.records.value = [audio] + chat + [try record("s", "codex.session", reply)]
  state.conversations = [scene]
  state.loadedKey = .init(ids: item.recordIds, draft: false, revision: store.revision)
  func find(_ view: NSView) -> NSScrollView? {
    (view as? NSScrollView) ?? view.subviews.lazy.compactMap { find($0) }.first
  }
  try await settle()
  let scroll = try #require(find(host))
  let document = try #require(scroll.documentView)
  // loadedRevision precedes the end of the initial diary animation. Measure
  // only once that transition has settled, before any scrolling or expansion.
  var stable = 0
  for _ in 0..<20 {
    let previous = document.frame.height
    try await settle()
    stable = document.frame.height == previous ? stable + 1 : 0
    if stable == 2 { break }
  }
  try #require(stable == 2)
  let collapsed = document.frame.height
  for _ in 0..<2 {
    reading.expanded = item.occurrenceKey(on: date)
    try await settle()
    let expanded = document.frame.height
    #expect(expanded > collapsed + frame.height)
    for offset in [0.2, 0.6, 0.95, 0.1] {
      scroll.contentView.scroll(to: NSPoint(x: 0, y: (expanded - frame.height) * offset))
      scroll.reflectScrolledClipView(scroll.contentView)
      try await settle()
      #expect(abs(document.frame.height - expanded) < 2)
    }
    reading.expanded = nil
    try await settle()
    #expect(abs(document.frame.height - collapsed) < 2)
  }
}

@MainActor @Test func timelineHeaderObservesPermissionAndMeetingChangesIndependently() throws {
  let suite = "TimelineHeader.\(UUID())"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil, preferences: defaults)
  var current = CaptureSnapshot()
  current.sources = ["screen", "browser"].map {
    DataSourceStatus(id: $0, title: $0, kind: .builtin, enabled: true, permission: .granted,
                     permissionName: $0, lastRun: nil, detail: "", ok: true, canRunNow: true)
  }
  store.capture = current
  let permissions = OSAllocatedUnfairLock(initialState: false)
  let meetings = OSAllocatedUnfairLock(initialState: false)
  withObservationTracking {
    _ = store.displayedPermissions
  } onChange: { permissions.withLock { $0 = true } }
  withObservationTracking {
    _ = store.displayedMeetings
  } onChange: { meetings.withLock { $0 = true } }
  current.sent += 1
  current.audio = ["recording"]
  current.sources[0].lastRun = .now
  store.capture = current
  #expect(!permissions.withLock { $0 })
  #expect(!meetings.withLock { $0 })

  store.capture.sources[1].permission = .denied
  #expect(permissions.withLock { $0 })
  #expect(store.displayedPermissions.optionalSafari?.id == "browser")
  #expect(store.displayedPermissions.required.isEmpty)
  store.capture.sources[0].permission = .denied
  #expect(store.displayedPermissions.required.map(\.id) == ["screen"])
  store.capture = current
  #expect(store.displayedPermissions.required.isEmpty)
  #expect(store.displayedPermissions.optionalSafari == nil)
  #expect(!meetings.withLock { $0 })

  let start = Date()
  var meta = AudioMetadata(start: start)
  meta.meeting_apps = ["org.example.conference"]
  meta.segments = [AudioSegment(file: "sys-0001.enc", track: .sys, start: start, end: start.addingTimeInterval(60), dbfs: -20)]
  let meeting = try #require(MeetingProgress(meta))
  store.capture.meetings = [meeting]
  #expect(meetings.withLock { $0 })
  #expect(store.displayedMeetings == [meeting])
}

@MainActor @Test func meetingProgressRefreshesAnOpenDayWhenTranscriptionFinishes() async throws {
  _ = NSApplication.shared
  let suite = "MeetingProgress.\(UUID())"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fictional-mac", controls: nil, preferences: defaults)
  let day = try #require(TimelineDay.date("2026-08-06"))
  let reading = ReviewDayReading(day: day)
  let start = day.addingTimeInterval(9 * 3600)
  let end = start.addingTimeInterval(46 * 60)
  var meta = AudioMetadata(start: start)
  meta.meeting_apps = ["org.example.conference"]
  meta.segments = [AudioSegment(file: "sys-0001.enc", track: .sys, start: start, end: end, dbfs: -20)]
  let host = NSHostingView(rootView: MeetingProgressLines(reading: reading).environment(store))
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 720, height: 100),
                        styleMask: .borderless, backing: .buffered, defer: false)
  window.contentView = host
  defer { window.contentView = nil }
  func layout() async throws -> CGFloat {
    host.layoutSubtreeIfNeeded()
    try await Task.sleep(for: .milliseconds(60))
    return host.fittingSize.height
  }
  let empty = try await layout()
  store.capture.meetings = [try #require(MeetingProgress(meta))]
  let opened = try await layout()
  #expect(opened > empty)
  meta.t_end = LocalTime.iso(end)
  try meta.transition(to: .closed, at: end)
  store.capture.meetings = [try #require(MeetingProgress(meta))]
  let waiting = try await layout()
  #expect(waiting > empty)
  #expect(reading.refresh == 0)
  store.capture.meetings = []
  let finished = try await layout()
  #expect(finished == empty)
  #expect(reading.refresh == 1)
}

@MainActor @Test(ChineseUITrait()) func meetingProgressUsesTheSystemNameOnlyForOneResolvableApp() throws {
  let start = Date()
  var meta = AudioMetadata(start: start)
  meta.segments = [AudioSegment(file: "sys-0001.enc", track: .sys, start: start, end: start.addingTimeInterval(1), dbfs: -20)]
  // Use a system app as a stand-in so this test needs no installed conference client.
  let bundle = "com.apple.finder"
  let url = try #require(NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle))
  let name = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first?.localizedName
    ?? AppNames.systemLanguageName(url)
  meta.meeting_apps = [bundle, bundle]
  let single = try #require(MeetingProgress(meta))
  #expect(single.label == name + " · 正在录音")
  for apps in [["org.example.missing-conference"], [bundle, "org.example.second"]] {
    meta.meeting_apps = apps
    let unresolved = try #require(MeetingProgress(meta))
    #expect(unresolved.label == "会议 · 正在录音")
  }
}

@Test func meetingProgressPhasesAcrossDesktops() throws {
  let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/meeting-progress.json")
  let cases = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: path)) as? [[Any]])
  let start = Date()
  var meta = AudioMetadata(start: start)
  meta.meeting_apps = ["org.example.room"]
  meta.segments = [AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: start.addingTimeInterval(5), dbfs: -22)]
  var json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(meta)) as? [String: Any])
  for row in cases {
    json["status"] = row[0]
    json["attempts"] = row[1]
    let sample = try JSONDecoder().decode(AudioMetadata.self, from: JSONSerialization.data(withJSONObject: json))
    #expect((MeetingProgress(sample).map { String(describing: $0.phase) } ?? "") == row[2] as? String)
  }
}
