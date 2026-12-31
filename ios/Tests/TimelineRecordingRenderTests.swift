import SwiftUI
import UIKit
import XCTest
@testable import Tacit

extension RecordingRenderTests {
  @MainActor @Observable fileprivate final class DisclosureState {
    var expanded = false
  }

  @MainActor func testSearchDistinguishesRecordersAndRevealsDistantSentence() async throws {
    let start = try XCTUnwrap(Calendar.current.date(bySettingHour: 9, minute: 17, second: 0, of: Date()))
    let query = words("灯塔", "lighthouse")
    let phrase = words("绕过浮标就能看到白色灯塔了。", "Look for the white lighthouse past the buoy.")
    let lines = (0..<36).map { index in
      let text = index == 29 ? phrase : words("第 \(index + 1) 个浮标。", "Buoy number \(index + 1).")
      return SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(index * 45)), duration: 1,
                        cluster: "pier", me: true, originalText: text)
    }
    let phone = Conversation(id: UUID(), session: UUID(), lines: lines, admitted: true)
    let id = UUID()
    let copy = SpokenLine(id: UUID(), start: lines[29].start, duration: 1, cluster: "pier", me: true,
                          originalText: phrase)
    let tail = SpokenLine(id: UUID(), start: copy.start.addingTimeInterval(120), duration: 9,
                          cluster: "pier", me: true, originalText: "")
    let watch = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id),
                             lines: [copy, tail], admitted: true, pinned: true)
    XCTAssertTrue(tail.canPlay)
    XCTAssertEqual(watch.transcript.map(\.id), [copy.id])
    XCTAssertEqual(watch.continuousPlaybackIDs, [copy.id])
    XCTAssertEqual(TranscriptPreview(watch)?.turns.map(\.text), [phrase])
    let f = try PhoneAudioFixture(self, wanted: false, talks: [phone, watch])
    await f.phone.loadLocalRecords()
    let hits = f.phone.book.search(query)
    XCTAssertEqual(Set(hits.map(\.line.id)), [copy.id, lines[29].id])
    let result = try XCTUnwrap(hits.first { $0.id == phone.id })
    let second = try XCTUnwrap(hits.first { $0.id == id })
    XCTAssertEqual(second.count, 1)
    let list = VStack(spacing: 20) {
      TalkLink(talk: watch, hit: second, query: query)
      TalkLink(talk: phone, hit: result, query: query)
    }.padding(.horizontal, 20).toolbar(.hidden, for: .navigationBar)
    try await render(list, phone: f.phone, name: "148-two-sources", size: CGSize(width: 320, height: 460),
                     dark: true, type: .accessibility1)
    let page = ConversationPage(id: result.id, target: result.line.id, query: query)
    try await render(page, phone: f.phone, name: "149-distant-match", size: CGSize(width: 375, height: 680))
    try await render(page, phone: f.phone, name: "150-distant-large", size: CGSize(width: 320, height: 640),
                     dark: true, type: .accessibility1)
    let near = ConversationPage(id: phone.id, target: lines[2].id, query: words("3 个", "number 3."))
    try await render(near, phone: f.phone, name: "151-near-match", size: CGSize(width: 402, height: 874))
    try await render(page, phone: f.phone, name: "152-distant-largest", size: CGSize(width: 320, height: 600),
                     type: .accessibility5)
    let original = ConversationPage(id: second.id, target: second.line.id, query: query)
    try await render(original, phone: f.phone, name: "153-search-watch-with-audio",
                     size: CGSize(width: 390, height: 660))
  }

  @MainActor func testOvernightRecordingInDetailAndSearch() async throws {
    let calendar = Calendar.current
    let midnight = calendar.startOfDay(for: .now)
    let start = midnight.addingTimeInterval(-94)
    let id = UUID()
    let query = words("港口", "harbor")
    let first = SpokenLine(id: UUID(), start: start, duration: 6, cluster: "pier", me: true,
                           originalText: words("看一下港口的风向。", "Check the wind at the harbor."))
    let last = SpokenLine(id: UUID(), start: midnight.addingTimeInterval(76), duration: 5,
                          cluster: "pier", me: true, originalText: words("风停了。", "The wind has died down."))
    let talk = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id),
                            lines: [first, last], admitted: true)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
    await f.phone.loadLocalRecords()
    let page = ConversationPage(id: id, target: nil, query: "")
    try await render(page, phone: f.phone, name: "135-overnight", size: CGSize(width: 390, height: 620))
    try await render(page, phone: f.phone, name: "136-overnight-large", size: CGSize(width: 320, height: 670),
                     dark: true, type: .accessibility1)
    let search = TalkLink(talk: talk, hit: SearchHit(id: id, line: first, count: 1), query: query)
      .padding(.horizontal, 20).toolbar(.hidden, for: .navigationBar)
    try await render(search, phone: f.phone, name: "137-overnight-search", size: CGSize(width: 320, height: 320),
                     type: .xLarge)
    // A search hit can land directly on a sentence below the date range.
    // Cross midnight during playback without changing the selected page.
    let original = ConversationPage(id: id, target: last.id, query: "")
    f.mic.foreground()
    try await render(original, phone: f.phone, name: "138-overnight-original",
                     size: CGSize(width: 375, height: 720)) { save in
      f.phone.playContinuously(talk)
      try await f.until { f.phone.playing == first.id }
      try await Task.sleep(for: .milliseconds(200))
      save("139-overnight-before")
      f.audio.completions.last?()
      try await f.until { f.phone.playing == last.id }
      try await Task.sleep(for: .milliseconds(200))
      save("140-overnight-after")
      f.audio.completions.last?()
      try await f.until { f.phone.selectedClip == nil }
      try await Task.sleep(for: .milliseconds(240))
      save("143-overnight-ended")
    }
    try await f.until { f.phone.selectedClip == nil }
    try await render(original, phone: f.phone, name: "141-overnight-narrow",
                     size: CGSize(width: 320, height: 700), dark: true, type: .accessibility1) { save in
      f.phone.play(last.id)
      try await f.until { f.phone.playing == last.id }
      try await Task.sleep(for: .milliseconds(200))
      save("142-overnight-playing")
      try await Task.sleep(for: .milliseconds(240))
      save("154-overnight-playing-settled")
      f.audio.completions.last?()
      try await f.until { f.phone.selectedClip == nil }
      try await Task.sleep(for: .milliseconds(240))
      save("155-overnight-after-stop")
    }
    try await f.until { f.phone.selectedClip == nil }
  }

  @MainActor func testSplitRecordingTimelineAndAdjacentDisclosureFrames() async throws {
    let morning = try XCTUnwrap(Calendar.current.date(bySettingHour: 9, minute: 17, second: 0, of: Date()))
    func phrase(_ offset: Double, _ text: String, seconds: Double = 9) -> SpokenLine {
      SpokenLine(id: UUID(), start: morning.addingTimeInterval(offset), duration: seconds,
                 cluster: "boats", me: true, originalText: text)
    }
    func take(_ lines: [SpokenLine], watch: Bool = false) -> Conversation {
      let id = UUID()
      let session = watch ? WatchRecording(interrupted: false).session(for: id) : UUID()
      return Conversation(id: id, session: session, lines: lines, admitted: true)
    }
    let pier = words("等雾散了再从北边的栈桥出发。", "Leave from the north pier after the fog clears.")
    let buoy = words("绕过浮标就能看到白色灯塔了。", "Look for the white lighthouse past the buoy.")
    let dock = words("下船后把测深仪送回东码头。", "Return the depth gauge to the east dock.")
    let bag = words("潮汐表在蓝色帆布包里。", "The tide chart is in the blue canvas bag.")
    let phone = take([phrase(0.6, pier), phrase(163, bag), phrase(1800.5, buoy), phrase(3600, dock),
                      phrase(3731, words("保留一份原始测量表。", "Save a copy of the measurements."), seconds: 4)])
    let first = take([phrase(0, pier), phrase(1791, "")], watch: true)
    var next = take([phrase(1800, buoy), phrase(3591, "")], watch: true)
    next.activityDescription = words("从白色灯塔向南看，标出靠岸的位置。", "Mark the landing south of the white lighthouse.")
    next.pinned = true
    let last = take([phrase(3600.5, dock), phrase(3753, words("别忘了收好绳索。", "Stow the mooring lines."), seconds: 3)], watch: true)
    let earlier = take([phrase(-1200, words("先去仓库拿一件救生衣。", "Pick up a life jacket at the shed."))])
    let later = take([phrase(4500, words("下午核对测量记录。", "Check the readings this afternoon."))])
    let f = try PhoneAudioFixture(self, wanted: false, talks: [last, first, earlier, next, later, phone])
    await f.phone.loadLocalRecords()
    let rows = TimelineRecordingPair.rows(f.phone.book.talks)
    XCTAssertEqual(rows.count, 3)
    guard rows.count == 3, case .recording(.pair(let pair)) = rows[1] else { return XCTFail("Missing shared event") }
    XCTAssertEqual(pair.originals.map(\.id), [phone.id, first.id, next.id, last.id])
    try await render(Timeline(), phone: f.phone, name: "100-day")
    try await render(ComputerWeekPage(), phone: f.phone, name: "101-week", size: CGSize(width: 390, height: 460))

    // The entire label is the target, including when the time column
    // stacks above the text. Check actual SwiftUI sizing at narrow width.
    func size(_ expanded: Bool, at type: DynamicTypeSize) -> CGSize {
      let view = TimelineRecordingDisclosure(pair: pair, expanded: .constant(expanded))
        .environment(f.phone).environment(\.dynamicTypeSize, type)
      let host = UIHostingController(rootView: view)
      host.safeAreaRegions = []
      return host.sizeThatFits(in: CGSize(width: 280, height: 10_000))
    }
    for type in [DynamicTypeSize.large, .xLarge, .xxLarge, .accessibility3, .accessibility5] {
      let closed = size(false, at: type), open = size(true, at: type)
      XCTAssertLessThanOrEqual(max(open.width, closed.width), 280.5)
      XCTAssertGreaterThanOrEqual(closed.height, 48)
      XCTAssertGreaterThanOrEqual(open.height - closed.height, 48 * CGFloat(pair.originals.count))
    }

    @Bindable var state = DisclosureState()
    let expanded = $state.expanded
    let list = ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        TalkLink(talk: later)
        TimelineRecordingDisclosure(pair: pair, expanded: expanded)
        TalkLink(talk: earlier)
      }.padding(.horizontal, 20)
    }.background(Paper.canvas).toolbar(.hidden, for: .navigationBar)
    try await render(list, phone: f.phone, name: "110-closed", size: CGSize(width: 390, height: 680)) { save in
      withAnimation(PaperMotion.unfold) { state.expanded = true }
      try await Task.sleep(for: .milliseconds(90))
      save("111-opening")
      try await Task.sleep(for: .milliseconds(34))
      save("112-opening")
      try await Task.sleep(for: .milliseconds(35))
      save("112-opening-later")
      try await Task.sleep(for: .milliseconds(380))
      save("113-open")
      withAnimation(PaperMotion.unfold) { state.expanded = false }
      try await Task.sleep(for: .milliseconds(83))
      save("114-closing")
      try await Task.sleep(for: .milliseconds(43))
      save("114-closing-later")
      try await Task.sleep(for: .milliseconds(500))
      save("115-closed")
    }
    state.expanded = true
    try await render(list, phone: f.phone, name: "120-narrow", size: CGSize(width: 320, height: 568),
                     dark: true, type: .xLarge)
    try await render(list, phone: f.phone, name: "121-reflow", size: CGSize(width: 320, height: 830), type: .xxLarge)
    let group = ScrollView {
      TimelineRecordingDisclosure(pair: pair, expanded: .constant(true)).padding(.horizontal, 20)
    }.background(Paper.canvas).toolbar(.hidden, for: .navigationBar)
    try await render(group, phone: f.phone, name: "122-large",
                     size: CGSize(width: 320, height: size(true, at: .accessibility3).height + 110),
                     dark: true, type: .accessibility3)
    try await render(group, phone: f.phone, name: "123-largest",
                     size: CGSize(width: 320, height: size(true, at: .accessibility5).height + 110),
                     type: .accessibility5)
    try await render(list, phone: f.phone, name: "124-compact",
                     size: CGSize(width: 690, height: 335))
    // Distinct local summaries stay with their own sources. This
    // sandbox has no model credentials or active service.
    let chart = IntelligenceSummary(version: phone.intelligenceVersion, title: words("出发前核对潮汐", "Check the tides"),
                                    summary: bag, points: [])
    let board = IntelligenceSummary(version: first.intelligenceVersion, title: words("北侧栈桥", "North pier"),
                                    summary: words("雾散后再登船。", "Board once the fog clears."), points: [])
    try f.vault.put(chart, "intelligence/summary/\(phone.id)")
    try f.vault.put(board, "intelligence/summary/\(first.id)")
    f.phone.scheduleIntelligence()
    try await f.until { f.phone.intelligenceSummary(phone) == chart && f.phone.intelligenceSummary(first) == board }
    try await render(group, phone: f.phone, name: "125-summaries",
                     size: CGSize(width: 390, height: 650))
    XCTAssertEqual(pair.excerpt, pier)
    XCTAssertFalse(f.audio.running)
    XCTAssertTrue(f.audio.outputs.isEmpty)
  }

  @MainActor private func syncedWatchAndLocalSentence(_ phrase: String, pinned: Bool = false) async throws
    -> (PhoneAudioFixture, Conversation, String) {
    let date = try XCTUnwrap(Calendar.current.date(bySettingHour: 14, minute: 30, second: 0, of: Date()))
    let line = SpokenLine(id: UUID(), start: date, duration: 9, cluster: "field", me: true, originalText: phrase)
    let phone = Conversation(id: UUID(), session: UUID(), lines: [line], admitted: true, pinned: pinned)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [phone])
    let key = ComputerCalendar.key(date, in: ComputerCalendar.gregorian)
    let recordID = ULID.make(date)
    let item: [String: Any] = [
      "id": "watch", "sources": ["watch.audio"], "devices": ["watch-field"], "record_ids": [recordID],
      "title": words("东码头交接", "East dock delivery"), "description": phrase,
      "t_start": date.formatted(.iso8601), "t_end": line.end.formatted(.iso8601), "active_seconds": 9
    ]
    let data = try JSONSerialization.data(withJSONObject: ["date": key, "detail": ["items": [item]]])
    let day = try JSONDecoder().decode(ComputerDay.self, from: data)
    var state = ComputerTimeline.Position(epoch: 1, cursor: 1, acknowledged: 1)
    try ComputerTimeline.saveDay(day, state: &state, vault: f.vault)
    try ComputerTimeline.save(state, f.vault)
    let viewer = PhoneBinding(device: "ios-fixture", hub: "fixture", name: "Dock", hubKey: "",
                              identity: Data(), origins: [], role: "view", sharedRevision: 1)
    try f.vault.put(viewer, PhoneBinding.key)
    await f.phone.loadLocalRecords()
    XCTAssertTrue(f.phone.connection.canView)
    return (f, phone, recordID)
  }

  @MainActor func testSyncedWatchWordsCannotBecomeALocalPlaybackLink() async throws {
    let phrase = words("把测深仪送到东码头的仓库。", "Deliver the gauge to the east dock.")
    let (f, phone, recordID) = try await syncedWatchAndLocalSentence(phrase)
    let date = phone.start, line = phone.lines[0]
    let synced = try XCTUnwrap(ComputerTimeline.days(vault: f.vault, dates: [date.day]).first)
    let entries = TimelineEntry.ordered(talks: f.phone.book.talks, messages: [], groups: synced.groups)
    XCTAssertEqual(entries.count, 2)
    guard case .shared(let shared) = entries.first, case .recording(.original(let local)) = entries.last else {
      return XCTFail("Remote metadata can never supply a local original")
    }
    XCTAssertEqual(shared.groups.first?.latest.segment.sources, ["watch.audio"])
    XCTAssertEqual(TimelineDevice(device: "watch-field"), .watch)
    XCTAssertTrue(TimelineDevice.watch.matches(["watch-field"]))
    XCTAssertFalse(TimelineDevice.phone.matches(["watch-field"]))
    XCTAssertEqual(shared.groups.first?.latest.segment.recordIds, [recordID])
    XCTAssertEqual(shared.groups.first?.latest.segment.description, phrase)
    let target = SharedRecordTarget.segment(try XCTUnwrap(shared.groups.first?.latest))
    XCTAssertTrue(target.manageable)
    XCTAssertEqual(target.roots, [recordID])
    XCTAssertEqual(target.text, phrase)
    XCTAssertEqual(TimelineEntry.repeatedWatchLabels(in: entries) { _ in false }, Set(entries.map(\.id)))
    XCTAssertEqual(local.id, phone.id)
    XCTAssertEqual(f.phone.book.talks.map(\.id), [phone.id])
    let reader = ScrollView {
      ComputerDaySection(date: date.day, localRecordIDs: [line.recordID], localTalks: [phone])
        .padding(.horizontal, 20)
    }.background(Paper.canvas).toolbar(.hidden, for: .navigationBar)
    try await render(reader, phone: f.phone, name: "126-synced-watch", size: CGSize(width: 390, height: 380)) { save in
      // Drive the fixture's synthetic input only. While a conversation
      // might still be growing, each label must stand on its own.
      f.phone.setRecording(true)
      try await f.until { f.audio.writer != nil }
      try f.audio.feed(0..<4)
      try await f.until { f.phone.status == .recording }
      try await Task.sleep(for: .milliseconds(200))
      save("130-synced-live")
      f.phone.setRecording(false)
      await f.mic.waitForSave()
      XCTAssertEqual(f.phone.status, .off)
      try await Task.sleep(for: .milliseconds(200))
      save("131-synced-idle")
    }
    try await render(reader, phone: f.phone, name: "127-synced-narrow", size: CGSize(width: 320, height: 440),
                     dark: true, type: .xLarge)
    try await render(reader, phone: f.phone, name: "128-synced-largest", size: CGSize(width: 320, height: 720),
                     type: .accessibility5)
    let watchOnly = ScrollView {
      ComputerDaySection(date: date.day, localRecordIDs: [line.recordID], filter: .watch)
        .padding(.horizontal, 20)
    }.background(Paper.canvas).toolbar(.hidden, for: .navigationBar)
    try await render(watchOnly, phone: f.phone, name: "129-watch-only", size: CGSize(width: 390, height: 380))
    let summary = IntelligenceSummary(version: phone.intelligenceVersion, title: words("仪器入库", "Gauge storage"),
                                      summary: words("测深仪要送回仓库。", "Return the depth gauge to storage."), points: [])
    try f.vault.put(summary, "intelligence/summary/\(phone.id)")
    f.phone.scheduleIntelligence()
    try await f.until { f.phone.intelligenceSummary(phone) == summary }
    try await render(reader, phone: f.phone, name: "132-synced-summary", size: CGSize(width: 390, height: 380)) { save in
      try ComputerTimeline.clear(vault: f.vault)
      XCTAssertNil(try ComputerTimeline.access(f.vault))
      try await Task.sleep(for: .milliseconds(250))
      save("133-access-cleared")
    }
    XCTAssertEqual(f.phone.book.talks.map(\.id), [phone.id])
    XCTAssertFalse(f.audio.running)
    XCTAssertTrue(f.audio.outputs.isEmpty)
    XCTAssertNil(f.phone.playbackQueue)
  }

  @MainActor func testOnlyRemainingCopyOfALongPinnedSentenceCanWrapPastThreeLines() async throws {
    let phrase = words("请把测深仪送到东码头的仓库，核对蓝色标签上的序列号，再把潮汐记录交给值班员。",
                       "Take the gauge to the east dock warehouse and check its blue tag before handing the tide log to the night crew.")
    let (f, phone, _) = try await syncedWatchAndLocalSentence(phrase, pinned: true)
    func size(full: Bool) -> CGSize {
      let row = ComputerDaySection.TalkLink(talk: .original(phone), repeatedExcerpt: full)
        .environment(f.phone).environment(\.dynamicTypeSize, .xLarge)
      let host = UIHostingController(rootView: row)
      host.safeAreaRegions = []
      return host.sizeThatFits(in: CGSize(width: 280, height: 2000))
    }
    let full = size(full: true)
    XCTAssertLessThanOrEqual(full.width, 280.5)
    XCTAssertGreaterThan(full.height, size(full: false).height)
    let reader = ScrollView {
      ComputerDaySection(date: phone.start.day, localRecordIDs: f.phone.book.localRecordIDs, localTalks: f.phone.book.talks)
        .padding(.horizontal, 20)
    }.background(Paper.canvas).toolbar(.hidden, for: .navigationBar)
    try await render(reader, phone: f.phone, name: "134-pinned-full", size: CGSize(width: 320, height: 568),
                     dark: true, type: .xLarge)
  }
}
