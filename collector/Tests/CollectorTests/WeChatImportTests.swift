import CollectorCore
import CryptoKit
import Foundation
import os
import Testing
@testable import Collector

@Suite struct WeChatImportTests {
  private func chat(_ senders: [String], body: String = "样例") throws -> [WeChatForwardMessage] {
    let text = senders.enumerated().map { index, sender in
      "·\(sender)\n2026年12月1日 10:\(String(format: "%02d", index))\n\(body)\n"
    }.joined(separator: "\n")
    return try #require(WeChatForward.parse(text))
  }

  @MainActor @Test(.timeLimit(.minutes(1))) func archivesParseOffMainAndDeliverEachResultInOrder() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    func archive(_ name: String, body: String) throws -> URL {
      let transcript = directory.appendingPathComponent("Chat History.txt")
      try Data("·小桥\n2026-12-1 10:21\n\(body)\n".utf8).write(to: transcript)
      let archive = directory.appendingPathComponent(name + ".zip")
      let zip = Process()
      zip.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
      zip.arguments = ["-q", "-j", archive.path, transcript.path]
      try zip.run()
      zip.waitUntilExit()
      try #require(zip.terminationStatus == 0)
      return archive
    }
    let first = try archive("first", body: "第一条样例")
    let second = try archive("second", body: "第二条样例")
    let missing = directory.appendingPathComponent("missing.zip")
    let firstDelivered = DispatchSemaphore(value: 0)
    let parsedOnMain = OSAllocatedUnfairLock(initialState: [Bool]())
    let receivedFirstBeforeSecondFinished = OSAllocatedUnfairLock(initialState: false)
    let reader = WeChatImportArchiveReader { input in
      let index = parsedOnMain.withLock { threads in
        threads.append(Thread.isMainThread)
        return threads.count
      }
      if index == 2 {
        let received = firstDelivered.wait(timeout: .now() + .seconds(3)) == .success
        receivedFirstBeforeSecondFinished.withLock { $0 = received }
      }
      return input.read()
    }

    var delivered: [String?] = []
    var deliveredOnMain: [Bool] = []
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      let receive: @MainActor ([WeChatForwardMessage]?) -> Void = { messages in
        delivered.append(messages?.first?.body)
        deliveredOnMain.append(Thread.isMainThread)
        if delivered.count == 1 { firstDelivered.signal() }
        if delivered.count == 3 { done.resume() }
      }
      reader.read([first, second], receive: receive)
      reader.read([missing], receive: receive)
      // The inbox watcher unlinks a share as soon as it hands off the file.
      try? FileManager.default.removeItem(at: second)
      #expect(!FileManager.default.fileExists(atPath: second.path))
    }

    #expect(parsedOnMain.withLock { $0 } == [false, false])
    #expect(receivedFirstBeforeSecondFinished.withLock { $0 })
    #expect(deliveredOnMain == [true, true, true])
    #expect(delivered == ["第一条样例", "第二条样例", nil])
  }

  @Test func mixedOpenEventsRouteTimelineAndLocalZIPsIndependently() throws {
    let link = try #require(URL(string: "tacit://timeline?date=2026-12-01"))
    let future = try #require(URL(string: "tacit://timeline?date=2099-12-01"))
    let remote = try #require(URL(string: "https://example.org/example.zip"))
    let first = URL(fileURLWithPath: "/fictional/one.ZIP")
    let second = URL(fileURLWithPath: "/fictional/two.zip")
    let text = URL(fileURLWithPath: "/fictional/readme.txt")
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let opened = WeChatImportOpenURLs([first, remote, link, text, second], now: now)
    #expect(opened.timelineDay == WidgetSnapshot.timelineDate(from: link))
    #expect(opened.archives == [first, second])
    #expect(WeChatImportOpenURLs([future, link, second], now: now).timelineDay == nil)
    #expect(WeChatImportOpenURLs([future, link, second], now: now).archives == [second])
    #expect(WeChatImportOpenURLs([remote, text], now: now).archives.isEmpty)
  }

  @Test func ownerChoiceAndNoneAreRememberedPerSpeaker() throws {
    let owner = "小松", other = "小桥", unknown = "小河"
    let messages = try chat([owner, other, owner])
    guard case .form(var form) = WeChatImportDecision(messages: messages, memory: .init()) else {
      Issue.record("The first import should show the form")
      return
    }
    #expect(form.asksWho)
    #expect(!form.asksName)
    #expect(!form.canSave)
    #expect(form.batch.speakers == [owner, other])
    form.choice = .owner(WeChatForward.speakerKey(owner))
    #expect(form.asksName)
    #expect(form.nameSpeakers == [other])
    #expect(!form.selectedMemory.asksWho([owner, unknown]))
    #expect(!form.selectedMemory.asksWho([other]))
    #expect(form.selectedMemory.asksWho([other, unknown]))

    form.choice = .neither
    #expect(form.nameSpeakers == [owner, other])
    #expect(form.selectedMemory.owners.isEmpty)
    #expect(!form.selectedMemory.asksWho([owner, other]))
    #expect(form.selectedMemory.asksWho([owner, other, unknown]))
  }

  @MainActor @Test func windowReadsPreselectTheOwnerAndChatNameButStillShowTheForm() throws {
    let text = "·小松\n2026年12月1日 10:00\n周六上午九点在北门集合\n\n·小桥\n2026年12月1日 10:01\n我带两箱矿泉水\n"
    let messages = try #require(WeChatForward.parse(text))
    let reads = WeChatRecentReads()
    reads.add(chat: "周末爬山群", text: "周六上午九点在北门集合", fromMe: true)
    reads.add(chat: "周末爬山群", text: "我带两箱矿泉水", fromMe: false)
    guard case .form(let form) = WeChatImportDecision(messages: messages, memory: .init(), reads: reads.snapshot()) else {
      Issue.record("A guessed owner should still be shown before saving")
      return
    }
    #expect(form.asksWho)
    #expect(form.choice == .owner(WeChatForward.speakerKey("小松")))
    #expect(form.asksName)
    #expect(WeChatImportWindow.suggestedName(form) == "周末爬山群")
    #expect(form.chatName(suggested: WeChatImportWindow.suggestedName(form)) == "周末爬山群")

    guard case .form(let plain) = WeChatImportDecision(messages: messages, memory: .init()) else {
      Issue.record("Without window reads the form asks as before")
      return
    }
    #expect(plain.choice == nil)
  }

  @Test func chatMatchingUsesParticipantOverlapAndRecency() {
    let older = Date(timeIntervalSince1970: 1), newer = Date(timeIntervalSince1970: 2)
    var memory = WeChatImportMemory()
    memory.rememberChat(nil, speakers: ["甲"], name: "小组一", now: older)
    memory.rememberChat(nil, speakers: ["甲", "乙", "丙"], name: "小组二", now: older)
    memory.rememberChat(nil, speakers: ["甲", "乙", "丁"], name: "小组三", now: newer)
    #expect(memory.matchingChat(["甲"])?.name == "小组一")
    #expect(memory.matchingChat(["乙"]) == nil)
    #expect(memory.matchingChat(["甲", "乙"])?.name == "小组三")
    #expect(memory.matchingChat(["甲", "乙", "丙", "戊"])?.name == "小组二")
    #expect(memory.matchingChat(["甲", "乙", "戊", "己", "庚"]) == nil)
  }

  @Test func fileEncryptsMemoryAndAuthenticatesItsName() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    let key = SymmetricKey(size: .bits256)
    let file = WeChatImportMemoryFile(directory: directory, key: { key })
    let name = "小组 https://sample:secret@example.org/"
    let speakers = ["甲", "乙"]
    var memory = WeChatImportMemory().choosing(.neither, among: speakers)
    memory.rememberChat(nil, speakers: speakers, name: name, now: .now)
    memory.remember(refs: ["wxf:fixture"], batchID: "fixture")
    try file.save(memory)
    let url = directory.appendingPathComponent("wechat-import.enc")
    let data = try Data(contentsOf: url)
    let box = try AES.GCM.SealedBox(combined: data)
    let plain = try AES.GCM.open(box, using: key, authenticating: Data(url.lastPathComponent.utf8))
    let string = try #require(String(data: plain, encoding: .utf8))
    #expect(!string.contains("甲"))
    #expect(!string.contains("乙"))
    #expect(!string.contains("secret"))
    #expect(file.load().matchingChat(speakers)?.name == RecordRedaction.string(name).text)
    #expect(file.load().sourceRefs == ["wxf:fixture"])
    #expect(file.load().alreadySaved(batchID: "fixture"))
    #expect(throws: (any Error).self) {
      try AES.GCM.open(box, using: key, authenticating: Data("renamed.enc".utf8))
    }
    try Data([0x01]).write(to: url)
    #expect(file.load().sourceRefs.isEmpty)
    #expect(file.load().asksWho(speakers))
  }

  @Test func importerCountsOnlyNewMessagesAndRemembersDurableReferences() throws {
    let owner = "小松", other = "小桥"
    let first = try chat([owner, other])
    let media = try chat([other], body: "[Photo] fixture.jpg")
    var enqueued: [Record] = []
    let fakeEnqueue: ([Record]) -> Set<String> = { records in
      enqueued += records
      return Set(records.map(\.id))
    }
    var form = WeChatImportForm(batch: WeChatForwardBatch(first + media), memory: .init())
    form.choice = .owner(WeChatForward.speakerKey(owner))
    let save = WeChatImportSave(form: form, name: other, device: "example-mac")
    let persistedIDs = fakeEnqueue(save.records)
    #expect(save.receipt(persistedIDs: persistedIDs) == .init(saved: 2, skipped: 1, previous: 0))
    let memory = save.memory(persistedIDs: persistedIDs)
    #expect(memory.sourceRefs.count == 2)
    #expect(enqueued.count == 2)
    #expect(save.memory(persistedIDs: []).sourceRefs.isEmpty)
    #expect(!save.memory(persistedIDs: []).alreadySaved(batchID: form.batch.identity))

    guard case .saved(let repeated) = WeChatImportDecision(messages: first + media, memory: memory) else {
      Issue.record("An identical archive should show only a receipt")
      return
    }
    #expect(repeated == .init(saved: 0, skipped: 1, previous: 2))

    let last = try chat([other], body: "另一条样例")
    guard case .autoSave(let reused) = WeChatImportDecision(messages: first + last, memory: memory) else {
      Issue.record("An import with a known owner and chat should save automatically")
      return
    }
    let overlapping = WeChatImportSave(form: reused, name: reused.chatName(suggested: "未使用"), device: "example-mac")
    #expect(overlapping.receipt(persistedIDs: Set(overlapping.records.map(\.id))) == .init(saved: 1, skipped: 0, previous: 2))
    #expect(overlapping.records.map(\.body) == ["另一条样例"])
    #expect(overlapping.records.first?.context?.chat == other)
  }

  @Test func invalidAndMediaOnlyArchivesDoNotAskForChatDetails() throws {
    guard case .notChat = WeChatImportDecision(messages: nil, memory: .init()) else {
      Issue.record("Unreadable archives should be rejected")
      return
    }
    let media = try chat(["小河"], body: "[Video] fixture.mp4")
    guard case .onlyMedia = WeChatImportDecision(messages: media, memory: .init()) else {
      Issue.record("Media-only archives should show their own message")
      return
    }
  }

  @Test func receiptCountsOnlyRecordsConfirmedByTheOutbox() throws {
    let messages = try chat(["小松", "小桥"])
    let form = WeChatImportForm(batch: WeChatForwardBatch(messages), memory: .init(), choice: .neither)
    let save = WeChatImportSave(form: form, name: "样例聊天", device: "example-mac")
    let first = try #require(save.records.first)
    let firstRef = try #require(first.source_ref)
    let partial: Set<String> = [first.id]
    let all = Set(save.records.map(\.id))

    #expect(save.receipt(persistedIDs: []).saved == 0)
    #expect(save.receipt(persistedIDs: partial).saved == 1)
    #expect(save.receipt(persistedIDs: all).saved == 2)
    #expect(save.remainingRecords(persistedIDs: partial).map(\.id) == Array(save.records.dropFirst()).map(\.id))
    #expect(save.memory(persistedIDs: partial).sourceRefs == [firstRef])
    #expect(!save.memory(persistedIDs: partial).alreadySaved(batchID: form.batch.identity))
    #expect(save.memory(persistedIDs: all).alreadySaved(batchID: form.batch.identity))
  }

  @Test func priorReferencesAreBoundedInInsertionOrder() {
    var memory = WeChatImportMemory()
    let refs = (0..<WeChatImportMemory.historyLimit).map { "wxf:\($0)" }
    memory.remember(refs: refs, batchID: nil)
    memory.remember(refs: [refs[0], "wxf:new"], batchID: nil)
    #expect(memory.sourceRefs.count == WeChatImportMemory.historyLimit)
    #expect(memory.sourceRefs.first == refs[1])
    #expect(memory.sourceRefs.last == "wxf:new")
    #expect(!memory.sourceRefs.contains(refs[0]))
  }
}
