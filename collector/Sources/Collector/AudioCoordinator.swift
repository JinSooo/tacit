import AppKit
import CryptoKit
import CollectorCore
import AudioStore

/// 音频状态只在 queue 上修改；菜单通过快照读取，不阻塞录音。
final class AudioCoordinator: @unchecked Sendable {
  let config: Config
  private let queue = DispatchQueue(label: "tacit.audio", qos: .utility)
  private static let maximumMeetingBackfill = Double(CaptureBuffer.capacity) * PCMBatcher().targetDuration
  private let inputs: AudioInputProvider
  private let microphone: AudioInputSession
  private let system: AudioInputSession
  private var report = AudioCaptureReport()
  private var micAccess: CaptureStateObservation.Permission = .undetermined
  private var prepared = false
  private var selectedInput: UInt32?
  private var selectedOutput: UInt32?
  private var meeting: MeetingRoute?
  private var tapMeeting: MeetingRoute?
  private var meetingPlaying = false
  private var monitoring = false
  private var needsMeetingPoll = false
  private var modelRetry = Date.distantPast
  private var modelIssue: String?
  private let snapshotLock = NSLock()
  private var snapshot: [String] = []
  private var shuttingDownState = false
  private var recoveringRecording = false
  private var activeDeviceObserver: MicrophoneDeviceObserver?
  private var trackedWorker: Process?
  private var isShuttingDown: Bool { snapshotLock.withLock { shuttingDownState } }
  private var store: AudioStore?
  private var audioRoute: HubBinding.Route?
  private var micSetting = UserDefaults.standard.string(forKey: "micDevice") ?? "builtin"
  private var micStatus = "麦克风未录音"
  private var observerFailure: String?
  private func ensureDeviceObserver() -> MicrophoneDeviceObserver? {
    snapshotLock.withLock {
      guard !shuttingDownState else { return nil }
      if let existing = activeDeviceObserver { return existing }
      let created = inputs.observe(queue, { [weak self] in
        self?.activityChanged()
      }) { [weak self] in
        self?.devicesChanged()
      }
      activeDeviceObserver = created
      return created
    }
  }
  private struct Conversation {
    var meta: AudioMetadata
    var boundary = ConversationBoundary()
  }
  private enum Scope: Hashable { case daily, meeting(String) }
  private var conversations: [Scope: Conversation] = [:]
  private var health = MicrophoneHealth()
  private var enabled = false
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
  private var inventory: [AudioMetadata] = [] {
    didSet { inventorySummary = nil; relistenSchedule = .unchecked }
  }
  private var relistenSchedule = RelistenSchedule.unchecked
  private struct InventorySummary {
    let day: Date
    let openIDs: Set<String>
    var today = 0
    var meetings: [MeetingProgress] = []
    var pending = 0
    var failed = 0
  }
  private var inventorySummary: InventorySummary?
  private var inventoryRevision = 0
  private var maintenanceFailure: String?
  private var shuttingDown = false
  private var initialized = false
  private let deviceSession: HostDeviceSession?
  private let writeGate: RemoteSwitchWriteGate?
  private let diagnostics: Bool
  private var audioRecorder: OperationRecorder?
  private let openStore: (URL) throws -> AudioStore
  private let workerURL: URL
  init(config: Config, deviceSession: HostDeviceSession? = nil, writeGate: RemoteSwitchWriteGate? = nil,
       diagnostics: Bool = false, openStore: @escaping (URL) throws -> AudioStore = { try AudioStore(dataDirectory: $0) },
       initialStorage: (HubBinding.Route, AudioStore)? = nil, meetingHistory: MeetingMicrophoneHistory = .init(),
       inputs: AudioInputProvider = .init(),
       workerURL: URL = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/ra-audio-worker")) {
    self.inputs = inputs
    self.workerURL = workerURL
    self.config = config
    self.deviceSession = deviceSession
    self.writeGate = writeGate
    self.diagnostics = diagnostics
    self.openStore = openStore
    self.meetingHistory = meetingHistory
    microphone = AudioInputSession(track: .mic, queue: queue, directory: config.dataDir)
    system = AudioInputSession(track: .sys, queue: queue, directory: config.dataDir)
    microphone.changed = { [weak self] in
      guard let self else { return }
      if !self.microphone.running { self.health.reset() }
      self.publish()
    }
    system.changed = { [weak self] in self?.publish() }
    if let (route, storage) = initialStorage {
      adopt(route, storage: storage)
      initialized = true
    }
  }
  func allowManualStart() {
    queue.async { [self] in
      do {
        try microphone.allowManualStart()
        try system.allowManualStart()
        modelRetry = .distantPast
        lastInitialize = .distantPast
      }
      catch { failure = "无法解除录音启动保护，请重启 Tacit 再试。" }
      publish()
    }
  }
  private var transcription = TranscriptionStatus(pending: 0, failed: 0)
  func transcriptionStatus() -> TranscriptionStatus {
    snapshotLock.lock(); defer { snapshotLock.unlock() }
    return transcription
  }
  private var meetings: [MeetingProgress] = []
  func meetingProgress() -> [MeetingProgress] { snapshotLock.withLock { meetings } }
  func captureReport() -> AudioCaptureReport { snapshotLock.withLock { report } }
  func status() -> [String] { snapshotLock.lock(); defer { snapshotLock.unlock() }; return snapshot }
  private var quietLevels = MicrophoneLevelHistogram()
  /// 本次启动以来麦克风在没人说话时的音量分布，写进状态文件。
  func microphoneQuietLevels() -> MicrophoneLevelHistogram {
    snapshotLock.lock(); defer { snapshotLock.unlock() }
    return quietLevels
  }
  /// 在音频队列上调用：这一段送进 VAD 之前，麦克风那一路不在人声段里才计入。
  private func recordQuietLevel(_ dbfs: Double, duration: Double) {
    guard !microphone.speechActive else { return }
    snapshotLock.lock(); quietLevels.observe(dbfs: dbfs, duration: duration); snapshotLock.unlock()
  }
  func update(enabled: Bool, access: CaptureStateObservation.Permission, afterWake: Bool = false) {
    guard !isShuttingDown else { return }
    queue.async { [self] in
      guard !shuttingDown else { return }
      let now = Date()
      if !enabled {
        self.enabled = false
        stop()
      } else if !self.enabled {
        modelRetry = .distantPast
        lastInitialize = .distantPast
        self.enabled = true
      }
      micAccess = access
      if !initialized {
        // Keep the keychain and the audio directory untouched until first use.
        guard enabled else { return }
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
          failure = nil
        } catch {
          failure = "音频存储不可用，请检查磁盘空间后重启 Tacit。"
          microphone.suspend(.processing, at: now)
          system.suspend(.processing, at: now)
          publish()
          return
        }
      }
      let relistenAllowed = access != .denied
      if let store, store.allowsRelisten != relistenAllowed {
        do {
          try store.setRelistenAllowed(relistenAllowed)
          lastMaintenance = .distantPast
        } catch { fputs("relisten_authorization_write_failed\n", stderr) }
      }
      guard !isShuttingDown else { return }
      if enabled {
        if afterWake && prepared {
          // A wake can arrive without a willSleep notification.
          microphone.reconfigure(at: now)
          system.reconfigure(at: now)
          health.reset()
          tryOperation { try close() }
          resetMeeting()
        }
        maintainInputs(at: now)
      }
      if !conversations.isEmpty, !microphone.speechActive, !system.speechActive {
        // Leave one second for VAD to detect a new utterance at the 60s boundary.
        tryOperation { try closeQuiet(at: now.addingTimeInterval(-1)) }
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
  // 盘点返回的快照可能早于单段删除。只在接收快照之后或没有盘点在途时取走撤销记录。
  private func discardRemovedRelisten() {
    guard let ids = store?.takeRelistenRemovals(), !ids.isEmpty else { return }
    for i in inventory.indices where inventory[i].relisten != nil && ids.contains(inventory[i].id) {
      inventory[i].relisten = nil
    }
  }

  private func adopt(_ route: HubBinding.Route, storage: AudioStore) {
    storage.beginTrackingRelistenRemovals()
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

  /// The device batcher also holds partial frames. Stop both producers before
  /// committing. Reopen against the outgoing store on rollback, or the new one
  /// after publication. Never hand audio from one backend to another.
  func publishSwitch(to route: HubBinding.Route, commit: () throws -> Void) throws {
    try queue.sync {
      guard initialized else { try commit(); return }
      guard !syncing, worker == nil, !maintenance.isRunning else { throw RemoteSwitch.Failure.busy }
      let storage = try openStore(audioDirectory(for: route))
      try storage.recoverInterrupted()
      let resume = enabled && prepared
      defer {
        if resume, !isShuttingDown { maintainInputs(at: Date()) }
        publish()
      }
      let now = Date()
      let micFinished = microphone.reconfigure(at: now)
      let systemFinished = system.reconfigure(at: now)
      resetMeeting()
      health.reset()
      try close()
      guard micFinished && systemFinished else { throw AudioCaptureError("录音处理失败") }
      try commit()
      adopt(route, storage: storage)
    }
  }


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
      enabled = false
      stop()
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
  private func maintainInputs(at now: Date) {
    // The permission prompt can finish while the speech models are still
    // downloading. A failed download must not mask a denied microphone.
    let micAllowed = microphone.enforceMicrophoneAccess(micAccess, at: now)
    if !prepared {
      guard now >= modelRetry || modelRetry.timeIntervalSince(now) > 60 else {
        // After approval both inputs share the same model wait / retry state.
        if micAllowed, microphone.report.phase != system.report.phase {
          microphone.suspend(system.report.phase, at: now)
        }
        return
      }
      guard models.ready else {
        modelRetry = now.addingTimeInterval(60)
        modelIssue = L10n.Settings.downloadingSpeechModel(lang: .zh)
        if micAllowed { microphone.suspend(.preparing, at: now) }
        system.suspend(.preparing, at: now)
        models.start { [weak self] ok in
          guard let self else { return }
          self.queue.async {
            guard self.enabled, !self.isShuttingDown else { return }
            if ok { self.modelIssue = nil; self.modelRetry = .distantPast }
            else {
              self.modelIssue = self.models.lastFailure
              if self.micAccess == .granted { self.microphone.suspend(.unavailable, at: Date()) }
              self.system.suspend(.unavailable, at: Date())
            }
            self.publish()
          }
        }
        publish()
        return
      }
      prepared = true
      modelIssue = nil
    }
    if !monitoring {
      observeDevices()
      selectedOutput = inputs.defaultOutput()
      let apps = readMeeting()
      meetingHistory.observe(inputBundles: apps, at: now)
      monitoring = true
    } else {
      sampleMeetingMicrophone(enabled: true, at: now, read: readMeeting)
    }
    system.tick(at: now, expectingFrames: meeting == nil ? inputs.playing(selectedOutput) : meetingPlaying)
    if micAllowed {
      microphone.tick(at: now, expectingFrames: true)
      if !microphone.running { openMicrophone(at: now) }
    }
    ensureSystemInput(at: now)
    if microphone.running || system.running { models.prepareMusicTaggingIfNeeded(at: now) }
  }

  private func observeDevices() {
    do {
      try ensureDeviceObserver()?.observe(systemDefault: micSetting == "system")
      observerFailure = nil
    } catch { observerFailure = "无法监听麦克风设备的变化。" }
  }

  private func readMeeting() -> Set<String> {
    let processes = inputs.processes()
    // A just-launched or quitting process can reject one property listener.
    // Keep the slow probe alive until all missing listeners are registered.
    needsMeetingPoll = ensureDeviceObserver()?.watchMeetings(Set(processes.map(\.id))) == false
    meeting = MeetingRoute.resolve(processes, continuing: meeting)
    meetingPlaying = processes.contains { $0.bundle == meeting?.app && $0.output }
    return meeting.map { [$0.app] } ?? []
  }

  private func activityChanged() {
    guard enabled, prepared, !shuttingDown, !isShuttingDown else { return }
    let now = Date()
    let apps = readMeeting()
    meetingHistory.observe(inputBundles: apps, at: now)
    ensureSystemInput(at: now)
  }

  private func pipeline(_ track: AudioTrack, meetingApp: String? = nil) throws -> AudioPipeline {
    let model = config.dataDir.appendingPathComponent("models/silero_vad.onnx").path
    return try AudioPipeline(modelPath: model, emit: { [weak self] samples, start, end in
      guard let self else { return }
      let other = track == .mic ? self.system : self.microphone
      try self.save(samples, track: track, start: start, end: end, otherSpeechStart: other.sink?.activeSpeechStart,
                    systemApp: meetingApp)
    }, level: { [weak self] dbfs, start, end in
      guard track == .mic, let self else { return }
      let warning = self.health.warning
      self.health.observe(dbfs: dbfs, start: start, end: end, enabled: true)
      if warning != self.health.warning { self.publish() }
      self.recordQuietLevel(dbfs, duration: end.timeIntervalSince(start))
    }, meter: { dbfs, speaking in
      if track == .mic { LiveAudioLevel.shared.push(dbfs: dbfs, speaking: speaking) }
    })
  }

  private func ensureSystemInput(at now: Date) {
    guard #available(macOS 14.2, *) else {
      if system.report.phase != .unsupported { system.suspend(.unsupported, at: now) }
      return
    }
    let route = meeting
    // A dedicated app can start playing on an input process we already tap.
    // Do not lose its first words by reopening an identical set of targets.
    if route?.app != tapMeeting?.app || route?.processes != tapMeeting?.processes {
      system.reconfigure(at: now)
      tapMeeting = route
    }
    guard !system.running else { return }
    system.start(at: now) { buffer in
      // Bind provenance to this pipeline. A global mix stays an echo reference
      // even when a meeting begins before VAD emits the last packet.
      let tap = try inputs.tap(buffer, route?.processes ?? [])
      return (tap, try pipeline(.sys, meetingApp: route?.app))
    }
  }

  func selectMicrophone(_ setting: String) {
    guard !isShuttingDown else { return }
    queue.async { [self] in
      guard !shuttingDown, micSetting != setting else { return }
      UserDefaults.standard.set(setting, forKey: "micDevice")
      micSetting = setting
      guard enabled, prepared else { return }
      observeDevices()
      devicesChanged()
    }
  }

  private func openMicrophone(at now: Date) {
    microphone.start(at: now) { buffer in
      let selection = try inputs.selection(micSetting)
      selectedInput = selection.device
      micStatus = selection.description
      return (inputs.microphone(buffer, selection.device), try pipeline(.mic))
    }
  }

  private func devicesChanged() {
    guard enabled, prepared, !shuttingDown, !isShuttingDown else { return }
    let now = Date()
    // Our own aggregate device also emits device-list notifications.
    if micAccess == .granted, !microphone.blocked {
      let selection = try? inputs.selection(micSetting)
      if selection?.device != selectedInput {
        selectedInput = selection?.device
        microphone.reconfigure(at: now)
        health.reset()
        openMicrophone(at: now)
      } else if let selection { micStatus = selection.description }
    }
    let output = inputs.defaultOutput()
    if selectedOutput != output {
      selectedOutput = output
      system.reconfigure(at: now)
      ensureSystemInput(at: now)
    }
    publish()
  }

  private func resetMeeting() {
    monitoring = false
    needsMeetingPoll = false
    meeting = nil
    meetingPlaying = false
    tapMeeting = nil
    meetingHistory = MeetingMicrophoneHistory()
    let observer = snapshotLock.withLock { activeDeviceObserver }
    observer?.watchMeetings(nil)
  }

  private func stop() {
    guard prepared || !conversations.isEmpty || microphone.report.phase != .off || system.report.phase != .off else { return }
    let now = Date()
    microphone.suspend(.off, at: now)
    system.suspend(.off, at: now)
    tryOperation { try close() }
    resetMeeting()
    prepared = false
    selectedInput = nil
    selectedOutput = nil
    modelIssue = nil
    observerFailure = nil
    health.reset()
    publish()
  }

  /// Keep different sources separate from the first disk write, even when one
  /// input's VAD returns an utterance many seconds after the other one.
  func save(_ samples: [Float], track: AudioTrack, start: Date, end: Date, otherSpeechStart: Date?,
            systemApp: String? = nil, at time: Date? = nil, readMeetingMicrophone: (() -> Set<String>)? = nil) throws {
    guard let store, !samples.isEmpty, start < end else { return }
    let now = time ?? Date()
    let read = readMeetingMicrophone ?? (enabled && !isShuttingDown ? readMeeting : nil)
    if let read {
      let withinBacklog = end <= now && now <= end.addingTimeInterval(Self.maximumMeetingBackfill)
      let apps = read()
      meetingHistory.observe(inputBundles: apps, at: now, covering: withinBacklog ? end : nil)
    }
    try closeQuiet(at: min(start, otherSpeechStart ?? start))
    if track == .sys {
      let scope = systemApp.map(Scope.meeting) ?? .daily
      try append(samples, track: track, start: start, end: end, scope: scope, store: store, now: now)
      return
    }

    // A crossing utterance may contain more than one meeting. Split by sample
    // offset once, with no duplicate samples and no gap at a fractional boundary.
    let periods = meetingHistory.periods(since: start, through: end)
    let cuts = Set([start, end] + periods.flatMap { [max(start, $0.start), min(end, $0.end)] }).sorted()
    var offset = 0
    for (lower, upper) in zip(cuts, cuts.dropFirst()) {
      let through = upper == end ? samples.count : min(samples.count, Int((upper.timeIntervalSince(start) * 16000).rounded()))
      guard through > offset else { continue }
      let owners = Set(periods.filter { $0.start < upper && lower < $0.end }.map(\.app))
      let scope: Scope = owners.count == 1 ? .meeting(owners.first!) : .daily
      let audio = offset == 0 && through == samples.count ? samples : Array(samples[offset..<through])
      let begin = start.addingTimeInterval(Double(offset) / 16000)
      let finish = through == samples.count ? end : start.addingTimeInterval(Double(through) / 16000)
      try append(audio, track: track, start: begin, end: finish, scope: scope, store: store, now: now)
      offset = through
    }
  }

  private func append(_ samples: [Float], track: AudioTrack, start: Date, end: Date, scope: Scope,
                      store: AudioStore, now: Date) throws {
    if scope == .daily, let previous = conversations[scope]?.boundary.lastSpeechEnd, previous < start,
       !meetingHistory.periods(since: previous, through: start).isEmpty {
      try close(scope)
    }
    let previousStart = conversations[scope]?.meta.t_start
    let hadMeeting = conversations[scope]?.meta.meeting_apps.isEmpty == false
    var conversation = conversations[scope] ?? Conversation(meta: AudioMetadata(start: start))
    var meta = conversation.meta
    if conversations[scope] == nil {
      meta.meeting_periods = []
      try store.writeMetadata(meta)
    } else if start < AudioPolicy.date(meta.t_start)! {
      let old = meta
      meta.t_start = LocalTime.iso(start)
      try store.moveOpenConversation(from: old, to: meta)
    }
    conversation.meta = meta
    conversations[scope] = conversation
    let file = String(format: "%@-%04d.enc", track.rawValue, meta.segments.filter { $0.track == track }.count + 1)
    do { try store.capture(samples, file: file, meta: meta, start: start, end: end) }
    catch {
      // A failed write can be retried only if no clip was published. If
      // publication is uncertain, reserve the ID for startup recovery.
      if (try? store.unlistedAudio(in: meta).isEmpty) != true { conversations[scope] = nil }
      throw error
    }
    meta.segments.append(AudioSegment(file: file, track: track, start: start, end: end, dbfs: AudioPipeline.dbfs(samples)))
    _ = conversation.boundary.observe(start: start, end: end)
    updateMeetingPeriods(in: &meta, scope: scope, through: conversation.boundary.lastSpeechEnd ?? end)
    meta.updated_at = LocalTime.iso(now)
    // Once the clip is durable, reserve its number even if saving the index
    // fails. The next append or close can publish both clips together.
    conversation.meta = meta
    conversations[scope] = conversation
    try store.writeMetadata(meta)
    if !meta.meeting_apps.isEmpty && (!hadMeeting || previousStart != meta.t_start) { publish() }
  }

  func sampleMeetingMicrophone(enabled: Bool, at now: Date, read: () -> Set<String>) {
    let speaking = microphone.speechActive || system.speechActive
    guard meetingHistory.sample(enabled: enabled, active: !conversations.isEmpty || meeting != nil || needsMeetingPoll,
                                speaking: speaking, at: now, read: read),
          let store else { return }
    for (scope, conversation) in conversations {
      guard let end = conversation.boundary.lastSpeechEnd else { continue }
      var meta = conversation.meta
      updateMeetingPeriods(in: &meta, scope: scope, through: end)
      guard meta.meeting_periods != conversation.meta.meeting_periods else { continue }
      // Write late evidence before a crash, but only for the same isolated app.
      tryOperation {
        try store.writeMetadata(meta)
        conversations[scope]?.meta = meta
        if conversation.meta.hasMeetingContext != meta.hasMeetingContext { publish() }
      }
    }
  }

  private func updateMeetingPeriods(in meta: inout AudioMetadata, scope: Scope, through end: Date) {
    guard case .meeting(let app) = scope else { return }
    let end = Date(timeIntervalSince1970: floor(end.timeIntervalSince1970) + 1)
    let periods = meetingHistory.periods(since: AudioPolicy.date(meta.t_start)!, through: end,
                                         including: meta.meeting_periods ?? [])
      .filter { $0.app == app }
      .map { MeetingMicrophonePeriod(app: $0.app, start: $0.start, end: min($0.end, end)) }
    meta.meeting_periods = periods
    meta.meeting_apps = periods.isEmpty ? [] : [app]
  }

  private func closeQuiet(at now: Date) throws {
    for (scope, conversation) in conversations where conversation.boundary.shouldClose(at: now) { try close(scope) }
  }

  private func close() throws {
    for scope in conversations.keys { try close(scope) }
  }

  private func close(_ scope: Scope) throws {
    guard let conversation = conversations[scope], let store else { return }
    var current = conversation.meta
    if let end = conversation.boundary.lastSpeechEnd { updateMeetingPeriods(in: &current, scope: scope, through: end) }
    let meta = try Self.closeConversation(current, in: store)
    audioRecorder?.trace(.transcription, subject: meta.id).queued()
    conversations[scope] = nil
    inventory.removeAll { $0.id == meta.id }; inventory.append(meta)
    inventoryRevision += 1; lastMaintenance = .distantPast
    closedScan.invalidate()
    if !meta.meeting_apps.isEmpty { publish() }
  }

  @discardableResult
  static func protectCapture(_ meta: inout AudioMetadata, from purge: Date, in store: AudioStore) throws -> Bool {
    var next = meta
    guard next.needsCaptureProtection(before: purge), next.noteCaptureActive(through: purge) else { return false }
    try store.updateMetadata(next)
    meta = next
    return true
  }

  static func closeConversation(_ current: AudioMetadata, in store: AudioStore) throws -> AudioMetadata {
    var meta = current
    let end = meta.segments.compactMap { AudioPolicy.date($0.t_end) }.max() ?? AudioPolicy.date(meta.t_start)!
    meta.t_end = LocalTime.iso(end)
    try meta.closeCapture(at: Date())
    try store.writeMetadata(meta)
    return meta
  }

  private func tryOperation(_ operation: () throws -> Void) {
    do { try operation() } catch { failure = "音频存储操作失败。" }
  }

  /// 同一份清单只需等最早结束的那场满足安静间隔。已经到期时仍可提前返回，
  /// 不缓存未扫描完的结果，以免系统时钟调回时错过更早结束的谈话。
  enum RelistenSchedule {
    case unchecked, initialPending, waiting(Date?)

    mutating func isDue(in inventory: [AudioMetadata], at now: Date) -> Bool {
      func quiet(_ end: Date) -> Bool { now.timeIntervalSince(end) >= AudioRelistenIndex.quietSeconds }
      switch self {
      case .initialPending: return true
      case .waiting(let end): return end.map(quiet) == true
      case .unchecked: break
      }
      var earliestEnd: Date?
      for item in inventory where item.status == .done {
        guard let index = item.relisten else { continue }
        if !index.initialSent && !index.initiallyCollapsed.isEmpty {
          self = .initialPending
          return true
        }
        guard let end = index.lastSpeech else { continue }
        if quiet(end) { return true }
        earliestEnd = min(earliestEnd ?? end, end)
      }
      self = .waiting(earliestEnd)
      return false
    }
  }

  private func shouldRunWorker(_ now: Date) -> Bool {
    guard !shuttingDown, writeGate?.isPaused != true, !maintenance.isRunning, worker == nil, now.timeIntervalSince(workerFailureAt) >= 60, FileManager.default.isExecutableFile(atPath: workerURL.path) else { return false }
    if voiceChanged { return true }
    // 本函数每秒被调用，扫描全部 meta.json 会拖慢音频队列导致丢帧停录；磁盘扫描最多每分钟一次，其间沿用上次结论。
    // 对话一结束就转写，不再等上次启动满 10 分钟（2026-11-12：处理半小时对话只要 40 秒，延迟几乎全是这段等待）。
    // 转写进程异常退出后仍隔 10 分钟，免得卡在同一段对话上反复启动。
    if now.timeIntervalSince(workerCrashedAt) >= 600,
       closedScan.check(at: now, scan: { inventory.contains { $0.status == .closed || ($0.status == .waiting_me && $0.hasMeetingContext) } }) { return true }
    discardRemovedRelisten()
    if now.timeIntervalSince(lastWorker) >= 60, now.timeIntervalSince(workerCrashedAt) >= 600,
       store?.allowsRelisten == true, conversations.isEmpty,
       relistenSchedule.isDue(in: inventory, at: now) { return true }
    if now.timeIntervalSince(lastWorker) >= 120, now.timeIntervalSince(workerCrashedAt) >= 600,
       conversations.values.contains(where: { $0.meta.meeting_periods?.isEmpty == false && !$0.meta.segments.isEmpty }) {
      if meetingScan.check(at: now, scan: {
        let settings = CloudTranscriptionSettings.load(in: config.dataDir)
        return settings.mode == .local && settings.localQuality == .fast
      }) { return true }
    }
    guard now.timeIntervalSince(lastWorker) >= 600 else { return false }
    // hub 要试听样本时也要跑一次，否则新声音要等下一段对话录完才有样本。
    if samplesRequested { return true }
    return pendingScan.check(at: now) {
      // 旧对话还没按当前规则重认完（转写进程做完会留下标记文件）时也要启动。
      if let root = store?.root, !FileManager.default.fileExists(atPath: root.appendingPathComponent(WorkerLogic.relabelMarker).path) { return true }
      return inventory.contains { $0.status == .failed && ($0.attempts ?? 0) < 3 }
    }
  }
  private var meetingScan = PendingWorkScan()
  private var closedScan = PendingWorkScan()
  private var pendingScan = PendingWorkScan()
  private var workerCrashedAt = Date.distantPast
  private static let workerLaunchFailure = "转写程序启动失败"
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
          if let self, let identity = route.remote,
             let link = try? RemoteDeviceLink.read(from: self.config.dataDir, identity: identity) {
            switch error {
            case DeviceClientError.transportError, RemoteDeviceSession.Failure.unavailable,
                 RemoteDeviceSession.Failure.awaitingReceipt:
              reply(nil, link.device_id)
              return
            default: break
            }
          }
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
      guard (try? self.config.hubRoute()) == route, self.audioRoute == route else { return }
      if route.remote != nil, let deviceID, let store = self.store {
        guard let data else {
          if Date().timeIntervalSince(self.lastWorker) >= 60, self.shouldRunWorker(Date()),
             (try? store.offlineVoice(device: deviceID)) != nil {
            self.launchWorker(deviceID: deviceID, on: route)
          }
          return
        }
        try? store.saveOfflineVoice(data, device: deviceID)
      }
      guard let data, let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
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
        // The capture queue owns open metadata. Persist its exclusion before cleanup so even
        // a crash during a quiet gap cannot make a replay retire this recording on restart.
        if let purge {
          for (scope, var live) in self.conversations {
            if try Self.protectCapture(&live.meta, from: purge, in: store) { self.conversations[scope] = live }
          }
        }
        let revision = self.inventoryRevision
        let started = self.performMaintenance(operation: {
          let cleanup = try store.cleanupForSync(now: Date(), retentionDays: days, purgeBefore: purge, deleting: deleting,
                                                 preservingPending: route.remote != nil)
          return (cleanup, try store.conversations(readOnly: true))
        }, completion: { result in
          do {
            let (cleanup, all) = try result.get()
            self.maintenanceFailure = nil; self.acceptInventory(all, revision: revision)
            let purgedAt = cleanup.purgeComplete ? purgeText : nil
            let deleted = deleting.filter { cleanup.deleted.contains($0) }
            if !self.shuttingDown && (purgedAt != nil || !deleted.isEmpty) {
              self.sendSyncAck(deleted: deleted, purgedAt: purgedAt, deviceID: deviceID, on: route)
            }
            if self.shouldRunWorker(Date()) { self.launchWorker(deviceID: deviceID, on: route) }
            self.persistState(); self.publish()
          } catch { self.maintenanceFailure = "音频同步清理失败"; self.lastSync = .distantPast }
        })
        if !started { self.lastSync = .distantPast }
      } catch { self.failure = "音频同步清理失败。" }
    }
  }
  /// 用户在等这些字，所以不放在系统最低档：那一档只用能效核，电脑一忙就抢不到，143 段录音要 154 秒，
  /// 这一档 30 秒（2026-12-17 实测）。仍排在前台应用后面；旧录音的整理由转写进程自己降到最低档。
  static func workerProcess(_ executable: URL) -> Process {
    let process = Process()
    process.executableURL = executable
    process.qualityOfService = .utility
    return process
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
    let process = Self.workerProcess(workerURL)
    var env = ProcessInfo.processInfo.environment; env["RA_DATA_DIR"] = config.dataDir.path; process.environment = env
    var proxyPipes: (input: Pipe, output: Pipe, deviceID: String, session: HostDeviceSession)?
    if let deviceID, let deviceSession {
      let inPipe = Pipe(), outPipe = Pipe()
      process.arguments = ["--data-dir", dataDirectory.path, "--device", deviceID, "--transport", "stdio"]
      if route.remote != nil {
        process.arguments? += ["--models", config.dataDir.appendingPathComponent("models").path, "--remote-delivery", "yes"]
      }
      process.standardInput = inPipe
      process.standardOutput = outPipe
      process.standardError = FileHandle.standardError
      proxyPipes = (inPipe, outPipe, deviceID, deviceSession)
    } else {
      process.arguments = ["--data-dir", config.dataDir.path, "--device", config.device, "--hub", config.hubURL.absoluteString]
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
    var expiring: [ExpiringRecording] = []
  }

  func recoverableRecordings(from: Date, to: Date) async throws -> RecoveryDay {
    // Resolve the live policy before choosing which older folders to inspect. The
    // saved/default retention is enough for the menu, never for a deletion notice.
    let route = try config.hubRoute(), now = Date()
    let checkExpiry = route.remote == nil && from <= now && now < to
      && FileManager.default.fileExists(atPath: audioDirectory(for: route).appendingPathComponent("audio").path)
    let live = checkExpiry ? try? await recoveryPolicy(on: route) : nil
    try Task.checkCancellation()
    let catalog = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(RecoveryDay, RecoveryPolicy), Error>) in
      queue.async { [self] in
        do {
          guard try config.hubRoute() == route else { throw RecordingRecoveryError.expired }
          let directory = audioDirectory(for: route)
          let storage = cleanupStore(on: route)
          let days = (audioRoute == route ? retentionDays : nil) ?? Self.retention(in: savedAudioState(in: directory)) ?? 7
          let cached = RecoveryPolicy(days: days, purge: audioRoute == route ? recoveryPurge : nil,
                                      deleting: audioRoute == route ? recoveryDeletes : [], device: nil)
          let started = performMaintenance(operation: {
            let storage = try storage ?? AudioStore.openExisting(dataDirectory: directory, allowLegacyKey: false)
            let listing = try storage?.recoveryListing(from: from, to: to, retentionDays: live?.days ?? 0,
                                                       purgeBefore: live?.purge, deleting: live?.deleting ?? [],
                                                       includeExpiring: live != nil, preservingPending: route.remote != nil)
            return (storage, listing ?? RecoveryListing())
          }, completion: { result in
            do {
              let (storage, listing) = try result.get()
              guard try self.config.hubRoute() == route else { throw RecordingRecoveryError.expired }
              if let storage, self.audioRoute != route { self.inspectionStore = (route, storage) }
              continuation.resume(returning: (.init(route: route, recordings: listing.recordings, expiring: listing.expiring), cached))
            } catch { continuation.resume(throwing: error) }
          })
          if !started { continuation.resume(throwing: AudioError.busy) }
        } catch { continuation.resume(throwing: error) }
      }
    }
    let (found, cached) = catalog
    guard live == nil, !found.recordings.isEmpty else { return found }
    let policy = checkExpiry ? cached : (try? await recoveryPolicy(on: found.route)) ?? cached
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

  func refineRecording(_ roots: [String], quality: TranscriptionQuality, allowDownload: Bool, on route: HubBinding.Route) async throws {
    guard quality != .fast, !roots.isEmpty, roots.allSatisfy(AudioPolicy.validID),
          (try? config.hubRoute()) == route else { throw RecordingRecoveryError.unavailable }
    try snapshotLock.withLock {
      guard !shuttingDownState else { throw RecordingRecoveryError.unavailable }
      guard !recoveringRecording else { throw AudioError.busy }
      recoveringRecording = true
    }
    defer { snapshotLock.withLock { recoveringRecording = false } }

    let use = try await AudioModelDownload.prepareTranscription(quality, config: config, allowDownload: allowDownload)
    defer { use?.release() }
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

  struct RecoveryPolicy {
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

  func recoveryPolicy(on route: HubBinding.Route) async throws -> RecoveryPolicy {
    guard (try? config.hubRoute()) == route else { throw RecordingRecoveryError.expired }
    struct PolicyReply: Decodable {
      let retention_days: Int
      let delete_conversations: [String]
      let purge_before: String?
    }
    return try await withCheckedThrowingContinuation { continuation in
      requestAudioSync(on: route) { data, device in
        guard let data, let reply = try? JSONDecoder().decode(PolicyReply.self, from: data),
              (0...365).contains(reply.retention_days) else {
          continuation.resume(throwing: RecordingRecoveryError.unavailable); return
        }
        let purge = AudioPolicy.date(reply.purge_before)
        guard reply.purge_before == nil || purge != nil else { continuation.resume(throwing: RecordingRecoveryError.unavailable); return }
        continuation.resume(returning: .init(days: reply.retention_days, purge: purge, deleting: reply.delete_conversations, device: device))
      }
    }
  }

  func recordingRetention(for record: HistoryRecord, on route: HubBinding.Route, policy: RecoveryPolicy,
                           change: (version: String, keep: Bool)?) throws -> RecordingRetention? {
    if change != nil { try writeGate?.begin() }
    defer { if change != nil { writeGate?.end() } }
    guard !isShuttingDown, try config.hubRoute() == route else { throw RecordingRecoveryError.unavailable }
    return try ConversationAudioSource(config: config, route: route)
      .retention(for: record, policy: policy, change: change)
  }

  func withVoiceStore<T>(on route: HubBinding.Route, writing: Bool = false,
                         perform: (Set<String>, AudioStore?) throws -> T) throws -> T {
    if writing { try writeGate?.begin() }
    defer { if writing { writeGate?.end() } }
    guard !isShuttingDown, try config.hubRoute() == route else { throw RecordingRecoveryError.unavailable }
    let (devices, storage) = try ConversationAudioSource(config: config, route: route).scope()
    return try perform(devices, storage)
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
    guard revision == inventoryRevision else { lastMaintenance = .distantPast; return }
    inventory = all
    discardRemovedRelisten()
    closedScan.invalidate(); pendingScan.invalidate()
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
  // A device may repeatedly alternate between playing and idle. Do not parse
  // every saved timestamp on the serial capture queue for each transition.
  private func summary(excluding ids: Set<String>, calendar: Calendar, day: Date) -> InventorySummary {
    if let saved = inventorySummary, saved.day == day, saved.openIDs == ids { return saved }
    var result = InventorySummary(day: day, openIDs: ids)
    for item in inventory where !ids.contains(item.id) {
      if let start = AudioPolicy.date(item.t_start), calendar.isDate(start, inSameDayAs: day) { result.today += 1 }
      if [.closed, .waiting_me, .failed].contains(item.status) { result.pending += 1 }
      if item.status == .failed { result.failed += 1 }
      if item.status != .open, let meeting = MeetingProgress(item) { result.meetings.append(meeting) }
    }
    inventorySummary = result
    return result
  }
  private func publish() {
    let open = conversations.values.map(\.meta)
    let calendar = Calendar.current, day = calendar.startOfDay(for: Date())
    let counts = summary(excluding: Set(open.map(\.id)), calendar: calendar, day: day)
    let today = counts.today + open.filter { AudioPolicy.date($0.t_start).map { calendar.isDate($0, inSameDayAs: day) } ?? false }.count
    let pending = counts.pending
    // 只写不为 0 的计数；都为 0 时第一行留空（后面按位置读）。
    var lines = [[today > 0 ? "今天 \(today) 段对话" : nil, pending > 0 ? "待转写 \(pending) 段" : nil].compactMap { $0 }.joined(separator: "，")]
    let capture = AudioCaptureReport(mic: microphone.report, sys: system.report)
    lines.append(microphone.running ? micStatus : "麦克风未录音")
    if let modelIssue { lines.append(modelIssue) }
    if let observerFailure { lines.append(observerFailure) }
    if health.warning { lines.append("麦克风已连续 10 分钟音量很低，请检查输入设备。") }
    if let failure { lines.append(failure) }
    if let maintenanceFailure { lines.append(maintenanceFailure) }
    let progress = (open.compactMap(MeetingProgress.init) + counts.meetings).sorted { $0.start > $1.start }
    snapshotLock.lock()
    meetings = progress
    report = capture
    snapshot = lines
    transcription = .init(pending: pending, failed: counts.failed)
    snapshotLock.unlock()
  }
}
