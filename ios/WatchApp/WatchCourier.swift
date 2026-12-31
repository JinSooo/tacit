import CryptoKit
import Observation
import WatchConnectivity

/// WC owns transport scheduling. Only a matching authenticated receipt from
/// the phone's committed vault can automatically retire a local recording.
@MainActor @Observable
final class WatchCourier: NSObject, WCSessionDelegate {
  typealias Scan = @Sendable (WristOutbox, Bool) throws -> WristOutbox.Inventory
  let recorder: WristRecorder
  let link: WristLink
  let desktop = WristDesktopQueue()
  let playback: WristPlayback
  private(set) var delivery = WristDelivery()
  private(set) var copies = [WristCopy]()
  @ObservationIgnored private var box: WristOutbox?
  @ObservationIgnored private var recipient: Data?
  @ObservationIgnored private var delivered = Set<UUID>()
  @ObservationIgnored private var wake: Task<Void, Never>?
  @ObservationIgnored private var refreshTask: Task<Void, Never>?
  @ObservationIgnored private var recovery: Task<WristOutbox.Inventory, Error>?
  @ObservationIgnored private var dirty = false
  @ObservationIgnored private var selected: UUID?
  private let session: WCSession?
  private let scan: Scan

  override convenience init() {
    self.init(recorder: WristRecorder(input: WristMicrophone()), box: nil,
              session: NSClassFromString("XCTestCase") == nil ? .default : nil)
  }

  init(recorder: WristRecorder, box: WristOutbox?, session: WCSession?,
       playback: WristPlayback? = nil,
       scan: @escaping Scan = { try $0.pending(recoverDrafts: $1) }) {
    self.recorder = recorder
    self.playback = playback ?? WristPlayback()
    self.link = WristLink(session: session)
    self.box = box
    self.session = session
    self.scan = scan
    super.init()
    desktop.changed = { [weak self] in self?.refresh() }
    self.playback.onEnded = { [weak self] in self?.refresh() }
    guard session != nil || box != nil else { return }
    link.hasConsent = { [weak recorder] in recorder?.mayShareRecording() == true }
    link.hasLiveInput = { [weak recorder] in recorder?.hasLiveInput == true }
    recorder.onFirstSave = { [weak self] in self?.link.saved() }
    recorder.onCheckpoint = { [weak self] in self?.link.checkpoint() }
    recorder.onResumeRequested = { [weak self] token in self?.open(resuming: token) }
    recorder.onDeliveryChange = { [weak self] in
      guard let self else { return }
      if self.recorder.problem == .denied {
        self.link.end()
      } else if self.recorder.phase == .idle, let problem = self.recorder.problem {
        self.link.paused(canResume: problem == .interrupted || problem == .input,
                         waiting: self.recorder.resumeToken != nil, event: self.recorder.interruption)
      }
      self.refresh()
    }
    link.resume = { [weak self] in
      guard let self, recorder.phase == .idle, recorder.foreground, recorder.pendingInput == nil,
            recorder.problem == .interrupted || recorder.problem == .input else { return }
      self.open()
    }
    link.relinquish = { [weak recorder] in recorder?.endCapture() }
    session?.delegate = self
    session?.activate()
  }

  func press() {
    if recorder.phase == .idle, recorder.resumeToken == nil { open(); return }
    link.stopLocalInput()
    recorder.stop()
  }

  private func open(resuming token: UUID? = nil) {
    guard recorder.foreground, recorder.phase == .idle, recorder.pendingInput == token else { return }
    playback.stop()
    desktop.pause()
    do {
      if box == nil { box = try WristOutbox.open() }
      if let box { try desktop.load(box) }
    } catch {
      delivery = WristDelivery(state: .locked)
      return
    }
    link.willStart()
    let preceding = recorder.interruptedRecording
    if token == nil {
      recorder.cancelResume()
      if link.interrupted { link.end() }
    }
    // Reserve the stop control before yielding. A stale tap must not stop a
    // newer playback or request microphone access when its wait finishes.
    guard let request = recorder.prepareInput(resuming: token) else { return }
    let previous = recovery
    previous?.cancel()
    updateRecipient()
    if delivery.state == .sent { delivery = WristDelivery() }
    delivered.removeAll()
    Task {
      defer {
        if recorder.foreground, recorder.phase == .idle { refresh() }
      }
      _ = await previous?.result
      guard recorder.pendingInput == request else { return }
      await playback.stopAndWait()
      await recorder.start(box: box, recipient: desktop.captureRecipient ?? recipient,
                           resuming: token, resumedFrom: preceding, prepared: request)
    }
  }

  func setActive(_ active: Bool, background: Bool = false) {
    guard session != nil || box != nil else { return }
    recorder.foreground = active
    link.setActive(active)
    if active {
      if session?.activationState == .notActivated { session?.activate() }
      refresh()
    } else {
      playback.stop()
      desktop.pause()
      recovery?.cancel()
      if background, recorder.phase == .requesting {
        recorder.stop(reason: .interrupted)
      }
    }
  }

  func listen(_ id: UUID) {
    if playback.active == id { playback.stop(); return }
    guard recorder.foreground, recorder.phase == .idle, recorder.resumeToken == nil,
          let box, copies.contains(where: { $0.id == id && $0.state != .damaged }) else { return }
    desktop.pause()
    playback.play(id, box: box)
    if playback.active == nil { refresh() }
  }

  func retry(_ id: UUID) {
    guard recorder.foreground, recorder.phase == .idle, copies.contains(where: { $0.id == id && $0.canRetry }) else { return }
    if copies.first(where: { $0.id == id })?.upload != nil {
      do { try requestTranscription(id, consent: false) }
      catch { delivery = WristDelivery(state: .locked) }
    } else { refresh(retrying: id) }
  }

  func selectComputer(_ value: WristComputer?) throws {
    guard recorder.foreground, recorder.phase == .idle, recorder.resumeToken == nil, let box
    else { throw WristTransfer.Failure.inaccessible }
    try desktop.select(value, box: box)
  }

  func requestTranscription(_ id: UUID, consent: Bool = true) throws {
    guard recorder.foreground, recorder.phase == .idle, recorder.resumeToken == nil, let box
    else { throw WristTransfer.Failure.inaccessible }
    try desktop.retry(id, consent: consent, box: box)
  }

  func removeLocalCopy(_ id: UUID) throws {
    guard recorder.foreground, recorder.phase == .idle, recorder.pendingInput == nil, recovery == nil,
          let box, copies.contains(where: { $0.id == id }) else {
      throw WristTransfer.Failure.inaccessible
    }
    // Best effort for work still in WC's queue. A delivered file cannot be recalled.
    if playback.active == id { playback.stop() }
    if let session, session.activationState == .activated {
      for transfer in session.outstandingFileTransfers where Self.id(transfer.file.metadata) == id { transfer.cancel() }
      for check in session.outstandingUserInfoTransfers where Self.id(check.userInfo) == id { check.cancel() }
    }
    desktop.pause()
    try box.removeLocalCopy(id, excluding: recorder.active)
    // A removed interrupted memo can no longer authorize a continuation.
    // Leave other queued copies and their independent recording untouched.
    if recorder.interruptedRecording == id {
      link.end()
      recorder.endCapture()
    }
    delivered.removeAll()
    refresh()
  }

  // SwiftUI completes the system's background task when this action returns.
  func receiveBackground() async {
    if let session {
      if session.activationState == .notActivated { session.activate() }
      for _ in 0..<80 {
        if session.activationState == .activated && !session.hasContentPending { break }
        do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
      }
    }
    await Task.yield()
    refresh()
    await refreshTask?.value
  }

  private func updateRecipient() {
    guard let session, session.activationState == .activated else { return }
    let key = session.receivedApplicationContext[WristTransfer.phoneKey] as? Data
    recipient = key.flatMap { try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: $0).rawRepresentation }
  }

  private func refresh(retrying id: UUID? = nil) {
    wake?.cancel()
    if recorder.deferTransfers {
      desktop.pause()
      recovery?.cancel()
    }
    if recorder.phase == .idle, let last = recorder.lastSaved, !delivered.contains(last), delivery.state == .sent {
      delivery = WristDelivery()
    }
    if let id { selected = id }
    dirty = true
    guard refreshTask == nil else { return }
    refreshTask = Task { [weak self] in
      guard let self else { return }
      defer { refreshTask = nil }
      while dirty {
        dirty = false
        do {
          if box == nil { box = try WristOutbox.open() }
          guard let box else { return }
          try desktop.load(box)
          // Background WC wakes and live capture inspect only small journals
          // and file lengths. Only an idle foreground app repairs old drafts.
          let repair = recorder.foreground && recorder.phase == .idle && recorder.resumeToken == nil &&
            !recorder.deferTransfers
          let worker = Task.detached(priority: .utility) { [scan] in try scan(box, repair) }
          if repair { recovery = worker }
          let result = await worker.result
          recovery = nil
          // A receipt, deletion or newly sealed file supersedes this snapshot.
          guard !worker.isCancelled, !dirty else { continue }
          publish(try result.get(), from: box)
          selected = nil
        } catch {
          copies = []
          delivery = WristDelivery(state: .locked)
        }
      }
    }
  }

  private func publish(_ queue: WristOutbox.Inventory, from box: WristOutbox) {
    let connection = session?.activationState == .activated ? session : nil
    updateRecipient()
    let retention = connection?.receivedApplicationContext[WristTransfer.retentionKey] as? Int
    let files = connection?.outstandingFileTransfers ?? []
    let checks = connection?.outstandingUserInfoTransfers ?? []
    let outstanding = Set(files.compactMap { Self.id($0.file.metadata) } + checks.compactMap { Self.id($0.userInfo) })
    var fileSlot = files.isEmpty
    let deferTransfer = recorder.deferTransfers
    var waiting = [WristCopy]()
    var next: Date?
    let now = Date()
    if recorder.foreground, recorder.phase == .idle, recorder.resumeToken == nil,
       playback.active == nil, !deferTransfer {
      next = desktop.run(queue.entries, box: box, at: now)
    }
    for entry in queue.entries {
      var item = WristCopy(id: entry.id, start: entry.audio.start, duration: entry.audio.duration,
                           interrupted: entry.audio.interrupted, queued: outstanding.contains(entry.id))
      if WristComputer.keptOnWatch(entry.recipient) {
        let upload = entry.upload ?? WristUpload()
        item.upload = upload
        item.watchOnly = entry.recipient == WristComputer.watchOnly
        item.detached = desktop.computer?.recipient != entry.recipient
        item.needsVerification = !item.detached && desktop.computer?.needsVerification == true
        item.queued = entry.id == desktop.sending
        // A local original from a previous pairing is not an error on the
        // current computer. Its detail still explains why it stays here.
        item.state = item.detached ? .waiting : item.needsVerification ? .changed : upload.state == .retry ? .retry :
          upload.state == .stalled ? .stalled : upload.state == .expired ? .expired : .waiting
      } else if entry.dispatch.removedOnPhone == true {
        item.state = .removed
      } else if let connection, let recipient, connection.isCompanionAppInstalled {
        do {
          let slot = fileSlot && (selected == nil || selected == entry.id)
          if !deferTransfer, !item.queued,
             let submission = try box.prepare(for: entry.id, recipient: recipient, retention: retention,
                                              at: now, manual: selected == entry.id, fileSlot: slot,
                                              recording: recorder.phase != .idle || recorder.resumeToken != nil) {
            switch submission {
            case .file(let data):
              connection.transferFile(box.file(entry.id), metadata: [WristTransfer.fileKey: data])
              fileSlot = false
            case .inquiry(let data):
              connection.transferUserInfo([WristTransfer.inquiryKey: data])
            }
            item.queued = true
          }
          let dispatch = item.queued ? try box.load(entry.id).dispatch : entry.dispatch
          if dispatch.rejectedDays != nil { item.state = .expired }
          else if dispatch.failed { item.state = dispatch.due == nil ? .stalled : .retry }
          else if connection.iOSDeviceNeedsUnlockAfterRebootForReachability { item.state = .unlockPhone }
          else if dispatch.waitingForPhone { item.state = .openPhone }
          if let due = dispatch.due, due > now { next = min(next ?? due, due) }
        } catch WristTransfer.Failure.changedPhone { item.state = .changed }
        catch { item.state = .damaged }
      } else if connection != nil {
        item.state = .openPhone
      }
      waiting.append(item)
    }
    for index in waiting.indices {
      waiting[index].busy = deferTransfer || (!fileSlot && waiting[index].upload == nil)
    }
    waiting += queue.damaged.map { WristCopy(id: $0, state: .damaged) }
    copies = waiting
    let sent = recorder.lastSaved.map(delivered.contains) ?? !delivered.isEmpty
    let first = waiting.first { $0.state != .waiting } ?? waiting.first
    delivery = WristDelivery(state: first?.state ?? (sent ? .sent : .ready), pending: waiting.count,
                             interrupted: waiting.contains(where: \.interrupted), direct: first?.upload != nil,
                             pairingUnreadable: desktop.pairingUnreadable)
    if let next {
      wake = Task { [weak self] in
        do { try await Task.sleep(for: .seconds(max(1, next.timeIntervalSinceNow))) } catch { return }
        self?.refresh()
      }
    }
  }

  private nonisolated static func id(_ metadata: [String: Any]?) -> UUID? {
    if let data = metadata?[WristTransfer.fileKey] as? Data {
      return try? WristTransfer.decode(WristEnvelope.self, from: data).id
    }
    if let data = metadata?[WristTransfer.inquiryKey] as? Data {
      return try? WristTransfer.decode(WristInquiry.self, from: data).envelope.id
    }
    return nil
  }

  nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
    Task { @MainActor in refresh() }
  }

  nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    Task { @MainActor in refresh() }
  }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    // The phone reads the current state on reconnection. Re-announcing an
    // old event here could be mistaken for a fresh charging transition.
    Task { @MainActor in refresh() }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessageData data: Data,
                           replyHandler: @escaping (Data) -> Void) {
    let message = RecordingRelay.read(data)
    Task { @MainActor in
      guard session === self.session, session.activationState == .activated else {
        replyHandler(RecordingRelay.unavailable.packet)
        return
      }
      let answer = await message.deliver { question in
        await RelayRequest.send(question, via: session)
      } apply: { request in
        guard session === self.session, session.activationState == .activated,
              session.isCompanionAppInstalled else { return .unavailable }
        let ready = recorder.pendingInput == nil && (recorder.phase == .idle || recorder.phase == .recording)
        return link.answer(request, ready: ready)
      }
      replyHandler(answer.packet)
    }
  }

  nonisolated func sessionCompanionAppInstalledDidChange(_ session: WCSession) {
    Task { @MainActor in refresh() }
  }

  nonisolated func session(_ session: WCSession, didFinish transfer: WCSessionFileTransfer, error: Error?) {
    guard let id = Self.id(transfer.file.metadata) else { return }
    let failed = error != nil
    Task { @MainActor in
      if failed { try? box?.transportFailed(id) }
      refresh()
    }
  }

  nonisolated func session(_ session: WCSession, didFinish transfer: WCSessionUserInfoTransfer, error: Error?) {
    guard Self.id(transfer.userInfo) != nil else { return }
    Task { @MainActor in refresh() }
  }

  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
    guard let data = userInfo[WristTransfer.receiptKey] as? Data,
          let receipt = try? WristTransfer.decode(WristReceipt.self, from: data) else { return }
    Task { @MainActor in
      if box == nil { box = try? WristOutbox.open() }
      guard let box, let saved = try? box.receive(receipt) else { return }
      if saved { delivered.insert(receipt.id) }
      refresh()
    }
  }
}
