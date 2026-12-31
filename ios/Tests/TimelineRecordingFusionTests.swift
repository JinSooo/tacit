import XCTest
@testable import Tacit

final class TimelineRecordingFusionTests: XCTestCase {
  private let start = Date().day.addingTimeInterval(9 * 3600)
  private let pier = "等雾散了再从北边的栈桥出发。"
  private let dock = "下船后把测深仪送回东码头。"
  private let route = "Turn right after the second bridge."
  private let note = "手写的潮汐表留在蓝色帆布包里。"

  private func line(_ offset: Double, _ text: String, duration: Double = 10) -> SpokenLine {
    SpokenLine(id: UUID(), start: start.addingTimeInterval(offset), duration: duration,
               cluster: "shore", me: true, originalText: text)
  }

  private func recording(_ lines: [SpokenLine], watch: Bool = false) -> Conversation {
    let id = UUID()
    let session = watch ? WatchRecording(interrupted: false).session(for: id) : UUID()
    return Conversation(id: id, session: session, lines: lines, admitted: true)
  }

  private func rows(_ input: [Conversation]) -> [TimelineEntry] {
    TimelineEntry.ordered(talks: input, messages: [], groups: [])
  }

  private func separate(_ input: [Conversation], file: StaticString = #filePath, line: UInt = #line) {
    for items in [input, Array(input.reversed())] {
      XCTAssertEqual(rows(items).map(\.id), items.sorted { $0.start > $1.start }.map { .recording($0.id) },
                     file: file, line: line)
    }
  }

  func testTwoHalfHourFilesAndAShortTailDescribeJustOneEvent() {
    let phone = recording([line(1, pier), line(995, note), line(1800.8, dock), line(3600, route)])
    let first = recording([line(0, pier), line(1790, "")], watch: true)
    let second = recording([line(1800, dock), line(3590, "")], watch: true)
    let last = recording([line(3600.4, route)], watch: true)
    let input = [last, second, phone, first]
    XCTAssertEqual(rows(input).count, 1)
    XCTAssertEqual(rows(input).map(\.id), rows(input.reversed()).map(\.id))
    XCTAssertEqual(rows(input).first?.time, first.start)
    let intervals = TimelineActivity.intervals(on: start, talks: input, segments: [])
    XCTAssertEqual(intervals.count, 4)
    XCTAssertEqual(intervals.reduce(0) { $0 + $1.duration }, 42.2, accuracy: 0.001)
  }

  func testLongRunIsNotMistakenForCrowding() {
    let portions = (0..<24).map { Double(1800 * $0) }
    let phone = recording(portions.map { line($0, "第\(Int($0))段，" + pier) })
    let watch = portions.map { recording([line($0 + 0.3, "第\(Int($0))段，" + pier)], watch: true) }
    XCTAssertEqual(rows(watch + [phone]).count, 1)
    let independent = recording([line(900, note)])
    XCTAssertEqual(rows([phone, independent] + watch.reversed()).count, 2)
  }

  func testOneWatchCanCoverMultipleIndependentPhoneFilesWithDirectEvidence() {
    let watch = recording([line(0, pier), line(100, dock), line(150, note)], watch: true)
    let first = recording([line(0.3, pier)])
    let second = recording([line(100.5, dock)])
    XCTAssertEqual(rows([second, first, watch]).count, 1)
  }

  func testDifferentSentenceBoundariesAndSubsecondJitterKeepEveryWord() {
    let phone = recording([line(0, route), line(50, "等雾散了", duration: 2), line(52, "再从北边的栈桥出发", duration: 8)])
    let watch = recording([line(0.75, "Turn", duration: 0.6), line(1.35, "right after the second bridge!", duration: 8.8),
                           line(50.6, pier)], watch: true)
    XCTAssertEqual(rows([watch, phone]).count, 1)
    let shifted = recording([line(10, "先", duration: 0.45), line(10.45, pier, duration: 9.55)])
    let uncut = recording([line(10.7, "先" + pier)], watch: true)
    XCTAssertEqual(rows([shifted, uncut]).count, 1)
  }

  func testEachPartNeedsItsOwnWordsAndCannotReuseOneSpokenLine() {
    let oneLine = recording([line(0, dock, duration: 20)])
    let first = recording([line(0, dock)], watch: true)
    let next = recording([line(10, dock)], watch: true)
    separate([oneLine, first, next])
    let overlap = recording([line(9.5, dock)], watch: true)
    separate([oneLine, first, overlap])
    let phone = recording([line(0, pier), line(30, "好"), line(60, dock)])
    let a = recording([line(0, pier)], watch: true)
    let b = recording([line(30, "好")], watch: true)
    let c = recording([line(60, dock)], watch: true)
    let entries = rows([a, b, c, phone])
    XCTAssertEqual(entries.count, 2)
    XCTAssertEqual(entries.first?.id, .recording(b.id))
  }

  func testNoChainsOrCompetingAssignments() {
    let phone = recording([line(0, pier), line(20, dock, duration: 65)])
    let after = recording([line(90, route)])
    let first = recording([line(0, pier)], watch: true)
    let bridge = recording([line(20, dock, duration: 65), line(90, route)], watch: true)
    separate([first, phone, bridge, after])
    let competing = recording([line(0.25, pier)], watch: true)
    separate([first, phone, competing])
  }

  func testWeakRepliesRedactedEditsAndInconsistentDatesCannotBeEvidence() {
    let replies = ["好的", "嗯嗯", "可以", "知道", "收到", "行啊", "好的"]
    let lines = replies.enumerated().map { line(Double($0.offset * 15), $0.element, duration: 2) }
    separate([recording(lines), recording(lines.map { line($0.start.timeIntervalSince(start), $0.text!, duration: 2) }, watch: true)])
    let phone = recording([line(0, pier)])
    var watch = recording([line(0, "[已脱敏:phone]" + pier)], watch: true)
    watch.lines[0].textCorrection = pier
    separate([phone, watch])
    watch = recording([line(0, pier)], watch: true)
    watch.lines[0].playbackBlocked = true
    separate([phone, watch])
    let backwards = recording([line(4, dock), line(0, dock), line(8, dock)], watch: true)
    separate([recording([line(4, dock), line(8, dock)]), backwards])
  }

  func testDisagreementInSharedSpeechIsNotHiddenByAMuchLongerMatch() {
    let primary = recording([line(0, pier, duration: 35), line(80, "不去。", duration: 1), line(100, route)])
    let conflicting = recording([line(0, pier, duration: 35), line(80, "去。", duration: 1), line(100, route)], watch: true)
    separate([primary, conflicting])
    let mismatched = recording([line(0, pier, duration: 35), line(80, "不去。", duration: 1),
                                 line(100, "Turn left after the second bridge.")], watch: true)
    separate([primary, mismatched])
  }

  func testRapidShortRepliesAndAnIsolatedBriefAnchorCannotProveAnEvent() {
    func answers() -> [SpokenLine] {
      ["好的", "嗯嗯", "可以", "知道", "收到", "行啊", "是的"].enumerated().map {
        line(Double($0.offset), $0.element, duration: 1)
      }
    }
    separate([recording(answers()), recording(answers(), watch: true)])
    let phone = recording([line(0, "OK"), line(60, route, duration: 0.4)])
    let watch = recording([line(0, "OK"), line(60, route, duration: 0.4)], watch: true)
    separate([phone, watch])
    let together = recording([line(0, "OK"), line(10, route, duration: 0.4)])
    let beside = recording([line(0, "OK"), line(10, route, duration: 0.4)], watch: true)
    separate([together, beside])
    let yes = recording([line(0, pier), line(30, "去", duration: 1)])
    let no = recording([line(0, pier), line(30.75, "不去", duration: 1)], watch: true)
    separate([yes, no])
  }

  func testSpeechCutByAFileBoundaryNeedsExactAgreementAndIndependentAnchorsOnBothSides() {
    let phone = recording([line(2, pier), line(1796, "测量结束后把记录表送回码头。", duration: 8),
                           line(1880, dock)])
    let first = recording([line(2, pier), line(1796.5, "测量结束后", duration: 3.5)], watch: true)
    var next = recording([line(1800, "把记录表送回码头。", duration: 4.5), line(1880, dock)], watch: true)
    let input = [next, phone, first]
    XCTAssertEqual(rows(input).count, 1)
    XCTAssertEqual(rows(input.reversed()).map(\.id), [.series(phone.id)])
    separate([phone, first])
    next.lines[0].textCorrection = "别把记录表送回码头。"
    separate([phone, first, next])
    next.lines[0].textCorrection = nil
    next.lines[1].textCorrection = "好"
    separate([phone, first, next])
    next.lines.removeLast()
    separate([phone, first, next])
  }

  func testCoincidentClocksKeepTheSamePreviewWhenTheDeliveryOrderChanges() {
    let phone = recording([line(0, route)])
    let watch = recording([line(0, route.uppercased())], watch: true)
    for items in [[phone, watch], [watch, phone]] {
      guard case .recording(.pair(let pair)) = rows(items).first else { return XCTFail("Missing event") }
      XCTAssertEqual(pair.excerpt, route)
      XCTAssertEqual(pair.originals.map(\.id), [phone.id, watch.id])
    }
  }

  func testIndependentPhrasesCanSupplyEvidenceButRepeatedRepliesCannotTopThemUp() {
    func takes(_ extra: String, shift: Double) -> [SpokenLine] {
      [line(shift, "转过白色灯塔。", duration: 5), line(shift + 20, extra, duration: 4)]
    }
    let phone = recording(takes("沿着河道向北。", shift: 0))
    let watch = recording(takes("沿着河道向北。", shift: 0.25), watch: true)
    XCTAssertEqual(rows([phone, watch]).count, 1)
    let small = takes("嗯嗯", shift: 0) + [line(24, "可以", duration: 1), line(25, "收到", duration: 1)]
    separate([recording(small), recording(small, watch: true)])
  }

  func testEveryOriginalAppearsExactlyOnceAcrossIndependentAndUnfinishedParts() {
    let phone = recording([line(0, pier), line(30, dock), line(90, route), line(115, note)])
    let first = recording([line(0, pier)], watch: true)
    let last = recording([line(90, route)], watch: true)
    var privateFile = recording([line(30, dock)], watch: true)
    privateFile.isPrivate = true
    var excluded = recording([line(30, dock)], watch: true)
    excluded.excludedFromSummary = true
    var pending = recording([line(30, dock)], watch: true)
    pending.lines[0].failed = true
    let separate = recording([line(115, "把白色帆布包交给岸上的人。")], watch: true)
    let originals = [phone, first, privateFile, excluded, last, pending, separate]
    for shift in originals.indices {
      let rotated = Array(originals[shift...]) + Array(originals[..<shift])
      let entries = rows(rotated)
      XCTAssertEqual(entries.count, 5)
      let ids = entries.flatMap { entry -> [UUID] in
        switch entry {
        case .recording(.pair(let pair)):
          XCTAssertEqual(pair.originals.map(\.id), [phone.id, first.id, last.id])
          return pair.originals.map(\.id)
        case .recording(.original(let item)): return [item.id]
        default: return []
        }
      }
      XCTAssertEqual(Set(ids), Set(originals.map(\.id)))
      XCTAssertEqual(ids.count, originals.count)
    }
  }

  func testGroupOrderClocksAndIndividualExcerptsSurviveALateArrival() throws {
    var phone = recording([line(0.6, pier), line(14, note), line(30, dock), line(60, route)])
    let first = recording([line(0, pier)], watch: true)
    var middle = recording([line(30.4, dock)], watch: true)
    let extra = "把水样放进保温箱。"
    let last = recording([line(60.3, route), line(72, extra, duration: 3)], watch: true)
    let initial = rows([phone, last, first])
    guard case .recording(.pair(let pair)) = initial.first else { return XCTFail("Missing initial event") }
    XCTAssertEqual(pair.originals.map(\.id), [phone.id, first.id, last.id])
    XCTAssertEqual(pair.start, first.start)
    XCTAssertEqual(pair.end, last.end)
    XCTAssertNil(pair.additionalExcerpt(for: first))
    XCTAssertEqual(pair.additionalExcerpt(for: last), extra)
    middle.pinned = true
    middle.activityDescription = "只改写了手表的第二段"
    phone.activityDescription = "手机上的描述"
    let later = recording([line(135, "正午回来。")])
    let updated = rows([middle, later, last, first, phone])
    XCTAssertEqual(updated.map(\.time), [later.start, first.start])
    XCTAssertEqual(updated.last?.id, initial.first?.id)
    guard case .recording(.pair(let all)) = updated.last else { return XCTFail("Missing event after late delivery") }
    XCTAssertEqual(all.originals.map(\.id), [phone.id, first.id, middle.id, last.id])
    XCTAssertEqual(all.additionalExcerpt(for: phone), note)
    XCTAssertEqual(all.additionalExcerpt(for: middle), dock)
    XCTAssertEqual(all.excerpt, pier)
    XCTAssertNil(all.sharedTitle)
    XCTAssertEqual(all.originals.compactMap(\.activityDescription), [phone.activityDescription!, middle.activityDescription!])
    XCTAssertEqual(all.originals.filter { $0.pinned == true }.map(\.id), [middle.id])
    let scale = try XCTUnwrap(TimelineScale(date: start, intervals: [], entries: updated))
    XCTAssertEqual(scale.points.map(\.id), updated.map(\.id))
  }

  func testWeekKeepsOneLocalTitleWhilePreservingMixedRecordsAndExistingOverview() throws {
    let phone = recording([line(0, pier), line(20, note), line(60, dock)])
    let first = recording([line(0, pier)], watch: true)
    let last = recording([line(60, dock)], watch: true)
    var hidden = recording([line(85, route)])
    hidden.isPrivate = true
    let key = ComputerCalendar.key(start, in: ComputerCalendar.gregorian)
    let roots = Set((phone.transcript + first.transcript + last.transcript).map(\.recordID))
    let chat = ULID.make(start)
    let book = Daybook(localRecordIDs: roots.union([chat]), talks: [phone, first, last, hidden])
    let local = try XCTUnwrap(TimelineRecordingWeekDay(date: start.day, day: nil, book: book))
    XCTAssertEqual(local.count, 1)
    XCTAssertEqual(local.text, pier)
    XCTAssertEqual(local.local.map(\.id), [phone.id, first.id, last.id])
    XCTAssertNil(TimelineRecordingWeekDay(date: start.day, day: nil, book: Daybook(talks: [hidden])))

    func entry(_ id: String, _ title: String, _ ids: [String]) throws -> ComputerEntry {
      let raw: [String: Any] = ["id": id, "title": title, "record_ids": ids, "t_start": start.formatted(.iso8601)]
      let segment = try JSONDecoder().decode(ComputerSegment.self, from: JSONSerialization.data(withJSONObject: raw))
      return ComputerEntry(canonicalDate: key, segment: segment, draft: false)
    }
    let entries = try [entry("same", "手机已列出", Array(roots)),
                       entry("other", "混合来源", [first.lines[0].recordID, ULID.make(start)]),
                       entry("conversation", "同步的聊天", [chat])]
    let groups = ComputerReadingGroup.arrange(entries, on: start, calendar: .current)
    func week(_ overview: String?) throws -> TimelineRecordingWeekDay {
      let day = ComputerReadingDay(date: start.day, overview: overview, entries: entries, groups: groups)
      return try XCTUnwrap(TimelineRecordingWeekDay(date: start.day, day: day, book: book))
    }
    let combined = try week(nil)
    XCTAssertEqual(combined.localRecordIDs, roots)
    XCTAssertEqual(combined.count, 3)
    XCTAssertEqual(combined.text, ComputerCalendar.weekLine(nil, titles: ["混合来源", "同步的聊天", pier]))
    XCTAssertEqual(try week("早上沿栈桥采样。").text, "早上沿栈桥采样。")
  }

  @MainActor func testEachOriginalHasItsOwnAudioSearchEditAndRemovalAfterFolding() async throws {
    let phone = recording([line(0, pier), line(20, note), line(60, dock)])
    let first = recording([line(0.4, pier)], watch: true)
    let last = recording([line(60.3, dock)], watch: true)
    let f = try PhoneAudioFixture(self, wanted: false, talks: [last, phone, first])
    let talks = [phone, first, last]
    for (index, talk) in talks.enumerated() {
      let audio = PCM(Array(repeating: Float(index + 2) / 8, count: PCM.rate))
      try f.vault.put(audio, talk.lines[0].audioKey)
    }
    await f.phone.loadLocalRecords()
    guard case .recording(.pair(let pair)) = rows(f.phone.book.talks).first else { return XCTFail("Missing event") }
    XCTAssertEqual(pair.originals.map(\.id), talks.map(\.id))
    XCTAssertEqual(Set(f.phone.book.search("栈桥").map(\.id)), [first.id, phone.id])
    XCTAssertEqual(Set(f.phone.book.search("东码头").map(\.id)), [last.id, phone.id])
    XCTAssertEqual(f.phone.book.search("帆布包").map(\.id), [phone.id])
    var audio = Set<Data>()
    for source in pair.originals {
      f.phone.playContinuously(source)
      try await f.until { f.phone.playing == source.lines.first?.id }
      XCTAssertEqual(f.phone.playbackQueue?.ids, source.lines.map(\.id))
      audio.insert(try XCTUnwrap(f.audio.outputs.last))
      for line in source.lines {
        try await f.until { f.phone.playing == line.id }
        XCTAssertEqual(f.audio.outputs.last, try f.vault.require(PCM.self, line.audioKey).bytes)
        try XCTUnwrap(f.audio.completions.last)()
      }
      try await f.until { f.phone.playbackQueue == nil }
    }
    XCTAssertEqual(audio.count, talks.count)
    try await f.library.updateActivity(last, description: "交回测深仪", pinned: true)
    await f.phone.refresh()
    guard case .recording(.pair(let edited)) = rows(f.phone.book.talks).first else { return XCTFail("Missing edited group") }
    XCTAssertEqual(edited.originals.compactMap(\.activityDescription), ["交回测深仪"])
    XCTAssertEqual(edited.originals.filter { $0.pinned == true }.map(\.id), [last.id])
    try await f.library.erase(.conversation(first.id))
    await f.phone.refresh()
    XCTAssertEqual(rows(f.phone.book.talks).map(\.id), [.pair(phone: phone.id, watch: last.id)])
    XCTAssertEqual(Set(try f.vault.keys("audio/")), Set((phone.lines + last.lines).map(\.audioKey)))
    XCTAssertEqual(f.phone.book.search("栈桥").map(\.id), [phone.id])
    XCTAssertFalse(f.audio.running)
  }

  func testReplayCaptionRequiresASingleExactLocalRepeatWithRetainedAudio() throws {
    var phone = recording([line(0, pier), line(14, note)])
    let watch = recording([line(0, pier)], watch: true)
    func match(_ watch: Conversation) throws -> TimelineRecordingPair {
      try XCTUnwrap(rows([phone, watch]).compactMap { entry -> TimelineRecordingPair? in
        guard case .recording(.pair(let pair)) = entry else { return nil }
        return pair
      }.first)
    }
    let pair = try match(watch)
    XCTAssertTrue(pair.repeatsPlayableLine(watch, days: 7, now: start))
    XCTAssertFalse(pair.repeatsPlayableLine(phone, days: 7, now: start))
    XCTAssertFalse(pair.repeatsPlayableLine(watch, days: 7, now: start.addingTimeInterval(8 * 86_400)))
    var textOnly = watch
    textOnly.lines[0].hasAudio = false
    XCTAssertFalse(try match(textOnly).repeatsPlayableLine(textOnly, days: 7, now: start))
    var different = watch
    different.lines[0].textCorrection = String(pier.dropLast())
    XCTAssertFalse(try match(different).repeatsPlayableLine(different, days: 7, now: start))
    var blocked = watch
    blocked.lines[0].playbackBlocked = true
    XCTAssertFalse(pair.repeatsPlayableLine(blocked, days: 7, now: start))
    var custom = watch
    custom.activityDescription = "整理采样计划"
    phone.activityDescription = custom.activityDescription
    XCTAssertFalse(try match(custom).repeatsPlayableLine(custom, days: 7, now: start))
  }

  func testWeekSeparatesTitlesOnlyWhenNeededAndLeavesQuotedPunctuationAlone() throws {
    let left = "把「河口 · 南侧」写在图上。"
    let right = "Wind from the north."
    let copies = [recording([line(90, left)]), recording([line(30, right)]), recording([line(0, route)])]
    let book = Daybook(talks: copies)
    let weekly = try XCTUnwrap(TimelineRecordingWeekDay(date: start.day, day: nil, book: book))
    XCTAssertEqual(weekly.text, left + right + " " + route)
    let overview = "已核对。 · 原概述照录。"
    let day = ComputerReadingDay(date: start.day, overview: overview, entries: [], groups: [])
    XCTAssertEqual(TimelineRecordingWeekDay(date: start.day, day: day, book: book)?.text, overview)
  }

  private func watchItem(_ changes: [String: Any] = [:], draft: Bool = false) throws -> ComputerEntry {
    let fields: [String: Any] = [
      "id": "pier", "sources": ["watch.audio"], "devices": ["watch-fixture"], "record_ids": [ULID.make(start)],
      "title": "栈桥出发", "description": pier, "t_start": start.formatted(.iso8601),
      "t_end": start.addingTimeInterval(10).formatted(.iso8601), "active_seconds": 10
    ]
    let data = try JSONSerialization.data(withJSONObject: fields.merging(changes) { _, new in new })
    return ComputerEntry(canonicalDate: ComputerCalendar.key(start, in: .current),
                         segment: try JSONDecoder().decode(ComputerSegment.self, from: data), draft: draft)
  }

  private func mixed(_ items: [ComputerEntry], _ talks: [Conversation]) -> [TimelineEntry] {
    TimelineEntry.ordered(talks: talks, messages: [], groups: ComputerReadingGroup.arrange(items, on: start, calendar: .current))
  }

  private func repeats(_ entries: [TimelineEntry]) -> Set<TimelineEntry.ID> {
    TimelineEntry.repeatedWatchLabels(in: entries) { _ in false }
  }

  func testRepeatedDescriptionOnlyAffectsLabelsOfTwoIndependentLinks() throws {
    let phone = recording([line(0, pier)]), later = recording([line(300, note)])
    let item = try watchItem(["active_intervals": [["start": start.formatted(.iso8601),
                                                   "end": start.addingTimeInterval(10).formatted(.iso8601)]],
                              "evidence": [["source": "watch.audio", "at": start.formatted(.iso8601)]]])
    let entries = mixed([item], [phone, later])
    XCTAssertEqual(repeats(entries), [.shared(item.id), .recording(phone.id)])
    XCTAssertEqual(entries.map(\.id), [.recording(later.id), .shared(item.id), .recording(phone.id)])
    XCTAssertEqual(TimelineScale(date: start, intervals: [], entries: entries)?.points.map(\.id), entries.map(\.id))
    XCTAssertTrue(TimelineEntry.repeatedWatchLabels(in: entries) { $0.id == phone.id }.isEmpty)
    XCTAssertTrue(repeats(mixed([item], [])).isEmpty)
    XCTAssertTrue(repeats(mixed([], [phone])).isEmpty)
    XCTAssertTrue(repeats(mixed([item], [recording([line(0, pier)], watch: true)])).isEmpty)
  }

  func testWatchDescriptionNeedsASeparateTitleOneSourceAndTheSameActiveSpan() throws {
    let phone = recording([line(0, pier)])
    let changes: [[String: Any]] = [
      ["title": "  "], ["title": "一场对话"], ["title": "Conversation"], ["title": String(pier.dropLast())],
      ["description": NSNull(), "excerpt": pier], ["quiet": true], ["kind": "focus"], ["reading_group": "day"],
      ["devices": ["watch-a", "watch-b"]], ["devices": ["ios-fixture"]], ["sources": ["mac.audio"]],
      ["sources": ["watch.audio", "manual.correction"]], ["evidence": [["source": "manual.correction"]]],
      ["record_ids": [ULID.make(start), ULID.make(start)]], ["record_ids": [phone.lines[0].recordID]],
      ["record_ids": []], ["t_start": start.addingTimeInterval(-1).formatted(.iso8601)],
      ["t_end": start.addingTimeInterval(11).formatted(.iso8601)], ["active_seconds": 9], ["active_intervals": []]
    ]
    for change in changes {
      XCTAssertTrue(try repeats(mixed([watchItem(change)], [phone])).isEmpty, "\(change.keys)")
    }
    XCTAssertTrue(try repeats(mixed([watchItem(draft: true)], [phone])).isEmpty)
  }

  func testOnlyACompletePublicUneditedPhoneSentenceCanReplaceAnIdenticalDisplayString() throws {
    let original = recording([line(0, pier)])
    let item = try watchItem()
    let edits: [(inout Conversation) -> Void] = [
      { $0.isPrivate = true }, { $0.excludedFromSummary = true }, { $0.activityDescription = self.pier },
      { $0.lines[0].textCorrection = self.pier }, { $0.lines[0].speakerCorrection = .other },
      { $0.lines[0].playbackBlocked = true }, { $0.lines[0].failed = true }, { $0.lines[0].manual = true },
      { $0.admitted = false; $0.lines[0].matched = true }, { $0.lines[0].hasAudio = false },
      { $0.lines = [self.line(0, self.pier, duration: 9),
                    SpokenLine(id: UUID(), start: self.start.addingTimeInterval(9), duration: 1,
                               cluster: "other", me: false, originalText: "好")] }
    ]
    for edit in edits {
      var talk = original
      edit(&talk)
      XCTAssertTrue(repeats(mixed([item], [talk])).isEmpty)
    }
    for text in ["好的。", "嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯", "Okay, okay.", "A: Check the pier.\nB: We already did.",
                 "出发前确认天气。先把潮汐表拿来。"] {
      XCTAssertTrue(try repeats(mixed([watchItem(["description": text])], [recording([line(0, text)])])).isEmpty)
    }
    for text in [String(pier.dropLast()), " " + pier, pier + " ", pier.replacingOccurrences(of: "北", with: "南")] {
      XCTAssertTrue(repeats(mixed([item], [recording([line(0, text)])])).isEmpty)
    }
    let cafe = "Walk past the café on the pier."
    let entry = try watchItem(["description": cafe])
    for text in [cafe.lowercased(), cafe.decomposedStringWithCanonicalMapping] {
      XCTAssertTrue(repeats(mixed([entry], [recording([line(0, text)])])).isEmpty)
    }
  }

  func testAnInterveningRowOrCompetingCandidateKeepsBothDescriptions() throws {
    let phone = recording([line(0, pier)])
    let watch = try watchItem(), other = try watchItem(["id": "other"])
    for items in [[watch, other], [other, watch]] {
      XCTAssertTrue(repeats(mixed(items, [phone])).isEmpty)
    }
    for offset in [-0.2, 0, 5, 11] {
      let next = recording([line(offset, pier)])
      XCTAssertTrue(repeats(mixed([watch], [phone, next])).isEmpty)
    }
    let localWatch = recording([line(0, pier)], watch: true)
    XCTAssertTrue(repeats(mixed([watch], [phone, localWatch])).isEmpty)
  }
}
