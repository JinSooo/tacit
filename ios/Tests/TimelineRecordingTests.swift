import XCTest
@testable import Tacit

final class TimelineRecordingTests: XCTestCase {
  private let noon = Date().day.addingTimeInterval(12 * 3600)
  private let ferry = "等灯塔亮起来，再录一段渡轮靠岸的声音。"
  private let field = "Put the windscreen on the left microphone."

  private func talk(_ start: Date, watch: Bool = false, duration: Double = 10,
                    text: String? = nil, interrupted: Bool = false) -> Conversation {
    let id = UUID()
    let session = watch ? WatchRecording(interrupted: interrupted).session(for: id) : UUID()
    let line = SpokenLine(id: UUID(), start: start, duration: duration, cluster: "one",
                          me: true, originalText: text ?? ferry)
    return Conversation(id: id, session: session, lines: [line], admitted: true)
  }

  private func rows(_ talks: [Conversation]) -> [TimelineEntry] {
    TimelineEntry.ordered(talks: talks, messages: [], groups: [])
  }

  func testSavedWatchMemoStillNeedsAnExpiryWarningWithoutAVoiceMatch() throws {
    let at = noon.addingTimeInterval(-6.5 * 86_400)
    let id = UUID()
    let session = WatchRecording(interrupted: false).session(for: id)
    for cluster in [WatchRecording.pending, WatchRecording.preserved, "short-voice"] {
      let line = SpokenLine(id: UUID(), start: at, duration: 3, cluster: cluster)
      let memo = Conversation(id: id, session: session, lines: [line])
      let warning = Daybook(talks: [memo]).recordingExpiry(at: noon)
      XCTAssertEqual(warning?.conversation, memo.id, cluster)
      XCTAssertTrue(warning?.isDue(at: noon) == true, cluster)
      XCTAssertFalse(line.permitsRecognition(admitted: false))
      var blocked = memo
      blocked.lines[0].playbackBlocked = true
      XCTAssertNil(Daybook(talks: [blocked]).recordingExpiry(at: noon))
    }
  }

  func testOverlappingWarningsAdvanceWithoutARefreshAndGroupOnlyTheRawQueue() throws {
    let day: TimeInterval = 86_400
    let oldest = noon.addingTimeInterval(-6.9 * day)
    let soon = noon.addingTimeInterval(-6 * day + 2)
    var first = talk(oldest, watch: true)
    first.lines[0].text = nil
    first.lines.append(SpokenLine(id: UUID(), start: oldest.addingTimeInterval(10), duration: 1, cluster: "two"))
    var second = talk(soon)
    second.lines[0].text = nil
    let book = Daybook(talks: [second, first], queuedStarts: [oldest.addingTimeInterval(15), soon])
    let initial = book.recordingReminders(at: noon)
    XCTAssertEqual(initial.due.map(\.conversation), [first.id, nil])
    XCTAssertTrue(try XCTUnwrap(initial.due.first).watch)
    let entry = try XCTUnwrap(initial.nextChange)
    XCTAssertEqual(entry.timeIntervalSince(noon), 2.001, accuracy: 0.0001)
    let together = book.recordingReminders(at: entry)
    XCTAssertEqual(together.due.map(\.conversation), [first.id, nil, second.id])
    let leave = try XCTUnwrap(together.nextChange)
    XCTAssertEqual(leave, together.due.first?.deadline)
    XCTAssertEqual(book.recordingReminders(at: leave).due.first?.captured, first.lines[1].start)
    XCTAssertEqual(book.recordingReminders(at: leave.addingTimeInterval(10)).due.map(\.conversation), [nil, second.id])
    XCTAssertNil(book.recordingReminders(at: noon.addingTimeInterval(day + 3)).nextChange)
  }

  func testPhoneAmbientAudioShowsItsOwnDeadlineWithoutAddingAHomeWarning() throws {
    var recording = talk(noon.addingTimeInterval(-6.5 * 86_400))
    recording.admitted = false
    recording.lines[0].text = nil
    XCTAssertNil(Daybook(talks: [recording]).recordingExpiry(at: noon))
    let detail = try XCTUnwrap(recording.recordingExpiry(at: noon, days: 7, forTimeline: false))
    XCTAssertTrue(detail.isDue(at: noon))
    XCTAssertFalse(detail.watch)
    XCTAssertNil(recording.recordingExpiry(at: noon, days: 0, forTimeline: false))
    XCTAssertNil(recording.recordingExpiry(at: detail.deadline, days: 7, forTimeline: false))
    recording.lines[0].manual = true
    recording.lines[0].text = ferry
    XCTAssertNil(recording.recordingExpiry(at: noon, days: 7, forTimeline: false))
  }

  private func separate(_ talks: [Conversation], file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(rows(talks).map(\.id), talks.sorted { $0.start > $1.start }.map { .recording($0.id) },
                   file: file, line: line)
  }

  func testRemovalNamesOnlyTheSelectedOriginalAndRelevantCopies() {
    let start = noon.day.addingTimeInterval(-6)
    let watch = talk(start, watch: true)
    var phone = talk(start)
    let original = ConversationRemoval(watch, connected: false)
    let local = ConversationRemoval(phone, connected: false)
    let connected = ConversationRemoval(watch, connected: true)
    XCTAssertEqual(original.id, watch.id)
    XCTAssertEqual(local.id, phone.id)
    XCTAssertTrue(original.message.hasPrefix("Apple Watch"))
    XCTAssertTrue(local.message.hasPrefix("iPhone"))
    XCTAssertTrue(original.message.contains(start.sentenceClock(includingDate: true)))
    XCTAssertTrue(original.message.contains(watch.end.sentenceClock(includingDate: true)))
    let short = talk(start, duration: 2)
    XCTAssertFalse(ConversationRemoval(short, connected: false).message.contains(short.end.sentenceClock))
    XCTAssertFalse(original.message.contains(ferry))
    XCTAssertFalse(local.message.contains(words("手表", "watch")))
    XCTAssertTrue(original.message.contains(words("手表", "watch")))
    XCTAssertFalse(original.message.contains(words("电脑", "computer")))
    XCTAssertTrue(connected.message.contains(words("电脑", "computer")))
    phone.lines[0].hasAudio = false
    let expired = ConversationRemoval(phone, connected: true)
    XCTAssertFalse(expired.message.lowercased().contains(words("原声", "audio")))
  }

  func testOverlapKeepsBothOriginalVersionsAndOneStableClock() throws {
    var watch = talk(noon, watch: true, interrupted: true)
    watch.lines[0].textCorrection = "等灯塔亮起来再录一段渡轮靠岸的声音"
    var phone = talk(noon.addingTimeInterval(1))
    phone.pinned = true
    phone.activityDescription = "港口采声"
    phone.lines += talk(noon.addingTimeInterval(60), text: field).lines
    for input in [[watch, phone], [phone, watch]] {
      let entries = rows(input)
      XCTAssertEqual(entries.map(\.id), [.pair(phone: phone.id, watch: watch.id)])
      let entry = try XCTUnwrap(entries.first)
      guard case .recording(.pair(let pair)) = entry else { return XCTFail("Missing paired row") }
      XCTAssertEqual(entry.time, watch.start)
      XCTAssertEqual(pair.end, phone.end)
      XCTAssertEqual(pair.excerpt, ferry, "A phone-only addition cannot describe both originals")
      XCTAssertNil(pair.sharedTitle)
      XCTAssertEqual(pair.watch.watchRecording?.interrupted, true)
      XCTAssertEqual(pair.watch.lines[0].textCorrection, watch.lines[0].textCorrection)
      XCTAssertEqual(pair.watch.lines[0].originalText, ferry)
      XCTAssertEqual(pair.phone.activityDescription, phone.activityDescription)
      XCTAssertEqual(pair.phone.pinned, true)
      XCTAssertEqual(pair.phone.continuousPlaybackIDs, phone.lines.map(\.id))
      XCTAssertEqual(pair.watch.continuousPlaybackIDs, watch.lines.map(\.id))
      let intervals = TimelineActivity.intervals(on: noon, talks: input, segments: [])
      XCTAssertEqual(intervals, [DateInterval(start: noon, duration: 11), DateInterval(start: phone.lines[1].start, duration: 10)])
    }
  }

  func testGroupTitleRequiresMatchingEditsOnBothOriginals() throws {
    var phone = talk(noon)
    var watch = talk(noon, watch: true)
    phone.activityDescription = "渡轮靠岸"
    watch.activityDescription = "准备备用电池"
    guard case .recording(.pair(let different)) = rows([phone, watch]).first else { return XCTFail() }
    XCTAssertNil(different.sharedTitle)
    XCTAssertEqual(different.excerpt, ferry)
    watch.activityDescription = phone.activityDescription
    guard case .recording(.pair(let same)) = rows([phone, watch]).first else { return XCTFail() }
    XCTAssertEqual(same.sharedTitle, phone.activityDescription)
  }

  func testSameWordsAcrossEnglishASRBoundariesAndDifferentPunctuation() {
    let phone = talk(noon, text: field)
    var watch = talk(noon, watch: true, duration: 3, text: "PUT the windscreen,")
    watch.lines += talk(noon.addingTimeInterval(3), duration: 7, text: "on the left microphone!").lines
    XCTAssertEqual(rows([watch, phone]).map(\.id), [.pair(phone: phone.id, watch: watch.id)])
    watch.lines[1].textCorrection = "on the right microphone"
    separate([phone, watch])
  }

  func testTimeOrTitleAloneDoesNotProveTheSameConversation() {
    var phone = talk(noon)
    var watch = talk(noon, watch: true, text: "把展厅的模型移到窗边，再调暗入口的灯光。")
    phone.activityDescription = "外景计划"
    watch.activityDescription = phone.activityDescription
    separate([watch, phone])
    separate([phone, talk(noon)])
    separate([watch, talk(noon, watch: true, text: watch.lines[0].text)])
    separate([phone, talk(noon.addingTimeInterval(5), watch: true)])
    separate([phone, talk(noon.addingTimeInterval(10), watch: true)])
    separate([phone, talk(noon.addingTimeInterval(90), watch: true)])
    separate([talk(noon, duration: 2), talk(noon, watch: true, duration: 2)])
    for weak in ["谢谢", "OK", "好好好好好好好好好好好好", "Yes yes yes yes yes yes",
                 "[已脱敏:phone] 等灯塔亮起来再录一段渡轮靠岸的声音。"] {
      separate([talk(noon, text: weak), talk(noon, watch: true, text: weak)])
    }
    separate([talk(noon, text: "Move the model to hall number 15"),
              talk(noon, watch: true, text: "Move the model to hall number 16")])
    separate([talk(noon, text: "Record the temperature outside the station at -15 degrees."),
              talk(noon, watch: true, text: "Record the temperature outside the station at 15 degrees.")])
    separate([talk(noon, text: "Bring the level down to 15% before recording"),
              talk(noon, watch: true, text: "Bring the level down to 15 before recording")])
    separate([talk(noon, text: "Keep the model at a scale of 3.5"),
              talk(noon, watch: true, text: "Keep the model at a scale of 3/5")])
    separate([talk(noon, text: "Keep the model at a scale of 3 . 5"),
              talk(noon, watch: true, text: "Keep the model at a scale of 3 / 5")])
    separate([talk(noon, text: "Keep the model at a temperature of 15°C"),
              talk(noon, watch: true, text: "Keep the model at a temperature of 15C")])
    separate([talk(noon, text: "下午不需要再去码头确认渡轮的时间了。"),
              talk(noon, watch: true, text: "下午需要再去码头确认渡轮的时间了。")])
    separate([talk(noon, text: "Record the ferry at the pier завтра"),
              talk(noon, watch: true, text: "Record the ferry at the pier вчера")])
  }

  func testSilenceAndIdenticalWordsOutsideTheCommonSpanDoNotCount() {
    var phone = talk(noon)
    phone.lines += talk(noon.addingTimeInterval(90), text: field).lines
    let watch = talk(noon.addingTimeInterval(45), watch: true)
    separate([phone, watch])
    separate([phone, talk(noon.addingTimeInterval(90), watch: true)])
    var different = talk(noon, watch: true)
    different.lines += talk(noon.addingTimeInterval(90), text: "Another talk in the same span.").lines
    separate([phone, different])
    let midnight = noon.day
    separate([talk(midnight.addingTimeInterval(-1)), talk(midnight, watch: true)])
  }

  func testOnlySubstantiallyOverlappingSpeechCanSupplyTheSharedWords() {
    var watch = talk(noon, watch: true)
    watch.lines[0].watchSpeechFrames = PCM.rate * 3
    separate([talk(noon), watch])
    var first = talk(noon, duration: 20, text: "OK")
    var second = talk(noon, watch: true, duration: 20, text: "OK")
    first.lines += talk(noon.addingTimeInterval(20)).lines
    second.lines += talk(noon.addingTimeInterval(29.95)).lines
    separate([first, second])
  }

  func testPrivateExcludedUnpublishedOrUnfinishedStayIndependent() {
    let phone = talk(noon)
    let watch = talk(noon, watch: true)
    var hidden = watch
    hidden.isPrivate = true
    separate([phone, hidden])
    hidden = watch
    hidden.excludedFromSummary = true
    separate([phone, hidden])
    hidden = watch
    hidden.admitted = false
    hidden.lines[0].matched = true
    XCTAssertNotNil(hidden.preview)
    separate([phone, hidden])
    hidden.lines[0].text = nil
    separate([phone, hidden])
    var partial = phone
    partial.lines.append(SpokenLine(id: UUID(), start: noon.addingTimeInterval(11), duration: 2, cluster: "next"))
    XCTAssertTrue(partial.awaitingText)
    separate([partial, watch])
    partial.lines[1].failed = true
    separate([partial, watch])
    var processing = watch
    processing.lines.append(SpokenLine(id: UUID(), start: noon.addingTimeInterval(11),
                                       duration: 10, cluster: WatchRecording.pending))
    XCTAssertTrue(processing.pendingWatchAudio)
    separate([processing, phone])
  }

  func testAmbiguousMatchesNeverChooseByArrivalOrChainAcrossRecordings() {
    let phone = talk(noon)
    let watch = talk(noon, watch: true)
    let otherWatch = talk(noon, watch: true, interrupted: true)
    separate([phone, watch, otherWatch])
    separate([otherWatch, watch, phone])
    separate([watch, phone, talk(noon)])
    let different = talk(noon.addingTimeInterval(1), text: field)
    XCTAssertEqual(rows([different, watch, phone]).map(\.id),
                   [.recording(different.id), .pair(phone: phone.id, watch: watch.id)])
  }

  func testMessagesStayAtTheirOwnTimesAndTheRulerTargetsTheVisiblePair() throws {
    let watch = talk(noon, watch: true)
    let phone = talk(noon.addingTimeInterval(2))
    func message() -> WeChatEntry {
      WeChatEntry(id: UUID(), wireID: "message", start: noon.addingTimeInterval(1), sourceRef: "bay",
                  chat: "声音小组", sender: "桥", fromMe: false, group: true, body: "听到了。", redactions: 0)
    }
    let later = talk(noon.addingTimeInterval(300))
    let first = message(), second = message()
    let entries = TimelineEntry.ordered(talks: [watch, later, phone], messages: [first, second], groups: [])
    let id = TimelineEntry.ID.pair(phone: phone.id, watch: watch.id)
    XCTAssertEqual(entries.map(\.id), [.recording(later.id), .message(first.id), .message(second.id), id])
    let scale = try XCTUnwrap(TimelineScale(date: noon, intervals: [], entries: entries))
    XCTAssertEqual(scale.points.count, 4)
    XCTAssertEqual(scale.nearest(to: 0)?.id, id)
    separate([phone])
    separate([watch])
  }

  func testCrowdedSameTimeInputDoesNotHideRecordsOrAffectTheNextPair() {
    let many = (0..<2_000).map { talk(noon, watch: $0.isMultiple(of: 2)) }
    let start = noon.addingTimeInterval(120)
    let watch = talk(start, watch: true), phone = talk(start)
    let entries = rows(many + [watch, phone])
    XCTAssertEqual(entries.first?.id, .pair(phone: phone.id, watch: watch.id))
    XCTAssertEqual(entries.dropFirst().map(\.id), many.map { .recording($0.id) })
  }

  func testShortTailsDoNotJoinIndependentHandoffsIntoOneCrowdedRun() {
    let pairs = (0..<20).map { index in
      let date = noon.addingTimeInterval(9 * Double(index))
      return [talk(date), talk(date, watch: true)]
    }
    let expected = pairs.reversed().map { TimelineEntry.ID.pair(phone: $0[0].id, watch: $0[1].id) }
    XCTAssertEqual(rows(pairs.flatMap { $0 }).map(\.id), expected)
  }

  func testDatePartitionKeepsLocalPreviewAndPendingAtTheDSTBoundary() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
    let day = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 11, day: 1)))
    let next = try XCTUnwrap(calendar.date(byAdding: .day, value: 1, to: day))
    XCTAssertEqual(next.timeIntervalSince(day), 25 * 3_600)
    var memo = talk(day, watch: true)
    memo.admitted = false
    memo.lines[0].text = nil
    var preview = talk(day.addingTimeInterval(1))
    preview.admitted = false
    preview.lines[0].matched = true
    let late = talk(next.addingTimeInterval(-1), watch: true)
    let tomorrow = talk(next)
    let original = talk(day.addingTimeInterval(1))
    let input = [tomorrow, late, preview, original, memo]
    let current = TimelineRecordingDay(input, on: day, calendar: calendar)
    XCTAssertEqual(current.days, [day, next])
    XCTAssertEqual(current.pending.map(\.id), [memo.id])
    XCTAssertEqual(current.visible.map(\.id), [late.id, preview.id, original.id])
    separate(current.visible)
    let following = TimelineRecordingDay(input.reversed(), on: next, calendar: calendar)
    XCTAssertEqual(following.visible.map(\.id), [tomorrow.id])
    XCTAssertTrue(following.pending.isEmpty)
  }

  @MainActor func testOriginalsHaveIndependentSearchPlaybackEditAndEraseTargets() async throws {
    let start = Date().addingTimeInterval(-300)
    let phone = talk(start)
    let watch = talk(start, watch: true)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [phone, watch])
    let watchLine = watch.lines[0]
    let watchPCM = PCM(Array(repeating: 0.3, count: PCM.rate))
    try f.vault.put(watchPCM, watchLine.audioKey)
    await f.phone.loadLocalRecords()
    let entries = rows(f.phone.book.talks)
    guard case .recording(.pair(let pair)) = entries.first else { return XCTFail("Missing recording pair") }
    let hits = f.phone.book.search("渡轮")
    XCTAssertEqual(Set(hits.map(\.id)), [pair.watch.id, pair.phone.id])
    XCTAssertEqual(Set(hits.map(\.line.id)), [watchLine.id, phone.lines[0].id])
    for original in [pair.phone, pair.watch] {
      f.phone.playContinuously(original)
      try await f.until { f.phone.playing == original.lines[0].id }
      XCTAssertEqual(f.phone.playbackQueue?.ids, [original.lines[0].id])
      XCTAssertEqual(f.audio.outputs.last, try f.vault.require(PCM.self, original.lines[0].audioKey).bytes)
      try XCTUnwrap(f.audio.completions.last)()
    }
    XCTAssertNotEqual(f.audio.outputs.first, f.audio.outputs.last)
    try await f.library.updateActivity(pair.watch, description: "码头收音", pinned: true)
    await f.phone.refresh()
    let revised = rows(f.phone.book.talks)
    XCTAssertEqual(entries.map(\.id), revised.map(\.id))
    guard case .recording(.pair(let changed)) = revised.first else { return XCTFail("Lost recording pair") }
    XCTAssertEqual(changed.watch.activityDescription, "码头收音")
    XCTAssertEqual(changed.watch.pinned, true)
    XCTAssertNil(changed.phone.activityDescription)
    XCTAssertNil(changed.phone.pinned)
    try await f.library.erase(.conversation(changed.phone.id))
    await f.phone.refresh()
    XCTAssertEqual(rows(f.phone.book.talks).map(\.id), [.recording(watch.id)])
    XCTAssertEqual(f.phone.book.search("渡轮").map(\.id), [watch.id])
    XCTAssertEqual(try f.vault.keys("audio/"), [watchLine.audioKey])
    XCTAssertEqual(try f.vault.require(PCM.self, watchLine.audioKey).bytes, watchPCM.bytes)
  }
}
