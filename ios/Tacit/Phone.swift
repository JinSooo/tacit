import SwiftUI
import UIKit

@MainActor @Observable
final class Phone {
  enum SpeechSetup { case idle, preparing, waiting, ready }
  private(set) var speechSetup = SpeechSetup.idle
  private(set) var speechDownloadMB = 0
  @ObservationIgnored private var installation: Task<Void, Error>?
  @ObservationIgnored private var installationRetry: Task<Void, Never>?
  @ObservationIgnored private var installationDelay = 60
  @ObservationIgnored private var retryInstallationWhenNeeded = false
  let connection = Connection()
  let relay = PhoneRelay()
  private(set) var book = Daybook()
  private(set) var status = MicrophoneStatus.off
  private(set) var enabled = false
  private(set) var playing: UUID?
  private(set) var loadingClip: UUID?
  private(set) var playbackQueue: TranscriptPlaybackQueue?
  private(set) var recordingProgress: RecordingProgress?
  private(set) var queuedRecordingEnd: Date?
  var selectedClip: UUID? { loadingClip ?? playing }
  private(set) var ready = false
  private(set) var processingError = false
  private(set) var restoringAudio = false
  var error: String?
  @ObservationIgnored private(set) var library: Library?
  @ObservationIgnored private var mic: Microphone?
  @ObservationIgnored private var busy = false
  @ObservationIgnored private var needsWork = false
  @ObservationIgnored private var mediaWork: Task<Void, Never>?
  @ObservationIgnored var sharedMediaSnapshot: @MainActor () async throws -> (MediaInbox, [String])? = MediaInbox.sharedSnapshot
  @ObservationIgnored private var receivingMedia = false
  @ObservationIgnored private var needsMediaIntake = false
  @ObservationIgnored private var needsMediaWork = false
  @ObservationIgnored private var lastSweep = Date.distantPast
  @ObservationIgnored private var opening = false
  @ObservationIgnored private var audioRequest = UUID()
  @ObservationIgnored private var voicePlayback: VoiceExample?
  @ObservationIgnored private var snapshotNumber = 0
  @ObservationIgnored private(set) var removalInProgress = false
  @ObservationIgnored private var deferUntil = Date.distantPast
  @ObservationIgnored private var speechRetry: Task<Void, Never>?

  func open() async {
    // Hosted tests only touch their own temporary vaults.
    guard !opening, NSClassFromString("XCTestCase") == nil else { return }
    defer { if ready { WatchReceiver.shared.connect(self) } }
    guard library == nil else {
      mic?.foreground()
      lastSweep = .distantPast
      resumePendingWork()
      if book.media.contains(where: { $0.state == .processing }) { scheduleMedia() }
      return
    }
    opening = true
    defer { opening = false }
    do {
      let (vault, library) = try await Task.detached(priority: .userInitiated) {
        StorageWaveFile.discardInterruptedExports()
        let vault = try Vault.open()
        let library = try Library(vault: vault, watchInbox: .local)
        try await library.consumeSeed()
        try await library.maintain(at: Date(), opening: true)
        return (vault, library)
      }.value
      let mic = try Microphone(vault: vault)
      connect(library, microphone: mic)
      mic.foreground()
      await loadLocalRecords()
      if book.media.contains(where: { $0.state == .processing }) { scheduleMedia() }
      scheduleIntelligence()
      schedule()
    } catch LocalError.storage {
      report(LocalError.storage)
    } catch {
      self.error = words("无法打开本机加密记录，请解锁后重试。", "Unlock your iPhone and retry opening local records.")
    }
  }

  func loadLocalRecords() async {
    guard let library else { return }
    await connection.load(library)
    await refresh()
    _ = try? await library.events()
    if let bytes = try? await library.missingSpeechBytes(), speechSetup != .ready {
      speechDownloadMB = (bytes + 999_999) / 1_000_000
    }
    ready = true
  }

  func connect(_ library: Library, microphone mic: Microphone) {
    self.mic = mic
    self.library = library
    relay.connect(to: self, microphone: mic)
    lastSweep = .distantPast
    mic.changed = { [weak self, weak mic] status, on, playing in
      if self?.status != status, let code = PhoneEvent.recordingChange(status) { self?.record(code) }
      self?.status = status
      self?.enabled = on
      self?.playing = playing
      self?.recordingProgress = mic?.savedThrough.map { RecordingProgress(end: $0, input: mic?.input) }
    }
    mic.gapsClosed = { [weak self] gaps in self?.book.gaps = gaps }
    mic.pending = { [weak self] in self?.schedule() }
    mic.cancelPendingPlayback = { [weak self] in self?.clearPlayback() }
    mic.playedToEnd = { [weak self] id in self?.advancePlayback(after: id) ?? false }
    status = mic.status
    enabled = mic.wanted
    resumeMediaIntake()
  }

  func refresh() async {
    guard let library else { return }
    snapshotNumber += 1
    let generation = snapshotNumber
    do {
      let gaps = book.gaps
      if var updated = try await library.snapshot(ifChangedSince: ready ? book.revision : nil, gaps: gaps),
         generation == snapshotNumber {
        // A recording can resume while the library is preparing a snapshot.
        // Keep its committed end time without discarding other library changes.
        if book.gaps != gaps, let closed = book.gaps.last, !updated.gaps.contains(closed) {
          updated.gaps = book.gaps
        }
        if ready, updated.days != book.days { WatchReceiver.shared.retentionChanged(self) }
        let previous = book
        book = updated
        if let id = selectedClip {
          let available = updated.talks.contains { talk in
            if let voicePlayback { return talk.allows(voicePlayback, days: updated.days, now: .now) }
            guard talk.lines.contains(where: { $0.id == id && $0.canPlay }) else { return false }
            return playbackQueue?.availableIDs(in: talk).contains(id) ?? true
          }
          if !available {
            // A tap can land after the model has committed a new set of
            // line IDs but before the UI has received this snapshot.
            if loadingClip == id, playbackQueue?.originalMemo == true, playbackQueue?.position == 1,
               let old = previous.talks.first(where: { $0.pendingWatchAudio && $0.lines.first?.id == id }),
               let replacement = originalMemoIDs(for: old), let first = replacement.first {
              playbackQueue = TranscriptPlaybackQueue(ids: replacement, originalMemo: true)
              fetchClip(first)
            } else { stopPlayback() }
          }
        }
        if ready { scheduleIntelligence() }
      }
      if generation == snapshotNumber, speechSetup != .ready {
        let saved = try await library.queuedRecordingEnd()
        if generation == snapshotNumber, speechSetup != .ready { queuedRecordingEnd = saved }
      }
    } catch { report(error) }
  }

  var canStopRecording: Bool { enabled || status == .starting }
  var canAcceptWatch: Bool {
    ready && !restoringAudio && !removalInProgress && selectedClip == nil && !recordingBlocksAudioRestore && status == .off
  }
  var recordingBlocksAudioRestore: Bool {
    canStopRecording || mic?.hasPendingSave == true || status == .saving || status == .storage
  }

  var downloadNotice: String? {
    guard speechSetup == .idle, speechDownloadMB > 0 else { return nil }
    return words("录音可离线。首次处理需下载约 \(speechDownloadMB) MB 的语音模型。",
                 "Record offline. Tacit downloads about \(speechDownloadMB) MB of models to process the first recording.")
  }

  func restoreLocal(_ prepared: StoragePreparedRestore) async throws -> StorageImportResult {
    guard let library else { throw StorageError.unavailable }
    guard !restoringAudio, !removalInProgress else { throw StorageError.busy }
    guard prepared.summary.audio > 0 else { return try await prepared.restore(into: library) }
    // An atomic audio restore can hold the vault lock longer than the input
    // buffer. A failed final write still owns that queue after a manual stop.
    guard !recordingBlocksAudioRestore else { throw StorageError.recording }
    restoringAudio = true
    defer {
      restoringAudio = false
      resumeMediaIntake()
    }
    return try await prepared.restore(into: library)
  }

  func setRecording(_ value: Bool) {
    guard !value || !restoringAudio else { return }
    let tentative = relay.phase == .starting
    relay.cancel()
    if value { mic?.enable() }
    else if !tentative { mic?.disable() }
  }

  func resume() { mic?.resume() }

  // Coalesce requests that arrive after an inventory was taken. Only a new
  // request or a storage operation interrupting a pass can ask for another
  // one. A failed delivery stays on disk without polling or spinning.
  private func resumeMediaIntake() {
    guard needsMediaIntake, !receivingMedia, !restoringAudio, !removalInProgress else { return }
    Task(priority: .utility) {
      if needsMediaIntake { await receiveSharedMedia() }
    }
  }

  func receiveSharedMedia() async {
    guard let library, !receivingMedia, !restoringAudio, !removalInProgress else {
      needsMediaIntake = true
      return
    }
    needsMediaIntake = false
    receivingMedia = true
    defer {
      receivingMedia = false
      resumeMediaIntake()
    }
    do {
      guard let (inbox, ids) = try await sharedMediaSnapshot() else { return }
      var needsRetry = false, removed = false
      for id in ids {
        if restoringAudio || removalInProgress { needsMediaIntake = true; break }
        if Task.isCancelled { break }
        do {
          switch try await inbox.intake(id, into: library) {
          case .added:
            await refresh()
            scheduleMedia()
          case .removed: removed = true
          case .duplicate, .linked: break
          }
        } catch is CancellationError { break }
        catch { needsRetry = true }
      }
      if needsRetry { throw MediaFailure.storage }
      if removed {
        error = words("分享的资料中有已删除的文件，未恢复。", "Previously deleted files in the share were not restored.")
      }
    } catch {
      self.error = words("部分分享文件仍在加密收件目录中。请确认有足够空间，解锁后重新打开 Tacit。",
                         "Some shared files are still queued. Check free space, unlock the phone and reopen Tacit.")
    }
  }

  // Separate from the recorder's worker: importing never schedules a model
  // download, and one failed original must not strand the rest of its batch.
  func scheduleMedia() {
    guard let library, Date() >= deferUntil,
          ProcessInfo.processInfo.thermalState.rawValue < ProcessInfo.ThermalState.serious.rawValue else { return }
    needsMediaWork = true
    guard mediaWork == nil else { return }
    mediaWork = Task(priority: .utility) {
      defer {
        mediaWork = nil
        if needsMediaWork { scheduleMedia() }
      }
      do {
        needsMediaWork = false
        while !Task.isCancelled, try await library.processNextMedia() {
          await refresh()
          await Task.yield()
        }
      } catch is CancellationError { /* The sealed item is still queued. */ }
      catch { report(error) }
      if mic?.activeRun == nil && !busy { await library.releaseModels() }
    }
  }

  func thermalStateChanged() {
    schedule()
    if ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue {
      mediaWork?.cancel()
    } else if book.media.contains(where: { $0.state == .processing }) { scheduleMedia() }
  }

  func pressure() {
    deferUntil = Date().addingTimeInterval(60)
    mediaWork?.cancel()
    Task {
      await library?.releaseModels()
      try? await Task.sleep(for: .seconds(60))
      if Date() >= deferUntil { thermalStateChanged() }
    }
  }

  // A stopped microphone has no further callbacks to wake the queue. Schedule
  // the earliest retry without capturing an old recording, permission or key.
  private func wakeForSpeechRetry(at date: Date?) {
    speechRetry?.cancel()
    speechRetry = nil
    guard let date else { return }
    speechRetry = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(max(0, date.timeIntervalSinceNow))) }
      catch { return }
      guard !Task.isCancelled else { return }
      self?.schedule()
    }
  }

  // Downloads never hold the library's actor or the recording writer. Re-select
  // work from the vault after waiting, in case it was deleted or expired.
  func prepareSpeech() async throws {
    if speechSetup == .ready { return }
    if let installation { return try await installation.value }
    guard let library else { throw LocalError.unavailable }
    installationRetry?.cancel()
    retryInstallationWhenNeeded = false
    speechSetup = .preparing
    let job = Task(priority: .utility) { try await library.prepareSpeech() }
    installation = job
    defer { installation = nil }
    do {
      try await job.value
      speechSetup = .ready
      queuedRecordingEnd = nil
      speechDownloadMB = 0
      lastSweep = .distantPast
      schedule()
    } catch {
      speechSetup = .waiting
      let delay = installationDelay
      installationDelay = min(900, delay * 2)
      installationRetry = Task { [weak self] in
        do { try await Task.sleep(for: .seconds(delay)) } catch { return }
        // Only retry automatically if the vault still has pending work.
        guard let self, self.speechSetup == .waiting else { return }
        self.resumePendingWork()
      }
      throw error
    }
  }

  func resumePendingWork() {
    // Keep the retry action visible until a download actually starts. The
    // recording that needed it may already have been removed or processed.
    if speechSetup == .waiting { retryInstallationWhenNeeded = true }
    schedule()
  }

  func retrySpeechSetup() {
    guard speechSetup == .waiting else { return }
    // A manual re-transcription can need a model even with an empty capture queue.
    Task { try? await prepareSpeech() }
  }

  func schedule() {
    needsWork = true
    guard !busy, !removalInProgress, let library else { return }
    busy = true
    Task(priority: .utility) {
      defer {
        busy = false
        // Setup can finish while a failed step is yielding to refresh().
        if needsWork && !removalInProgress { schedule() }
      }
      do {
        repeat {
          needsWork = false
          if Date().timeIntervalSince(lastSweep) > 300 {
            do { try await library.maintain(at: Date()) }
            catch LocalError.unreadableTake { /* Keep the warning and drain readable blocks. */ }
            lastSweep = Date()
          }
          if Date() >= deferUntil && ProcessInfo.processInfo.thermalState.rawValue < ProcessInfo.ThermalState.serious.rawValue {
            while !removalInProgress, Date() >= deferUntil,
                  ProcessInfo.processInfo.thermalState.rawValue < ProcessInfo.ThermalState.serious.rawValue,
                  try await library.step(activeRun: mic?.activeRun) {
              await refresh()
              await Task.yield()
            }
            wakeForSpeechRetry(at: await library.nextSpeechRetry)
          }
          let blocked = await library.unreadableTakes
          if processingError != blocked { record(blocked ? .processingFailed : .recovered) }
          processingError = blocked
          await refresh()
          if mic?.activeRun == nil && mediaWork == nil { await library.releaseModels() }
        } while needsWork && !removalInProgress
      } catch SpeechSetupError.needed {
        if speechSetup == .idle || (speechSetup == .waiting && retryInstallationWhenNeeded) {
          Task { try? await self.prepareSpeech() }
        }
        await refresh()
      } catch {
        if !processingError { record(.processingFailed) }
        processingError = true
        await refresh()
      }
    }
  }

  func play(_ id: UUID) {
    if selectedClip == id { stopPlayback(); return }
    playbackQueue = nil
    mic?.replacePlayback()
    fetchClip(id)
  }

  func playVoice(_ source: VoiceExample, savedID: UUID? = nil) {
    if selectedClip == source.anchor { stopPlayback(); return }
    playbackQueue = nil
    mic?.replacePlayback()
    fetchClip(source.anchor, voice: source, savedID: savedID)
  }

  // Only the intact original can follow a re-segmentation. Never jump
  // across a cut, replay an expired clip or substitute another recording.
  private func originalMemoIDs(for old: Conversation) -> [UUID]? {
    guard !old.watchMemoPlaybackIDs.isEmpty,
          let live = book.talks.first(where: { $0.id == old.id && $0.session == old.session }),
          !live.lines.isEmpty,
          abs(live.start.timeIntervalSince(old.start)) <= 0.5 / Double(PCM.rate),
          abs(live.end.timeIntervalSince(old.end)) <= 0.5 / Double(PCM.rate) else { return nil }
    let ids = live.watchMemoPlaybackIDs
    return ids.isEmpty ? nil : ids
  }

  func playContinuously(_ talk: Conversation) {
    guard playbackQueue == nil else { stopPlayback(); return }
    let ids = talk.pendingWatchAudio && talk.transcript.isEmpty
      ? originalMemoIDs(for: talk) ?? [] : talk.continuousPlaybackIDs
    guard let first = ids.first else { return }
    playbackQueue = TranscriptPlaybackQueue(ids: ids, originalMemo: talk.transcript.isEmpty)
    if selectedClip != first {
      mic?.replacePlayback()
      fetchClip(first)
    }
  }

  private func advancePlayback(after id: UUID) -> Bool {
    guard var queue = playbackQueue, queue.current == id,
          let talk = book.talks.first(where: { $0.lines.contains { $0.id == id } }) else { return false }
    let available = queue.availableIDs(in: talk)
    guard available.contains(id), let next = queue.advance(after: id, available: available) else { return false }
    playbackQueue = queue
    fetchClip(next)
    return true
  }

  private func fetchClip(_ id: UUID, voice: VoiceExample? = nil, savedID: UUID? = nil) {
    guard let library, let mic else { clearPlayback(); return }
    voicePlayback = voice
    let memo = book.talks.first { talk in
      talk.pendingWatchAudio && talk.lines.contains { $0.id == id }
    }
    if library.holdMemo(memo?.id) { schedule() }
    let request = UUID()
    audioRequest = request
    loadingClip = id
    Task {
      await mic.waitForSave()
      guard audioRequest == request else { return }
      let samples: PCM
      do {
        if memo != nil, playbackQueue?.originalMemo == true, playbackQueue?.position == 1 {
          // The hold is already registered, so this actor hop also waits
          // out any last transaction that preceded the tap.
          await refresh()
          guard audioRequest == request else { return }
        }
        if let voice {
          samples = try await library.voiceAudio(voice, savedID: savedID)
        } else {
          samples = try await library.audio(id, forPlayback: true)
        }
      } catch {
        guard audioRequest == request else { return }
        stopPlayback()
        report(error)
        return
      }
      guard audioRequest == request else { return }
      do {
        try await mic.play(samples, id: id)
        if audioRequest == request { loadingClip = nil }
      }
      catch {
        stopPlayback()
        switch error {
        case PlaybackError.outputChanged:
          self.error = words("播放设备已改变。请确认声音会从哪里播放，再点回听。",
                             "Audio output changed. Check the output before playing again.")
        case LocalError.storage:
          self.error = words("录音未能保存。请先腾出空间，回到时间线重试保存。",
                             "Couldn’t save the recording. Free up space and retry saving on the timeline.")
        default:
          self.error = words("无法回听，请检查音频设备后重试。", "Can’t play this clip. Check your audio device and try again.")
        }
      }
    }
  }

  private func clearPlayback() {
    audioRequest = UUID()
    voicePlayback = nil
    loadingClip = nil
    playbackQueue = nil
    if library?.holdMemo(nil) == true { schedule() }
  }

  func stopPlayback() {
    mic?.endPlayback()
  }

  func prepareMediaPlayback(stop: @escaping () -> Void) async throws -> Bool {
    guard let mic, !removalInProgress, !restoringAudio else { throw LocalError.unavailable }
    clearPlayback()
    mic.replacePlayback()
    do { return try await mic.prepareMediaPlayback(stop: stop) }
    catch { mic.endPlayback(); throw error }
  }

  func confirm(_ candidate: VoiceCandidate, mine: Bool) {
    stopPlayback()
    change { try await $0.answer(candidate, mine: mine) }
  }

  func forget() { change { try await $0.forgetVoice() } }

  func transcribe(_ talk: Conversation) {
    // The frozen confirmation must not reclassify a published sentence as
    // manual consent, or include any new line recorded since it appeared.
    let ids = talk.untranscribedClips
    if speechSetup == .waiting { retryInstallationWhenNeeded = true }
    change { try await $0.requestText(talk: talk.id, selected: ids) }
  }

  func changeRecordingHold(_ selection: RecordingHold) async {
    guard let library else { return }
    do { try await library.changeRecordingHold(selection) }
    catch { report(error) }
    await refresh()
  }

  func impact(days: Int, at now: Date) async throws -> RetentionImpact {
    guard let library else { throw LocalError.unavailable }
    return try await library.retentionImpact(days, at: now)
  }

  func retain(days: Int, at now: Date, approved: RetentionImpact) {
    stopPlayback()
    change { try await $0.maintain(at: now, retention: days, approved: approved) }
  }

  private func change(_ action: @escaping (Library) async throws -> Void) {
    guard let library else { return }
    Task {
      do { try await action(library) } catch { report(error) }
      await refresh()
      schedule()
    }
  }

  func delete(_ selection: Erasure, through confirmed: Date = .now, onFailure: ((String) -> Void)? = nil) async -> Bool {
    guard !removalInProgress, !restoringAudio, let library else {
      onFailure?(words("本机记录正在更新，请稍后重试。", "Local records are being updated. Try again shortly."))
      return false
    }
    removalInProgress = true
    let wasPlaying = selectedClip != nil
    mic?.endPlayback(resume: false)
    var seal = false
    defer {
      removalInProgress = false
      if seal { mic?.resumeAfterRemoval() }
      resumeMediaIntake()
      schedule()
    }
    do {
      var sealedTakes: SealedCapture?
      switch selection {
      case .since(let cutoff):
        // Keep the retiring run until pauseForRemoval has prevented a
        // replacement. Its last input may be just ahead of wall time.
        guard cutoff < confirmed else { throw LocalError.changed }
        seal = true
      case .conversation(let id):
        await mic?.waitForSave()
        // Compare after the actor hop. Stop may have retired this mic, with a
        // final failed write still belonging to the original session.
        if let session = try await library.growingSession(of: id) {
          seal = session == mic?.activeSession
        }
      }
      if seal {
        let previousRun = mic?.activeRun
        try await mic?.pauseForRemoval()
        if case .since = selection {
          // A new microphone run's first buffer can be timestamped just
          // before the tap. Only the queue sealed here belongs to this cut.
          sealedTakes = try await SealedCapture.snapshot(in: library.vault, lastRun: previousRun)
        }
        mic?.resumeAfterRemoval()
        seal = false
      } else { mic?.tick() }
      // Neither watch file verification nor cleanup should pause capture.
      let plan = try await library.prepareWatchCut(selection, through: confirmed)
      let result = try await library.commitErasure(selection, plan: plan, sealedTakes: sealedTakes)
      record(.deleted)
      await refresh()
      if result == .cleanupPending {
        error = words("已删除记录。本机仍有加密文件待清理，请检查可用空间后重新打开 Tacit。",
                      "Records deleted. Some encrypted files still need cleanup. Check storage and reopen Tacit.")
      }
      Task {
        await revokeOldBackups()
        await connection.sync(self, retry: true)
      }
      return true
    } catch {
      // A failed seal or an interrupted playback must not strand the mic.
      if seal {
        mic?.resumeAfterRemoval()
        seal = false
      } else if wasPlaying {
        mic?.tick()
      }
      if let onFailure {
        switch error {
        case WatchInbox.ErasureIssue.unreadableDelivery:
          onFailure(words("有一份手表录音无法核对时间，未执行删除。请检查手表上的待同步录音。",
                          "A watch recording’s time couldn’t be verified. Nothing was deleted. Check pending recordings on the watch."))
        case LocalError.changed:
          onFailure(words("录音已变化，未执行删除。请重新核对范围。", "Recordings changed. Nothing was deleted. Review the time range again."))
        default:
          onFailure(words("未能删除。请检查本机可用空间，解锁后重试。", "Couldn’t delete. Check free space, unlock this iPhone and try again."))
        }
      } else { report(error) }
      await refresh()
      return false
    }
  }

  func revokeOldBackups() async {
    guard let library else { return }
    do { try await StorageCloud.shared.revokeAfterErasure(library) }
    catch {
      self.error = words("已在本机删除。云备份尚未确认撤回旧版本，请在云备份里重试。", "Deleted locally. Retry cloud backup to revoke old versions.")
    }
  }

  func report(_ issue: Error) {
    switch issue {
    case SpeechSetupError.needed:
      error = words("正在准备本机语音模型，请稍后重试。", "Preparing on-device speech models. Try again shortly.")
      if speechSetup == .idle || speechSetup == .waiting { Task { try? await self.prepareSpeech() } }
    case LocalError.changed: error = words("记录已变化，请重新确认。", "Records changed. Review them again.")
    case LocalError.missing: error = words("找不到这段原声。", "The original audio is unavailable.")
    default: error = words("操作未完成，请检查本机存储空间后重试。", "Check available storage and try again.")
    }
  }
}

@main
struct TacitApp: App {
  init() { WatchReceiver.shared.start() }

  @AppStorage("appearance") private var appearance = PhoneAppearance.system
  @State private var phone = Phone()
  @State private var imported: ForwardedChat?
  @State private var incomingMedia: [URL] = []
  struct ForwardedChat: Identifiable { let id = UUID(); let url: URL }
  @Environment(\.scenePhase) private var phase

  var body: some Scene {
    WindowGroup {
      NavigationStack {
        Timeline()
      }
      .onOpenURL { url in
        guard url.isFileURL else { return }
        if url.pathExtension.lowercased() == "zip" { imported = ForwardedChat(url: url) }
        else { incomingMedia.append(url) }
      }
      .sheet(isPresented: Binding(get: { !incomingMedia.isEmpty }, set: { if !$0 { incomingMedia = [] } })) {
        NavigationStack { MediaImportPage(received: incomingMedia) }
      }
      .sheet(item: $imported) { item in
        NavigationStack {
          WeChatImportPage(url: item.url)
            .toolbar { Button(words("完成", "Done")) { imported = nil } }
        }
      }
      .environment(phone)
      .tint(Paper.accent)
      .modifier(PhonePaperLight(appearance: appearance))
      .preferredColorScheme(appearance.scheme)
      .onChange(of: phase, initial: true) { _, current in
        phone.relay.setActive(current == .active, background: current == .background)
        if current != .active { phone.stopPlayback() }
      }
      .task(id: phase) {
        guard phase == .active else { return }
        await phone.open()
        if let library = phone.library {
          Task(priority: .utility) { await phone.receiveSharedMedia() }
          Task(priority: .utility) { await StorageCloud.shared.scheduledBackup(library) }
        }
        while !Task.isCancelled {
          await phone.connection.sync(phone)
          do { try await Task.sleep(for: .seconds(20)) } catch { break }
        }
      }
      .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
        phone.pressure()
      }
      .onReceive(NotificationCenter.default.publisher(for: ProcessInfo.thermalStateDidChangeNotification)) { _ in
        phone.thermalStateChanged()
      }
      .alert(words("未能完成", "Couldn’t finish"), isPresented: Binding(
        get: { phone.error != nil }, set: { if !$0 { phone.error = nil } }
      )) { Button(words("好", "OK")) { phone.error = nil } }
      message: { SwiftUI.Text(phone.error ?? "") }
    }
  }
}
