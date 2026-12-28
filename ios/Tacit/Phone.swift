import SwiftUI
import UIKit

func words(_ zh: String, _ en: String) -> String {
  Bundle.main.preferredLocalizations.first?.hasPrefix("zh") == true ? zh : en
}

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
  private(set) var book = Daybook()
  private(set) var status = MicrophoneStatus.off
  private(set) var enabled = false
  private(set) var playing: UUID?
  private(set) var ready = false
  private(set) var processingError = false
  private(set) var restoringAudio = false
  var error: String?
  @ObservationIgnored private(set) var library: Library?
  @ObservationIgnored private var mic: Microphone?
  @ObservationIgnored private var busy = false
  @ObservationIgnored private var needsWork = false
  @ObservationIgnored private var lastSweep = Date.distantPast
  @ObservationIgnored private var opening = false
  @ObservationIgnored private var audioRequest = UUID()
  @ObservationIgnored private var snapshotNumber = 0
  @ObservationIgnored private var removalInProgress = false
  @ObservationIgnored private var deferUntil = Date.distantPast
  @ObservationIgnored private var speechRetry: Task<Void, Never>?

  func open() async {
    // Hosted tests only touch their own temporary vaults.
    guard !opening, NSClassFromString("XCTestCase") == nil else { return }
    guard library == nil else {
      mic?.foreground()
      lastSweep = .distantPast
      resumePendingWork()
      return
    }
    opening = true
    defer { opening = false }
    do {
      let (vault, library) = try await Task.detached(priority: .userInitiated) {
        StorageWaveFile.discardInterruptedExports()
        let vault = try Vault.open()
        let library = try Library(vault: vault)
        try await library.consumeSeed()
        try await library.maintain(at: Date(), opening: true)
        return (vault, library)
      }.value
      let mic = try Microphone(vault: vault)
      connect(library, microphone: mic)
      await connection.load(library)
      await refresh()
      _ = try? await library.events()
      if let bytes = try? await SpeechInstaller.shared.missingBytes() {
        speechDownloadMB = (bytes + 999_999) / 1_000_000
      }
      ready = true
      scheduleIntelligence()
      mic.foreground()
      schedule()
    } catch LocalError.storage {
      report(LocalError.storage)
    } catch {
      self.error = words("无法打开本机加密记录，请解锁后重试。", "Unlock your iPhone and retry opening local records.")
    }
  }

  func connect(_ library: Library, microphone mic: Microphone) {
    self.mic = mic
    self.library = library
    lastSweep = .distantPast
    mic.changed = { [weak self] status, on, playing in
      if self?.status != status, let code = PhoneEvent.recordingChange(status) { self?.record(code) }
      self?.status = status
      self?.enabled = on
      self?.playing = playing
    }
    mic.pending = { [weak self] in self?.schedule() }
    mic.cancelPendingPlayback = { [weak self] in self?.audioRequest = UUID() }
    status = mic.status
    enabled = mic.wanted
  }

  func refresh() async {
    guard let library else { return }
    snapshotNumber += 1
    let generation = snapshotNumber
    do {
      if let updated = try await library.snapshot(ifChangedSince: ready ? book.revision : nil, gaps: book.gaps),
         generation == snapshotNumber {
        book = updated
        if ready { scheduleIntelligence() }
      }
    } catch { report(error) }
  }

  var canStopRecording: Bool { enabled || status == .starting }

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
    // buffer. Never make starting, running or interrupted capture wait on it.
    guard !canStopRecording else { throw StorageError.recording }
    restoringAudio = true
    defer { restoringAudio = false }
    return try await prepared.restore(into: library)
  }

  func setRecording(_ value: Bool) {
    guard !value || !restoringAudio else { return }
    if value { mic?.enable() }
    else { mic?.disable() }
  }

  func resume() { mic?.foreground() }

  func pressure() {
    deferUntil = Date().addingTimeInterval(60)
    Task {
      await library?.releaseModels()
      try? await Task.sleep(for: .seconds(60))
      if Date() >= deferUntil { schedule() }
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
          if mic?.activeRun == nil { await library.releaseModels() }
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
    guard let library else { return }
    if playing == id { stopPlayback(); return }
    let request = UUID()
    audioRequest = request
    Task {
      guard audioRequest == request else { return }
      let samples: PCM
      do {
        samples = try await library.audio(id)
      } catch {
        if audioRequest == request { report(error) }
        return
      }
      guard audioRequest == request else { return }
      do { try mic?.play(samples, id: id) } catch { report(error) }
    }
  }

  func stopPlayback() {
    audioRequest = UUID()
    mic?.endPlayback()
  }

  func confirm(_ candidate: VoiceCandidate, mine: Bool) {
    stopPlayback()
    change { try await $0.answer(candidate, mine: mine) }
  }

  func forget() { change { try await $0.forgetVoice() } }

  func transcribe(_ talk: Conversation) {
    let ids = Set(talk.lines.filter(\.hasAudio).map(\.id))
    if speechSetup == .waiting { retryInstallationWhenNeeded = true }
    change { try await $0.requestText(talk: talk.id, selected: ids) }
  }

  func impact(days: Int, at now: Date) async throws -> Int {
    guard let library else { throw LocalError.unavailable }
    return try await library.retentionImpact(days, at: now)
  }

  func retain(days: Int, at now: Date, approved: Int) {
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

  func delete(_ selection: Erasure) async -> Bool {
    guard !removalInProgress, let library else { return false }
    removalInProgress = true
    audioRequest = UUID()
    var seal: Bool
    switch selection {
    case .since: seal = true
    case .conversation(let id):
      seal = book.talks.first?.id == id && book.talks.first?.session == mic?.activeSession
    }
    defer {
      removalInProgress = false
      if seal { mic?.resumeAfterRemoval() }
      schedule()
    }
    do {
      if seal {
        try mic?.pauseForRemoval()
        // New input has a new session, so draining the old conversation cannot
        // include it. Time-range erasure must keep input paused until commit.
        if case .conversation = selection {
          mic?.resumeAfterRemoval()
          seal = false
        }
      } else { stopPlayback() }
      try await library.erase(selection)
      record(.deleted)
      await refresh()
      Task {
        await revokeOldBackups()
        await connection.sync(self, retry: true)
      }
      return true
    } catch {
      report(error)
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
  @AppStorage("appearance") private var appearance = PhoneAppearance.system
  @State private var phone = Phone()
  @State private var imported: ForwardedChat?
  struct ForwardedChat: Identifiable { let id = UUID(); let url: URL }
  @Environment(\.scenePhase) private var phase

  var body: some Scene {
    WindowGroup {
      NavigationStack {
        Timeline()
      }
      .onOpenURL { url in
        guard url.isFileURL, url.pathExtension.lowercased() == "zip" else { return }
        imported = ForwardedChat(url: url)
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
      .task(id: phase) {
        guard phase == .active else { return }
        await phone.open()
        if let library = phone.library {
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
        phone.schedule()
      }
      .alert(words("未能完成", "Couldn’t finish"), isPresented: Binding(
        get: { phone.error != nil }, set: { if !$0 { phone.error = nil } }
      )) { Button(words("好", "OK")) { phone.error = nil } }
      message: { SwiftUI.Text(phone.error ?? "") }
    }
  }
}
