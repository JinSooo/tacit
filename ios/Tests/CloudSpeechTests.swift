import CryptoKit
import Foundation
import XCTest
@testable import Tacit

private let fakeKey = "fictional-cloud-speech-token"
private let recognized = "彩色折纸放在窗台上。"

private actor SpeechProbe {
  private(set) var requests = [URLRequest]()
  var paused: Bool
  let status: Int
  let reply: Data

  init(paused: Bool = false, status: Int = 200, reply: Data = Data(#"{"text":"彩色折纸放在窗台上。"}"#.utf8)) {
    self.paused = paused
    self.status = status
    self.reply = reply
  }

  func send(_ request: URLRequest) async throws -> (Int, Data) {
    requests.append(request)
    let end = ContinuousClock.now + .seconds(5)
    while paused && ContinuousClock.now < end { try await Task.sleep(for: .milliseconds(10)) }
    return (status, reply)
  }

  func waitForRequests(_ count: Int) async throws {
    let end = ContinuousClock.now + .seconds(3)
    while requests.count < count && ContinuousClock.now < end { try await Task.sleep(for: .milliseconds(10)) }
    guard requests.count >= count else { throw CloudSpeechFailure.network }
  }

  func release() { paused = false }

  nonisolated var client: CloudSpeechClient {
    CloudSpeechClient { request in try await self.send(request) }
  }
}

private final class SpeechFixtureEngine: SpeechEngine {
  func detect(_ samples: [Float], final: Bool) throws -> Detection {
    Detection(phrases: [], consumed: samples.count)
  }

  func text(_ samples: [Float]) throws -> String {
    "在本机识别的虚构句子。"
  }
}

final class CloudSpeechTests: XCTestCase {
  private var directory: URL!
  private var file: URL { directory.appending(path: "fixture.sqlite") }
  private var vault: Vault!
  private var service: CloudSpeechService {
    CloudSpeechService(provider: .compatible, base: "https://speech.invalid/v1", model: "fixture-model")
  }
  private var fixtureAudio: PCM { PCM(Array(repeating: 0.125, count: PCM.rate / 2)) }

  override func setUpWithError() throws {
    directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    vault = try Vault(file: file, key: SymmetricKey(size: .bits256))
  }

  override func tearDownWithError() throws {
    vault = nil
    try FileManager.default.removeItem(at: directory)
  }

  private func library() throws -> Library { try Library(vault: vault) { SpeechFixtureEngine() } }

  private func talk(admitted: Bool = true, privateRecord: Bool = false, excluded: Bool = false,
                    manual: Bool = false, texts: [String?] = [nil]) throws -> Conversation {
    let start = Date().addingTimeInterval(-300)
    let lines = texts.enumerated().map { index, value in
      var line = SpokenLine(id: UUID(), start: start.addingTimeInterval(Double(index)), duration: 0.5, cluster: "fixture")
      line.text = value
      line.matched = true
      line.manual = manual
      return line
    }
    let talk = Conversation(id: UUID(), session: UUID(), lines: lines, admitted: admitted,
                            isPrivate: privateRecord, excludedFromSummary: excluded)
    try vault.put(talk, talk.key)
    for line in lines { try vault.put(fixtureAudio, line.audioKey) }
    try vault.put([Float(1), 0], "owner")
    return talk
  }

  private func activate(_ library: Library) async throws -> CloudSpeechStatus {
    try await library.testCloudSpeech(service, newKey: fakeKey, version: nil,
                                      activate: true, client: SpeechProbe().client)
  }

  func testSettingsSaveOnlyAfterTestAndReuseKeyOnlyForSameProviderAndAddress() async throws {
    let library = try library()
    let initial = try await library.cloudSpeechStatus()
    XCTAssertFalse(initial.enabled)
    XCTAssertFalse(initial.hasKey)
    let rejected = SpeechProbe(status: 401)
    do {
      _ = try await library.testCloudSpeech(service, newKey: fakeKey, version: nil, activate: true, client: rejected.client)
      XCTFail("Invalid key must not enable cloud")
    } catch { XCTAssertEqual(error as? CloudSpeechFailure, .authorization) }
    let unchanged = try await library.cloudSpeechStatus()
    XCTAssertEqual(unchanged, initial)

    let active = try await activate(library)
    XCTAssertTrue(active.enabled)
    XCTAssertTrue(active.hasKey)
    XCTAssertEqual(active.service, service)
    let secret = Data(fakeKey.utf8)
    let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
    for file in files { XCTAssertNil(try Data(contentsOf: file).range(of: secret)) }

    let other = CloudSpeechService(provider: .compatible, base: "https://speech.invalid/other/v1", model: "fixture-model")
    let checked = SpeechProbe()
    do {
      _ = try await library.testCloudSpeech(other, newKey: "", version: active.version, activate: true, client: checked.client)
      XCTFail("Do not send a saved key to a different route")
    } catch { XCTAssertEqual(error as? CloudSpeechFailure, .configuration) }
    let requests = await checked.requests
    XCTAssertTrue(requests.isEmpty)

    let local = try await library.useLocalSpeech(version: active.version)
    XCTAssertFalse(local.enabled)
    let reenabled = try await library.testCloudSpeech(service, newKey: "", version: local.version,
                                                       activate: true, client: checked.client)
    XCTAssertTrue(reenabled.enabled)
    let removed = try await library.useLocalSpeech(version: reenabled.version, removeKey: true)
    XCTAssertFalse(removed.enabled)
    XCTAssertFalse(removed.hasKey)
  }

  func testProviderRequestsUseInMemoryWAVAndRejectUnexpectedReplies() async throws {
    let openAI = try XCTUnwrap(CloudSpeechTarget(service: service, key: fakeKey))
    let multipart = SpeechProbe(reply: Data(#"{"text":"<|zh|> 彩纸 "}"#.utf8))
    let output = try await multipart.client.recognize(fixtureAudio, using: openAI)
    XCTAssertEqual(output, "彩纸")
    let captured = await multipart.requests
    let request = try XCTUnwrap(captured.first)
    XCTAssertEqual(request.url?.absoluteString, "https://speech.invalid/v1/audio/transcriptions")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(fakeKey)")
    let body = try XCTUnwrap(request.httpBody)
    XCTAssertNotNil(body.range(of: Data("fixture-model".utf8)))
    XCTAssertNotNil(body.range(of: Data("RIFF".utf8)))
    XCTAssertNotNil(body.range(of: fixtureAudio.bytes))

    let dashscope = try XCTUnwrap(CloudSpeechTarget(service: CloudSpeechService(workspace: "fixture-a"), key: fakeKey))
    let chat = SpeechProbe(reply: Data(#"{"choices":[{"message":{"content":""}}]}"#.utf8))
    try await chat.client.test(dashscope)
    let chatCaptured = await chat.requests
    let chatRequest = try XCTUnwrap(chatCaptured.first)
    XCTAssertEqual(chatRequest.url?.absoluteString, "https://fixture-a.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions")
    let json = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(chatRequest.httpBody)) as? [String: Any])
    XCTAssertEqual(json["model"] as? String, "qwen3-asr-flash")
    let messages = try XCTUnwrap(json["messages"] as? [[String: Any]])
    let content = try XCTUnwrap(messages.first?["content"] as? [[String: Any]])
    let input = try XCTUnwrap(content.first?["input_audio"] as? [String: String])
    let dataURI = try XCTUnwrap(input["data"])
    let prefix = "data:audio/wav;base64,"
    XCTAssertTrue(dataURI.hasPrefix(prefix))
    let wav = try XCTUnwrap(Data(base64Encoded: String(dataURI.dropFirst(prefix.count))))
    XCTAssertEqual(wav.count, 44 + PCM.rate * 2)
    XCTAssertEqual(String(decoding: wav.prefix(4), as: UTF8.self), "RIFF")
    XCTAssertTrue(wav.dropFirst(44).allSatisfy { $0 == 0 })

    let invalid = SpeechProbe(status: 302)
    do {
      _ = try await invalid.client.recognize(fixtureAudio, using: openAI)
      XCTFail("A redirect must never count as a transcript")
    } catch { XCTAssertEqual(error as? CloudSpeechFailure, .response) }
    XCTAssertNil(CloudSpeechTarget(service: CloudSpeechService(provider: .compatible, base: "http://speech.invalid/v1",
                                                              model: "fixture-model"), key: fakeKey))
    XCTAssertNil(CloudSpeechTarget(service: CloudSpeechService(workspace: "fixture.invalid"), key: fakeKey))
  }

  func testAutomaticCloudOnlyUsesAdmittedPublicSpeechAndFallsBackOnServiceFailure() async throws {
    let allowed = try talk()
    let preview = try talk(admitted: false)
    let privateTalk = try talk(privateRecord: true)
    let excluded = try talk(excluded: true)
    let manual = try talk(manual: true)
    let library = try library()
    _ = try await activate(library)
    let remote = SpeechProbe(status: 503)

    for _ in 0..<5 {
      let worked = try await library.step(activeRun: nil, cloudClient: remote.client)
      XCTAssertTrue(worked)
    }
    let requests = await remote.requests
    XCTAssertEqual(requests.count, 1)
    let snapshot = try await library.snapshot()
    XCTAssertEqual(snapshot.talks.first { $0.id == preview.id }?.preview, "在本机识别的虚构句子。")
    for item in [allowed, privateTalk, excluded, manual] {
      XCTAssertEqual(snapshot.talks.first { $0.id == item.id }?.transcript.first?.originalText, "在本机识别的虚构句子。")
    }
  }

  func testOversizedCloudLineFallsBackWithoutBlockingTheNextLineOrBackup() async throws {
    _ = try talk(texts: [nil, nil])
    let subject = try library()
    _ = try await activate(subject)
    let oversized = try JSONSerialization.data(withJSONObject: ["text": String(repeating: "纸", count: 240_000)])
    let first = SpeechProbe(reply: oversized)
    _ = try await subject.step(activeRun: nil, cloudClient: first.client)
    _ = try await subject.step(activeRun: nil, cloudClient: SpeechProbe().client)
    let state = try await subject.snapshot()
    XCTAssertTrue(state.talks.first?.lines.first?.text == "在本机识别的虚构句子。")
    XCTAssertEqual(state.talks.first?.lines.last?.text, recognized)
    let link = PhoneBinding(device: "android-sample", hub: "fixture", name: "Fixture", hubKey: "", identity: Data(), origins: [], role: "view")
    try vault.put(link, PhoneBinding.key)
    let pending = try await subject.uploadBatch(for: link)
    XCTAssertEqual(pending.count, 2)
    let backup = try await subject.storageSnapshot(includePrivate: true, includeAudio: true)
    XCTAssertEqual(backup.summary.lines, 2)
  }

  func testManualLocalRetryOnlyClearsTheSelectedLinesCooldown() async throws {
    let source = try talk(texts: [nil, nil])
    var attempts = 0
    let subject = try Library(vault: vault) {
      attempts += 1
      guard attempts > 2 else { throw LocalError.speech }
      return SpeechFixtureEngine()
    }
    _ = try await activate(subject)
    let unavailable = SpeechProbe(status: 503)
    let initial = try await subject.snapshot()
    XCTAssertFalse(initial.canRequestTranscription(source))
    for _ in 0..<2 { _ = try await subject.step(activeRun: nil, cloudClient: unavailable.client) }
    let delayed = try await subject.snapshot(ifChangedSince: initial.revision, gaps: initial.gaps)
    XCTAssertTrue(try XCTUnwrap(delayed).canRequestTranscription(source))
    try await subject.requestText(talk: source.id, selected: [source.lines[0].id])
    let progressed = try await subject.step(activeRun: nil, cloudClient: unavailable.client)
    XCTAssertTrue(progressed)
    let checked = await subject.currentTranscriptTalk(source.id)
    XCTAssertEqual(checked?.lines.first?.text, "在本机识别的虚构句子。")
    XCTAssertNil(checked?.lines.last?.text)
    let refreshed = try await subject.snapshot()
    XCTAssertEqual(refreshed.delayedSpeech, [source.lines[1].id])
    let other = await subject.nextSpeechRetry
    XCTAssertNotNil(other)
    let requests = await unavailable.requests
    XCTAssertEqual(requests.count, 2)
  }

  @MainActor func testIdlePhoneWakesAfterBothSpeechEnginesFail() async throws {
    let source = try talk()
    var attempts = 0
    let subject = try Library(vault: vault, speechRetryInterval: 0.4) {
      attempts += 1
      guard attempts > 1 else { throw LocalError.speech }
      return SpeechFixtureEngine()
    }
    _ = try await activate(subject)
    let unavailable = SpeechProbe(status: 503)
    _ = try await subject.step(activeRun: nil, cloudClient: unavailable.client)
    let pending = await subject.currentTranscriptTalk(source.id)
    XCTAssertTrue(pending?.awaitingText == true)
    XCTAssertEqual(attempts, 1)

    // No more recording callbacks. With consent withdrawn after publication, a
    // delayed retry must use the device only, and only for the admitted line.
    try await subject.forgetVoice()
    let suite = "NoMic-\(UUID())"
    let prefs = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    let phone = Phone()
    phone.connect(subject, microphone: try Microphone(vault: vault, preferences: prefs))
    phone.schedule()
    let limit = ContinuousClock.now + .seconds(4)
    while ContinuousClock.now < limit && phone.book.talks.first?.transcript.isEmpty != false {
      try await Task.sleep(for: .milliseconds(100))
    }
    let completed = await subject.currentTranscriptTalk(source.id)
    XCTAssertEqual(completed?.transcript.first?.text, "在本机识别的虚构句子。")
    let next = await subject.nextSpeechRetry
    XCTAssertNil(next)
    XCTAssertEqual(attempts, 2)
    let requests = await unavailable.requests
    XCTAssertEqual(requests.count, 1)
    XCTAssertFalse(phone.enabled)
  }

  func testRevokingCloudWhileRequestIsPendingUnblocksLocalProcessing() async throws {
    let source = try talk()
    let library = try library()
    let active = try await activate(library)
    let blocked = SpeechProbe(paused: true)
    let request = Task { try await library.step(activeRun: nil, cloudClient: blocked.client) }
    defer { request.cancel() }
    try await blocked.waitForRequests(1)
    _ = try await library.useLocalSpeech(version: active.version)
    _ = try await request.value
    let stillPending = await library.currentTranscriptTalk(source.id)
    XCTAssertNil(stillPending?.lines.first?.originalText)

    let worked = try await library.step(activeRun: nil, cloudClient: blocked.client)
    XCTAssertTrue(worked)
    let completed = await library.currentTranscriptTalk(source.id)
    XCTAssertEqual(completed?.lines.first?.originalText, "在本机识别的虚构句子。")
    let requests = await blocked.requests
    XCTAssertEqual(requests.count, 1)
  }

  func testDeleteDuringCloudReplyDoesNotRestoreAudioOrTranscript() async throws {
    let source = try talk()
    let library = try library()
    _ = try await activate(library)
    let blocked = SpeechProbe(paused: true)
    let request = Task { try await library.step(activeRun: nil, cloudClient: blocked.client) }
    defer { request.cancel() }
    try await blocked.waitForRequests(1)
    try await library.erase(.conversation(source.id))
    await blocked.release()
    _ = try await request.value
    let deleted = await library.currentTranscriptTalk(source.id)
    XCTAssertNil(deleted)
    XCTAssertNil(try vault.load(PCM.self, source.lines[0].audioKey))
  }

  func testManualCloudReworkPreservesOriginalAudioAndEditedLinesAndCanBeUndone() async throws {
    let source = try talk(texts: ["虚构原句。", "另一条原句。"])
    let library = try library()
    try await library.editTranscript(talk: source.id, version: TranscriptLineVersion(line: source.lines[1]),
                                     change: .text("经过人工纠正的虚构句子。"))
    _ = try await activate(library)
    let observed = await library.currentTranscriptTalk(source.id)
    let plan = try await library.prepareSpeechRework(XCTUnwrap(observed))
    XCTAssertEqual(plan.lines.map(\.line.id), [source.lines[0].id])
    let network = SpeechProbe()
    let changed = try await library.reworkSpeech(plan, cloud: true, client: network.client)
    XCTAssertEqual(changed, 1)
    let readable = await library.currentTranscriptTalk(source.id)
    let result = try XCTUnwrap(readable)
    XCTAssertEqual(result.transcriptParagraphs.first?.text, recognized)
    XCTAssertEqual(result.lines[0].originalText, "虚构原句。")
    XCTAssertEqual(result.lines[1].textCorrection, "经过人工纠正的虚构句子。")
    XCTAssertEqual(try vault.require(PCM.self, source.lines[0].audioKey).bytes, fixtureAudio.bytes)

    try await library.undoSpeechRework(result)
    let restored = await library.currentTranscriptTalk(source.id)
    XCTAssertEqual(restored?.transcriptParagraphs.first?.text, "虚构原句。")
    XCTAssertEqual(restored?.lines[1].textCorrection, "经过人工纠正的虚构句子。")
  }

  func testManualCancellationAndStaleEditsLeavePreviousReadingInPlace() async throws {
    let source = try talk(texts: ["虚构原句。"])
    let library = try library()
    _ = try await activate(library)
    let plan = try await library.prepareSpeechRework(source)
    _ = try await library.reworkSpeech(plan, cloud: false)
    let current = await library.currentTranscriptTalk(source.id)
    let observed = try XCTUnwrap(current)
    let cloudPlan = try await library.prepareSpeechRework(observed)
    let cancelled = SpeechProbe(paused: true)
    let request = Task { try await library.reworkSpeech(cloudPlan, cloud: true, client: cancelled.client) }
    defer { request.cancel() }
    try await cancelled.waitForRequests(1)
    request.cancel()
    do { _ = try await request.value; XCTFail("Expected cancellation") }
    catch { XCTAssertTrue(error is CancellationError) }
    let retained = await library.currentTranscriptTalk(source.id)
    XCTAssertEqual(retained?.transcriptParagraphs.first?.text, "在本机识别的虚构句子。")

    let inFlight = SpeechProbe(paused: true)
    let stale = Task { try await library.reworkSpeech(cloudPlan, cloud: true, client: inFlight.client) }
    defer { stale.cancel() }
    try await inFlight.waitForRequests(1)
    try await library.editTranscript(talk: source.id, version: TranscriptLineVersion(line: observed.lines[0]),
                                     change: .text("此句刚被人工纠正。"))
    await inFlight.release()
    do { _ = try await stale.value; XCTFail("Stale reply must be discarded") }
    catch { if case LocalError.changed = error {} else { XCTFail("Wrong stale result") } }
    let latest = await library.currentTranscriptTalk(source.id)
    XCTAssertEqual(latest?.transcriptParagraphs.first?.text, "此句刚被人工纠正。")
    XCTAssertEqual(latest?.lines.first?.originalText, "虚构原句。")
    XCTAssertNil(latest?.lines.first?.speechReading)
  }
}
