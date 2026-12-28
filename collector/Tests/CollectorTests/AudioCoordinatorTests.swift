import Foundation
import Testing
import CryptoKit
import AudioStore
import CollectorCore
@testable import Collector

/// 走真实盘点和同步回调。临时进程只留下启动标记，不接录音设备、模型或中枢。
struct RelistenWorkerProbe {
  let audio: AudioCoordinator
  let marker: URL

  init(directory: URL, store: AudioStore, previous: (HubBinding.Route, AudioStore)? = nil) throws {
    marker = directory.appendingPathComponent("worker-started")
    let worker = directory.appendingPathComponent("worker-fixture")
    try "#!/bin/sh\n: > \"$RA_DATA_DIR/worker-started\"\n".write(to: worker, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: worker.path)
    try Data().write(to: store.root.appendingPathComponent(WorkerLogic.relabelMarker))
    audio = AudioCoordinator(config: Config(dataDir: directory, bun: ""), openStore: { _ in store },
                             initialStorage: previous ?? (.local, store), workerURL: worker)
  }

  func drain() async throws {
    let deadline = ContinuousClock.now + .seconds(5)
    while !(await audio.isSettledForSwitch()) {
      try #require(ContinuousClock.now < deadline)
      try await Task.sleep(for: .milliseconds(5))
    }
  }

  func prime() async throws {
    // 首次盘点后再检查一次，让调度读到清理前的重听索引。目录中没有连接凭据。
    for _ in 0..<2 {
      audio.update(enabled: false, access: .granted)
      try await drain()
    }
    try #require(!FileManager.default.fileExists(atPath: marker.path))
  }

  func launchOnSync() async throws -> Bool {
    let route = try audio.config.hubRoute()
    audio.syncReplyHandler(on: route)(Data(#"{"retention_days":0,"delete_conversations":[]}"#.utf8), nil)
    try await drain()
    return FileManager.default.fileExists(atPath: marker.path)
  }
}

private func saveRelistenRecording(in store: AudioStore) throws -> AudioMetadata {
  let start = Date().addingTimeInterval(-610), end = start.addingTimeInterval(1)
  var meta = AudioMetadata(start: start)
  meta.t_end = LocalTime.iso(end)
  meta.segments = [.init(file: "mic-0001.enc", track: .mic, start: start, end: end, dbfs: -20)]
  try meta.transition(to: .closed, at: end)
  try meta.transition(to: .done, at: end)
  let record = ULID.make()
  meta.recordSavedTranscript(record)
  let line = AudioRelistenIndex.Line(index: 0, file: "mic-0001.enc", clock: "12:00:00",
                                     startMs: Int64(start.timeIntervalSince1970 * 1000), firstFrame: 0, endFrame: 16_000,
                                     language: "zh", speaker: nil)
  meta.relisten = .init(rootID: record, lines: [line], initiallyCollapsed: [])
  try store.writeSegment(Data(repeating: 4, count: 4096), file: line.file, meta: meta)
  try store.writeMetadata(meta)
  return meta
}

@Test(arguments: [false, true])
func clearingSavedAudioRetiresOnlyRemovedRelistenWork(keepAnother: Bool) async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let probe = try RelistenWorkerProbe(directory: root, store: store)
  defer { probe.audio.shutdown() }
  let removed = try saveRelistenRecording(in: store)
  let kept = keepAnother ? try saveRelistenRecording(in: store) : nil
  try await probe.prime()
  let preview = try #require(try await probe.audio.reclaimableAudio())
  try #require(preview.bytes > 0)
  // 确认前换过文件，清理时应跳过它，仍然要重听。
  if let kept { try store.updateMetadata(kept) }
  let api = HubAPI(base: { URL(string: "http://example.invalid")! }, token: { nil })
  let bytes = try await probe.audio.clearSavedAudio(preview, api: api)
  #expect(bytes > 0 && (keepAnother ? bytes < preview.bytes : bytes == preview.bytes))
  let disk = try store.readMetadata(at: store.directory(for: removed))
  #expect(disk.relisten == nil && disk.removing_original_audio == true)
  if let kept { #expect(try store.readMetadata(at: store.directory(for: kept)).relisten != nil) }
  #expect(try await probe.launchOnSync() == keepAnother)
}

private enum RelistenRemoval: CaseIterable { case savedAudio, authorization, deletion }

@Test(arguments: RelistenRemoval.allCases)
private func failedInventoryDoesNotRestoreClearedRelistenWork(_ removal: RelistenRemoval) async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let probe = try RelistenWorkerProbe(directory: root, store: store)
  defer { probe.audio.shutdown() }
  var meta = try saveRelistenRecording(in: store)
  try await probe.prime()
  switch removal {
  case .savedAudio:
    // worker 已经完成重听。清理时从磁盘读到的原记录已不带索引。
    meta.relisten = nil
    try store.updateMetadata(meta)
    let preview = try store.previewSavedAudio(pendingSamples: [])
    try #require(try store.removeSavedAudio(preview, pendingSamples: []) > 0)
  case .authorization:
    try store.clearRelistenIndices()
  case .deletion:
    try #require(try store.cleanup(now: Date(), retentionDays: 0, deleting: [meta.id]) == [meta.id])
  }
  let broken = try saveRelistenRecording(in: store)
  try Data("damaged".utf8).write(to: store.directory(for: broken).appendingPathComponent("meta.json"))
  let reply = try JSONSerialization.data(withJSONObject: ["retention_days": 0, "delete_conversations": [ULID.make()]])
  probe.audio.syncReplyHandler(on: .local)(reply, nil)
  try await probe.drain()
  #if DEBUG
  let reads = store.metadataReads
  #endif
  #expect(try await !probe.launchOnSync())
  #expect(probe.audio.status().contains("音频同步清理失败"))
  #if DEBUG
  #expect(store.metadataReads == reads)
  #endif
}

@Test(arguments: [true, false])
func queuedSyncChecksRelistenRemovalBeforeLaunchingWorker(clear: Bool) async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let probe = try RelistenWorkerProbe(directory: root, store: store)
  defer { probe.audio.shutdown() }
  _ = try saveRelistenRecording(in: store)
  try await probe.prime()

  // 占住音频队列，让同步回复先入队，撤销重听后再放行。取消切换，沿用当前录音库和清单。
  enum Cancel: Error { case switchRoute }
  do {
    try probe.audio.publishSwitch(to: .local) {
      probe.audio.syncReplyHandler(on: .local)(Data(#"{"retention_days":0,"delete_conversations":[]}"#.utf8), nil)
      if clear { try store.clearRelistenIndices() }
      throw Cancel.switchRoute
    }
  } catch Cancel.switchRoute {}
  try await probe.drain()
  #expect(FileManager.default.fileExists(atPath: probe.marker.path) == !clear)
}

@Test func lateRelistenRemovalFromAnOldRouteDoesNotCancelTheNewRecording() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let key = Data(repeating: 11, count: 32)
  let remote = try HubBinding.Remote(hubID: DeviceProtocol.hubID(forPublicKey: key), hubPublicKey: DeviceProtocol.base64URLEncode(key))
  let old = HubBinding(generation: 1, target: .remote, phase: .committed, remote: remote)
  try old.write(to: root, replacing: .legacyLocal)
  let previous = try AudioStore(dataDirectory: root.appendingPathComponent(remote.dir).appendingPathComponent("audio-generation-1"),
                                key: SymmetricKey(size: .bits256))
  let original = try saveRelistenRecording(in: previous)
  try store.writeMetadata(original)
  let probe = try RelistenWorkerProbe(directory: root, store: store, previous: (old.route, previous))
  defer { probe.audio.shutdown() }
  let local = HubBinding(generation: 2, target: .local, phase: .local)
  try probe.audio.publishSwitch(to: local.route) { try local.write(to: root, replacing: old) }
  try await probe.prime()
  let preview = try previous.previewSavedAudio(pendingSamples: [])
  try #require(try previous.removeSavedAudio(preview, pendingSamples: []) > 0)
  #expect(try await probe.launchOnSync())
}

@Test func relistenScheduleChecksTheEarliestQuietConversationAtEachTick() throws {
  let start = Date(timeIntervalSince1970: 1_800_000_000)
  func conversation(_ offsets: [Int64], collapsed: [Int] = [], sent: Bool = false, done: Bool = true) throws -> AudioMetadata {
    var meta = AudioMetadata(start: start)
    meta.t_end = LocalTime.iso(start.addingTimeInterval(60))
    try meta.transition(to: .closed, at: start)
    if done { try meta.transition(to: .done, at: start) }
    let lines = offsets.enumerated().map { index, seconds in
      AudioRelistenIndex.Line(index: index, file: "mic-0001.enc", clock: "12:00:00",
                              startMs: 1_800_000_000_000 + seconds * 1000, firstFrame: 0, endFrame: 24_000,
                              language: "zh", speaker: nil)
    }
    meta.relisten = AudioRelistenIndex(rootID: meta.id, lines: lines, initiallyCollapsed: collapsed)
    meta.relisten?.initialSent = sent
    return meta
  }
  func decisions(_ inventory: [AudioMetadata], at times: [Date]) -> [Bool] {
    var schedule = AudioCoordinator.RelistenSchedule.unchecked
    return times.map { schedule.isDue(in: inventory, at: $0) }
  }
  let early = try conversation([10, 2], collapsed: [0], sent: true)
  let late = try conversation([30])
  let pending = try conversation([25], collapsed: [0])
  let notDone = try conversation([1], collapsed: [0], done: false)
  let noSpeech = try conversation([])
  let due = start.addingTimeInterval(11.5 + AudioRelistenIndex.quietSeconds)
  let before = due.addingTimeInterval(-0.001)
  #expect(decisions([late, early, noSpeech, notDone], at: [before, due, start]) == [false, true, false])
  // 第一条已经到期，提前结束扫描。回拨后只剩第二条到期，不能漏掉它。
  #expect(decisions([late, early], at: [due.addingTimeInterval(30), due, before]) == [true, true, false])
  #expect(decisions([late, pending], at: [start, before]) == [true, true])
  #expect(decisions([late], at: [due]) == [false])
  #expect(decisions([notDone, noSpeech], at: [start, .distantFuture]) == [false, false])
}

@Test func recoveryChecksTheRuntimeAndSelectedClipBeforeStartingTheModelCommand() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let contents = root.appendingPathComponent("Fixture.app/Contents")
  let worker = contents.appendingPathComponent("MacOS/ra-audio-worker")
  let frameworks = contents.appendingPathComponent("Frameworks")
  try FileManager.default.createDirectory(at: frameworks, withIntermediateDirectories: true)
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let end = Date(), start = end.addingTimeInterval(-4)
  var meta = AudioMetadata(start: start)
  let clip = AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: end, dbfs: -20)
  meta.segments = [clip]
  meta.t_end = LocalTime.iso(end)
  try meta.transition(to: .closed, at: end)
  try meta.transition(to: .skipped, at: end)
  let sample = try AudioCodec.encode([Float](repeating: 0.1, count: 16_000))
  try store.writeSegment(sample, file: clip.file, meta: meta)
  try store.writeMetadata(meta)
  let rows = try store.recoverableRecordings(from: start.addingTimeInterval(-1), to: end, retentionDays: 7, purgeBefore: nil, deleting: [])
  let row = try #require(rows.first)
  let request = row.request(for: row.clips)
  let bun = root.appendingPathComponent("bun-fixture")
  let script = """
  #!/bin/sh
  [ "$#" = 2 ] && [ "$1" = "$RA_DATA_DIR/hub/src/cli.ts" ] && [ "$2" = recovery-models ] || exit 3
  touch "$RA_DATA_DIR/model-command-started"
  [ -f "$RA_DATA_DIR/retry" ] && exit 0
  printf '%s\\n' 'audio_models_error:checksum' >&2
  exit 1
  """
  try script.write(to: bun, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bun.path)
  let config = Config(dataDir: root, repo: root.path, bun: bun.path)
  let marker = root.appendingPathComponent("model-command-started")
  func prepare() async throws {
    try await AudioModelDownload.prepareRecovery(config: config, workerURL: worker, store: store, request: request)
  }

  await #expect(throws: RecoveryModelDownloadError.installation) { try await prepare() }
  let runtime = root.appendingPathComponent("runtime-fixture")
  try Data("fixture".utf8).write(to: runtime)
  try FileManager.default.createSymbolicLink(at: frameworks.appendingPathComponent("libtacit_whisper.dylib"), withDestinationURL: runtime)
  let segment = try store.directory(for: meta).appendingPathComponent(clip.file)
  let original = try Data(contentsOf: segment)
  try store.writeSegment(sample, file: clip.file, meta: meta)
  await #expect(throws: RecordingRecoveryError.expired) { try await prepare() }
  try FileManager.default.removeItem(at: segment)
  await #expect(throws: RecordingRecoveryError.expired) { try await prepare() }
  #expect(!FileManager.default.fileExists(atPath: marker.path))

  try original.write(to: segment)
  await #expect(throws: RecoveryModelDownloadError.checksum) { try await prepare() }
  try Data().write(to: root.appendingPathComponent("retry"))
  try await prepare()
  #expect(FileManager.default.fileExists(atPath: marker.path))
}

// 2026-12-17：转写进程以前按系统最低档启动，电脑一忙，1 段录音要 14 秒，现在 3 秒。
@Test func transcriptionIsNotStartedAtTheLowestSystemPriority() throws {
  func priority(_ process: Process) throws -> Int {
    let output = Pipe()
    process.standardOutput = output
    try process.run()
    process.waitUntilExit()
    let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    return try #require(Int(text.trimmingCharacters(in: .whitespacesAndNewlines)))
  }
  let shell = URL(fileURLWithPath: "/bin/sh"), report = ["-c", "ps -o pri= -p $$"]
  let worker = AudioCoordinator.workerProcess(shell)
  worker.arguments = report
  let lowest = Process()
  lowest.executableURL = URL(fileURLWithPath: "/usr/sbin/taskpolicy")
  lowest.arguments = ["-b", shell.path] + report
  #expect(try priority(worker) > priority(lowest))
}

@Test func recoverySignalsAreDistinctFromExpiredAndSilentWorkerExits() throws {
  for signal in [SIGBUS, SIGSEGV, SIGPIPE] {
    #expect(throws: RecordingRecoveryError.unavailable) {
      try AudioCoordinator.recoveryResult(reason: .uncaughtSignal, status: signal).get()
    }
  }
  #expect(throws: RecordingRecoveryError.expired) { try AudioCoordinator.recoveryResult(reason: .exit, status: 10).get() }
  #expect(throws: RecordingRecoveryError.noSpeech) { try AudioCoordinator.recoveryResult(reason: .exit, status: 11).get() }
  try AudioCoordinator.recoveryResult(reason: .exit, status: 0).get()
}

@Test(arguments: [false, true])
func anotherUtteranceCannotOverwriteASavedClipOnIndexFailure(clipAlreadyPresent: Bool) throws {
  let fm = FileManager.default
  let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? fm.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  let start = Date(timeIntervalSince1970: 1_800_000_000)
  let audio = (0..<16000).map { Float(sin(Double($0) * 0.17) * 0.2) }
  func speak(_ at: TimeInterval) throws {
    try coordinator.save(audio, track: .sys, start: start.addingTimeInterval(at),
                         end: start.addingTimeInterval(at + 1), otherSpeechStart: nil)
  }
  try speak(0)
  let first = try #require(store.conversations().first)
  let dir = try store.directory(for: first)
  let index = dir.appendingPathComponent("meta.json")
  let clip = dir.appendingPathComponent("sys-0002.enc")
  if clipAlreadyPresent {
    try store.capture(audio, file: clip.lastPathComponent, meta: first,
                      start: start.addingTimeInterval(1), end: start.addingTimeInterval(2))
  } else {
    // A directory at the target makes rename fail even when running as root.
    try fm.moveItem(at: index, to: root.appendingPathComponent("old-index"))
    try fm.createDirectory(at: index, withIntermediateDirectories: false)
  }
  let original = try clipAlreadyPresent ? Data(contentsOf: clip) : nil
  #expect(throws: (any Error).self) { try speak(2) }
  let saved = try Data(contentsOf: clip)
  if let original { #expect(saved == original) }
  if !clipAlreadyPresent {
    try fm.removeItem(at: index)
    try fm.moveItem(at: root.appendingPathComponent("old-index"), to: index)
  }
  try speak(4)
  #expect(try Data(contentsOf: clip) == saved)
  try store.recoverInterrupted()
  let recovered = try store.conversations()
  #expect(recovered.count == (clipAlreadyPresent ? 2 : 1))
  #expect(recovered.flatMap(\.segments).count == 3)
  #expect(recovered.allSatisfy { $0.status == .closed })
}

@Test func failedAppendBeforePublicationKeepsTheLiveRecordingAndCannotAcknowledgeAnOldPurge() throws {
  let fm = FileManager.default
  let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? fm.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  let start = Date().addingTimeInterval(-120)
  let cutoff = start.addingTimeInterval(30)
  let samples = (0..<16000).map { Float(sin(Double($0) * 0.17) * 0.2) }
  func speak(_ at: TimeInterval) throws {
    try coordinator.save(samples, track: .sys, start: start.addingTimeInterval(at),
                         end: start.addingTimeInterval(at + 1), otherSpeechStart: nil)
  }
  try speak(0)
  let first = try #require(store.conversations().first)
  let dir = try store.directory(for: first)
  // The store rejects a fenced write before publishing the new clip.
  let fence = dir.appendingPathComponent(".cut-fence")
  try Data().write(to: fence)
  #expect(throws: (any Error).self) { try speak(2) }
  try fm.removeItem(at: fence)
  #expect(!fm.fileExists(atPath: dir.appendingPathComponent("sys-0002.enc").path))
  let early = try store.cleanupForSync(now: Date(), retentionDays: 0, purgeBefore: cutoff, deleting: [first.id])
  #expect(early.deleted.isEmpty && !early.purgeComplete)
  try speak(4)
  let live = try store.conversations()
  #expect(live.map(\.id) == [first.id] && live.first?.segments.count == 2)
  var current = try store.readMetadata(at: dir)
  #expect(try AudioCoordinator.protectCapture(&current, from: cutoff, in: store))
  #expect(try store.cleanupForSync(now: Date(), retentionDays: 0, purgeBefore: cutoff).purgeComplete)
}

@Test(arguments: [55.0, 65.0])
func recorderSplitsOnlyWhenNeitherTrackBridgesTheGap(systemStart: Double) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  let end = Date(timeIntervalSince1970: 1_800_000_000)
  let audio = (0..<16000).map { Float(sin(Double($0) * 0.17) * 0.2) }
  try coordinator.save(audio, track: .sys, start: end.addingTimeInterval(-1), end: end, otherSpeechStart: nil)
  try coordinator.save(audio, track: .mic, start: end.addingTimeInterval(61), end: end.addingTimeInterval(62),
                       otherSpeechStart: end.addingTimeInterval(systemStart))
  // System speech was still buffered when the shorter mic segment completed.
  try coordinator.save(audio, track: .sys, start: end.addingTimeInterval(systemStart), end: end.addingTimeInterval(70), otherSpeechStart: nil)
  let all = try store.conversations()
  if systemStart < 60 {
    #expect(all.count == 1)
    #expect(all.first?.segments.count == 3)
  } else {
    #expect(all.count == 2)
    #expect(all.first { $0.status == .closed }?.segments.count == 1)
  }
}

@Test func recorderSplitsAtSixtySecondsDespiteDetectionDelay() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  let end = Date(timeIntervalSince1970: 1_800_000_000)
  let audio = (0..<16000).map { Float(sin(Double($0) * 0.17) * 0.2) }

  // Window tail at 60.6 s. The VAD's lookback puts system speech at about 60.3 s.
  let systemStart = AudioPipeline.detectedSpeechStart(origin: end, tail: 969728, previousSpeechEnd: 960000)
  #expect(abs(systemStart.timeIntervalSince(end) - 60.294) < 0.000001)
  #expect(AudioPipeline.detectedSpeechStart(origin: end, tail: 512, previousSpeechEnd: 0) == end)
  #expect(AudioPipeline.detectedSpeechStart(origin: end, tail: 5632, previousSpeechEnd: 1024) == end.addingTimeInterval(0.064))

  try coordinator.save(audio, track: .sys, start: end.addingTimeInterval(-1), end: end, otherSpeechStart: nil)
  try coordinator.save(audio, track: .mic, start: end.addingTimeInterval(60.1), end: end.addingTimeInterval(61.1),
                       otherSpeechStart: systemStart)
  try coordinator.save(audio, track: .sys, start: systemStart, end: end.addingTimeInterval(62), otherSpeechStart: nil)
  let all = try store.conversations()
  #expect(all.count == 2)
  #expect(all.first { $0.status == .closed }?.segments.count == 1)
  #expect(all.first { $0.status == .open }?.segments.count == 2)
}

@Test func recorderPersistsMeetingPeriodsWithToleranceOnBothSides() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let start = Date(timeIntervalSince1970: 1_800_000_000)
  func at(_ second: Double) -> Date { start.addingTimeInterval(second) }
  var history = MeetingMicrophoneHistory()
  for second in 9...13 {
    history.observe(inputBundles: (10...12).contains(second) ? ["us.zoom.xos"] : [], at: at(Double(second)))
  }
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store), meetingHistory: history)
  let audio = [Float](repeating: 0.1, count: 16_000)
  for (begin, end) in [(0.0, 7.99), (7, 9), (11, 12), (13, 15), (14, 15)] {
    try coordinator.save(audio, track: .sys, start: at(begin), end: at(end), otherSpeechStart: nil, systemApp: "us.zoom.xos")
  }
  let meta = try #require(store.conversations().first)
  #expect(meta.meeting_apps == ["us.zoom.xos"])
  #expect(meta.meeting_periods == [.init(app: "us.zoom.xos", start: at(8), end: at(14))])
  #expect(meta.segments.map(meta.isMeeting) == [false, true, true, true, false])
}

@Test(arguments: [(5.0, 6.0, 8.5, true, true), (5.0, 6.9, 9.4, true, true), (5.0, 6.0, 16.24, true, true),
                  (5.0, 6.0, 16.25, true, false), (5.0, 6.0, 8.5, false, false),
                  (12.0, 13.0, 15.5, false, false)])
func recorderBackfillsOnlyWithinTheCaptureQueueBudget(start: Double, end: Double, probeTime: Double, usingMicrophone: Bool, meeting: Bool) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let base = Date(timeIntervalSince1970: 1_800_000_000)
  func at(_ second: Double) -> Date { base.addingTimeInterval(second) }
  var history = MeetingMicrophoneHistory()
  history.observe(inputBundles: ["us.zoom.xos"], at: at(0))
  history.observe(inputBundles: [], at: at(3)) // The delayed save must carry the evidence on its own.
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store), meetingHistory: history)
  let audio = [Float](repeating: 0.1, count: 16_000)
  var reads = 0
  try coordinator.save(audio, track: .sys, start: at(start), end: at(end), otherSpeechStart: nil, systemApp: "us.zoom.xos", at: at(probeTime)) {
    reads += 1
    return usingMicrophone ? ["us.zoom.xos"] : []
  }
  #expect(reads == 1)
  if probeTime == 8.5 { coordinator.sampleMeetingMicrophone(enabled: true, at: at(10), read: { [] }) }
  let meta = try #require(store.conversations().first)
  let segment = try #require(meta.segments.first)
  #expect(meta.isMeeting(segment) == meeting)
  if meeting {
    #expect(meta.meeting_periods?.first?.start == at(end - MeetingMicrophoneHistory.boundaryTolerance))
  }
}

private enum MeetingConversationEnd: CaseIterable {
  case silence, shutdown, interruption
}

@Test(arguments: MeetingConversationEnd.allCases)
private func recorderKeepsLateMeetingCoverageWhenClosingOrRecovering(_ ending: MeetingConversationEnd) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  let store = try AudioStore(dataDirectory: root, key: key)
  let base = Date(timeIntervalSince1970: 1_800_000_000)
  func at(_ second: Double) -> Date { base.addingTimeInterval(second) }
  var history = MeetingMicrophoneHistory()
  history.sample(enabled: true, speaking: false, at: at(0), read: { ["us.zoom.xos"] })
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store), meetingHistory: history)
  let audio = [Float](repeating: 0.1, count: 16_000)
  // Leave the save without a probe to isolate the evidence added by the next idle sample.
  try coordinator.save(audio, track: .sys, start: at(5), end: at(6), otherSpeechStart: nil, systemApp: "us.zoom.xos", at: at(8.5))
  let before = try #require(store.conversations().first)
  let segment = try #require(before.segments.first)
  #expect(!before.isMeeting(segment))
  coordinator.sampleMeetingMicrophone(enabled: true, at: at(10), read: { ["us.zoom.xos"] })

  let reopened = try AudioStore(dataDirectory: root, key: key)
  switch ending {
  case .silence:
    try coordinator.save(audio, track: .sys, start: at(66), end: at(67), otherSpeechStart: nil, systemApp: "us.zoom.xos", at: at(68))
  case .shutdown:
    #expect(coordinator.shutdown())
  case .interruption:
    try reopened.recoverInterrupted()
  }
  let closed = try #require(reopened.conversations().first { $0.id == before.id })
  #expect(closed.status == .closed)
  #expect(closed.isMeeting(segment))
}

@Test func shutdownDoesNotHangWhenAudioQueueIsBlocked() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }

  let entered = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  let coordinator = AudioCoordinator(
    config: Config(dataDir: root, bun: ""),
    openStore: { dir in
      entered.signal()
      _ = release.wait(timeout: .now() + 5)
      return try AudioStore(dataDirectory: dir, key: SymmetricKey(size: .bits256))
    }
  )

  coordinator.update(enabled: true, access: .granted)
  #expect(entered.wait(timeout: .now() + 2) == .success)

  let started = Date()
  let finishedCleanly = coordinator.shutdown(timeout: 0.15)
  #expect(!finishedCleanly)
  #expect(Date().timeIntervalSince(started) < 0.8)

  release.signal()
}

@Test func shutdownCompletesCleanlyWhenIdle() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  #expect(coordinator.shutdown(timeout: 1.0))
}

@Test func microphoneDeviceObserverStopsSafelyWhenCalledOnCallbackQueue() throws {
  let queue = DispatchQueue(label: "test.audio.device-observer")
  let observer = MicrophoneDeviceObserver(queue: queue) {}
  try queue.sync {
    try observer.observe(systemDefault: false)
    observer.stop()
  }
}

@Test func savedAudioCleanupPreviewDoesNotOpenStorageWithoutAnExplicitRequest() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), openStore: { _ in
    Issue.record("Opening maintenance must not open an audio store")
    throw AudioError.invalidPath
  })
  #expect(try await coordinator.reclaimableAudio()?.bytes == 0)
  #expect(!FileManager.default.fileExists(atPath: root.path))
  let existing = root.appendingPathComponent("audio")
  try FileManager.default.createDirectory(at: existing, withIntermediateDirectories: true)
  #expect(try await coordinator.reclaimableAudio() == nil)
  #expect(try FileManager.default.contentsOfDirectory(atPath: existing.path).isEmpty)
}

@Test func microphoneDenialSurvivesModelDownloadFailureAndRetryDelay() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let bun = root.appendingPathComponent("bun-fixture")
  let script = """
  #!/bin/sh
  for i in $(seq 1 250); do
    [ -f "$RA_DATA_DIR/fail" ] && exit 1
    sleep 0.02
  done
  exit 2
  """
  try script.write(to: bun, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bun.path)
  let gate = RemoteSwitchWriteGate()
  gate.setPaused(true)
  let coordinator = AudioCoordinator(config: Config(dataDir: root, repo: root.path, bun: bun.path),
                                     writeGate: gate, initialStorage: (.local, store))
  defer { coordinator.shutdown() }
  func update(_ access: CaptureStateObservation.Permission) async -> AudioCaptureReport {
    coordinator.update(enabled: true, access: access)
    _ = await coordinator.isSettledForSwitch()
    return coordinator.captureReport()
  }
  #expect(await update(.undetermined).mic.phase == .preparing)
  let pending = await update(.denied)
  #expect(pending.mic.phase == .denied && pending.sys.phase == .preparing)
  #expect(await update(.granted).mic.phase == .preparing)
  #expect(await update(.denied).mic.phase == .denied)
  try Data().write(to: root.appendingPathComponent("fail"))
  for _ in 0..<200 where coordinator.captureReport().sys.phase != .unavailable {
    try await Task.sleep(for: .milliseconds(10))
  }
  let failed = coordinator.captureReport()
  #expect(failed.sys.phase == .unavailable && failed.mic.phase == .denied)
  #expect(await update(.granted).mic.phase == .unavailable)
  #expect(await update(.denied).mic.phase == .denied)
}

@Test func optionalMusicDownloadUsesItsOwnCommandAndRetriesAfterAMinute() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let modelRoot = root.appendingPathComponent("models")
  for name in AudioModelDownload.files {
    let model = modelRoot.appendingPathComponent(name)
    try FileManager.default.createDirectory(at: model.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("existing required fixture".utf8).write(to: model)
  }
  let bun = root.appendingPathComponent("bun-fixture")
  let script = """
  #!/bin/sh
  [ "$#" = 2 ] && [ "$1" = "$RA_DATA_DIR/hub/src/cli.ts" ] && [ "$2" = music-tagging-models ] || exit 3
  printf '%s\\n' "$2" >> "$RA_DATA_DIR/requests"
  if [ ! -e "$RA_DATA_DIR/retry" ]; then
    printf '%s\\n' 'audio_models_error:checksum' >&2
    exit 1
  fi
  mkdir -p "$RA_DATA_DIR/models/audio-tagging"
  touch "$RA_DATA_DIR/models/audio-tagging/model.int8.onnx" "$RA_DATA_DIR/models/audio-tagging/class_labels_indices.csv"
  """
  try script.write(to: bun, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bun.path)
  let download = AudioModelDownload(config: Config(dataDir: root, repo: root.path, bun: bun.path))
  #expect(download.ready)
  let now = Date()
  func start(_ date: Date) async throws -> Bool {
    try await withCheckedThrowingContinuation { continuation in
      if !download.prepareMusicTaggingIfNeeded(at: date, completion: { continuation.resume(returning: $0) }) {
        continuation.resume(throwing: CocoaError(.featureUnsupported))
      }
    }
  }
  #expect(try await start(now) == false)
  #expect(download.ready)
  #expect(download.lastFailure == nil)
  try Data().write(to: root.appendingPathComponent("retry"))
  #expect(!download.prepareMusicTaggingIfNeeded(at: now.addingTimeInterval(59)))
  #expect(try await start(now.addingTimeInterval(60)))
  #expect(!download.prepareMusicTaggingIfNeeded(at: now.addingTimeInterval(120)))
  let requests = try String(contentsOf: root.appendingPathComponent("requests"), encoding: .utf8)
  #expect(requests == "music-tagging-models\nmusic-tagging-models\n")
  for name in AudioModelDownload.files {
    #expect(try String(contentsOf: modelRoot.appendingPathComponent(name), encoding: .utf8) == "existing required fixture")
  }
}

@Test func meetingCaptureDoesNotPromoteGlobalPlaybackOrBridgeTwoDailyConversations() throws {
  let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: directory) }
  let key = SymmetricKey(size: .bits256)
  let store = try AudioStore(dataDirectory: directory, key: key)
  let base = Date(timeIntervalSince1970: 1_800_000_000)
  func at(_ delta: Double) -> Date { base.addingTimeInterval(delta) }
  let app = "us.zoom.xos"
  var history = MeetingMicrophoneHistory()
  history.observe(inputBundles: [app], at: at(4.125))
  history.observe(inputBundles: [], at: at(7))
  let coordinator = AudioCoordinator(config: Config(dataDir: directory, bun: ""),
                                     initialStorage: (.local, store), meetingHistory: history)
  func tone(_ seconds: Double, _ strength: Double) -> [Float] {
    (0..<Int(16000 * seconds)).map { Float(sin(Double($0) * 0.25) * strength) }
  }
  // A single 8-second utterance spans [2.125, 6.125]. A global tap packet
  // arrived first, while the isolated meeting packet is the last to arrive.
  try coordinator.save(tone(1, 0.08), track: .sys, start: at(3), end: at(4), otherSpeechStart: nil)
  try coordinator.save(tone(2.125, 0.1) + tone(4, 0.3) + tone(1.875, 0.6), track: .mic,
                       start: at(0), end: at(8), otherSpeechStart: nil)
  try coordinator.save(tone(2, 0.4), track: .sys, start: at(3), end: at(5), otherSpeechStart: nil, systemApp: app)
  #expect(coordinator.shutdown())
  let reopened = try AudioStore(dataDirectory: directory, key: key)
  let all = try reopened.conversations()
  #expect(all.allSatisfy { $0.status == .closed })
  let meetings = all.filter(\.hasMeetingContext)
  let daily = all.filter { !$0.hasMeetingContext }
  #expect(meetings.count == 1)
  let call = try #require(meetings.first)
  #expect(call.meeting_apps == [app])
  #expect(call.segments.map(\.track) == [.mic, .sys])
  #expect(call.segments.allSatisfy(call.isMeeting))
  #expect(AudioPolicy.date(call.segments[0].t_start) == at(2.125))
  #expect(AudioPolicy.date(call.segments[0].t_end) == at(6.125))
  #expect(AudioPolicy.date(call.segments[1].t_end) == at(5))
  let decoded = try reopened.readSamples(call.segments[0].file, meta: call)
  #expect(decoded.count >= 63_000 && decoded.count < 66_000)
  #expect(abs(AudioPipeline.dbfs(Array(decoded[8000..<56000])) - AudioPipeline.dbfs(tone(3, 0.3))) < 1.5)
  #expect(daily.flatMap(\.segments).filter { $0.track == .sys }.count == 1)
  #expect(daily.flatMap(\.segments).filter { $0.track == .mic }.count == 2)
  #expect(daily.allSatisfy { $0.meeting_apps.isEmpty && $0.meeting_periods == [] })
  #expect(daily.allSatisfy { $0.segments.filter { $0.track == .mic }.count <= 1 })
}

@Test func meetingRoutesRequireTrustedInputAndNeverAdoptFreshPlayback() throws {
  let chat = "com.alibaba.DingTalkMac"
  let mic = MeetingProcess(id: 10, bundle: chat, input: true, output: false)
  let playback = MeetingProcess(id: 11, bundle: chat, input: false, output: true)
  let other = MeetingProcess(id: 22, bundle: "example.media", input: false, output: true)
  let web = MeetingProcess(id: 33, bundle: "com.apple.Safari", input: true, output: true)
  let anotherMeeting = MeetingProcess(id: 44, bundle: "us.zoom.xos", input: true, output: true)
  #expect(MeetingRoute.resolve([mic, other, web], continuing: nil) == nil)
  #expect(MeetingRoute.resolve([playback], continuing: nil) == nil)
  let call = try #require(MeetingRoute.resolve([mic, playback, web, other], continuing: nil))
  #expect(call.app == chat && call.processes == [11])
  let muted = try #require(MeetingRoute.resolve([playback, other], continuing: call))
  #expect(muted == call)
  #expect(MeetingRoute.resolve([.init(id: 10, bundle: chat, input: false, output: true)], continuing: call) == nil)
  let inputOnly = try #require(MeetingRoute.resolve([
    .init(id: 44, bundle: "us.zoom.xos", input: true, output: false)
  ], continuing: nil))
  #expect(inputOnly.processes == [44])
  #expect(MeetingRoute.resolve([.init(id: 44, bundle: "us.zoom.xos", input: false, output: true)], continuing: inputOnly) == nil)
  #expect(MeetingRoute.resolve([other], continuing: muted) == nil)
  let newPlayback = MeetingProcess(id: 55, bundle: chat, input: false, output: true)
  let overlap = try #require(MeetingRoute.resolve([playback, newPlayback], continuing: muted))
  #expect(overlap == muted)
  #expect(MeetingRoute.resolve([newPlayback], continuing: overlap) == nil)
  #expect(MeetingRoute.resolve([mic, playback, anotherMeeting], continuing: nil) == nil)
  #expect(MeetingRoute.resolve([anotherMeeting, other], continuing: nil)?.processes == [44])
}

@Test func sharedMeetingRouteCases() throws {
  struct Process: Decodable {
    let id: UInt32
    let app: String
    let input: Bool
    let output: Bool
  }
  struct Route: Decodable {
    let app: String
    let ids: [UInt32]

    init(from decoder: Decoder) throws {
      var values = try decoder.unkeyedContainer()
      app = try values.decode(String.self)
      ids = try values.decode([UInt32].self)
    }
  }
  struct Step: Decodable {
    let name: String
    let processes: [Process]
    let route: Route?
  }
  let apps = [
    "messenger": "com.alibaba.DingTalkMac", "meeting": "us.zoom.xos",
    "browser": "com.apple.Safari", "player": "example.player"
  ]
  let root = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  let data = try Data(contentsOf: root.appendingPathComponent("schema/fixtures/meeting-route.json"))
  for steps in try JSONDecoder().decode([[Step]].self, from: data) {
    var previous: MeetingRoute?
    for step in steps {
      let processes = try step.processes.map { process in
        MeetingProcess(id: process.id, bundle: try #require(apps[process.app]), input: process.input, output: process.output)
      }
      let route = MeetingRoute.resolve(processes, continuing: previous)
      #expect(route?.app == step.route.flatMap { apps[$0.app] }, "\(step.name)")
      #expect(route?.processes == step.route?.ids, "\(step.name)")
      previous = route
    }
  }
}

@Test func meetingProgressFollowsSavedSpeechAndYieldsToTheTranscript() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  let start = Calendar.current.startOfDay(for: Date()).addingTimeInterval(9 * 3600)
  let app = "com.tencent.wemeet"
  let samples = [Float](repeating: 0.1, count: 16_000)
  #expect(coordinator.meetingProgress().isEmpty)
  for track in [AudioTrack.sys, .mic] {
    try coordinator.save(samples, track: track, start: start, end: start.addingTimeInterval(1), otherSpeechStart: nil,
                         systemApp: app, at: start.addingTimeInterval(1), readMeetingMicrophone: { [app] })
  }
  let open = try #require(coordinator.meetingProgress().first)
  #expect(open.phase == .recording && open.bundleID == app)
  #expect(coordinator.meetingProgress().count == 1)
  try coordinator.save(samples, track: .mic, start: start.addingTimeInterval(80), end: start.addingTimeInterval(81),
                       otherSpeechStart: nil, at: start.addingTimeInterval(81), readMeetingMicrophone: { [] })
  let pending = try #require(coordinator.meetingProgress().first)
  #expect(pending.id == open.id && pending.phase == .pending)
  #expect(pending.visible(on: start, now: start, saved: []))
  #expect(!pending.visible(on: start, now: start, saved: [open.id]))
  #expect(!pending.visible(on: start.addingTimeInterval(86400), now: start, saved: []))
  var closed = try #require(store.conversations().first { $0.id == open.id })
  var complete = closed
  try complete.transition(to: .done, at: start)
  #expect(MeetingProgress(complete) == nil)
  for attempt in 1...3 {
    try closed.transition(to: .failed, at: start, error: "fixture")
    #expect(MeetingProgress(closed)?.phase == (attempt == 3 ? .failed : .retry))
  }
}

@Test(arguments: [false, true])
func purgeExclusionPersistsThroughQuietCloseAndCrash(interrupted: Bool) throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = SymmetricKey(size: .bits256)
  func open() throws -> AudioStore { try AudioStore(dataDirectory: root, key: key) }
  let store = try open()
  let start = Date().addingTimeInterval(-20)
  let end = start.addingTimeInterval(1), cutoff = end.addingTimeInterval(5)
  let file = "mic-0001.enc"
  var live = AudioMetadata(start: start)
  try store.capture([Float](repeating: 0.25, count: 16000), file: file, meta: live, start: start, end: end)
  live.segments = [.init(file: file, track: .mic, start: start, end: end, dbfs: -20)]
  try store.writeMetadata(live)
  #expect(try AudioCoordinator.protectCapture(&live, from: cutoff, in: store))
  #expect(try !AudioCoordinator.protectCapture(&live, from: cutoff, in: store))
  if interrupted { try open().recoverInterrupted() } else { _ = try AudioCoordinator.closeConversation(live, in: store) }
  let reopened = try open()
  var meta = try #require(reopened.conversations().first)
  try meta.transition(to: .done, at: cutoff.addingTimeInterval(100))
  try reopened.writeMetadata(meta)
  let retry = try open().cleanupForSync(now: Date(), retentionDays: 0, purgeBefore: cutoff)
  #expect(retry.purgeComplete && retry.deleted.isEmpty)
  #expect(try open().readSamples(file, meta: meta).contains { $0 != 0 })
  // Later transcription must not move the cleanup cutoff. A new purge can remove this recording.
  let next = try open().cleanupForSync(now: Date(), retentionDays: 0, purgeBefore: Date().addingTimeInterval(1))
  #expect(next.deleted == [live.id])
}
