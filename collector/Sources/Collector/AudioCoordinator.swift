import AppKit
import CryptoKit
import CollectorCore
import AudioStore

/// 音频状态只在 queue 上修改；菜单通过快照读取，不阻塞录音。
final class AudioCoordinator: @unchecked Sendable {
  let config: Config
  private let queue = DispatchQueue(label: "tacit.audio", qos: .utility)
  private static let captureQueueSlots = 20
  // The capture semaphore can hold 20 PCMBatcher batches of 512 ms each (10.24 seconds).
  private static let maximumMeetingBackfill: TimeInterval = Double(captureQueueSlots) * PCMBatcher().targetDuration
  private let slots = DispatchSemaphore(value: captureQueueSlots)
  private let snapshotLock = NSLock()
  private var snapshot: [String] = []
  private var shuttingDownState = false
  private var recoveringRecording = false
  private var activeDeviceObserver: MicrophoneDeviceObserver?
  private var trackedWorker: Process?
  private var isShuttingDown: Bool { snapshotLock.withLock { shuttingDownState } }
  private var store: AudioStore?
  private var audioRoute: HubBinding.Route?
  private var mic: Microphone?
  private var micGeneration = UUID()
  private var micSetting = UserDefaults.standard.string(forKey: "micDevice") ?? "builtin"
  private var inputDevices: [InputAudioDevice] = []
  private var defaultInput: UInt32?
  private var micStatus = "麦克风未录音"
  private var micFailure: String?
  private var lastMicStart = Date.distantPast
  private func ensureDeviceObserver() -> MicrophoneDeviceObserver? {
    snapshotLock.withLock {
      guard !shuttingDownState else { return nil }
      if let existing = activeDeviceObserver { return existing }
      let created = MicrophoneDeviceObserver(queue: queue) { [weak self] in
        self?.devicesChanged()
      }
      activeDeviceObserver = created
      return created
    }
  }
  private var tapStop: (() -> Void)?
  private var pipelines: [AudioTrack: AudioPipeline] = [:]
  private var current: AudioMetadata?
  private var boundary = ConversationBoundary()
  private var health = MicrophoneHealth()
  private var enabled = false
  private var generation = UUID()
  private var lastStart = Date.distantPast
  private var lastSync = Date.distantPast
  private var syncing = false
  private var worker: Process?
  private var lastWorker = Date.distantPast
  private var voiceHash: String?
  private var voiceChanged = false
  private var samplesRequested = false
  private var pendingSampleRefs: Set<String>?
  private var inspectionStore: (route: HubBinding.Route, storage: AudioStore)?
  private var workerFailureAt = Date.distantPast
  private var retentionDays: Int?
  private var recoveryPurge: Date?
  private var recoveryDeletes: [String] = []
  private var meetingHistory: MeetingMicrophoneHistory
  private var failure: String?
  private lazy var models = AudioModelDownload(config: config)
  private var lastMaintenance = Date.distantPast
  private var lastCleanup = Date.distantPast
  private var lastInitialize = Date.distantPast
  private let maintenance = BackgroundMaintenance()
  private var inventory: [AudioMetadata] = []
  private var inventoryRevision = 0
  private var maintenanceFailure: String?
  private var shuttingDown = false
  private var initialized = false
  private var sessionStarted = Date.distantPast

  private let startGuard: RecordingStartGuard
  private let deviceSession: HostDeviceSession?
  private let writeGate: RemoteSwitchWriteGate?
  private let diagnostics: Bool
  private var audioRecorder: OperationRecorder?
  private let openStore: (URL) throws -> AudioStore
  let initiallyBlocked: Bool
  init(config: Config, deviceSession: HostDeviceSession? = nil, writeGate: RemoteSwitchWriteGate? = nil,
       diagnostics: Bool = false, openStore: @escaping (URL) throws -> AudioStore = { try AudioStore(dataDirectory: $0) },
       initialStorage: (HubBinding.Route, AudioStore)? = nil, meetingHistory: MeetingMicrophoneHistory = .init()) {
    self.config = config
    self.deviceSession = deviceSession
    self.writeGate = writeGate
    self.diagnostics = diagnostics
    self.openStore = openStore
    self.meetingHistory = meetingHistory
    startGuard = RecordingStartGuard(dataDirectory: config.dataDir)
    initiallyBlocked = startGuard.blocked
    if initiallyBlocked {
      let notice = "上次开启录音时崩溃，已暂停录音"
      failure = notice; snapshot = [notice]
    }
    if let (route, storage) = initialStorage {
      adopt(route, storage: storage)
      initialized = true
    }
  }
  func allowManualStart() {
    queue.async { [self] in
      do { try startGuard.allowManualRetry(); failure = nil; lastStart = .distantPast; lastMicStart = .distantPast }
      catch { failure = "无法解除录音启动保护，请重启 Tacit 再试。" }
      publish()
    }
  }
  private var transcription = TranscriptionStatus(pending: 0, failed: 0)
  func transcriptionStatus() -> TranscriptionStatus {
    snapshotLock.lock(); defer { snapshotLock.unlock() }
    return transcription
  }
  func status() -> [String] { snapshotLock.lock(); defer { snapshotLock.unlock() }; return snapshot }
  private var quietLevels = MicrophoneLevelHistogram()
  /// 本次启动以来麦克风在没人说话时的音量分布，写进状态文件。
  func microphoneQuietLevels() -> MicrophoneLevelHistogram {
    snapshotLock.lock(); defer { snapshotLock.unlock() }
    return quietLevels
  }
  /// 在音频队列上调用：这一段送进 VAD 之前，麦克风那一路不在人声段里才计入。
  private func recordQuietLevel(_ dbfs: Double, duration: Double) {
    guard pipelines[.mic]?.speechActive != true else { return }
    snapshotLock.lock(); quietLevels.observe(dbfs: dbfs, duration: duration); snapshotLock.unlock()
  }
  func update(enabled: Bool, authorized: Bool? = nil) {
    guard !isShuttingDown else { return }
    queue.async { [self] in
      guard !shuttingDown else { return }
      let now = Date()
      if !enabled {
        // 先用已采到的会议上下文结束当前对话，再清空探针历史；停用不能继续读取新的系统输入。
        self.enabled = false; stop()
      }
      // 逐个读系统里所有音频进程的属性很贵（约 15ms/次）。没人说话且没有进行中的对话时不轮询。
      sampleMeetingMicrophone(enabled: enabled && !startGuard.blocked, at: now, read: microphoneInputBundles)
      if !initialized {
        // 从未开启过录音时不读钥匙串、不扫描音频目录；已初始化的历史维护仍按原节奏继续。
        guard enabled, !startGuard.blocked else { publish(); return }
        guard now.timeIntervalSince(lastInitialize) >= 60 else { return }
        do { try writeGate?.begin() } catch { return }
        defer { writeGate?.end() }
        lastInitialize = now
        do {
          let route = try config.hubRoute()
          let storage = try openStore(audioDirectory(for: route))
          try storage.recoverInterrupted()
          adopt(route, storage: storage)
          initialized = true
        } catch { failure = "音频存储不可用，请检查磁盘空间后重启 Tacit。"; publish(); return }
      }
      if let store, store.allowsRelisten != (authorized ?? enabled) {
        do {
          try store.setRelistenAllowed(authorized ?? enabled)
          lastMaintenance = .distantPast
        } catch { fputs("relisten_authorization_write_failed\n", stderr) }
      }
      if startGuard.blocked {
        self.enabled = false; stop()
        failure = "上次开启录音时崩溃，已暂停录音"; publish(); return
      }
      self.enabled = enabled
      if enabled && tapStop == nil && now.timeIntervalSince(lastStart) >= 60 { start() }
      else if enabled && tapStop != nil && mic == nil && now.timeIntervalSince(lastMicStart) >= 60 { rebuildMicrophone() }
      if enabled && tapStop != nil { models.prepareMusicTaggingIfNeeded(at: now) }
      if current != nil {
        // 给 VAD 的最短人声/静音窗口留 1 秒判定时间，避免第 60 秒附近的人声被提前切断。
        if boundary.shouldClose(at: now.addingTimeInterval(-1)), !pipelines.values.contains(where: { $0.speechActive }) { tryOperation { try close() } }
      }
      // 没收到回调也视作持续静音，覆盖权限被拒绝却没有错误的系统行为。
      if mic != nil, now.timeIntervalSince(sessionStarted) >= 600, healthLastFrame.map({ now.timeIntervalSince($0) >= 600 }) ?? true {
        health.observe(dbfs: -160, start: healthLastFrame ?? sessionStarted, end: now, enabled: true)
      }
      guard writeGate?.isPaused != true else { return }
      if now.timeIntervalSince(lastSync) >= 300 || shouldRunWorker(now) { sync() }
      // 对话结束、转写进程退出、同步删除后都会立即重新盘点；定时盘点只是兜底。逐个检查上千个对话目录
      // 每 30 秒一次曾占采集端空闲 CPU 约五分之一（2026-11-19 实测），所以只在转写进程运行、对话状态
      // 正被它改写时保持 30 秒，其余时间 10 分钟一次。
      if now.timeIntervalSince(lastMaintenance) >= (worker == nil ? 600 : 30) {
        // 保留期按天计，过期清理 10 分钟一次足够。
        let cleanupDays = worker == nil && now.timeIntervalSince(lastCleanup) >= 600 ? retentionDays : nil
        if refreshInventory(retentionDays: cleanupDays) {
          lastMaintenance = now
          if cleanupDays != nil { lastCleanup = now }
        }
        publish()
      }
    }
  }
  private func audioDirectory(for route: HubBinding.Route) -> URL {
    guard let remote = route.remote else { return config.dataDir }
    return config.dataDir.appendingPathComponent(remote.dir, isDirectory: true)
      .appendingPathComponent("audio-generation-\(route.generation)", isDirectory: true)
  }

  /// The app clears read caches of a replaced root through this.
  var segmentCutInstalled: @Sendable (String) -> Void = { _ in }
  /// The storage of the current route, for the cut sync. Never call it on the audio queue.
  func segmentCutStore() -> AudioStore? { queue.sync { store } }
  private func adopt(_ route: HubBinding.Route, storage: AudioStore) {
    // Ahead of every scan, upload and worker launch that the queue runs after this block.
    let installed = segmentCutInstalled
    queue.async { SegmentCutSync.recover(storage, installed: installed) }
    store = storage
    audioRoute = route
    audioRecorder = nil
    lastSync = .distantPast
    lastMaintenance = .distantPast
    lastCleanup = .distantPast
    voiceHash = nil
    voiceChanged = false
    samplesRequested = false
    pendingSampleRefs = nil
    inspectionStore = nil
    let previousRetention = retentionDays
    retentionDays = nil
    recoveryPurge = nil; recoveryDeletes = []
    closedScan.invalidate()
    pendingScan.invalidate()
    inventory = []
    inventoryRevision += 1
    let state = savedAudioState(in: audioDirectory(for: route))
    voiceHash = state?["voice_hash"] as? String
    voiceChanged = state?["voice_changed"] as? Bool ?? false
    lastWorker = AudioPolicy.date(state?["last_worker"] as? String) ?? .distantPast
    retentionDays = Self.retention(in: state)
    if route.remote != nil {
      let checkpoint = try? DiskRemoteSwitchPersistence(directory: config.dataDir).checkpoint()
      let savedAtSwitch = checkpoint.flatMap { $0.remote.route == route ? $0.local.audioRetentionDays : nil }
        .flatMap { (0...365).contains($0) ? $0 : nil }
      retentionDays = retentionDays ?? savedAtSwitch ?? previousRetention ?? Self.retention(in: savedAudioState(in: config.dataDir))
    }
  }

  private func savedAudioState(in directory: URL) -> [String: Any]? {
    guard let bytes = try? Data(contentsOf: directory.appendingPathComponent("collector-audio-state.json")) else { return nil }
    return (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any]
  }

  private static func retention(in state: [String: Any]?) -> Int? {
    guard let days = state?["retention_days"] as? Int, (0...365).contains(days) else { return nil }
    return days
  }

  func isSettledForSwitch() async -> Bool {
    await withCheckedContinuation { continuation in
      queue.async { [self] in
        continuation.resume(returning: !syncing && worker == nil && !maintenance.isRunning)
      }
    }
  }

  /// Drain buffered VAD samples into the outgoing conversation, then keep capture on the same
  /// queue through publication so no sample can reopen the outgoing conversation afterwards.
  func publishSwitch(to route: HubBinding.Route, commit: () throws -> Void) throws {
    try queue.sync {
      guard initialized else { try commit(); return }
      guard !syncing, worker == nil, !maintenance.isRunning else { throw RemoteSwitch.Failure.busy }
      let storage = try openStore(audioDirectory(for: route))
      try storage.recoverInterrupted()
      for pipeline in pipelines.values { try pipeline.finishForHubSwitch() }
      try close()
      try commit()
      adopt(route, storage: storage)
      publish()
    }
  }

  private var healthLastFrame: Date?

  /// 在有限时间内停止录音、设备监听、转写子进程和后台盘点，避免 CoreAudio 或磁盘扫描把主线程无限卡死在退出路径。
  @discardableResult
  func shutdown(timeout: TimeInterval = 2.5) -> Bool {
    let deadline = Date().addingTimeInterval(max(0, timeout))
    let observer = snapshotLock.withLock { () -> MicrophoneDeviceObserver? in
      shuttingDownState = true
      let current = activeDeviceObserver
      activeDeviceObserver = nil
      return current
    }
    var observerDone: DispatchSemaphore?
    if let observer {
      let done = DispatchSemaphore(value: 0)
      observerDone = done
      // 不在 AudioCoordinator.queue 也不在主线程上同步移除监听，防止 CoreAudio HAL 死锁或卡死拖住退出。
      DispatchQueue.global(qos: .userInitiated).async {
        observer.stop()
        done.signal()
      }
    }

    let stopped = DispatchSemaphore(value: 0)
    queue.async { [self] in
      shuttingDown = true
      stop()
      enabled = false
      terminateProcess(worker, until: deadline)
      stopped.signal()
    }
    let stoppedInTime = stopped.wait(timeout: .now() + max(0, deadline.timeIntervalSinceNow)) == .success
    if !stoppedInTime {
      let activeWorker = snapshotLock.withLock { trackedWorker }
      terminateProcess(activeWorker, until: Date().addingTimeInterval(0.2))
      return false
    }

    guard maintenance.drain(timeout: max(0, deadline.timeIntervalSinceNow)) else { return false }

    let drained = DispatchSemaphore(value: 0)
    queue.async { drained.signal() }
    let drainedInTime = drained.wait(timeout: .now() + max(0, deadline.timeIntervalSinceNow)) == .success
    if let observerDone {
      _ = observerDone.wait(timeout: .now() + max(0, deadline.timeIntervalSinceNow))
    }
    return drainedInTime
  }

  private func terminateProcess(_ process: Process?, until deadline: Date) {
    guard let process, process.isRunning else { return }
    process.terminate()
    while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
    if process.isRunning { kill(process.processIdentifier, SIGKILL) }
  }
  private func start() {
    lastStart = Date()
    let model = config.dataDir.appendingPathComponent("models/silero_vad.onnx").path
    guard models.ready else {
      // 第一次开启录音才下载；下载完让下一轮状态检查立即开始录音，失败则 60 秒后随下一次启动重试。
      failure = L10n.Settings.downloadingSpeechModel(lang: .zh)
      models.start { [weak self] ok in
        guard let self else { return }
        self.queue.async {
          if ok { self.failure = nil; self.lastStart = .distantPast } else { self.failure = self.models.lastFailure }
          self.publish()
        }
      }
      publish(); return
    }
    guard #available(macOS 14.2, *) else { failure = "系统声音录音需要 macOS 14.2 或更新版本"; publish(); return }
    do {
      try startGuard.attempt {
        generation = UUID(); let session = generation
        pipelines[.sys] = try AudioPipeline(modelPath: model, emit: { [weak self] samples, start, end in
          guard let self else { return }
          try self.save(samples, track: .sys, start: start, end: end,
                        otherSpeechStart: self.pipelines[.mic]?.activeSpeechStart)
        }, level: { _, _, _ in })
        rebuildMicrophone()
        let tap = SystemTap(buffer: captureBuffer(.sys, session: session)); tapStop = { tap.stop() }
        try tap.start()
        failure = nil
      }
    } catch { failure = "录音启动失败，请检查麦克风权限和输入设备。"; stop() }
    publish()
  }
  /// 每路分别标记代次，设备切换后丢弃旧麦克风排队中的帧，不影响系统声音。
  private func captureBuffer(_ track: AudioTrack, session: UUID) -> CaptureBuffer {
    CaptureBuffer(receive: { [weak self] samples, rate, host in
      guard let self else { return }
      guard self.slots.wait(timeout: .now()) == .success else {
        self.inputFailure("音频处理跟不上，已停止该路录音", track: track, session: session); return
      }
      self.queue.async {
        let cpu = CPUMeter.now(); defer { CPUMeter.add("audio.pipeline", since: cpu) }
        defer { self.slots.signal() }
        guard self.enabled, self.isCurrent(track, session: session) else { return }
        do { try self.pipelines[track]?.accept(samples, rate: rate, host: host) }
        catch {
          if track == .mic { self.micFailure = "麦克风处理失败，已停止录音。"; self.stopMicrophone() }
          else { self.failure = "音频处理失败，已停止录音。"; self.stop() }
          self.publish()
        }
      }
    }, failure: { [weak self] text in self?.inputFailure(text, track: track, session: session) })
  }
  private func isCurrent(_ track: AudioTrack, session: UUID) -> Bool {
    (track == .mic ? micGeneration : generation) == session
  }
  private func inputFailure(_ text: String, track: AudioTrack, session: UUID) {
    queue.async { [weak self] in
      guard let self, self.isCurrent(track, session: session) else { return }
      if track == .mic { self.micFailure = text; self.stopMicrophone() }
      else { self.failure = text; self.stop() }
      self.publish()
    }
  }
  func selectMicrophone(_ setting: String) {
    guard !isShuttingDown else { return }
    queue.async { [self] in
      guard !shuttingDown else { return }
      UserDefaults.standard.set(setting, forKey: "micDevice")
      micSetting = setting
      if enabled && tapStop != nil { rebuildMicrophone() }
      else {
        do { try ensureDeviceObserver()?.observe(systemDefault: micSetting == "system") }
        catch { micFailure = "无法监听麦克风设备的变化。" }
      }
      publish()
    }
  }
  private func devicesChanged() {
    guard !shuttingDown, !isShuttingDown else { return }
    do {
      let devices = try MicrophoneDevices.inputs()
      let defaultDevice = micSetting == "system" ? MicrophoneDevices.defaultInput() : nil
      // process tap 的 aggregate device 也会触发设备列表事件；输入列表没变就不重建。
      guard devices != inputDevices || defaultDevice != defaultInput else { return }
      inputDevices = devices; defaultInput = defaultDevice
      if enabled && tapStop != nil { rebuildMicrophone() }
      publish()
    } catch { micFailure = "读不到麦克风设备列表。"; publish() }
  }
  private func stopMicrophone() {
    micGeneration = UUID(); mic?.stop(); mic = nil
    if let pipeline = pipelines.removeValue(forKey: .mic) { tryOperation { try pipeline.flush() } }
    health.reset(); healthLastFrame = nil; micStatus = "麦克风未录音"
  }
  private func rebuildMicrophone() {
    stopMicrophone(); lastMicStart = Date(); micFailure = nil
    do {
      try ensureDeviceObserver()?.observe(systemDefault: micSetting == "system")
      inputDevices = try MicrophoneDevices.inputs()
      defaultInput = micSetting == "system" ? MicrophoneDevices.defaultInput() : nil
      let selection = MicrophoneSelection.resolve(devices: inputDevices.map(\.descriptor), setting: micSetting)
      guard let device = selection.inputID(devices: inputDevices.reduce(into: [:]) { $0[$1.uid] = $1.id },
                                          defaultInput: { self.defaultInput }) else {
        throw AudioCaptureError(selection.notice ?? "没有可用的系统默认输入")
      }
      try startGuard.attempt {
        let model = config.dataDir.appendingPathComponent("models/silero_vad.onnx").path
        pipelines[.mic] = try AudioPipeline(modelPath: model, emit: { [weak self] samples, start, end in
          guard let self else { return }
          try self.save(samples, track: .mic, start: start, end: end,
                        otherSpeechStart: self.pipelines[.sys]?.activeSpeechStart)
        }, level: { [weak self] dbfs, start, end in
          self?.health.observe(dbfs: dbfs, start: start, end: end, enabled: true); self?.healthLastFrame = end
          LiveAudioLevel.shared.push(dbfs: dbfs, speaking: self?.pipelines[.mic]?.speechActive == true)
          self?.recordQuietLevel(dbfs, duration: end.timeIntervalSince(start))
        })
        sessionStarted = Date()
        let microphone = Microphone(buffer: captureBuffer(.mic, session: micGeneration), device: device)
        mic = microphone
        try microphone.start()
        let actualName = inputDevices.first { $0.id == microphone.actualDevice }?.name ?? "系统默认输入"
        micStatus = "麦克风：\(actualName)"
        if let notice = selection.notice { micStatus += " · \(notice)" }
      }
    } catch {
      stopMicrophone(); micFailure = "麦克风启动失败，请检查麦克风权限和输入设备。"
    }
    publish()
  }
  private func stop() {
    guard mic != nil || !pipelines.isEmpty || current != nil else { return }
    generation = UUID(); stopMicrophone(); tapStop?(); tapStop = nil
    for pipeline in pipelines.values { tryOperation { try pipeline.flush() } }
    tryOperation { try close() }
    pipelines = [:]; health.reset(); healthLastFrame = nil
    publish()
  }
  func save(_ samples: [Float], track: AudioTrack, start: Date, end: Date, otherSpeechStart: Date?,
            at time: Date? = nil, readMeetingMicrophone: (() -> Set<String>)? = nil) throws {
    guard let store else { return }
    // 另一条轨道还没吐出的人声也按 VAD 认出的实际起点参与分场。
    let earliest = min(start, otherSpeechStart ?? start)
    if boundary.shouldClose(at: earliest) { try close() }
    if current == nil {
      var meta = AudioMetadata(start: start)
      meta.meeting_periods = []
      try store.writeMetadata(meta); current = meta
    }
    var meta = current!
    if start < AudioPolicy.date(meta.t_start)! {
      let old = meta
      meta.t_start = LocalTime.iso(start)
      try store.moveOpenConversation(from: old, to: meta)
      current = meta
    }
    let file = String(format: "%@-%04d.enc", track.rawValue, meta.segments.filter { $0.track == track }.count + 1)
    try store.capture(samples, file: file, meta: meta, start: start, end: end)
    meta.segments.append(AudioSegment(file: file, track: track, start: start, end: end, dbfs: AudioPipeline.dbfs(samples)))
    let now = time ?? Date()
    let read = readMeetingMicrophone ?? (enabled && !startGuard.blocked ? microphoneInputBundles : nil)
    if let read {
      let withinBacklog = end <= now && now <= end.addingTimeInterval(Self.maximumMeetingBackfill)
      meetingHistory.observe(inputBundles: read(), at: now, covering: withinBacklog ? end : nil)
    }
    updateMeetingPeriods(in: &meta, through: max(boundary.lastSpeechEnd ?? end, end))
    meta.updated_at = LocalTime.iso(now)
    try store.writeMetadata(meta); current = meta
    _ = boundary.observe(start: start, end: end)
  }

  func sampleMeetingMicrophone(enabled: Bool, at now: Date, read: () -> Set<String>) {
    let speaking = pipelines.values.contains { $0.speechActive }
    guard meetingHistory.sample(enabled: enabled, active: current != nil, speaking: speaking, at: now, read: read),
          let store, let current, let end = boundary.lastSpeechEnd else { return }
    var meta = current
    updateMeetingPeriods(in: &meta, through: end)
    guard meta.meeting_periods != current.meeting_periods else { return }
    // Crash recovery can only use observations written to disk before the interruption.
    tryOperation { try store.writeMetadata(meta); self.current = meta }
  }

  private func updateMeetingPeriods(in meta: inout AudioMetadata, through end: Date) {
    // Match isMeeting's exclusive end, including when a backfill starts at the exact speech end.
    let end = Date(timeIntervalSince1970: floor(end.timeIntervalSince1970) + 1)
    let periods = meetingHistory.periods(since: AudioPolicy.date(meta.t_start)!, through: end, including: meta.meeting_periods ?? [])
      // Persist only coverage through the last segment, so continued input during silence does not keep rewriting metadata.
      .map { MeetingMicrophonePeriod(app: $0.app, start: $0.start, end: min($0.end, end)) }
    meta.meeting_periods = periods
    meta.meeting_apps = Set(periods.map(\.app)).sorted()
  }
  private func close() throws {
    guard var current, let store else { return }
    if let end = boundary.lastSpeechEnd { updateMeetingPeriods(in: &current, through: end) }
    let meta = try Self.closeConversation(current, in: store)
    audioRecorder?.trace(.transcription, subject: meta.id).queued()
    self.current = nil
    boundary.reset()
    inventory.removeAll { $0.id == meta.id }; inventory.append(meta)
    inventoryRevision += 1; lastMaintenance = .distantPast
    closedScan.invalidate()
  }
  static func closeConversation(_ current: AudioMetadata, in store: AudioStore) throws -> AudioMetadata {
    var meta = current
    let end = meta.segments.compactMap { AudioPolicy.date($0.t_end) }.max() ?? AudioPolicy.date(meta.t_start)!
    meta.t_end = LocalTime.iso(end)
    try meta.transition(to: .closed, at: Date())
    try store.writeMetadata(meta)
    return meta
  }

  private func tryOperation(_ operation: () throws -> Void) {
    do { try operation() } catch { failure = "音频存储操作失败。" }
  }
  private func shouldRunWorker(_ now: Date) -> Bool {
    guard !shuttingDown, writeGate?.isPaused != true, !maintenance.isRunning, worker == nil, now.timeIntervalSince(workerFailureAt) >= 60, FileManager.default.isExecutableFile(atPath: workerURL.path) else { return false }
    if voiceChanged { return true }
    // 本函数每秒被调用，扫描全部 meta.json 会拖慢音频队列导致丢帧停录；磁盘扫描最多每分钟一次，其间沿用上次结论。
    // 对话一结束就转写，不再等上次启动满 10 分钟（2026-11-12：处理半小时对话只要 40 秒，延迟几乎全是这段等待）。
    // 转写进程异常退出后仍隔 10 分钟，免得卡在同一段对话上反复启动。
    if now.timeIntervalSince(workerCrashedAt) >= 600,
       closedScan.check(at: now, scan: { inventory.contains { $0.status == .closed || ($0.status == .waiting_me && $0.hasMeetingContext) } }) { return true }
    if now.timeIntervalSince(lastWorker) >= 60, now.timeIntervalSince(workerCrashedAt) >= 600,
       store?.allowsRelisten == true, current == nil,
       inventory.contains(where: {
         guard $0.status == .done, let index = $0.relisten else { return false }
         return (!index.initialSent && !index.initiallyCollapsed.isEmpty) ||
           index.lastSpeech.map { now.timeIntervalSince($0) >= AudioRelistenIndex.quietSeconds } == true
       }) { return true }
    guard now.timeIntervalSince(lastWorker) >= 600 else { return false }
    // hub 要试听样本时也要跑一次，否则新声音要等下一段对话录完才有样本。
    if samplesRequested { return true }
    return pendingScan.check(at: now) {
      // 旧对话还没按当前规则重认完（转写进程做完会留下标记文件）时也要启动。
      if let root = store?.root, !FileManager.default.fileExists(atPath: root.appendingPathComponent(WorkerLogic.relabelMarker).path) { return true }
      return inventory.contains { $0.status == .failed && ($0.attempts ?? 0) < 3 }
    }
  }
  private var closedScan = PendingWorkScan()
  private var pendingScan = PendingWorkScan()
  private var workerCrashedAt = Date.distantPast
  private static let workerLaunchFailure = "转写程序启动失败"
  private var workerURL: URL { Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/ra-audio-worker") }
  private func request(path: String, route: HubBinding.Route, body: [String: Any]? = nil, completion: @escaping (Data?) -> Void) {
    guard route.remote == nil, (try? config.hubRoute()) == route, let token = config.token else { completion(nil); return }
    var components = URLComponents(url: config.hubURL, resolvingAgainstBaseURL: false)!
    components.path = path
    if body == nil { components.queryItems = [URLQueryItem(name: "device", value: config.device)] }
    var request = URLRequest(url: components.url!); request.timeoutInterval = 20
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    if let body { request.httpMethod = "POST"; request.setValue("application/json", forHTTPHeaderField: "Content-Type"); request.httpBody = try? JSONSerialization.data(withJSONObject: body) }
    URLSession.shared.dataTask(with: request) { data, response, error in
      completion(error == nil && (response as? HTTPURLResponse)?.statusCode == 200 ? data : nil)
    }.resume()
  }
  private func sync() {
    guard !shuttingDown, !syncing, let route = audioRoute, (try? config.hubRoute()) == route else { return }
    do { try writeGate?.begin() } catch { return }
    syncing = true; lastSync = Date()
    requestAudioSync(on: route, reply: syncReplyHandler(on: route))
  }

  private func requestAudioSync(on route: HubBinding.Route, reply: @escaping (Data?, String?) -> Void) {
    if let deviceSession {
      Task { [weak self] in
        do {
          if let connection = try await deviceSession.connection(for: route),
             let response = try await deviceSession.send(op: "audio.sync", body: [:], on: route) {
            reply(response.bodyData, connection.deviceID)
            return
          }
        } catch DeviceClientError.deviceRemoved {
          // 401 已由 HostDeviceSession 撤下 collector-link.json，下面回落到旧 HTTP 接口。
        } catch {
          reply(nil, nil)
          return
        }
        guard let self else { reply(nil, nil); return }
        self.request(path: "/v1/audio/sync", route: route) { reply($0, nil) }
      }
      return
    }
    request(path: "/v1/audio/sync", route: route) { reply($0, nil) }
  }

  /// Takes ownership of the sync lease until the reply is applied or dropped.
  func syncReplyHandler(on route: HubBinding.Route) -> (Data?, String?) -> Void {
    { [weak self, writeGate] data, deviceID in
      guard let self else { writeGate?.end(); return }
      self.handleSyncReply(data, deviceID: deviceID, on: route)
    }
  }
  private func sendSyncAck(deleted: [String], purgedAt: String?, deviceID: String?, on route: HubBinding.Route) {
    guard !shuttingDown, (try? config.hubRoute()) == route else { return }
    do { try writeGate?.begin() } catch { return }
    if deviceID != nil, let deviceSession {
      var body: [String: DeviceJSON] = ["deleted": .array(deleted.map(DeviceJSON.string))]
      if let purgedAt { body["purged_at"] = .string(purgedAt) }
      Task { [writeGate] in
        defer { writeGate?.end() }
        _ = try? await deviceSession.send(op: "audio.sync.ack", body: body, on: route)
      }
      return
    }
    var ack: [String: Any] = ["device": config.device, "deleted": deleted]
    if let purgedAt { ack["purged_at"] = purgedAt }
    request(path: "/v1/audio/sync/ack", route: route, body: ack) { [writeGate] _ in writeGate?.end() }
  }
  private func handleSyncReply(_ data: Data?, deviceID: String?, on route: HubBinding.Route) {
    queue.async { [weak self, writeGate] in
      defer { writeGate?.end() }
      guard let self else { return }
      defer { self.syncing = false; self.publish() }
      guard (try? self.config.hubRoute()) == route, self.audioRoute == route, let data, let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let days = reply["retention_days"] as? Int, (0...365).contains(days),
            let deleting = reply["delete_conversations"] as? [String] else { return }
      if self.diagnostics, let store = self.store {
        self.audioRecorder = OperationPublishing.audioRecorder(config: self.config, route: route, deviceID: deviceID, store: store)
      }
      do {
        self.retentionDays = days
        self.recoveryPurge = AudioPolicy.date(reply["purge_before"] as? String)
        self.recoveryDeletes = deleting
        if let voice = reply["voiceprint"] as? [String: Any] {
          let canonical = try JSONSerialization.data(withJSONObject: voice, options: .sortedKeys)
          let hash = SHA256.hash(data: canonical).map { String(format: "%02x", $0) }.joined()
          if hash != self.voiceHash { self.voiceChanged = true; self.voiceHash = hash }
        } else { self.voiceHash = nil }
        self.pendingSampleRefs = Self.sampleRefs(in: reply)
        self.samplesRequested = !((reply["sample_requests"] as? [Any]) ?? []).isEmpty
        self.persistState()
        // worker 持有 closed 对话期间不删除，待它退出后再执行并 ack。
        guard self.worker == nil, self.writeGate?.isPaused != true else { return }
        let purgeText = reply["purge_before"] as? String
        let purge = AudioPolicy.date(purgeText)
        if purgeText != nil && purge == nil { throw AudioError.invalidMetadata }
        // 没有要删的对话时不扫描：保留期清理和盘点由定时维护负责，每 5 分钟同步一次不必再扫两遍目录。
        if purgeText == nil && deleting.isEmpty {
          if self.shouldRunWorker(Date()) { self.launchWorker(deviceID: deviceID, on: route) }
          self.persistState(); return
        }
        guard !self.maintenance.isRunning, let store = self.store else { self.lastSync = .distantPast; return }
        let revision = self.inventoryRevision
        let started = self.performMaintenance(operation: {
          let deleted = try store.cleanup(now: Date(), retentionDays: days, purgeBefore: purge, deleting: deleting,
                                          preservingPending: route.remote != nil)
          return (deleted, try store.conversations(readOnly: true))
        }, completion: { result in
          do {
            let (deleted, all) = try result.get()
            self.maintenanceFailure = nil; self.acceptInventory(all, revision: revision)
            if !self.shuttingDown && (purgeText != nil || !deleting.isEmpty) {
              self.sendSyncAck(deleted: deleting.filter { deleted.contains($0) }, purgedAt: purgeText, deviceID: deviceID, on: route)
            }
            if self.shouldRunWorker(Date()) { self.launchWorker(deviceID: deviceID, on: route) }
            self.persistState(); self.publish()
          } catch { self.maintenanceFailure = "音频同步清理失败"; self.lastSync = .distantPast }
        })
        if !started { self.lastSync = .distantPast }
      } catch { self.failure = "音频同步清理失败。" }
    }
  }
  private func launchWorker(deviceID: String? = nil, on route: HubBinding.Route,
                            refinement: String? = nil, recovery: RecordingRecoveryRequest? = nil, storage: AudioStore? = nil,
                            completion: ((Result<Void, Error>) -> Void)? = nil) {
    guard (try? config.hubRoute()) == route, let store = storage ?? store,
          route.remote == nil || deviceID != nil else {
      completion?(.failure(RecordingRecoveryError.unavailable)); return
    }
    do { try writeGate?.begin() } catch { completion?(.failure(error)); return }
    let dataDirectory = store.root.deletingLastPathComponent()
    let process = Process(); process.executableURL = URL(fileURLWithPath: "/usr/sbin/taskpolicy")
    var env = ProcessInfo.processInfo.environment; env["RA_DATA_DIR"] = config.dataDir.path; process.environment = env
    var proxyPipes: (input: Pipe, output: Pipe, deviceID: String, session: HostDeviceSession)?
    if let deviceID, let deviceSession {
      let inPipe = Pipe(), outPipe = Pipe()
      process.arguments = ["-b", workerURL.path, "--data-dir", dataDirectory.path, "--device", deviceID, "--transport", "stdio"]
      if route.remote != nil {
        process.arguments? += ["--models", config.dataDir.appendingPathComponent("models").path, "--remote-delivery", "yes"]
      }
      process.standardInput = inPipe
      process.standardOutput = outPipe
      process.standardError = FileHandle.standardError
      proxyPipes = (inPipe, outPipe, deviceID, deviceSession)
    } else {
      process.arguments = ["-b", workerURL.path, "--data-dir", config.dataDir.path, "--device", config.device, "--hub", config.hubURL.absoluteString]
      // 系统库也能往这个流输出，转写退出原因和积压量通过诊断日志及状态文件记录。
      process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.standardError  // worker 只写固定标签和计数，跟随主进程进 collector.log
    }
    if let refinement { process.arguments? += ["--refine", refinement] }
    if let recovery { process.arguments? += ["--retry", recovery.locator] }
    let recorder = diagnostics ? OperationPublishing.audioRecorder(config: config, route: route, deviceID: deviceID, store: store) : nil
    let subject = OperationRecorder.id()
    let launch = recorder?.trace(.transcription, subject: subject)
    if let recorder {
      env["RA_OPERATION_SCOPE"] = recorder.scope
      env["RA_OPERATION_WORKER"] = subject
      process.environment = env
    }
    launch?.queued()
    launch?.record(.state, .running, .init(status: .claimed))
    let started = Date()
    process.terminationHandler = { [weak self, writeGate] p in
      defer { writeGate?.end() }
      let crashed = p.terminationReason == .uncaughtSignal
      let ok = p.terminationStatus == 0 && !crashed
      launch?.record(.result, ok ? .succeeded : (crashed ? .abandoned : .failed),
                     .init(status: crashed ? .interrupted : nil, duration: Date().timeIntervalSince(started),
                           code: crashed ? .interrupted : (ok ? nil : .unknown)))
      if p.terminationStatus != 0, recovery == nil || crashed {
        DiagnosticLog.shared.record(.audioWorkerExit(status: p.terminationStatus, reason: crashed ? .signal : .exit))
      }
      if let recovery { store.discardRecoveryRequest(recovery.locator) }
      guard let self else { completion?(.failure(RecordingRecoveryError.unavailable)); return }
      self.queue.async {
        self.worker = nil
        self.snapshotLock.withLock { if self.trackedWorker === p { self.trackedWorker = nil } }
        self.inventoryRevision += 1; self.lastMaintenance = .distantPast; self.lastSync = .distantPast; self.closedScan.invalidate(); self.pendingScan.invalidate()
        if crashed, recovery == nil, refinement == nil { self.workerCrashedAt = Date() }
        completion?(Self.recoveryResult(reason: p.terminationReason, status: p.terminationStatus))
      }
    }
    if let recovery {
      do { try store.saveRecoveryRequest(recovery) }
      catch {
        store.discardRecoveryRequest(recovery.locator)
        launch?.record(.result, .failed, .init(code: .storage))
        writeGate?.end()
        completion?(.failure(RecordingRecoveryError.expired))
        return
      }
    }
    do {
      try process.run(); worker = process
      launch?.record(.state, .running, .init(status: .processing))
      snapshotLock.withLock { trackedWorker = process }
      if refinement == nil, recovery == nil { lastWorker = Date(); voiceChanged = false }
      if let proxy = proxyPipes {
        try? proxy.input.fileHandleForReading.close()
        try? proxy.output.fileHandleForWriting.close()
        let readHandle = proxy.output.fileHandleForReading
        let writeHandle = proxy.input.fileHandleForWriting
        let channel = StdioLineChannel(readFD: readHandle.fileDescriptor, writeFD: writeHandle.fileDescriptor)
        Task.detached(priority: .utility) { [writeGate] in
          defer {
            try? readHandle.close()
            try? writeHandle.close()
          }
          await AudioProxy.serve(channel: channel, deviceID: proxy.deviceID) { op, body in
            try writeGate?.begin()
            defer { writeGate?.end() }
            guard let reply = try await proxy.session.send(op: op, body: body, on: route, diagnosticScope: recorder?.scope) else {
              throw DeviceClientError.deviceRemoved(message: nil)
            }
            return reply
          }
        }
      }
      if failure?.hasPrefix(Self.workerLaunchFailure) == true { failure = nil }
    } catch {
      writeGate?.end()
      if let recovery { store.discardRecoveryRequest(recovery.locator) }
      completion?(.failure(error))
      launch?.record(.result, .failed, .init(code: .unknown))
      DiagnosticLog.shared.record(.audioWorkerLaunchFailed)
      failure = "\(Self.workerLaunchFailure)，请重新安装 Tacit。"
      workerFailureAt = Date()
    }
  }
  static func recoveryResult(reason: Process.TerminationReason, status: Int32) -> Result<Void, Error> {
    guard reason == .exit else { return .failure(RecordingRecoveryError.unavailable) }
    switch status {
    case 0: return .success(())
    case 10: return .failure(RecordingRecoveryError.expired)
    case 11: return .failure(RecordingRecoveryError.noSpeech)
    case 12: return .failure(RecordingRecoveryError.pending)
    case 13: return .failure(AudioError.busy)
    case 14: return .failure(RecordingRecoveryError.unconfirmedSelection)
    case 15: return .failure(RefinementError.partial)
    default: return .failure(RecordingRecoveryError.unavailable)
    }
  }

  struct RecoveryDay: Sendable {
    let route: HubBinding.Route
    let recordings: [RecoverableRecording]
  }

  func recoverableRecordings(from: Date, to: Date) async throws -> RecoveryDay {
    let catalog = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(RecoveryDay, RecoveryPolicy), Error>) in
      queue.async { [self] in
        do {
          let route = try config.hubRoute()
          let directory = audioDirectory(for: route)
          let storage = cleanupStore(on: route)
          let days = (audioRoute == route ? retentionDays : nil) ?? Self.retention(in: savedAudioState(in: directory)) ?? 7
          let cached = RecoveryPolicy(days: days, purge: audioRoute == route ? recoveryPurge : nil,
                                      deleting: audioRoute == route ? recoveryDeletes : [], device: nil)
          let started = performMaintenance(operation: {
            let storage = try storage ?? AudioStore.openExisting(dataDirectory: directory, allowLegacyKey: false)
            let recordings = try storage?.recoverableRecordings(from: from, to: to, retentionDays: 0,
                                                               purgeBefore: nil, deleting: []) ?? []
            return (storage, recordings)
          }, completion: { result in
            do {
              let (storage, recordings) = try result.get()
              guard try self.config.hubRoute() == route else { throw RecordingRecoveryError.expired }
              if let storage, self.audioRoute != route { self.inspectionStore = (route, storage) }
              continuation.resume(returning: (.init(route: route, recordings: recordings), cached))
            } catch { continuation.resume(throwing: error) }
          })
          if !started { continuation.resume(throwing: AudioError.busy) }
        } catch { continuation.resume(throwing: error) }
      }
    }
    let (found, cached) = catalog
    guard !found.recordings.isEmpty else { return found }
    let policy = (try? await recoveryPolicy(on: found.route)) ?? cached
    guard (try? config.hubRoute()) == found.route else { throw RecordingRecoveryError.expired }
    return .init(route: found.route, recordings: found.recordings.filter {
      !policy.deleting.contains($0.id) && policy.permits(end: $0.end)
    })
  }

  func playRecovery(_ request: RecordingRecoveryRequest, on route: HubBinding.Route) async throws -> Data {
    let policy = try await recoveryPolicy(on: route)
    return try await withCheckedThrowingContinuation { continuation in
      queue.async { [self] in
        guard (try? config.hubRoute()) == route, let storage = cleanupStore(on: route),
              request.clips.count == 1 else {
          continuation.resume(throwing: RecordingRecoveryError.expired); return
        }
        let started = performMaintenance(operation: {
          let lease = try storage.lockWorker()
          defer { lease.releaseWorkerLock() }
          let (meta, clip) = try storage.resolveRecoveryPlayback(request)
          try policy.check(meta)
          return try WorkerLogic.wav(storage.readSamples(clip.id, meta: meta, selected: clip))
        }, completion: { result in
          guard (try? self.config.hubRoute()) == route else {
            continuation.resume(throwing: RecordingRecoveryError.expired); return
          }
          continuation.resume(with: result)
        })
        if !started { continuation.resume(throwing: AudioError.busy) }
      }
    }
  }

  enum RefinementError: Error { case partial }

  func refineRecording(_ roots: [String], quality: TranscriptionQuality, on route: HubBinding.Route) async throws {
    guard quality != .fast, !roots.isEmpty, roots.allSatisfy(AudioPolicy.validID),
          (try? config.hubRoute()) == route else { throw RecordingRecoveryError.unavailable }
    try snapshotLock.withLock {
      guard !shuttingDownState else { throw RecordingRecoveryError.unavailable }
      guard !recoveringRecording else { throw AudioError.busy }
      recoveringRecording = true
    }
    defer { snapshotLock.withLock { recoveringRecording = false } }

    try await AudioModelDownload.prepareTranscription(quality, config: config)
    let policy = try await recoveryPolicy(on: route)
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      queue.async { [self] in
        guard !shuttingDown, !isShuttingDown, (try? config.hubRoute()) == route,
              let storage = cleanupStore(on: route) else {
          continuation.resume(throwing: RecordingRecoveryError.unavailable)
          return
        }
        guard worker == nil, !maintenance.isRunning else { continuation.resume(throwing: AudioError.busy); return }
        let request = ([quality.rawValue] + roots).joined(separator: ",")
        launchWorker(deviceID: policy.device, on: route, refinement: request, storage: storage) { continuation.resume(with: $0) }
      }
    }
  }

  func retryRecording(_ request: RecordingRecoveryRequest, on route: HubBinding.Route) async throws {
    try snapshotLock.withLock {
      guard !shuttingDownState else { throw RecordingRecoveryError.unavailable }
      guard !recoveringRecording else { throw AudioError.busy }
      recoveringRecording = true
    }
    defer { snapshotLock.withLock { recoveringRecording = false } }

    let initial = try await recoveryPolicy(on: route)
    let storage: AudioStore = try await withCheckedThrowingContinuation { continuation in
      queue.async { [self] in
        continuation.resume(with: Result { try storageForRecovery(request, on: route, policy: initial) })
      }
    }

    // Clip verification and the download run outside the audio queue, without a worker or backend-switch lease.
    try await AudioModelDownload.prepareRecovery(config: config, workerURL: workerURL, store: storage, request: request)
    let policy = try await recoveryPolicy(on: route)
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      queue.async { [self] in
        do {
          let storage = try storageForRecovery(request, on: route, policy: policy)
          guard worker == nil, !maintenance.isRunning else { throw AudioError.busy }
          // The worker checks retained clip bytes and policy again before inference and delivery.
          launchWorker(deviceID: policy.device, on: route, recovery: request, storage: storage) { continuation.resume(with: $0) }
        } catch { continuation.resume(throwing: error) }
      }
    }
  }

  private func storageForRecovery(_ request: RecordingRecoveryRequest, on route: HubBinding.Route, policy: RecoveryPolicy) throws -> AudioStore {
    guard (try? config.hubRoute()) == route, let storage = cleanupStore(on: route) else { throw RecordingRecoveryError.expired }
    guard !shuttingDown, !isShuttingDown, FileManager.default.isExecutableFile(atPath: workerURL.path) else {
      throw RecordingRecoveryError.unavailable
    }
    try policy.check(storage.recoveryMetadata(for: request))
    return storage
  }

  private struct RecoveryPolicy {
    let days: Int
    let purge: Date?
    let deleting: [String]
    let device: String?
    func permits(end text: String) -> Bool {
      guard let end = AudioPolicy.date(text) else { return false }
      return (purge.map { end >= $0 } ?? true) && (days == 0 || end >= Date().addingTimeInterval(-Double(days) * 86400))
    }
    func check(_ meta: AudioMetadata) throws {
      guard !deleting.contains(meta.id), let end = meta.t_end, permits(end: end) else {
        throw RecordingRecoveryError.expired
      }
    }
  }

  private func recoveryPolicy(on route: HubBinding.Route) async throws -> RecoveryPolicy {
    guard (try? config.hubRoute()) == route else { throw RecordingRecoveryError.expired }
    return try await withCheckedThrowingContinuation { continuation in
      requestAudioSync(on: route) { data, device in
        guard let data, let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let days = Self.retention(in: reply), let deleting = reply["delete_conversations"] as? [String] else {
          continuation.resume(throwing: RecordingRecoveryError.unavailable); return
        }
        let text = reply["purge_before"] as? String, purge = AudioPolicy.date(text)
        guard text == nil || purge != nil else { continuation.resume(throwing: RecordingRecoveryError.unavailable); return }
        continuation.resume(returning: .init(days: days, purge: purge, deleting: deleting, device: device))
      }
    }
  }

  private func persistState() {
    guard let audioRoute else { return }
    var state: [String: Any] = ["last_worker": LocalTime.iso(lastWorker), "voice_changed": voiceChanged]
    if let retentionDays { state["retention_days"] = retentionDays }
    if let voiceHash { state["voice_hash"] = voiceHash }
    let url = audioDirectory(for: audioRoute).appendingPathComponent("collector-audio-state.json")
    tryOperation { try DurableFile.write(JSONSerialization.data(withJSONObject: state), to: url) }
  }
  private func acceptInventory(_ all: [AudioMetadata], revision: Int) {
    if revision == inventoryRevision { inventory = all; closedScan.invalidate(); pendingScan.invalidate() }
    else { lastMaintenance = .distantPast }
  }

  struct SavedAudio: Sendable {
    fileprivate let route: HubBinding.Route
    fileprivate let preview: AudioStore.SavedAudioPreview?
    var bytes: Int64 { preview?.bytes ?? 0 }
    var needsCheck: Bool { preview?.unverified.isEmpty == false || preview?.awaitingSampleCheck == true }
  }

  /// A nil result means an existing store needs an explicit user action before accessing the key.
  func reclaimableAudio(checkingHistoryWith api: HubAPI? = nil) async throws -> SavedAudio? {
    let initial = try await inspectAudio(allowKeyAccess: api != nil)
    guard let api, let initial, let preview = initial.preview else { return initial }
    let history = try await verifyTranscripts(preview.unverified, on: initial.route, api: api)
    let samples = await fetchPendingSamples(on: initial.route)
    return try await inspectAudio(on: initial.route, history: history, samples: samples)
  }

  private func inspectAudio(allowKeyAccess: Bool = false, on expected: HubBinding.Route? = nil,
                            history: [String: String] = [:], samples: Set<String>? = nil) async throws -> SavedAudio? {
    try await withCheckedThrowingContinuation { continuation in
      queue.async { [self] in
        do {
          let route = try config.hubRoute()
          if let expected, expected != route { throw HubBinding.Failure.changed }
          let directory = audioDirectory(for: route)
          let activeStore = cleanupStore(on: route)
          if activeStore == nil {
            guard FileManager.default.fileExists(atPath: directory.appendingPathComponent("audio").path) else {
              continuation.resume(returning: SavedAudio(route: route, preview: nil))
              return
            }
            guard allowKeyAccess else { continuation.resume(returning: nil); return }
          }
          if expected != nil { pendingSampleRefs = samples }
          let requests = pendingSampleRefs
          let started = performMaintenance(operation: {
            let storage = try activeStore ?? AudioStore.openExisting(dataDirectory: directory)
            return (storage, try storage?.previewSavedAudio(pendingSamples: requests, legacyRecords: history))
          }, completion: { result in
            do {
              let (storage, preview) = try result.get()
              guard try self.config.hubRoute() == route else { throw HubBinding.Failure.changed }
              if let storage, self.audioRoute != route { self.inspectionStore = (route, storage) }
              continuation.resume(returning: SavedAudio(route: route, preview: preview))
            } catch { continuation.resume(throwing: error) }
          })
          if !started { continuation.resume(throwing: AudioError.busy) }
        } catch { continuation.resume(throwing: error) }
      }
    }
  }

  func clearSavedAudio(_ saved: SavedAudio, api: HubAPI) async throws -> Int64 {
    guard let preview = saved.preview, preview.bytes > 0 else { return 0 }
    guard try config.hubRoute() == saved.route else { throw HubBinding.Failure.changed }
    let legacyIDs = preview.legacyIDs
    let history = try await verifyTranscripts(preview.unverified.filter { legacyIDs.contains($0.id) },
                                              on: saved.route, api: api)
    // Refresh outstanding sample requests before deleting any conversation tied to a
    // hub speaker. If the hub is unavailable the store keeps those conversations.
    let refreshed = preview.needsSampleCheck ? await fetchPendingSamples(on: saved.route) : nil
    return try await withCheckedThrowingContinuation { continuation in
      queue.async { [self] in
        do {
          guard try config.hubRoute() == saved.route, let storage = cleanupStore(on: saved.route) else {
            throw HubBinding.Failure.changed
          }
          guard !shuttingDown, worker == nil else { throw AudioError.busy }
          if preview.needsSampleCheck { pendingSampleRefs = refreshed }
          let started = performMaintenance(operation: {
            try storage.removeSavedAudio(preview, pendingSamples: refreshed, legacyRecords: history)
          }, completion: { result in
            continuation.resume(with: result)
          })
          if !started { continuation.resume(throwing: AudioError.busy) }
        } catch { continuation.resume(throwing: error) }
      }
    }
  }

  private func cleanupStore(on route: HubBinding.Route) -> AudioStore? {
    if audioRoute == route { return store }
    if let inspectionStore, inspectionStore.route == route { return inspectionStore.storage }
    return nil
  }

  private static func sampleRefs(in reply: [String: Any]) -> Set<String>? {
    guard let requests = reply["sample_requests"] as? [[String: Any]] else { return nil }
    let refs = requests.compactMap { $0["conversation_ref"] as? String }.filter(AudioPolicy.validID)
    return refs.count == requests.count ? Set(refs) : nil
  }

  private func fetchPendingSamples(on route: HubBinding.Route) async -> Set<String>? {
    await withCheckedContinuation { continuation in
      requestAudioSync(on: route) { data, _ in
        let body = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        continuation.resume(returning: body.flatMap(Self.sampleRefs))
      }
    }
  }

  private func verifyTranscripts(_ candidates: [AudioMetadata], on route: HubBinding.Route,
                                 api: HubAPI) async throws -> [String: String] {
    guard !candidates.isEmpty else { return [:] }
    let devices: Set<String>
    if let remote = route.remote {
      devices = [try RemoteDeviceLink.read(from: config.dataDir, identity: remote).device_id]
    } else {
      let paired = try LocalDeviceLink.Files(directory: config.dataDir).collector()?.device_id
      devices = Set([config.device, paired].compactMap { $0 })
    }
    let starts = candidates.compactMap { meta in
      AudioPolicy.date(meta.t_start).map { (instant: $0, text: meta.t_start) }
    }
    guard let from = starts.min(by: { $0.instant < $1.instant }),
          let to = starts.max(by: { $0.instant < $1.instant }) else { return [:] }
    let byID = Dictionary(candidates.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    var verified: [String: String] = [:]
    for device in devices.sorted() {
      if verified.count == byID.count { break }
      var seenCursors = Set<String>()
      var cursor: String?
      let query = HubAPI.RecordQuery(source: "mac.audio", device: device, from: from.text,
                                     to: to.text, limit: 100, body: true)
      while true {
        try Task.checkCancellation()
        guard try config.hubRoute() == route else { throw HubBinding.Failure.changed }
        let page = try await api.records(query, cursor: cursor, useDevice: route.remote != nil)
        guard try config.hubRoute() == route else { throw HubBinding.Failure.changed }
        for record in page.records {
          guard record.device == device, let ref = record.sourceRef, let meta = byID[ref],
                Self.matchesTranscript(record, to: meta) else { continue }
          verified[ref] = record.id
        }
        guard verified.count < byID.count, let next = page.nextCursor, seenCursors.insert(next).inserted else { break }
        cursor = next
      }
    }
    return verified
  }

  private static func matchesTranscript(_ record: HistoryRecord, to meta: AudioMetadata) -> Bool {
    record.source == "mac.audio" && record.sourceRef == meta.id && AudioPolicy.validID(record.id) &&
      record.start == AudioPolicy.date(meta.t_start) && record.end == AudioPolicy.date(meta.t_end) &&
      record.body?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
  }

  private func performMaintenance<T>(operation: @escaping () throws -> T,
                                     completion: @escaping (Result<T, Error>) -> Void) -> Bool {
    do { try writeGate?.begin() } catch { return false }
    let started = maintenance.perform(returningTo: queue, operation: operation) { [writeGate] result in
      defer { writeGate?.end() }
      completion(result)
    }
    if !started { writeGate?.end() }
    return started
  }

  private func refreshInventory(retentionDays: Int?) -> Bool {
    guard let store else { return false }
    let revision = inventoryRevision, keepPending = audioRoute?.remote != nil
    return performMaintenance(operation: {
      if !store.allowsRelisten, let lease = try? store.lockWorker() {
        defer { lease.releaseWorkerLock() }
        do { try store.clearRelistenIndices() } catch { fputs("relisten_index_clear_failed\n", stderr) }
      }
      if let retentionDays {
        _ = try store.cleanup(now: Date(), retentionDays: retentionDays, preservingPending: keepPending)
      }
      return try store.conversations(readOnly: true)
    }, completion: { result in
      switch result {
      case .success(let all): self.maintenanceFailure = nil; self.acceptInventory(all, revision: revision)
      case .failure: self.maintenanceFailure = "音频目录检查失败"
      }
      self.publish()
    })
  }
  private func publish() {
    let all = inventory.filter { $0.id != current?.id } + (current.map { [$0] } ?? [])
    let today = all.filter { AudioPolicy.date($0.t_start).map { Calendar.current.isDateInToday($0) } ?? false }.count
    let pending = all.filter { [.closed, .waiting_me, .failed].contains($0.status) }.count
    // 只写不为 0 的计数；都为 0 时第一行留空（后面按位置读）。
    var lines = [[today > 0 ? "今天 \(today) 段对话" : nil, pending > 0 ? "待转写 \(pending) 段" : nil].compactMap { $0 }.joined(separator: "，")]
    lines.append(micStatus)
    if let micFailure { lines.append(micFailure) }
    if health.warning { lines.append("麦克风可能没有权限") }
    if let failure { lines.append(failure) }
    if let maintenanceFailure { lines.append(maintenanceFailure) }
    let failed = all.filter { $0.status == .failed }.count
    snapshotLock.lock()
    snapshot = lines
    transcription = .init(pending: pending, failed: failed)
    snapshotLock.unlock()
  }
}
