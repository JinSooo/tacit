import SwiftUI
import UIKit
import XCTest
@testable import Tacit

/// Render the real SwiftUI components using only a temporary, synthetic library.
/// Run these on devices too. Building the nested Timeline header overflowed
/// the main thread stack on an iOS 18 XR, though it passed on the simulator.
/// Only this fixture's view is rendered. No microphone or screen capture.
final class RecordingRenderTests: XCTestCase {
  @MainActor func render<Content: View>(_ content: Content, phone: Phone, name: String,
                                                size: CGSize = CGSize(width: 390, height: 740),
                                                dark: Bool = false, type: DynamicTypeSize = .large,
                                                settle: Int = 200,
                                                stationaryBelow: CGFloat? = nil,
                                                then: ((@MainActor (String) -> Void) async throws -> Void)? = nil) async throws {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let root = UIViewController()
    window.rootViewController = root
    let view = NavigationStack { content }.environment(phone).tint(Paper.accent)
      .environment(\.colorScheme, dark ? .dark : .light)
      .environment(\.dynamicTypeSize, type)
      .environment(\.verticalSizeClass, size.height < 400 ? .compact : .regular)
      .frame(width: size.width, height: size.height, alignment: .topLeading)
      .background(Paper.canvas)
    let host = UIHostingController(rootView: Optional(view))
    host.safeAreaRegions = []
    host.overrideUserInterfaceStyle = dark ? .dark : .light
    root.addChild(host)
    root.view.addSubview(host.view)
    host.view.frame = CGRect(origin: .zero, size: size)
    host.didMove(toParent: root)
    window.isHidden = false
    defer {
      // Release navigation destinations and their environment before the
      // sandbox closes. UIKit can otherwise cache a detached hosting view.
      host.rootView = nil
      host.view.layoutIfNeeded()
      window.isHidden = true
      host.willMove(toParent: nil)
      host.view.removeFromSuperview()
      host.removeFromParent()
      window.rootViewController = nil
      window.windowScene = nil
    }
    host.view.layoutIfNeeded()
    try await Task.sleep(for: .milliseconds(settle))
    var stationary: Data?
    @MainActor func save(_ name: String) {
      let format = UIGraphicsImageRendererFormat()
      format.scale = 2
      let image = UIGraphicsImageRenderer(size: size, format: format).pngData { _ in
        XCTAssertTrue(host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true))
      }
      XCTAssertGreaterThan(image.count, 4000, "Unexpected blank surface: \(name)")
      if let y = stationaryBelow {
        // Compare within this run so font and OS differences need no golden image.
        guard let frame = UIImage(data: image)?.cgImage, let data = frame.dataProvider?.data else {
          return XCTFail("Missing pixels for \(name)")
        }
        let offset = Int(y * format.scale) * frame.bytesPerRow
        guard offset < CFDataGetLength(data) else { return XCTFail("Missing lower content") }
        let pixels = (data as Data).dropFirst(offset)
        if let stationary {
          XCTAssertTrue(pixels == stationary, "Content below the recording row moved during \(name)")
        } else { stationary = pixels }
      }
      let frame = XCTAttachment(data: image, uniformTypeIdentifier: "public.png")
      frame.name = name + ".png"
      frame.lifetime = .keepAlways
      add(frame)
    }
    save(name)
    try await then?(save)
  }

  @MainActor func testFallbackSourceIconsKeepBrandAndTemplateColorsWithoutTheReader() throws {
    let chat = try XCTUnwrap(UIImage(named: "WeChatSource"))
    let wave = try XCTUnwrap(UIImage(named: "RecordingSource"))
    XCTAssertEqual(chat.renderingMode, .alwaysOriginal)
    XCTAssertEqual(wave.renderingMode, .alwaysTemplate)
  }

  @MainActor func testFirstTimelinePaintDoesNotSwapTheWeChatIconOrReflowNativeRows() async throws {
    let rows = [
      ReaderRow(kind: "entry", text: "沿河步道的回程路线，经过白色木桥后在北门集合。", time: "09:30", sources: ["recording"]),
      ReaderRow(kind: "entry", text: "沿河观鸟小组", time: "09:12", detail: "望远镜放在图书馆。", sources: ["ios.wechat"])
    ]
    var heights: [Int: CGFloat] = [:]
    var drewNativeRows = false
    let page = ScrollView {
      MobileReader(rows: rows, leadingRun: true) { index, height in
        Color.clear.frame(height: height).onAppear { heights[index] = height }
      } fallback: {
        SwiftUI.Text("原生预览").onAppear { drewNativeRows = true }
      }
    }
    try await render(page, phone: Phone(), name: "first-entry-layout", settle: 500)
    XCTAssertFalse(drewNativeRows)
    XCTAssertEqual(heights.count, rows.count)
    for height in heights.values { XCTAssertGreaterThan(height, MobileLayout.control) }
  }

  @MainActor func testWeekdayLengthKeepsTheSameTimelineToolbarHeight() throws {
    // "Today · Wednesday" used to move three buttons to a separate row
    // on a narrow phone, even when the full-sized date still fitted.
    let f = try PhoneAudioFixture(self, wanted: false)
    let calendar = Calendar.current
    let start = try XCTUnwrap(calendar.date(from: DateComponents(
      year: calendar.component(.year, from: .now), month: 12, day: 14)))
    let week = try (0..<7).map { try XCTUnwrap(calendar.date(byAdding: .day, value: $0, to: start)) }
    func measure(_ date: Date, _ width: CGFloat, _ size: DynamicTypeSize, _ canGoBack: Bool) -> CGFloat {
      let previous = canGoBack ? calendar.date(byAdding: .day, value: -1, to: date) : nil
      let header = TimelineHeader(date: date, today: date, previous: previous, next: nil,
                                  devices: [], filter: nil, selected: .constant(nil),
                                  selectedDevice: .constant(nil), calendarOpen: .constant(false))
        .environment(f.phone).environment(\.dynamicTypeSize, size)
      let host = UIHostingController(rootView: header)
      host.safeAreaRegions = []
      return host.sizeThatFits(in: CGSize(width: width, height: 400)).height
    }
    for width in [CGFloat(320), 375] {
      for size in [DynamicTypeSize.large, .xLarge, .xxLarge, .xxxLarge] {
        for canGoBack in [false, true] {
          let heights = week.map { measure($0, width, size, canGoBack) }
          let shortest = try XCTUnwrap(heights.min())
          XCTAssertGreaterThan(shortest, 0)
          XCTAssertLessThanOrEqual(try XCTUnwrap(heights.max()) - shortest, 1,
                                   "At \(width) pt and \(size), header heights were \(heights)")
        }
      }
    }
  }

  @MainActor func testFirstLayoutBeforeLibraryIsReadyThenMultiDayHistory() async throws {
    let noon = try XCTUnwrap(Calendar.current.date(bySettingHour: 12, minute: 14, second: 55, of: Date()))
    let yesterday = try XCTUnwrap(Calendar.current.date(byAdding: .day, value: -1, to: noon))
    let f = try PhoneAudioFixture(self, wanted: false, talks: [
      PhoneAudioFixture.talk(start: noon), PhoneAudioFixture.talk(start: yesterday)
    ])
    XCTAssertFalse(f.phone.ready)
    try await render(Timeline(), phone: f.phone, name: "60-opening") { save in
      await f.phone.loadLocalRecords()
      XCTAssertTrue(f.phone.ready)
      XCTAssertEqual(Set(f.phone.book.talks.map { $0.start.day }).count, 2)
      try await Task.sleep(for: .milliseconds(260))
      save("61-multiday")
      f.phone.setRecording(true)
      try await f.until { f.audio.writer != nil }
      try f.audio.feed(0..<4)
      try await f.until { f.phone.status == .recording }
      try await Task.sleep(for: .milliseconds(260))
      save("62-live-history")
      f.phone.setRecording(false)
      XCTAssertFalse(f.audio.running)
      XCTAssertEqual(f.phone.status, .saving)
      await f.mic.waitForSave()
      XCTAssertEqual(f.phone.status, .off)
      XCTAssertEqual(try f.takes().map(\.audio.count).reduce(0, +), PCM.rate)
    }
    try await render(Timeline(), phone: f.phone, name: "63-multiday-large", size: CGSize(width: 320, height: 568), dark: true, type: .accessibility2)
    try await render(Timeline(), phone: f.phone, name: "64-multiday-compact", size: CGSize(width: 690, height: 335))
  }

  @MainActor func testSwitchingBetweenActiveWatchAndPhone() async throws {
    let morning = try XCTUnwrap(Calendar.current.date(bySettingHour: 9, minute: 12, second: 0, of: .now))
    let sample = Conversation(id: UUID(), session: UUID(), lines: [
      SpokenLine(id: UUID(), start: morning, duration: 6, cluster: "field", me: true,
                 originalText: words("周六去看温室里的睡莲吧。", "Let’s see the water lilies on Saturday."))
    ], admitted: true)
    let id = UUID()
    let line = SpokenLine(id: UUID(), start: morning.addingTimeInterval(600), duration: 5,
                          cluster: "field", me: true, originalText: words("池边还有一株白色的。", "There’s a white one by the pond."))
    let watchNote = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id),
                                 lines: [line], admitted: true)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [sample, watchNote])
    await f.phone.loadLocalRecords()
    var watch = WristHandoff()
    watch.started(charging: false)
    let relay = f.phone.relay
    relay.unlocked = { true }
    relay.exchange = { [weak relay] message in
      await message.deliver { relay?.answer($0) } apply: { watch.answer($0) }
    }
    relay.setActive(true)
    try await f.until { relay.offer != nil }
    let source = try XCTUnwrap(relay.offer)
    try await render(Timeline(), phone: f.phone, name: "relay-watch") { save in
      relay.arm(source)
      try await f.until { relay.armed == source.session }
      try await Task.sleep(for: .milliseconds(150))
      save("relay-armed")
      relay.disconnected()
      try await Task.sleep(for: .milliseconds(100))
      save("relay-offline")
      relay.refresh()
      try await f.until { relay.offer == source }
      watch.update(.charging)
      relay.changed(watch.offer)
      try await f.until { f.audio.running }
      save("relay-opening")
      try await Task.sleep(for: .milliseconds(16))
      save("relay-starting-next")
      try await Task.sleep(for: .milliseconds(48))
      save("relay-starting-mid")
      try await Task.sleep(for: .milliseconds(86))
      save("relay-wait")
      try f.audio.feed(0..<5)
      try await f.until { f.phone.status == .recording }
      save("relay-first-sample")
      try await f.until { relay.phase == .phone }
      save("relay-taken")
      try await Task.sleep(for: .milliseconds(150))
      save("relay-live")
      watch.started(charging: false)
      relay.changed(watch.offer)
      try await f.until { !f.audio.running }
      try await Task.sleep(for: .milliseconds(150))
      save("relay-returned")
    }
    let refreshed = try XCTUnwrap(relay.offer)
    relay.arm(refreshed)
    try await f.until { relay.armed == refreshed.session }
    watch.update(.interrupted)
    relay.changed(watch.offer)
    try await f.until { relay.awaitingRecovery }
    try await render(Timeline(), phone: f.phone, name: "relay-auto-wait", size: CGSize(width: 320, height: 568), dark: true)
    try await render(Timeline(), phone: f.phone, name: "relay-auto-large", size: CGSize(width: 320, height: 568), type: .accessibility2)
    relay.cancel()
    XCTAssertFalse(relay.awaitingRecovery)
    try await render(Timeline(), phone: f.phone, name: "relay-paused", size: CGSize(width: 320, height: 568), dark: true)
    try await render(Timeline(), phone: f.phone, name: "relay-large", size: CGSize(width: 320, height: 568), type: .accessibility2)
  }

  @MainActor func testPhoneKeepsAStopControlUntilALostReplyIsResolved() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    await f.phone.loadLocalRecords()
    var watch = WristHandoff()
    watch.started(charging: false)
    let relay = f.phone.relay
    relay.unlocked = { true }
    var reconnected = false
    relay.exchange = { [weak relay] message in
      if case .take = message {
        _ = await message.deliver { relay?.answer($0) } apply: { watch.answer($0) }
        try? await Task.sleep(for: .milliseconds(400))
        return nil
      }
      if case .resolve = message, !reconnected { return nil }
      return watch.answer(message)
    }
    relay.setActive(true)
    try await f.until { relay.offer != nil }
    let source = try XCTUnwrap(relay.offer)
    try await render(Timeline(), phone: f.phone, name: "relay-narrow", size: CGSize(width: 320, height: 568),
                     dark: true, stationaryBelow: 208) { save in
      relay.take(source)
      save("relay-reserving")
      try await f.until { f.audio.running }
      save("relay-narrow-start")
      try f.audio.feed(0..<5)
      try await f.until { f.phone.recordingProgress != nil }
      let firstSavedTitle = f.phone.recordingTitle
      save("relay-durable")
      try await f.until { relay.phase == .confirming }
      XCTAssertEqual(firstSavedTitle, f.phone.recordingTitle)
      save("relay-confirming")
      try await f.until { relay.phase == .unconfirmed }
      try await Task.sleep(for: .milliseconds(150))
      save("relay-no-reply")
      XCTAssertTrue(f.audio.running)
      reconnected = true
      relay.refresh()
      try await f.until { relay.phase == .phone }
      try await Task.sleep(for: .milliseconds(150))
      save("relay-reconciled")
      f.phone.setRecording(false)
      XCTAssertFalse(f.audio.running)
    }
  }

  @MainActor func testStopDuringUnconfirmedHandoffOnlyStopsThisPhone() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    await f.phone.loadLocalRecords()
    try await render(Timeline(), phone: f.phone, name: "relay-new-phone", size: CGSize(width: 320, height: 568))
    var watch = WristHandoff()
    watch.started(charging: false)
    let relay = f.phone.relay
    relay.unlocked = { true }
    var lostConnection = false
    relay.exchange = { [weak relay] message in
      if case .take = message {
        _ = await message.deliver { relay?.answer($0) } apply: { watch.answer($0) }
        lostConnection = true
      }
      return lostConnection ? nil : watch.answer(message)
    }
    relay.setActive(true)
    try await f.until { relay.offer != nil }
    relay.take(try XCTUnwrap(relay.offer))
    try await f.until { f.audio.running }
    try f.audio.feed(0..<5)
    try await f.until { relay.phase == .unconfirmed }
    try await render(Timeline(), phone: f.phone, name: "relay-only-phone", size: CGSize(width: 320, height: 568)) { save in
      f.phone.setRecording(false)
      try await f.until { f.phone.status == .off && relay.needsWatchCheck }
      try await Task.sleep(for: .milliseconds(160))
      save("relay-stopped-here")
      XCTAssertNil(relay.offer)
      XCTAssertFalse(f.audio.running)
      lostConnection = false
      relay.refresh()
      try await f.until { !relay.needsWatchCheck }
      try await Task.sleep(for: .milliseconds(160))
      save("relay-both-off")
      XCTAssertNil(relay.offer)
      XCTAssertFalse(f.audio.running)
    }
  }

  @MainActor func testHandoffShowsOnlyTheConfirmedGapOnTheRecordingDay() async throws {
    let event = UUID(), id = UUID()
    let moment = try XCTUnwrap(Calendar.current.date(bySettingHour: 13, minute: 24, second: 0, of: .now))
    let next = moment.addingTimeInterval(73)
    func phrase(_ start: Date, _ text: String) -> SpokenLine {
      SpokenLine(id: UUID(), start: start, duration: 7, cluster: "field", me: true, originalText: text)
    }
    var before = Conversation(id: id, session: WatchRecording(interrupted: true).session(for: id), lines: [
      phrase(moment, words("先收一段码头的环境声。", "Let’s record the sound of the pier.")),
      phrase(moment.addingTimeInterval(60), words("汽笛快响了。", "The horn is about to sound."))
    ], admitted: true)
    before.bindWatchInterruption(event, at: moment.addingTimeInterval(67))
    let after = Conversation(id: UUID(), session: UUID(), lines: [
      phrase(next, words("这次离水面再近一点，听听浪拍上来的声音。", "Move a little closer to the water to hear the waves breaking.")),
      phrase(next.addingTimeInterval(151), words("这一段可以留着。", "We can use this one."))
    ], admitted: true)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [after, before])
    try await f.library.recordSwitch(.init(event: event, session: after.session, start: next))
    await f.phone.loadLocalRecords()
    let gap = try XCTUnwrap(f.phone.book.watchGaps.first)
    XCTAssertEqual(gap.reason, .handoff)
    XCTAssertEqual(gap.end?.timeIntervalSince(gap.start), 6)
    var watch = WristHandoff()
    watch.started(charging: false)
    let relay = f.phone.relay
    relay.unlocked = { true }
    relay.exchange = { watch.answer($0) }
    relay.setActive(true)
    try await f.until { relay.offer != nil }
    try await render(Timeline(), phone: f.phone, name: "relay-gap")
    try await render(Timeline(), phone: f.phone, name: "relay-gap-narrow", size: CGSize(width: 320, height: 640), dark: true)
  }

  @MainActor func testFullDayWithWatchChatPrivateAndHighlightedEntries() async throws {
    let today = Date().day
    func time(_ hour: Int, _ minute: Int) -> Date {
      Calendar.current.date(bySettingHour: hour, minute: minute, second: 0, of: today)!
    }
    func voice(_ date: Date, _ title: String, _ seconds: Int, watch: Bool = false) -> Conversation {
      let id = UUID()
      let session = watch ? WatchRecording(interrupted: false).session(for: id) : UUID()
      let phrases = [title, words("这段可以留下来。", "Let’s keep that part.")]
      let lines = phrases.enumerated().map { n, words in
        SpokenLine(id: UUID(), start: date.addingTimeInterval(n == 0 ? 0 : Double(seconds)), duration: 1,
                   cluster: "v1", me: true, originalText: words)
      }
      return Conversation(id: id, session: session, lines: lines, admitted: true)
    }
    var interview = voice(time(16, 42), words("我们把海浪声留在开头，等汽笛响过，再让旁白进来。", "Open with the waves. Bring in the narration after the ferry horn."), 707)
    interview.pinned = true
    var privateNote = voice(time(9, 8), words("借两支麦克风，记得带防风罩。", "Borrow two mics and bring the windscreens."), 192)
    privateNote.isPrivate = true
    let field = voice(time(13, 24), words("退潮了，石阶下能听到小螃蟹爬过碎壳的声音。", "At low tide I can hear crabs moving over broken shells."), 42, watch: true)
    let plan = voice(time(10, 16), words("旧码头的声音素材已经整理好了。", "The recordings from the old pier are ready."), 528)
    let previous = PhoneAudioFixture.talk(start: Calendar.current.date(byAdding: .day, value: -1, to: time(16, 28))!)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [previous, privateNote, plan, field, interview])
    let date = time(14, 36)
    let chat = WeChatEntry(id: UUID(), wireID: ULID.make(date), start: date, sourceRef: "wxf:" + String(repeating: "b", count: 24),
                           chat: words("海岸声音采集小组", "Coastal sound project"), sender: words("小满", "Ash"),
                           fromMe: false, group: true, body: words("最后一班渡轮是五点半，录完刚好能赶上。", "The last ferry is at 5:30. We can make it after the recording."), redactions: 0)
    let payload = StoragePayload(stamp: StorageStamp(source: UUID(), generation: 0, created: date, removed: []),
                                 records: [], messages: [chat])
    let document = try StorageArchive.plain(payload)
    let restored = try await f.library.storageRestore(StorageArchive.open(document, key: nil))
    XCTAssertEqual(restored.imported, 1)
    await f.phone.loadLocalRecords()
    XCTAssertEqual(f.phone.book.weChatDays, [today])
    try await render(Timeline(), phone: f.phone, name: "65-full", size: CGSize(width: 393, height: 760))
    try await render(Timeline(), phone: f.phone, name: "66-full-night", size: CGSize(width: 430, height: 876), dark: true)
    try await render(Timeline(), phone: f.phone, name: "67-full-small", size: CGSize(width: 320, height: 548))
    try await render(Timeline(), phone: f.phone, name: "68-full-large", size: CGSize(width: 375, height: 740), type: .accessibility1)
    f.phone.setRecording(true)
    try await f.until { f.audio.writer != nil }
    // Both language runs use the same local time, after the latest entry.
    let start = time(17, 4)
    try f.audio.feed(0..<4, origin: start)
    try await f.until { f.phone.status == .recording }
    let saved = try XCTUnwrap(f.phone.recordingProgress?.end)
    XCTAssertGreaterThan(saved, try XCTUnwrap(interview.lines.last?.start))
    XCTAssertEqual(saved.timeIntervalSince(start), 1, accuracy: 0.26)
    try await render(Timeline(), phone: f.phone, name: "69-full-live", size: CGSize(width: 393, height: 760))
    f.phone.setRecording(false)
  }

  @MainActor func testTimelineWithTwoOriginalRecordingsAndAnUntranscribedMemo() async throws {
    let start = try XCTUnwrap(Calendar.current.date(bySettingHour: 16, minute: 42, second: 0, of: .now))
    func recording(_ offset: Double, watch: Bool, _ phrases: [String]) -> Conversation {
      let id = UUID()
      let session = watch ? WatchRecording(interrupted: true).session(for: id) : UUID()
      let lines = phrases.enumerated().map { index, text in
        SpokenLine(id: UUID(), start: start.addingTimeInterval(offset + Double(index * 60)),
                   duration: 7, cluster: "coast", me: true, originalText: text)
      }
      return Conversation(id: id, session: session, lines: lines, admitted: true)
    }
    let shared = [
      words("等灯塔亮起来，再录一段渡轮靠岸的声音。", "Record the ferry docking once the lighthouse lights up."),
      words("把防风罩套在左边的麦克风上。", "Put the windscreen on the left microphone."),
      words("明早沿着堤岸收一段海浪声。", "Catch the waves along the seawall tomorrow.")
    ]
    let watch = recording(0, watch: true, shared)
    var phone = recording(0.5, watch: false, shared + [words("带好备用电池。", "Bring spare batteries.")])
    phone.pinned = true
    let other = recording(-3600, watch: false, [words("小剧场周六下午开放。", "The theatre opens on Saturday afternoon.")])
    var memo = recording(-7200, watch: true, [""])
    memo.admitted = false
    let f = try PhoneAudioFixture(self, wanted: false, talks: [memo, other, watch, phone])
    await f.phone.loadLocalRecords()
    try await render(Timeline(), phone: f.phone, name: "90-overlap")
    try await render(Timeline(), phone: f.phone, name: "91-overlap-narrow",
                     size: CGSize(width: 320, height: 568), dark: true, type: .xLarge)
    try await render(Timeline(), phone: f.phone, name: "92-overlap-large",
                     size: CGSize(width: 375, height: 750), type: .accessibility1)
    let rows = TimelineEntry.ordered(talks: f.phone.book.talks, messages: [], groups: [])
    guard case .recording(.pair(let pair)) = rows.first else { return XCTFail("Missing recording pair") }
    let originals = ScrollView {
      TimelineRecordingDisclosure(pair: pair, expanded: .constant(true)).padding(.horizontal, 20)
    }.background(Paper.canvas).toolbar(.hidden, for: .navigationBar)
    try await render(originals, phone: f.phone, name: "93-originals", size: CGSize(width: 390, height: 360))
    try await render(originals, phone: f.phone, name: "94-originals-narrow",
                     size: CGSize(width: 320, height: 568), dark: true, type: .xLarge)
    try await render(originals, phone: f.phone, name: "95-originals-large",
                     size: CGSize(width: 320, height: 860), type: .accessibility3)
    let collapsed = ScrollView {
      TimelineRecordingDisclosure(pair: pair, expanded: .constant(false)).padding(.horizontal, 20)
    }.background(Paper.canvas).toolbar(.hidden, for: .navigationBar)
    try await render(collapsed, phone: f.phone, name: "96-overlap-compact-large",
                     size: CGSize(width: 320, height: 640), type: .accessibility3)
    var exclusive = pair.phone
    exclusive.activityDescription = words("带好备用电池。", "Bring spare batteries.")
    let edited = TimelineRecordingPair(phone: exclusive, watch: pair.watch, excerpt: pair.excerpt)
    let list = ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        TimelineRecordingDisclosure(pair: edited, expanded: .constant(true))
        TalkLink(talk: other)
      }.padding(.horizontal, 20)
    }.background(Paper.canvas).toolbar(.hidden, for: .navigationBar)
    try await render(list, phone: f.phone, name: "97-one-edit", size: CGSize(width: 390, height: 420))
  }

  @MainActor func testReadingColumnWithAGroupAMessageAndAShortRecording() async throws {
    let today = Date().day
    let hour = today.addingTimeInterval(14 * 3600)
    let recording = PhoneAudioFixture.talk(start: hour)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [recording])
    let key = ComputerCalendar.key(today, in: ComputerCalendar.gregorian)
    func item(_ id: String, _ minute: Double, _ title: String, _ body: String, _ devices: [String]) -> [String: Any] {
      let start = hour.addingTimeInterval(minute * 60)
      return ["id": id, "title": title, "description": body, "devices": devices,
              "t_start": start.formatted(.iso8601), "t_end": start.addingTimeInterval(300).formatted(.iso8601),
              "active_seconds": 300, "reading_group": "coast", "record_ids": [ULID.make(start)]]
    }
    let records = [
      item("quay", 5, words("标出防波堤", "Mark the breakwater"),
           words("先画码头的轮廓。", "Outline the old pier."), ["mac-studio"]),
      item("ferry", 14, words("把渡船航线加进港口导览图", "Add ferry routes to the harbour map"),
           words("从东码头出发，绕过灯塔。", "Leave from the east pier and pass the lighthouse."),
           ["mac-studio", "windows-office", "android-mobile", "tablet"]),
    ]
    let data = try JSONSerialization.data(withJSONObject: ["date": key, "detail": ["items": records]])
    let day = try JSONDecoder().decode(ComputerDay.self, from: data)
    var position = ComputerTimeline.Position(epoch: 1, cursor: 1, acknowledged: 1)
    try ComputerTimeline.saveDay(day, state: &position, vault: f.vault)
    try ComputerTimeline.save(position, f.vault)
    let message = WeChatEntry(id: UUID(), wireID: ULID.make(hour), start: hour, sourceRef: "wxf:" + String(repeating: "c", count: 24),
                              chat: words("声音小组", "Sound team"), sender: words("海岸博物馆导览组", "Harbour Museum Guides"),
                              fromMe: false, group: true, body: words("图例已发给大家。", "We sent everyone the key."), redactions: 0)
    let payload = StoragePayload(stamp: StorageStamp(source: UUID(), generation: 0, created: hour, removed: []),
                                 records: [], messages: [message])
    let file = try StorageArchive.plain(payload)
    _ = try await f.library.storageRestore(StorageArchive.open(file, key: nil))
    await f.phone.loadLocalRecords()
    let result = try XCTUnwrap(ComputerTimeline.days(vault: f.vault, dates: [today]).first)
    XCTAssertEqual(result.groups.map(\.members.count), [2])
    let messages = try await f.library.weChatEntries(on: today)
    let entries = TimelineEntry.ordered(talks: [recording], messages: messages, groups: result.groups)
    let scale = try XCTUnwrap(TimelineScale(date: today, intervals: [], entries: entries))
    // Identical minute marks may overlap visually. Both destinations must remain reachable.
    XCTAssertEqual(Set(scale.points.map(\.id)).count, 3)
    let reader = ScrollView {
      ComputerDaySection(date: today, localTalks: [recording], includeMessages: true)
        .padding(.horizontal, 20)
    }
    try await render(reader, phone: f.phone, name: "80-mixed", size: CGSize(width: 390, height: 640))
    try await render(reader, phone: f.phone, name: "81-mixed-small", size: CGSize(width: 320, height: 650), type: .xLarge)
    try await render(reader, phone: f.phone, name: "82-mixed-large", size: CGSize(width: 320, height: 720), type: .accessibility3)
  }

  @MainActor func testCalendarShowsRecordedDaysAndOnlyChoosesEligibleDates() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    var calendar = Calendar(identifier: .gregorian)
    calendar.firstWeekday = Calendar.current.firstWeekday
    calendar.timeZone = .current
    let date = try XCTUnwrap(calendar.date(from: DateComponents(year: 2024, month: 2, day: 29)))
    let earlier = try XCTUnwrap(calendar.date(byAdding: .day, value: -13, to: date))
    let later = try XCTUnwrap(calendar.date(byAdding: .day, value: 3, to: date))
    let month = TimelineMonth(containing: earlier, through: date, calendar: calendar)
    XCTAssertEqual(month.dates.compactMap { $0 }.count, 29)
    XCTAssertEqual(month.dates.compactMap { $0 }.last, date)
    XCTAssertNil(month.next)
    XCTAssertEqual(TimelineMonth(containing: later, through: date, calendar: calendar).start, month.start)
    XCTAssertEqual(calendar.component(.weekday, from: try XCTUnwrap(month.weekdays.first)), calendar.firstWeekday)
    let content = TimelineCalendar(selected: earlier, today: date, recorded: [earlier, date]) { _ in }
    try await render(content, phone: f.phone, name: "70-recorded-days", size: CGSize(width: 390, height: 456))
    try await render(content, phone: f.phone, name: "71-recorded-small",
                     size: CGSize(width: 320, height: 456), dark: true)
  }

  @MainActor func testSettingsRetentionAndSearchUseIsolatedPhone() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    await f.phone.loadLocalRecords()
    try await render(SettingsPage(), phone: f.phone, name: "72-settings", size: CGSize(width: 390, height: 840))
    try await render(SettingsPage(), phone: f.phone, name: "73-settings-large",
                     size: CGSize(width: 360, height: 740), dark: true, type: .accessibility1)
    try await render(RetentionPage(days: 7), phone: f.phone, name: "74-retention",
                     size: CGSize(width: 320, height: 630), dark: true)
    try await render(SearchPage(), phone: f.phone, name: "75-search", size: CGSize(width: 375, height: 630))
    try await render(RecentRecordingRemoval(mentionWatch: true), phone: f.phone, name: "76-removal",
                     size: CGSize(width: 375, height: 510))
    try await render(RecentRecordingRemoval(mentionWatch: true), phone: f.phone, name: "77-removal-large",
                     size: CGSize(width: 320, height: 744), dark: true, type: .accessibility1)
    try await render(PrivacyPage(), phone: f.phone, name: "privacy", size: CGSize(width: 390, height: 1760))
  }

  @MainActor func testAppearanceSamplesInNarrowAndLargeTypeSettings() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    await f.phone.loadLocalRecords()
    let page = Form {
      Section(words("外观", "Appearance")) { PhoneAppearancePicker() }
    }
    .scrollContentBackground(.hidden).page(words("设置", "Settings"))
    try await render(page, phone: f.phone, name: "78-appearance", size: CGSize(width: 320, height: 380))
    try await render(page, phone: f.phone, name: "79-appearance-large", size: CGSize(width: 320, height: 540),
                     dark: true, type: .accessibility2)
    XCTAssertFalse(f.audio.running)
  }

  @MainActor func testTimelineAndRecoveryFrames() async throws {
    let f = try PhoneAudioFixture(self, wanted: false)
    let small = CGSize(width: 320, height: 548)
    await f.phone.loadLocalRecords()
    try await render(Timeline(), phone: f.phone, name: "01-first")
    f.audio.permission = .denied
    f.mic.foreground()
    try await render(Timeline(), phone: f.phone, name: "02-permission", size: small, dark: true)
    f.audio.permission = .granted
    f.mic.foreground()
    f.phone.setRecording(true)
    try await f.until { f.audio.writer != nil }
    try await render(Timeline(), phone: f.phone, name: "03-starting")
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    try await render(Timeline(), phone: f.phone, name: "04-recording")
    f.mic.receive(.interrupted)
    await f.mic.waitForSave()
    await f.phone.refresh()
    try await render(Timeline(), phone: f.phone, name: "05-interrupted", size: small)
    f.mic.receive(.ended(resume: false))
    try await render(Timeline(), phone: f.phone, name: "06-resume", size: small, dark: true, type: .accessibility1)
    f.mic.resume()
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    await f.phone.refresh()
    try await render(Timeline(), phone: f.phone, name: "07-recovered", dark: true)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    await f.phone.refresh()
    XCTAssertNotNil(f.phone.queuedRecordingEnd)
    do { try await f.phone.prepareSpeech(); XCTFail("The fixture must stay offline") }
    catch SpeechSetupError.unavailable {}
    try await render(Timeline(), phone: f.phone, name: "08-offline", size: small)
    try await render(Timeline(), phone: f.phone, name: "09-large-type", size: CGSize(width: 375, height: 720),
                     dark: true, type: .accessibility2)
  }

  @MainActor func testQuietPhoneClipBeforeAndDuringPlayback() async throws {
    let start = try XCTUnwrap(Calendar.current.date(bySettingHour: 10, minute: 12, second: 0, of: Date()))
    let clip = SpokenLine(id: UUID(), start: start.addingTimeInterval(18), duration: 0.8,
                          cluster: SpokenLine.quietReply, originalText: "")
    let only = Conversation(id: UUID(), session: UUID(), lines: [clip])
    let earlier = start.addingTimeInterval(-607)
    let middle = SpokenLine(id: UUID(), start: earlier.addingTimeInterval(5), duration: 1.6,
                            cluster: SpokenLine.quietReply, originalText: "")
    let mixed = Conversation(id: UUID(), session: UUID(), lines: [
      SpokenLine(id: UUID(), start: earlier, duration: 2, cluster: "one", me: true,
                 originalText: words("周六去看温室里的睡莲吧。", "Shall we see the water lilies on Saturday?")),
      middle,
      SpokenLine(id: UUID(), start: earlier.addingTimeInterval(9), duration: 2, cluster: "one", me: true,
                 originalText: words("我带上那本植物图鉴。", "I’ll bring the field guide."))
    ], admitted: true)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [only, mixed]) {
      SyntheticSpeech(words("好，南门见。", "Sure. See you at the south gate."))
    }
    await f.phone.loadLocalRecords()
    let page = ConversationPage(id: only.id, target: nil, query: "")
    try await render(page, phone: f.phone, name: "quiet-single", size: CGSize(width: 320, height: 568)) { save in
      f.phone.play(clip.id)
      try await f.until { f.phone.playing == clip.id }
      try await Task.sleep(for: .milliseconds(220))
      save("quiet-playing")
      try await Task.sleep(for: .milliseconds(70))
      save("quiet-playing-next")
      f.audio.completions.last?()
      try await f.until { f.phone.playing == nil }
      try await Task.sleep(for: .milliseconds(220))
      save("quiet-returned")
    }
    let detail = ConversationPage(id: mixed.id, target: nil, query: "")
    try await render(detail, phone: f.phone, name: "quiet-mixed", size: CGSize(width: 390, height: 760), dark: true)
    try await render(page, phone: f.phone, name: "quiet-large", size: CGSize(width: 320, height: 640),
                     dark: true, type: .accessibility2)
    f.phone.transcribe(mixed)
    try await f.until { f.phone.book.talks.first(where: { $0.id == mixed.id })?.transcript.count == 3 }
    let updated = try XCTUnwrap(f.phone.book.talks.first { $0.id == mixed.id })
    XCTAssertEqual(updated.lines.filter(\.manual).map(\.id), [middle.id])
    XCTAssertTrue(f.phone.book.talks.first { $0.id == only.id }?.transcript.isEmpty == true)
    try await render(detail, phone: f.phone, name: "quiet-transcribed", size: CGSize(width: 390, height: 760), dark: true)
  }

  @MainActor func testTranscriptAndPlaybackFrames() async throws {
    // Always cross the minute: speech length and the time span are different.
    let start = try XCTUnwrap(Calendar.current.date(bySettingHour: 10, minute: 26, second: 55, of: Date()))
    let talk = PhoneAudioFixture.talk(start: start)
    let f = try PhoneAudioFixture(self, talks: [talk])
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    try await render(Timeline(), phone: f.phone, name: "10-history", size: CGSize(width: 375, height: 620))
    let page = ConversationPage(id: talk.id, target: nil, query: "")
    try await render(page, phone: f.phone, name: "11-detail", dark: true) { save in
      f.phone.playContinuously(talk)
      try await f.until { f.phone.playing == talk.lines.first?.id }
      try await Task.sleep(for: .milliseconds(200))
      save("12-listening")
      f.audio.completions.last?()
      try await f.until { f.phone.playing == talk.lines[1].id }
      try await Task.sleep(for: .milliseconds(180))
      save("12-next")
    }
    // An actual page exit, not a simulated completion, must stop the queue.
    try await f.until { f.phone.selectedClip == nil }
    XCTAssertNil(f.phone.playbackQueue)
    XCTAssertNotNil(f.audio.writer)
    f.phone.setRecording(false)
    await f.mic.waitForSave()
    try await render(page, phone: f.phone, name: "13-detail-large", size: CGSize(width: 320, height: 548), type: .accessibility1)
  }

  @MainActor func testRecordingStopWhileAnotherWriteIsInProgress() async throws {
    let line = SpokenLine(id: UUID(), start: Date().addingTimeInterval(-1500), duration: 3,
                          cluster: "garden", me: true,
                          originalText: words("周六去看温室里的睡莲吧。", "Let’s see the water lilies on Saturday."))
    let talk = Conversation(id: UUID(), session: UUID(), lines: [line], admitted: true)
    let f = try PhoneAudioFixture(self, talks: [talk])
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    try await render(Timeline(), phone: f.phone, name: "144-before-stop",
                     size: CGSize(width: 375, height: 710)) { save in
      let release = await f.holdVault(for: self)
      f.mic.pending = { [weak phone = f.phone] in phone?.schedule() }
      try f.audio.feed(4..<7)
      f.phone.setRecording(false)
      try await Task.sleep(for: .milliseconds(160))
      XCTAssertEqual(f.phone.status, .saving)
      XCTAssertFalse(f.audio.running)
      save("145-saving")
      try await Task.sleep(for: .milliseconds(90))
      save("146-saving-later")
      release.signal()
      await f.mic.waitForSave()
      try await f.until { f.phone.speechSetup == .waiting && f.phone.queuedRecordingEnd != nil }
      XCTAssertEqual(f.phone.status, .off)
      XCTAssertEqual(f.phone.queuedRecordingEnd, try f.takes().map(\.end).max())
      try await Task.sleep(for: .milliseconds(220))
      save("147-saved")
    }
  }

  @MainActor func testAdjacentCaptureStates() async throws {
    let f = try PhoneAudioFixture(self)
    await f.phone.loadLocalRecords()
    f.audio.input = .headsetMic
    f.mic.foreground()
    try await render(Timeline(), phone: f.phone, name: "20-wait", size: CGSize(width: 320, height: 568)) { save in
      try f.audio.feed(0..<4)
      try await f.until { f.phone.status == .recording }
      save("21-commit")
      try await Task.sleep(for: .milliseconds(45))
      save("22-fill")
      try await Task.sleep(for: .milliseconds(150))
      save("23-live")
      f.mic.receive(.interrupted)
      XCTAssertNil(f.phone.recordingProgress)
      await Task.yield()
      save("24-pause")
      try await Task.sleep(for: .milliseconds(180))
      save("25-waiting")
      f.phone.setRecording(false)
      f.mic.receive(.ended(resume: true))
      try await Task.sleep(for: .milliseconds(100))
      save("26-stopped")
      XCTAssertFalse(f.audio.running)
    }
  }

  @MainActor func testFaultAndManualRecoveryFrames() async throws {
    let f = try PhoneAudioFixture(self)
    await f.phone.loadLocalRecords()
    f.mic.foreground()
    try f.audio.feed(0..<2)
    try f.simulateFullDisk(true)
    f.mic.receive(.reset)
    await f.mic.waitForSave()
    XCTAssertEqual(f.phone.status, .storage)
    try await render(Timeline(), phone: f.phone, name: "30-write-failed", dark: true)
    try f.simulateFullDisk(false)
    f.phone.resume()
    await f.mic.waitForSave()
    await f.phone.refresh()
    XCTAssertEqual(f.phone.status, .paused)
    try await render(Timeline(), phone: f.phone, name: "31-write-recovered")
    try await render(SettingsPage(), phone: f.phone, name: "32-paused-settings",
                     size: CGSize(width: 320, height: 640), type: .xxLarge)
    f.phone.resume()
    try f.audio.feed(0..<20, silent: true)
    try await f.until { f.phone.status == .silent }
    try await render(Timeline(), phone: f.phone, name: "33-silent", size: CGSize(width: 320, height: 568))
    f.audio.playingOutLoud = true
    f.mic.tick()
    try await render(Timeline(), phone: f.phone, name: "34-speaker", dark: true)
    f.audio.playingOutLoud = false
    f.audio.activationFailure = LocalError.unavailable
    f.mic.resume()
    XCTAssertEqual(f.phone.status, .failed)
    try await render(Timeline(), phone: f.phone, name: "35-failure", size: CGSize(width: 320, height: 568))
    f.audio.activationFailure = nil
    f.phone.resume()
    try f.audio.feed(0..<4)
    try await f.until { f.phone.status == .recording }
    XCTAssertEqual(f.phone.book.gaps, try f.gaps())
    XCTAssertNotNil(f.phone.book.gaps.last?.end)
    try await render(Timeline(), phone: f.phone, name: "36-retry", dark: true)
    f.phone.setRecording(false)
  }

  @MainActor func testSavedButUntranscribedConversation() async throws {
    var talk = PhoneAudioFixture.talk()
    talk.admitted = false
    for i in talk.lines.indices {
      talk.lines[i].text = nil
      talk.lines[i].me = false
    }
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
    await f.phone.loadLocalRecords()
    let page = ConversationPage(id: talk.id, target: nil, query: "")
    try await render(page, phone: f.phone, name: "40-pending", size: CGSize(width: 320, height: 620)) { save in
      f.phone.play(talk.lines[0].id)
      try await f.until { f.phone.playing == talk.lines[0].id }
      try await Task.sleep(for: .milliseconds(180))
      save("41-preview")
      XCTAssertFalse(f.phone.enabled)
      f.phone.stopPlayback()
      f.phone.transcribe(talk)
      try await f.until { f.phone.speechSetup == .waiting }
      try await Task.sleep(for: .milliseconds(150))
      save("42-manual-offline")
    }
    XCTAssertEqual(f.audio.activations, 0)
  }

  @MainActor func testExpiringRecordingsOnANarrowPhone() async throws {
    let id = UUID()
    let start = Date().addingTimeInterval(-6.5 * 86_400)
    let line = SpokenLine(id: UUID(), start: start, duration: 3, cluster: WatchRecording.preserved)
    let memo = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: [line])
    let failed = SpokenLine(id: UUID(), start: start.addingTimeInterval(3600), duration: 5,
                            cluster: "one", failed: true)
    let phone = Conversation(id: UUID(), session: UUID(), lines: [failed])
    let f = try PhoneAudioFixture(self, wanted: false, talks: [memo, phone])
    await f.phone.loadLocalRecords()
    let items = f.phone.book.recordingReminders(at: Date()).due
    XCTAssertEqual(items.map(\.conversation), [memo.id, phone.id])
    let narrow = CGSize(width: 320, height: 650)
    let page = ConversationPage(id: memo.id, target: nil, query: "")
    try await render(Timeline(), phone: f.phone, name: "expiry-timeline", size: narrow)
    try await render(ScrollView { RecordingExpiryList(items: items, review: .constant(nil), expanded: true).padding(20) }
                       .background(Paper.canvas),
                     phone: f.phone, name: "expiry-list", size: narrow, dark: true, type: .xxxLarge)
    try await render(page, phone: f.phone, name: "expiry-memo", size: narrow) { save in
      let choice = try XCTUnwrap(memo.recordingHold(at: Date(), days: 7))
      await f.phone.changeRecordingHold(choice)
      try await Task.sleep(for: .milliseconds(160))
      save("expiry-extended")
      let held = try XCTUnwrap(f.phone.book.talks.first { $0.id == memo.id })
      let undo = try XCTUnwrap(held.recordingHold(at: Date(), days: 7))
      XCTAssertTrue(undo.applied)
      XCTAssertEqual(f.phone.book.recordingReminders(at: Date()).due.map(\.conversation), [phone.id])
      await f.phone.changeRecordingHold(undo)
      XCTAssertEqual(f.phone.book.recordingReminders(at: Date()).due, items)
    }
    try await render(page, phone: f.phone, name: "expiry-memo-large", size: narrow, dark: true, type: .xxxLarge)
    XCTAssertEqual(f.audio.activations, 0)
  }

  @MainActor func testWatchMemoOnANarrowPhone() async throws {
    let id = UUID()
    let start = Date().addingTimeInterval(-300)
    let lines = [0, 5, 8].enumerated().map { index, offset in
      SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(offset)), duration: [5, 3, 4][index],
                 cluster: index == 1 ? WatchRecording.preserved : "S1")
    }
    let talk = Conversation(id: id, session: WatchRecording(interrupted: true).session(for: id), lines: lines)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [talk])
    await f.phone.loadLocalRecords()
    let page = ConversationPage(id: talk.id, target: nil, query: "")
    try await render(page, phone: f.phone, name: "44-watch-memo", size: CGSize(width: 320, height: 610)) { save in
      f.phone.playContinuously(talk)
      try await f.until { f.phone.playing == lines.first?.id }
      try XCTUnwrap(f.audio.completions.last)()
      try await f.until { f.phone.playing == lines[1].id }
      try await Task.sleep(for: .milliseconds(220))
      save("46-watch-playing")
      f.phone.stopPlayback()
    }
    try await render(page, phone: f.phone, name: "45-watch-large", size: CGSize(width: 320, height: 740),
                     dark: true, type: .xxxLarge)
    XCTAssertEqual(f.audio.activations, 0)
  }

  @MainActor func testWatchClipShorterThanASecondOnANarrowPhone() async throws {
    let id = UUID()
    let line = SpokenLine(id: UUID(), start: Date().addingTimeInterval(-60), duration: 0.125,
                          cluster: WatchRecording.preserved)
    let memo = Conversation(id: id, session: WatchRecording(interrupted: false).session(for: id), lines: [line])
    let f = try PhoneAudioFixture(self, wanted: false, talks: [memo])
    await f.phone.loadLocalRecords()
    try await render(ConversationPage(id: id, target: nil, query: ""), phone: f.phone, name: "47-watch-brief",
                     size: CGSize(width: 320, height: 740), type: .xxxLarge) { save in
      f.phone.playContinuously(memo)
      try await f.until { f.phone.playing == line.id }
      try await Task.sleep(for: .milliseconds(220))
      save("48-watch-brief-playing")
      try XCTUnwrap(f.audio.completions.last)()
      XCTAssertNil(f.phone.selectedClip)
      XCTAssertNil(f.phone.playbackQueue)
    }
  }

  @MainActor func testReduceMotionFromTheSameRecorder() async throws {
    let f = try PhoneAudioFixture(self)
    f.mic.foreground()
    try await render(MotionComparison(), phone: f.phone, name: "50-motion-wait",
                     size: CGSize(width: 320, height: 240)) { save in
      try f.audio.feed(0..<4)
      try await f.until { f.phone.status == .recording }
      save("51-motion-commit")
      try await Task.sleep(for: .milliseconds(48))
      save("52-motion-fill")
      try await Task.sleep(for: .milliseconds(180))
      save("53-motion-settled")
      f.phone.setRecording(false)
      try await Task.sleep(for: .milliseconds(20))
      save("54-motion-stop")
    }
  }

  private struct MotionComparison: View {
    @Environment(Phone.self) private var phone

    var body: some View {
      VStack(spacing: 12) {
        SwiftUI.Text(phone.recordingTitle).font(.headline)
        HStack(spacing: 24) {
          ForEach([false, true], id: \.self) { reduced in
            VStack {
              RecordingMark(status: phone.status, reduceMotion: reduced)
              SwiftUI.Text(reduced ? words("减少动态效果", "Reduce Motion") : words("标准", "Standard"))
            }.frame(width: 136)
          }
        }.font(.footnote)
      }
      .toolbar(.hidden, for: .navigationBar)
      .frame(maxWidth: .infinity, maxHeight: .infinity).background(Paper.canvas)
    }
  }
}
