import AppKit
import ApplicationServices
import Carbon.HIToolbox
import SwiftUI
import CollectorCore

/// 菜单栏采集端。所有读取都在这里做，hub 只接收数据。
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
  /// 第二个实例启动时发这个通知，请已在运行的采集端打开窗口。
  static let showWindowNotification = "\(LegacyMigration.bundleID).show-window"
  let config: Config
  let screenExclusions: ScreenExclusionStore
  private let pauseClock: () -> Date
  private let pauseCalendar: Calendar
  private var capturePause: GlobalCapturePause

  init(config: Config, settings: SettingsStore = UserDefaults.standard,
       pauseClock: @escaping () -> Date = { .now }, pauseCalendar: Calendar = .autoupdatingCurrent) {
    self.config = config
    toggles = SourceToggles(store: settings)
    // Restore before registering any input, including a launchd takeover.
    capturePause = GlobalCapturePause(preferences: settings, now: pauseClock())
    self.screenExclusions = ScreenExclusionStore(directory: config.dataDir)
    self.pauseClock = pauseClock
    self.pauseCalendar = pauseCalendar
  }
  let toggles: SourceToggles
  lazy var sources = DataSourceRegistry(toggles: toggles)
  lazy var remoteAccess = RemoteDeviceAccess(dataDirectory: config.dataDir, writeGate: switchWriteGate)
  lazy var deviceSession = HostDeviceSession(
    origin: { [config] in config.hubURL },
    files: LocalDeviceLink.Files(directory: config.dataDir),
    keys: .keychain, remoteAccess: remoteAccess
  )
  let switchWriteGate = RemoteSwitchWriteGate()
  @MainActor lazy var linkedRecordings = LinkedRecordingBackup(config: config, gate: switchWriteGate) { [viewerDataSource] in
    try await LinkedRecordingTarget.current(in: viewerDataSource)
  }
  lazy var remotePairing = RemotePairing(dataDirectory: config.dataDir)
  lazy var hub = HubClient(config: config, deviceSession: deviceSession, writeGate: switchWriteGate, diagnostics: true, onHealthEvent: { [weak self] in
    nonisolated(unsafe) let delegate = self
    DispatchQueue.main.async { delegate?.writeStatus() }
  }, onLinked: { [weak self] _ in
    nonisolated(unsafe) let delegate = self
    DispatchQueue.main.async {
      guard let source = delegate?.viewerDataSource else { return }
      Task { await source.activateIfLinked() }
    }
    DispatchQueue.main.async {
      delegate?.observeCaptureState()
      delegate?.writeStatus(forceReport: true)
    }
  })
  lazy var api = HubAPI(base: { [config] in config.hubURL }, token: { [config] in config.token },
                        deviceAction: { [weak self] op, body, timeout, route in
    try await self?.viewerDataSource.sendAction(op: op, body: body, timeout: timeout, on: route)
  }, hubRoute: { [config] in try config.hubRoute() }, writeGate: switchWriteGate)
  lazy var viewerDataSource: AdaptiveViewerDataSource = {
    let widgetURL = WidgetSnapshot.fileURL.flatMap { file in
      file.deletingLastPathComponent().deletingLastPathComponent().path == config.dataDir.standardizedFileURL.path ? file : nil
    }
    return AdaptiveViewerDataSource(
      http: HTTPViewerDataSource(api: api),
      dataDir: config.dataDir,
      originProvider: { [config] in config.hubURL },
      widgetSnapshotURL: widgetURL,
      onUpdate: { [weak self] result in
        let delegate = self
        await MainActor.run {
          guard let delegate, !delegate.terminating else { return }
          delegate.widgetPublisher?.refresh()
          delegate.viewer.store.applyRemoteSync(dropContent: !result.goneRecordIDs.isEmpty || result.didReset,
                                                contentChanged: result.deletedCount > 0 || result.upsertedCount > 0,
                                                reset: result.didReset)
        }
      },
      onWipe: { [weak self] reason in
        let delegate = self
        await MainActor.run {
          guard let delegate, !delegate.terminating else { return }
          if !delegate.config.allowsLocalHub, reason == .deviceRemoved || reason == .roleDowngraded {
            delegate.resetViewerForBindingChange()
          } else {
            delegate.widgetPublisher?.clearSnapshot()
            // 本机缓存整个清掉了（后台重置、换了后台）：页面上读过的内容也一起撤下。
            // 原先要等之后的拉取成功才撤，拉取失败就一直留着（2026-12-07 审查发现）。
            delegate.viewer.store.discardAfterWipe()
          }
        }
      },
      remoteAccess: remoteAccess,
      onBindingChanged: { [weak self] in
        let delegate = self
        await MainActor.run { delegate?.resetViewerForBindingChange() }
      }
    )
  }()
  @MainActor private lazy var deviceDiscovery = DeviceDiscovery(advertiser: BonjourDeviceAdvertiser())
  lazy var audio = AudioCoordinator(config: config, deviceSession: deviceSession, writeGate: switchWriteGate, diagnostics: true)
  private var sleeping = false
  private var audioWarning = false
  private var requestingMicrophone = false
  lazy var plugins = PluginScheduler(config: config, deviceSession: deviceSession, writeGate: switchWriteGate,
                                     settings: toggles.store, globalPause: capturePause) { [config] scope in
    OperationPublishing.recorder(config: config, scope: scope)
  }
  private lazy var loginStartup = LoginStartup(home: FileManager.default.homeDirectoryForCurrentUser, dataDir: config.dataDir,
                                              beginWrite: switchWriteGate.begin, endWrite: switchWriteGate.end)
  @MainActor lazy var historyImporter = HistoryImporter(directory: config.dataDir, gate: switchWriteGate, operations: .init(
    binding: { [config] in try HubBinding.read(from: config.dataDir) },
    budget: { [unowned self] route in
      guard let session = try await self.deviceSession.connection(for: route)?.remoteSession else {
        throw HistoryImporter.Failure.offline
      }
      return try await session.historyImportRecordBudget()
    },
    send: { [unowned self] route, op, body in
      guard let connection = try await self.deviceSession.connection(for: route) else { throw HistoryImporter.Failure.offline }
      return try await connection.client.send(op: op, body: body, timeout: 12).bodyData
    },
    export: { [config] cursor, limit in
      guard let runtime = config.repo else { throw FrozenHistoryCommands.Failure.subprocess }
      return try await FrozenHistoryCommands(runtime: runtime, bun: config.bun, directory: config.dataDir)
        .export(after: cursor, limit: limit)
    },
    apply: { [config] changes in
      guard let runtime = config.repo else { throw FrozenHistoryCommands.Failure.subprocess }
      try await FrozenHistoryCommands(runtime: runtime, bun: config.bun, directory: config.dataDir).apply(changes)
    },
    mayImport: { [unowned self] route in await self.hub.mayImportHistory(on: route) },
    deviceID: { [config] remote in try RemoteDeviceLink.read(from: config.dataDir, identity: remote).device_id }
  ))

  func previewLocalHistory() async throws -> LocalHistoryPreview {
    try await LocalHistoryPreview.load(config: config)
  }

  func previewSwitchBackPendingCount() async throws -> Int {
    try await hub.switchBackPendingCount(on: config.hubRoute())
  }

  @MainActor private func returnToLocal(allowEmptyHistory: Bool) async throws {
    let backup = try await historyImporter.backupInfo()
    let empty = backup.recovery == .emptyLocalBackend
    guard empty == allowEmptyHistory else { throw RemoteSwitch.Failure.reconciliationIncomplete }
    try await remoteSwitch.switchBack(allowEmptyHistory: empty, preflight: { [unowned self] _ in
      let current = try await self.historyImporter.backupInfo()
      return current.recovery == backup.recovery
    }, reconcile: { [unowned self] route in
      let result = await self.historyImporter.reconcileForReturn(on: route)
      return result == (empty ? .emptyLocalBackend : .reconciled)
    })
    await historyImporter.tick()
  }

  @MainActor lazy var remoteSwitch = RemoteSwitch(
    persistence: DiskRemoteSwitchPersistence(directory: config.dataDir),
    services: LaunchdRemoteSwitchServices(config: config, startup: loginStartup),
    runtime: .init(gate: switchWriteGate, settled: { [unowned self] in
      guard await remoteAccess.isMailboxIdleForSwitch(), await audio.isSettledForSwitch() else { return false }
      return try await hub.settleForSwitch()
    }, suspendBonjour: { [unowned self] suspended in
      deviceDiscovery.setSuspended(suspended)
    }, publish: { [unowned self] previousLocal, from, to, publish in
      try await hub.publishSwitch(previousLocal: previousLocal, from: from, to: to) {
        try self.audio.publishSwitch(to: to, commit: publish)
      }
    }, bindingChanged: { [unowned self] in
      observeCaptureState()
      await viewerDataSource.refreshBindingAfterSwitch()
      viewer.store.remoteBackend?.refreshContext()
      Task { @MainActor [weak self] in await self?.historyImporter.tick() }
    }, finishCommit: { [unowned self] local, remote in
      try await hub.finishSwitchToRemote(from: local, to: remote)
    }, finishReturn: { [unowned self] previousLocal, remote, local in
      try await hub.finishSwitchBack(previousLocal: previousLocal, remote: remote, local: local)
    }),
    pairing: remotePairing
  )
  @MainActor private func makeRemoteBackendSettings() -> RemoteBackendSettingsModel {
    let directory = config.dataDir
    let persistence = DiskRemoteSwitchPersistence(directory: directory)
    return RemoteBackendSettingsModel(operations: .init(
      context: { [unowned self] in
        let binding = try persistence.binding()
        let replacement = try remotePairing.retainedReplacement(for: binding)
        let link = replacement?.collectorLink ?? binding.remote.flatMap { try? RemoteDeviceLink.read(from: directory, identity: $0) }
        var frozen = false
        do { try remoteAccess.validate(binding.route) }
        catch RemoteDeviceAccess.Failure.frozen { frozen = true }
        return .init(binding: binding, link: link, checkpoint: try persistence.checkpoint()?.step,
                     agentNeedsDirect: binding.remote.map { !persistence.hasAgentLink(for: $0) } ?? false, frozen: frozen,
                     rePairing: try remoteSwitch.rePairingState(),
                     retained: binding.phase == .local ? (try? remotePairing.retainedRemotes()) ?? [] : [],
                     cleanupRequired: !((try? remotePairing.remotesRequiringRePairingCleanup()) ?? []).isEmpty,
                     preparationUsesMailbox: try remotePairing.preparedUsesMailbox(binding))
      },
      prepare: { [unowned self] invitation, address, delivered in
        let parsed = try DevicePairingInvitation.parse(invitation)
        let identity = try HubBinding.Remote(hubID: parsed.hubID, hubPublicKey: parsed.hubPublicKeyBase64URL)
        let last = try? RemoteDeviceLink.read(from: directory, identity: identity).addresses.first
        return try await remotePairing.prepare(invitation: invitation, deviceName: Host.current().localizedName ?? "Mac",
          lastSuccessfulAddress: last, manualAddress: address, onMailboxDelivered: delivered)
      },
      prepareAgain: { [unowned self] invitation, address, delivered in
        try await remotePairing.prepareRePairing(invitation: invitation, deviceName: Host.current().localizedName ?? "Mac",
          manualAddress: address, onMailboxDelivered: delivered)
      },
      preparedAgain: { [unowned self] in try await remotePairing.preparedRePairing() },
      previewSwitch: { [unowned self] in
        async let history = self.previewLocalHistory()
        guard let devices = try await api.deviceSettings() else { throw HubError.needsLocalHub }
        return try await .init(history: history, phones: devices.displayedDevices.filter { $0.platform == "android" },
                               path: HistoryBackupFiles(directory: directory).database.path)
      },
      commit: { [unowned self] binding, prepared in
        if let prepared { try await remoteSwitch.commit(prepared: prepared) }
        else if let remote = binding.remote {
          let replacement = try remotePairing.retainedReplacement(for: binding)
          let needsDirect = replacement.map { $0.agentLink == nil } ?? !persistence.hasAgentLink(for: remote)
          try await remoteSwitch.commit(prepared: binding, agentNeedsDirectConnection: needsDirect)
        } else { throw HubBinding.Failure.changed }
      },
      commitAgain: { [unowned self] in try await remoteSwitch.commitRePairing($0) },
      cancel: { [unowned self] in try await remotePairing.cancelPreparation(replacing: $0) },
      reauthenticate: { [unowned self] manual in
        let route = try remoteAccess.route()
        guard let identity = route.remote else { throw RemoteDeviceAccess.Failure.unavailable }
        let link = try RemoteDeviceLink.read(from: directory, identity: identity)
        let endpoint = await ProjectionEndpointSelector.select(localPort: nil, inviteAddresses: link.addresses,
          manualAddresses: [manual].compactMap { $0 }, expectedHubID: identity.hub_id) { url, hubID in
            guard let direct = try? RemotePairing.DirectEndpoint(origin: url),
                  let hello = try? await direct.hello() else { return false }
            return hello.hubID == hubID && hello.v == DeviceProtocol.version
          }
        guard case .direct(let url) = endpoint else { throw RemoteDeviceAccess.Failure.unavailable }
        try await remoteAccess.reauthenticate(route, transport: DirectDeviceTransport(origin: url, requestTimeout: 5), authenticatedAddress: url)
        await viewerDataSource.refreshBindingAfterSwitch()
        hub.flush()
      },
      channel: { [unowned self] route in
        guard let session = try await deviceSession.connection(for: route)?.remoteSession else { return .unavailable }
        switch await session.connectionState() {
        case .unavailable: return .unavailable
        case .unconfirmed(.direct): return .unconfirmed(.direct)
        case .unconfirmed(.relay): return .unconfirmed(.relay)
        case .connected(.direct): return .connected(.direct)
        case .connected(.relay): return .connected(.relay)
        }
      },
      status: { [unowned self] in
        let result = await api.diagnosticStatus()
        guard let data = result.status else { throw HubError.remoteUnavailable }
        return try HubJSON.decoder().decode(RemoteBackendStatus.self, from: data)
      },
      pause: { [unowned self] paused in
        do { try await historyImporter.setPaused(paused); await historyImporter.refreshPresentation() }
        catch { await historyImporter.refreshPresentation(operationError: error); throw error }
      },
      deleteBackup: { [unowned self] in
        do { try await historyImporter.deleteBackup() }
        catch { await historyImporter.refreshPresentation(operationError: error); throw error }
      },
      previewReturn: { [unowned self] in try await previewSwitchBackPendingCount() },
      switchBack: { [unowned self] in try await returnToLocal(allowEmptyHistory: $0) },
      cancelReturn: { [unowned self] in try await remoteSwitch.cancelSwitchBack() },
      recover: { [unowned self] in try await remoteSwitch.recover() },
      reconnect: { [unowned self] link, address in
        let identity = try HubBinding.Remote(hubID: link.hub_id, hubPublicKey: link.hub_pk)
        return try await remotePairing.prepareRetained(remote: identity, manualAddress: address)
      },
      cancelRePairing: { [unowned self] in try await remoteSwitch.cancelRePairing() },
      retryIssue: { [unowned self] id in
        try await historyImporter.retryIssue(id: id)
        Task { @MainActor [weak self] in await self?.historyImporter.tick() }
      },
      keepIssue: { [unowned self] in try await historyImporter.abandonIssue(id: $0) },
      dismissCleanup: { [unowned self] in try await remotePairing.dismissRePairingCleanup() }
    ))
  }

  lazy var viewer: ViewerWindow = MainActor.assumeIsolated {
    let store = ViewerStore(api: api, dataSource: viewerDataSource, device: config.device, controls: self,
                            loginStartup: loginStartup, agentNeedsDirectConnection: { [weak self] in
      self?.remoteSwitch.agentNeedsDirectConnection ?? false
    })
    let backend = makeRemoteBackendSettings()
    store.remoteBackend = backend
    store.recordingRecovery = audio
    store.localDiagnosticHistory = OperationPublishing.recentHistory(config: config)
    store.recordDiagnosticButton = { [config] in OperationPublishing.recordButton($0, config: config) }
    historyImporter.onChange = { [weak backend] progress, backup in
      backend?.updateImport(progress, backup: backup)
    }
    store.onRevision = { [weak self] in
      self?.viewerDataSource.notifyLocalWrite()
      self?.loadedPanel?.invalidate()
      self?.widgetPublisher?.refresh(invalidate: true)
    }
    store.invalidatePanel = { [weak self] in self?.loadedPanel?.invalidate() }
    store.onDeviceSettingsUpdate = { [weak self] settings, invitationHubId in
      guard let self, !self.terminating, self.config.allowsLocalHub else { return }
      self.deviceDiscovery.update(settings, invitationHubId: invitationHubId)
    }
    let window = ViewerWindow(store: store)
    window.onClose = { [weak self] in
      self?.clearReadingMemory()
      self?.updateSyncForeground()
    }
    return window
  }
  /// 关窗、锁屏、休眠时，除了正开着的那一页，内存里不留看过的原文。
  @MainActor private func protectViewer(_ reason: WindowVisibility.Obstruction, active: Bool) {
    WindowVisibility.obstruct(reason, active: active)
    weChatImport.publish()
    if active {
      loadedPanel?.clearCachedReads()
      viewer.store.nativeReader?.withdraw()
      clearReadingMemory()
    }
    viewer.store.nativeReader?.visibility(gained: !active)
    updateSyncForeground()
  }

  @MainActor private func clearReadingMemory() {
    viewerDataSource.clearMemory()
    viewer.store.forgetParkedContent()
  }
  @MainActor private func resetViewerForBindingChange() {
    guard !terminating else { return }
    linkedRecordings.cancel()
    widgetPublisher?.clearSnapshot()
    loadedPanel?.clearCachedReads()
    viewer.store.resetForBindingChange()
    // Replace the root to discard view-local loaders and expanded raw records.
    viewer.replaceRoot()
    if !config.allowsLocalHub { deviceDiscovery.update(nil) }
    observeSummaryActivity()
    syncedLanguageRoute = nil
    syncLanguageIfNeeded()
    widgetPublisher?.refresh()
  }

  /// docs/contracts.md 6.14 and 6.15.
  lazy var segmentCuts = SegmentCutSync(.init(
    link: { [deviceSession] in
      guard let connection = try? await deviceSession.connection() else { return nil }
      let route = connection.route
      let hubID = await connection.client.hubID
      return .init(device: connection.deviceID, hub: hubID, send: { op, body in
        do {
          guard let reply = try await deviceSession.send(op: op, body: body, on: route) else {
            throw SegmentCutSync.Refusal(status: 0, code: nil)
          }
          return reply.bodyData
        } catch DeviceClientError.operationError(_, let status, let message) {
          throw SegmentCutSync.Refusal(status: status, code: message)
        }
      })
    },
    store: { [audio, config] in
      audio.segmentCutStore() ?? (try? config.hubRoute()).flatMap { try? ConversationAudioSource(config: config, route: $0).scope().storage }
    },
    withdrawUploads: { [hub] ids in try hub.withdrawQueuedVersions(ids) },
    withdrawViewer: { [weak self] in try await self?.withdrawViewerForSegmentCut() },
    installed: { [weak self] _ in
      Task { @MainActor in self?.viewerDataSource.notifyLocalWrite() }
    },
    stateFile: config.dataDir.appendingPathComponent("segment-cut-sync.json")))

  /// A viewer reset: everything on screen from the old projection, then the cache and widget.
  @MainActor func withdrawViewerForSegmentCut() async throws {
    SegmentCutWithdrawal.shared.withdraw(all: true)
    loadedPanel?.clearCachedReads()
    let reader = viewer.store.nativeReader
    try await reader?.withdrawForCut()
    _ = try await clearLocalViewerCache()
    reader?.resumeAfterCut()
  }

  /// Before the viewer, background services, sharing, backup, scans and uploads.
  @MainActor private func recoverSegmentCutsAtLaunch() {
    audio.segmentCutInstalled = { [weak self] _ in
      Task { @MainActor in self?.viewerDataSource.notifyLocalWrite() }
    }
    segmentCuts.startPolling { [config] in
      // A one-second poll would exhaust the remote mailbox's daily request budget.
      let visible = await MainActor.run { WindowVisibility.visible }
      let remote = (try? config.hubRoute())?.remote != nil
      return .seconds(remote ? (visible ? 15 : 60) : (visible ? 1 : 15))
    }
  }

  @MainActor func clearLocalViewerCache() async throws -> Int64 {
    try switchWriteGate.begin()
    defer { switchWriteGate.end() }
    widgetPublisher?.beginCacheCleanup()
    defer { widgetPublisher?.endCacheCleanup() }
    return try await viewerDataSource.clearLocalCache { @MainActor [weak self] in
      guard let self, !self.terminating else { return }
      self.loadedPanel?.clearCachedReads()
      self.viewer.store.clearViewerCacheState()
    }
  }

  private var widgetPublisher: WidgetSnapshotPublisher?
  private var readyForLink = false
  private var pendingLink: TacitLink?
  /// What the WeChat window reader recorded lately, so a chat forwarded from this Mac can be recognized.
  private let weChatRecentReads = WeChatRecentReads()
  @MainActor private lazy var weChatImport = WeChatImportWindow(
    dataDirectory: config.dataDir, device: config.device, recentReads: { [weChatRecentReads] in weChatRecentReads.snapshot() }
  ) { [unowned self] records, retrying, onQueued in
    self.hub.enqueue(records, retrying: retrying, onQueued: onQueued)
  }
  @MainActor private var weChatInbox: WeChatInboxWatcher?
  lazy var segmenter = Segmenter(device: config.device)
  lazy var wechat = WeChatCollector(device: config.device, ocr: ocr, recentReads: weChatRecentReads,
                                    send: { [weak self] in self?.hub.enqueue($0) })
  let ax = AXReader()
  let ocr = OCRReader()
  let visualCapture = VisualCapture()
  let captureQueue = DispatchQueue(label: "tacit.capture", qos: .utility)

  var statusItem: NSStatusItem?
  @MainActor private lazy var menuBarIcon = MenuBarIcon()
  @MainActor private lazy var summaryActivity = LocalSummaryActivity { [weak self] in self?.updateIcon() }

  @MainActor private func observeSummaryActivity() {
    if config.allowsLocalHub { summaryActivity.observe(config.dataDir) }
    else { summaryActivity.stop() }
  }
  let statusMenu = NSMenu()
  @MainActor private var languageSyncTask: Task<Void, Never>?
  @MainActor private var syncedLanguage: AppLanguage?
  @MainActor private var syncedLanguageRoute: HubBinding.Route?

  @MainActor private func syncLanguageIfNeeded() {
    guard !terminating, languageSyncTask == nil, let route = try? config.hubRoute() else { return }
    let language = LanguageStore.shared.resolved
    guard syncedLanguageRoute != route || syncedLanguage != language else { return }
    languageSyncTask = Task { @MainActor [weak self] in
      guard let self else { return }
      // The device operation is admin-only. Local HTTP can also bootstrap with the local token.
      let saved = (try? await self.api.saveGeneral(["language": language.rawValue])) != nil
      self.languageSyncTask = nil
      if saved, (try? self.config.hubRoute()) == route {
        self.syncedLanguage = language
        self.syncedLanguageRoute = route
      }
      if LanguageStore.shared.resolved != language { self.syncLanguageIfNeeded() }
    }
  }
  @MainActor private var loadedPanel: StatusPanel?
  @MainActor var panel: StatusPanel {
    if let loadedPanel { return loadedPanel }
    let p = StatusPanel(store: viewer.store) { [weak self] page in self?.viewer.show(page) }
    p.onVisibilityChange = { [weak self] visible in
      guard let self else { return }
      if !visible && !WindowVisibility.visible { self.clearReadingMemory() }
      self.updateSyncForeground()
    }
    loadedPanel = p
    return p
  }

  @MainActor private func updateSyncForeground() {
    viewerDataSource.setForeground(WindowVisibility.visible || loadedPanel?.isShown == true)
  }
  var timers: [Timer] = []
  var terminationSignal: TerminationSignal?
  let terminationWatchdog = TerminationWatchdog()
  var terminating = false
  private let lifecycleLock = NSLock()
  private var terminatingFlag = false
  private var captureInFlight = false
  var isTerminating: Bool { lifecycleLock.withLock { terminatingFlag } }
  var pausedUntil: Date? { capturePause.until }
  /// The tacit command may end a pause it started. One the user started is theirs to end.
  var pausedByCommand: Bool { capturePause.byCommand }
  @MainActor private lazy var commands = LocalNotification("command")
  private var lastCommand: [String: Any]?
  private var awaitingHistoryChoice = false
  private var captureStateReady = false
  lazy var captureStatePublishing = CaptureStatePublishing(config: config)
  var ocrSchedule = OCRSchedule()
  private var pendingOCR = PendingWindowOCR()
  // 以下只在主线程读写，给"上次运行"用。
  var lastScreen: Date?
  var lastOCRRun: Date?
  /// 维护任务（同步、导入）的进行状态，只在主线程读写。
  var jobs: [MaintenanceTask: CaptureSnapshot.Job] = [:]
  var managingPlugins = Set<String>()
  private var installedExtensions: [ExtensionPlugin] = []

  // 只计数，不含任何内容；写到 collector-status.json 便于排查和验收。
  var stats: [String: Int] = ["ticks": 0, "scanMsTotal": 0, "scanMsMax": 0, "truncated": 0,
                              "ocrRuns": 0, "ocrMsTotal": 0, "ocrLines": 0, "screenRecords": 0,
                              "skippedPolicy": 0, "skippedSecureInput": 0]

  func enabled(_ id: String) -> Bool { toggles.isEnabled(id) }

  func applicationDidFinishLaunching(_ n: Notification) {
    let dataDir = config.dataDir
    terminationSignal = TerminationSignal(fallbackTimeout: 4.5, fallback: {
      CleanQuitMarker.mark(in: dataDir)
      _exit(0)
    }) {
      NSApp.terminate(nil)
    }
    Task { @MainActor [weak self] in
      guard let self else { return }
      var recoveryMessage: String?
      do { try await self.remoteSwitch.recover() }
      catch {
        NSLog("tacit: %@", error.localizedDescription)
        recoveryMessage = RemoteBackendSettingsModel.message(for: error, fallback: L10n.Settings.recoverSwitchFailed)
      }
      guard !self.terminating else { return }
      self.finishLaunchingAfterRecovery(recoveryMessage: recoveryMessage)
    }
  }

  @MainActor private func finishLaunchingAfterRecovery(recoveryMessage: String?) {
    recoverSegmentCutsAtLaunch()
    let firstPreparedAt = AppSetup.firstPreparationDate(in: config.dataDir)
    let initialChoice = AppSetup.awaitInitialHistoryChoice(in: config.dataDir) {
      let alert = NSAlert()
      alert.alertStyle = .critical
      alert.messageText = L10n.Settings.initialHistoryUnavailable
      alert.informativeText = L10n.Settings.initialHistoryUnavailableHelp
      alert.addButton(withTitle: L10n.Settings.retry)
      alert.addButton(withTitle: L10n.Settings.quit)
      NSApp.activate()
      return alert.runModal() == .alertFirstButtonReturn
    }
    guard let initialChoice else { NSApp.terminate(nil); return }
    awaitingHistoryChoice = initialChoice
    viewer.store.awaitingHistoryChoice = initialChoice
    AppSetup.start(config: config, startup: loginStartup, writeGate: switchWriteGate, standby: launchSource != .launchd)
    viewer.store.remoteBackend?.refreshContext()
    if let recoveryMessage { viewer.store.remoteBackend?.error = recoveryMessage }
    MainActor.assumeIsolated {
      WindowVisibility.onChange = { [weak self] _ in self?.updateSyncForeground() }
    }
    let source = viewerDataSource
    Task { @MainActor [weak self] in
      await source.activateIfLinked()
      await self?.linkedRecordings.tick()
    }
    let pairing = remotePairing
    Task { try? await pairing.cleanupExpiredPreparations() }
    hub.flush()
    Task { @MainActor [weak self] in await self?.historyImporter.tick() }
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    statusItem = item
    // 左键弹面板，右键（或按住 control 点）弹菜单。菜单不常驻在 statusItem 上，否则左键也会弹菜单。
    statusMenu.delegate = self
    item.button?.target = self
    item.button?.action = #selector(statusClicked(_:))
    item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
    LanguageStore.shared.onResolvedChange = { [weak self] language in
      guard let self, !self.terminating else { return }
      self.viewer.rebuildMenu()
      self.menuNeedsUpdate(self.statusMenu)
      self.updateIcon()
      self.widgetPublisher?.languageChanged(to: language)
      self.syncLanguageIfNeeded()
    }
    NotificationCenter.default.addObserver(forName: NSLocale.currentLocaleDidChangeNotification, object: nil, queue: .main) { _ in
      MainActor.assumeIsolated { LanguageStore.shared.refreshSystemLanguage() }
    }
    registerSources()
    syncLanguageIfNeeded()
    if awaitingHistoryChoice {
      sources.applyAll(paused: true)
    } else {
      sources.launch(paused: paused)
      startRecordingCaptureState()
    }
    observeSummaryActivity()
    observeCommands()
    updateIcon()
    MainActor.assumeIsolated {
      if config.allowsLocalHub { deviceDiscovery.refreshIfDue(api: api) }
      else { deviceDiscovery.update(nil) }
    }

    timers = [
      Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.tick() },
      Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.updateAudio() },
      Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
        let cpu = CPUMeter.now(); defer { CPUMeter.add("timer.5s", since: cpu) }
        Task { await source.refreshBinding() }
        self?.hub.flush()
        Task { @MainActor [weak self] in
          guard let self, !self.terminating else { return }
          await AppSetup.resumeAfterRecovery(config: self.config, startup: self.loginStartup, writeGate: self.switchWriteGate,
                                             standby: launchSource != .launchd)
        }
        Task { @MainActor [weak self] in await self?.historyImporter.tick() }
      },
      Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
        let cpu = CPUMeter.now(); defer { CPUMeter.add("status", since: cpu) }
        self?.observeCaptureState()
        self?.writeStatus()
        Task { @MainActor [weak self] in await self?.linkedRecordings.tick() }
      },
      Timer.scheduledTimer(withTimeInterval: config.pluginInterval, repeats: true) { [weak self] _ in
        let cpu = CPUMeter.now(); defer { CPUMeter.add("plugins.launch", since: cpu) }
        self?.plugins.runAll()
      },
    ]
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in self?.plugins.runAll() }

    let ws = NSWorkspace.shared.notificationCenter
    ws.addObserver(self, selector: #selector(displayOptionsChanged(_:)),
                   name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
    if let file = WidgetSnapshot.fileURL,
       file.deletingLastPathComponent().deletingLastPathComponent().path == config.dataDir.standardizedFileURL.path,
       let plugins = Bundle.main.builtInPlugInsURL,
       FileManager.default.fileExists(atPath: plugins.appendingPathComponent("TacitWidget.appex").path) {
      MainActor.assumeIsolated {
        widgetPublisher = WidgetSnapshotPublisher(dataSource: viewerDataSource, file: file,
                                                  hubRoute: { [config] in try config.hubRoute() })
        widgetPublisher?.languageChanged(to: LanguageStore.shared.resolved)
        let preferences = viewer.store.preferences
        widgetPublisher?.themeChanged(to: ViewerTheme(preference: preferences.string(forKey: ViewerTheme.preferenceKey)))
        NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: preferences,
                                               queue: .main) { [weak self] _ in
          MainActor.assumeIsolated {
            self?.widgetPublisher?.themeChanged(to: ViewerTheme(preference: preferences.string(forKey: ViewerTheme.preferenceKey)))
          }
        }
      }
      NotificationCenter.default.addObserver(forName: .NSCalendarDayChanged, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.widgetPublisher?.refresh() }
      }
    }
    // A sleeping display or locked screen alone must not suspend recording.
    ws.addObserver(self, selector: #selector(powerChanged(_:)), name: NSWorkspace.willSleepNotification, object: nil)
    ws.addObserver(self, selector: #selector(powerChanged(_:)), name: NSWorkspace.didWakeNotification, object: nil)
    readyForLink = true
    MainActor.assumeIsolated { viewer.store.update.start() }
    // WeChat's "Other apps" is the macOS share menu; Tacit's share extension leaves the chat in this inbox.
    if let inbox = WeChatInbox.directory, let plugins = Bundle.main.builtInPlugInsURL,
       case let appex = plugins.appendingPathComponent("TacitShare.appex"), FileManager.default.fileExists(atPath: appex.path) {
      MainActor.assumeIsolated {
        let watcher = WeChatInboxWatcher(directory: inbox) { [unowned self] in self.weChatImport.receive($0) }
        if !watcher.start() { DiagnosticLog.shared.record(.weChatForwardUnavailable(.inbox)) }
        weChatInbox = watcher
      }
      ShareExtensionSetup.run(appex: appex) { DiagnosticLog.shared.record(.weChatForwardUnavailable(.shareExtension)) }
    }
    if let link = pendingLink {
      pendingLink = nil
      MainActor.assumeIsolated { viewer.show(.link(link)) }
    } else if !weChatImport.hasPending,
              LaunchWindowPolicy.opensWindow(source: launchSource, loginAt: LoginSession.consoleLoginDate(),
                                             firstPreparedAt: firstPreparedAt) {
      viewer.showOnLaunch(source: launchSource, firstPreparedAt: firstPreparedAt)
    }
    weChatImport.start()
    ws.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main) { [weak self] _ in self?.updateAudio() }
    ws.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in self?.tick() }
    let pairs: [(WindowVisibility.Obstruction, Notification.Name, Notification.Name)] = [
      (.sleep, NSWorkspace.willSleepNotification, NSWorkspace.didWakeNotification),
      (.screen, NSWorkspace.screensDidSleepNotification, NSWorkspace.screensDidWakeNotification),
      (.session, NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.sessionDidBecomeActiveNotification),
    ]
    let visibilityChanged: @MainActor @Sendable (WindowVisibility.Obstruction, Bool) -> Void = { [weak self] reason, active in
      if active { self?.closeSegment() }
      self?.protectViewer(reason, active: active)
    }
    for (reason, off, on) in pairs {
      for name in [off, on] {
        ws.addObserver(forName: name, object: nil, queue: .main) { _ in
          MainActor.assumeIsolated { visibilityChanged(reason, name == off) }
        }
      }
    }
    for locked in [true, false] {
      let name = Notification.Name(locked ? "com.apple.screenIsLocked" : "com.apple.screenIsUnlocked")
      DistributedNotificationCenter.default().addObserver(forName: name, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { visibilityChanged(.lock, locked) }
      }
    }
    DistributedNotificationCenter.default().addObserver(forName: .init(Self.showWindowNotification), object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.viewer.show() }
    }
  }

  /// 把各采集器接到统一的数据源接口上。顺序以 DataSourceCatalog 为准。
  func registerSources() {
    let ocr = ocr
    sources.register(BlockSource("screen") { s in
      s.permissionName = "辅助功能"
      s.permissionCheck = { AXIsProcessTrusted() ? .granted : .denied }
      s.request = { [weak self] in self?.requestAX() }
      s.onEnable = { [weak self] _ in if !AXIsProcessTrusted() { self?.requestAX() } }
      s.onApply = { [weak self] active in if !active { self?.closeSegment() }; self?.updateIcon() }
      s.last = { [weak self] in self?.lastScreen }
    })
    sources.register(BlockSource("ocr") { s in
      s.permissionName = "录屏"
      s.permissionCheck = { ocr.granted ? .granted : .denied }
      s.request = { ocr.requestAccess(); if !ocr.granted { SystemPermissions.openPrivacyPane("Privacy_ScreenCapture") } }
      s.onEnable = { _ in if !ocr.granted { ocr.requestAccess() } }
      s.onApply = { [weak self] active in
        if !active { self?.captureQueue.async { [weak self] in self?.pendingOCR.cancel() } }
      }
      s.last = { [weak self] in self?.lastOCRRun }
      s.describe = { [weak self] in self?.enabled("screen") == false ? (L10n.text(zh: "要先打开“屏幕文字”", en: "Turn on Screen activity first"), false) : ("", true) }
    })
    sources.register(BlockSource("audio") { s in
      s.permissionName = "麦克风"
      s.permissionCheck = SystemPermissions.microphone
      s.request = { [weak self] in self?.requestMicrophone(openSettingsIfDenied: true) }
      // 用户手动打开录音时解除"上次启动崩溃"的保护（与原来的菜单开关一致）；启动时不解除。
      s.onEnable = { [weak self] user in
        guard user, let self else { return }
        audio.allowManualStart()
      }
      s.onApply = { [weak self] _ in self?.updateAudio() }
      s.describe = { [weak self] in
        if let headline = self?.audio.captureReport().headline() { return (headline, false) }
        // 第一行是今天的计数，第二行是麦克风，之后是问题：有问题时先说问题，让列表也标红。
        let lines = self?.audio.status() ?? []
        if let problem = lines.dropFirst(2).first(where: { !$0.hasPrefix("正在") }) { return (problem, false) }
        let line = lines.dropFirst(2).first ?? lines.first ?? ""
        return (line, !["失败", "崩溃", "不可用", "缺少", "跟不上"].contains { line.contains($0) })
      }
    })
    let wechat = wechat
    sources.register(BlockSource("wechat") { s in
      s.permissionName = "录屏"
      s.permissionCheck = { ocr.granted ? .granted : .denied }
      s.request = { ocr.requestAccess(); if !ocr.granted { SystemPermissions.openPrivacyPane("Privacy_ScreenCapture") } }
      s.onEnable = { _ in if !ocr.granted { ocr.requestAccess() } }
      s.onApply = wechat.setActive
      s.last = { wechat.last }
      s.describe = { (wechat.lastSummary, true) }
    })
    plugins.isEnabled = { [toggles] in toggles.isEnabled($0) }
    for name in DataSourceCatalog.plugins.map(\.id) { sources.register(PluginSource(name, scheduler: plugins)) }
    reloadExtensions()
  }

  /// 从 Finder、Spotlight 或 Dock 再次打开 App 时弹出主窗口。
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    MainActor.assumeIsolated { viewer.show() }; return true
  }

  func applicationDidBecomeActive(_ notification: Notification) { observeCaptureState() }

  func application(_ application: NSApplication, open urls: [URL]) {
    let opened = WeChatImportOpenURLs(urls)
    if let link = opened.link {
      if readyForLink { MainActor.assumeIsolated { viewer.show(.link(link)) } }
      else { pendingLink = link }
    }
    if !opened.archives.isEmpty {
      MainActor.assumeIsolated { weChatImport.receive(opened.archives) }
    }
  }

  func applicationWillTerminate(_ n: Notification) {
    guard !terminating else { return }
    terminating = true
    lifecycleLock.withLock { terminatingFlag = true }
    CleanQuitMarker.mark(in: config.dataDir)
    // 兜底硬退出：即便系统音频、AX 或 exit(0) 里的动态库静态析构卡住，也在限定时间后直接退出，不留转圈图标。
    terminationWatchdog.arm(after: 4.5)
    MainActor.assumeIsolated {
      linkedRecordings.cancel(terminating: true)
      loadedPanel?.close()
      NSWorkspace.shared.notificationCenter.removeObserver(self, name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
      summaryActivity.stop()
      commands.stop()
      menuBarIcon.stop()
      if let item = statusItem {
        NSStatusBar.system.removeStatusItem(item)
        statusItem = nil
      }
      widgetPublisher?.stop()
      deviceDiscovery.update(nil)
    }
    viewerDataSource.stop()
    timers.forEach { $0.invalidate() }
    audio.shutdown(timeout: 2.0)
    let flushedCapture = DispatchSemaphore(value: 0)
    captureQueue.async { [self] in
      emit(segmenter.flush())
      flushedCapture.signal()
    }
    _ = flushedCapture.wait(timeout: .now() + 0.5)
    let deadline = Date().addingTimeInterval(1.5)
    hub.flush()
    while hub.pendingCount > 0 && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
    MainActor.assumeIsolated { linkedRecordings.finishTermination() }
  }

  // MARK: 屏幕

  var paused: Bool {
    if awaitingHistoryChoice { return true }
    let now = pauseClock()
    if let until = pausedUntil, until <= now { applyPause(until: nil, observedAt: now) }
    return pausedUntil != nil
  }

  func startRecordingCaptureState() {
    captureStateReady = true
    observeCaptureState()
  }

  func observeCaptureState(checkPermissions: Bool = true, at date: Date = Date()) {
    guard captureStateReady, !terminating else { return }
    let states: CaptureStatePublishing.Sources = sources.sources.compactMap { source in
      let id = source.descriptor.id
      guard let target = CaptureStateObservation.Source(id: id) else { return nil }
      return (target, sources.isEnabled(id))
    }
    captureStatePublishing.record(paused: pausedUntil != nil, sources: states, at: date, checkPermissions: checkPermissions)
  }

  func tick() {
    visualCapture.maintain(root: config.dataDir)
    guard !terminating else { return }
    let cpu = CPUMeter.now(); defer { CPUMeter.add("screen.tick", since: cpu) }
    // 微信对话不依赖屏幕文字：只要开着、没锁屏就读正打开的聊天，微信不在最前面时也读。
    if !paused, enabled("wechat"), !IsSecureEventInputEnabled(), WeChatAXElement.sessionIsActive,
       !CapturePolicy.shouldSkip(bundleID: WeChatCollector.bundleID, window: ""),
       let app = NSRunningApplication.runningApplications(withBundleIdentifier: WeChatCollector.bundleID).first {
      wechat.poll(pid: app.processIdentifier, front: app.isActive)
    }
    guard !paused, enabled("screen"), AXIsProcessTrusted() else { closeSegment(); updateIcon(); return }
    let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: UInt32.max)!)
    if idle > segmenter.config.idleLimit { closeSegment(); return }
    // 有密码框处于输入状态（安全输入）时什么都不读。
    if IsSecureEventInputEnabled() {
      captureQueue.async { [self] in stats["skippedSecureInput", default: 0] += 1; emit(segmenter.flush()) }
      return
    }
    guard let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != getpid() else { return }
    let pid = app.processIdentifier
    let bundle = app.bundleIdentifier ?? "unknown"
    let name = app.localizedName ?? bundle
    let now = Date()
    lastScreen = now
    let ocrOn = enabled("ocr")
    let keepText = ScreenTextPolicy.keepsText(bundleID: bundle)

    let shouldQueue = lifecycleLock.withLock { () -> Bool in
      guard !terminatingFlag, !captureInFlight else { return false }
      captureInFlight = true
      return true
    }
    guard shouldQueue else { return }

    captureQueue.async { [self] in
      let cpu = CPUMeter.now(); defer { CPUMeter.add("screen.capture", since: cpu) }
      defer { lifecycleLock.withLock { captureInFlight = false } }
      guard !isTerminating else { return }
      guard let exclusions = screenExclusions.snapshot, !exclusions.blocks(app: bundle),
            !CapturePolicy.shouldSkip(bundleID: bundle, window: "") else {
        stats["skippedPolicy", default: 0] += 1
        emit(segmenter.flush()); return
      }
      let snap = ax.snapshot(pid: pid, includeText: keepText, filter: exclusions.hidesSites ? exclusions : nil,
                             webOnly: exclusions.restrictToWebContent(app: bundle))
      let window = snap?.window ?? ""
      if screenExclusions.snapshot != exclusions || CapturePolicy.shouldSkip(bundleID: bundle, window: window)
         || snap?.excludedSite == true || exclusions.blocksSite(app: bundle, url: snap?.url, sawWebArea: false) {
        stats["skippedPolicy", default: 0] += 1
        emit(segmenter.flush()); return
      }
      let o = Observation(time: now, bundleID: bundle, appName: name, window: window, url: snap?.url,
                          lines: snap?.lines ?? [], editable: snap?.editable ?? [:],
                          method: snap == nil ? "none" : "ax")
      stats["ticks", default: 0] += 1
      if let s = snap {
        stats["scanMsTotal", default: 0] += s.ms
        stats["scanMsMax"] = max(stats["scanMsMax"] ?? 0, s.ms)
        if s.truncated { stats["truncated", default: 0] += 1 }
      }
      emit(segmenter.observe(o))

      // 辅助功能几乎读不到正文时用 OCR 兜底，节奏见 OCRSchedule：画面文字没变就逐步放慢。
      let key = o.key
      // A screenshot can capture a newly selected tab or a background tab title.
      let allowOCR = !exclusions.hidesSites || (snap?.url == nil && snap?.hasWebArea == false)
      var frameCheck: WindowTextCheck?
      if keepText, allowOCR, let snap, let frame = snap.frame, !snap.truncated,
         snap.editable.values.allSatisfy({ $0.isEmpty }), !window.isEmpty {
        frameCheck = visualCapture.consider(self, pid: pid, observation: o, frame: frame, exclusions: exclusions)
      }
      if ocrOn, keepText, allowOCR, let segmentID = segmenter.currentID, !pendingOCR.contains(segmentID),
         (snap?.chars ?? 0) < 80, ocrSchedule.due(key, now: now), ocr.granted {
        ocrSchedule.started(key, now: now)
        let frame = snap?.frame, editable = snap?.editableFrames ?? []
        pendingOCR.start(segmentID) { request in
          ocr.recognizeLines(pid: pid, frame: frame, previous: request.previous, reuse: editable.isEmpty,
                             check: frameCheck) { [self] result, size, ms in
            guard !Task.isCancelled else { return }
            let lines = OCRLine.redactingPrivateKeys(in: result.lines ?? []).filter { line in
              !ScreenTextPolicy.isEditableOCRPoint(CGPoint(x: line.midX, y: line.y + line.height / 2),
                                                   window: size, frame: frame, editableFrames: editable)
            }.map(\.text)
            captureQueue.async { [self] in
              let allowed = screenExclusions.snapshot == exclusions
              let accepted = allowed && segmenter.currentID == segmentID ? result.frame : nil
              guard pendingOCR.finish(request, accepted: accepted), allowed else { return }
              if result.lines == nil {
                ocrSchedule.unchanged(key)
                return
              }
              DispatchQueue.main.async { [self] in lastOCRRun = Date() }
              stats["ocrRuns", default: 0] += 1
              stats["ocrMsTotal", default: 0] += ms
              stats["ocrMsMax"] = max(stats["ocrMsMax"] ?? 0, ms)
              stats["ocrLines", default: 0] += lines.count
              ocrSchedule.finished(key, lines: lines)
              emit(segmenter.appendIfCurrent(key: key, segmentID: segmentID, lines: lines, method: "ocr"))
            }
          }
        }
      }
    }
  }

  func closeSegment() { captureQueue.async { [self] in emit(segmenter.flush()) } }

  /// 只在 captureQueue 上调用。
  func emit(_ records: [Record]) {
    pendingOCR.cancel { !segmenter.retains($0) }
    guard !records.isEmpty else { return }
    stats["screenRecords", default: 0] += records.count
    hub.enqueue(records)
  }

  // MARK: 录音

  private func requestMicrophone(openSettingsIfDenied: Bool) {
    guard !requestingMicrophone else { return }
    requestingMicrophone = SystemPermissions.requestMicrophone(openSettingsIfDenied: openSettingsIfDenied) { [weak self] in
      guard let self, !terminating else { return }
      // Recheck on the regular tick if the system has not published its decision yet.
      defer { requestingMicrophone = false }
      updateAudio()
      viewer.store.refreshCapture()
      observeCaptureState()
    }
  }

  func updateAudio(afterWake: Bool = false) {
    guard !terminating else { return }
    let cpu = CPUMeter.now(); defer { CPUMeter.add("audio.control", since: cpu) }
    let recording = enabled("audio")
    let active = recording && !paused && !sleeping
    let access = recording ? SystemPermissions.microphoneAccess() : .denied
    // Core Audio 的隐式申请被拒后，本次进程仍可能读到“未决定”和全零样本。
    // 首次开始、手动启用和恢复记录都等同一个明确的权限答复。
    if active && access == .undetermined { requestMicrophone(openSettingsIfDenied: false) }
    audio.update(enabled: active, access: access, afterWake: afterWake)
    let warning = active && audio.captureReport().interrupted
    if warning != audioWarning {
      audioWarning = warning
      updateIcon()
    }
  }

  // MARK: 菜单

  /// 屏幕文字停用时不需要辅助功能权限，不显示缺权限。
  var missingAX: Bool { enabled("screen") && !AXIsProcessTrusted() }

  @objc private func displayOptionsChanged(_ notification: Notification) {
    DispatchQueue.main.async { [weak self] in self?.updateIcon() }
  }

  @objc private func powerChanged(_ notification: Notification) {
    let wake = notification.name == NSWorkspace.didWakeNotification
    let update = { @MainActor [weak self] in
      guard let self else { return }
      self.sleeping = !wake
      self.updateAudio(afterWake: wake)
      if wake { self.widgetPublisher?.refresh() }
    }
    if Thread.isMainThread { MainActor.assumeIsolated { update() } }
    else { DispatchQueue.main.async(execute: update) }
  }

  func updateIcon() {
    guard !terminating, let button = statusItem?.button else { return }
    MainActor.assumeIsolated {
      let state: StatusIconArt.State = paused ? .paused : (missingAX || audioWarning ? .warning : .recording)
      menuBarIcon.show(on: button, capture: state, summarizing: summaryActivity.active)
    }
  }

  @objc func statusClicked(_ sender: NSStatusBarButton) {
    guard !terminating, let statusItem else { return }
    let event = NSApp.currentEvent
    MainActor.assumeIsolated {
      if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
        loadedPanel?.close()
        statusItem.menu = statusMenu
        sender.performClick(nil)
        statusItem.menu = nil
      } else {
        panel.toggle(from: sender)
      }
    }
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    updateIcon()
    let capture = captureSnapshot()
    menu.addItem(disabled(capture.statusTitle))
    let pending = hub.pendingCount
    let queued = L10n.text(zh: "\(pending) 条记录等待保存", en: L10n.Menu.queued(pending))
    if let e = hub.lastError {
      let separator = L10n.text(zh: "，", en: ", ")
      menu.addItem(disabled(L10n.deliveryIssue(e) + separator + queued))
    } else if pending > 0 { menu.addItem(disabled(queued)) }
    let dropped = hub.queue.dropped + hub.outboxStatus.dropped
    if dropped > 0 { menu.addItem(disabled(L10n.count(dropped, one: "Discarded the oldest pending record", other: "Discarded the %@ oldest pending records", zh: "已丢弃 \(dropped) 条最旧的待保存记录"))) }
    menu.addItem(.separator())

    if capture.isPaused { menu.addItem(item(L10n.Menu.resume, #selector(resume))) }
    else if capture.canPause {
      menu.addItem(item(L10n.Menu.pauseHour, #selector(pauseHour)))
      menu.addItem(item(L10n.Menu.pauseTomorrow, #selector(pauseTomorrow)))
    }
    let open = item(L10n.Menu.open, #selector(openHistory)); open.keyEquivalent = "o"
    menu.addItem(open)
    menu.addItem(.separator())

    // 数据源从注册表生成：勾选即开关，缺权限时给授权入口。
    func sourceItems(_ s: DataSourceStatus, into target: NSMenu) {
      var title = s.title
      if s.enabled {
        if s.running { title += L10n.text(zh: "（正在运行）", en: " (running)") }
        else if !s.ok, !s.detail.isEmpty { title += L10n.text(zh: "：", en: ": ") + (s.id == "audio" ? L10n.Settings.recordingStatus(s.detail) : s.detail) }
        else if let last = s.lastRun { title += L10n.text(zh: "（\(ViewerFormat.clock(last)) 运行过）", en: " (last ran at \(ViewerFormat.clock(last)))") }
      }
      let toggle = item(title, #selector(toggleSource(_:)))
      toggle.representedObject = s.id; toggle.state = s.enabled ? .on : .off
      target.addItem(toggle)
      if s.needsPermission, let name = s.permissionName {
        let grant = item(L10n.text(zh: "    授权\(name)…", en: "    Grant \(L10n.permission(name)) permission…"), #selector(requestSourcePermission(_:)))
        grant.representedObject = s.id; target.addItem(grant)
      }
    }
    let statuses = capture.sources
    for s in statuses where s.kind == .builtin {
      sourceItems(s, into: menu)
      if s.id == "audio" {
        menu.addItem(microphoneMenu())
        if s.enabled { for line in MicrophoneChoices.statusLines(Array(audio.status().dropFirst())) { menu.addItem(disabled("    " + L10n.Settings.recordingStatus(line))) } }
      }
    }
    // AI 会话、浏览器和其他数据源放在一起，不另立“插件”子菜单；用户不需要知道哪个是插件。
    if !plugins.available { menu.addItem(disabled(L10n.Menu.installationIncomplete)) }
    for s in statuses where s.kind == .plugin { sourceItems(s, into: menu) }
    let runAll = item(L10n.text(zh: "同步 AI 会话和浏览器等来源", en: "Sync AI sessions, browser activity, and extensions"), #selector(runPlugins)); runAll.isEnabled = plugins.available
    menu.addItem(runAll)
    menu.addItem(.separator())
    menu.addItem(item(L10n.text(zh: "退出", en: "Quit"), #selector(quit)))
  }

  func microphoneMenu() -> NSMenuItem {
    let microphones = NSMenu()
    let setting = microphoneSetting
    for choice in microphoneChoices(setting: setting) {
      if choice.group != .mode, microphones.items.count == 2 { microphones.addItem(.separator()) }
      let entry = choice.selectable ? item(choice.title, #selector(selectMicrophone(_:))) : disabled(choice.title)
      entry.representedObject = choice.value
      entry.state = choice.value == setting ? .on : .off
      microphones.addItem(entry)
    }
    let microphoneMenu = NSMenuItem(title: "    " + L10n.Menu.microphone, action: nil, keyEquivalent: "")
    microphoneMenu.submenu = microphones
    return microphoneMenu
  }

  var microphoneSetting: String { UserDefaults.standard.string(forKey: "micDevice") ?? "builtin" }
  /// 菜单栏子菜单和设置页选择器共用。
  func microphoneChoices(setting: String) -> [MicrophoneChoice] {
    MicrophoneChoices.list(devices: try? MicrophoneDevices.inputs().map(\.descriptor), setting: setting)
  }

  func item(_ title: String, _ sel: Selector) -> NSMenuItem {
    let i = NSMenuItem(title: title, action: sel, keyEquivalent: ""); i.target = self; return i
  }
  func disabled(_ title: String) -> NSMenuItem { let i = NSMenuItem(title: title, action: nil, keyEquivalent: ""); i.isEnabled = false; return i }

  @MainActor func prepareBackendAgain(port: Int? = nil) async throws {
    let result: Result<Void, Error> = await withCheckedContinuation { continuation in
      AppSetup.start(config: config, startup: loginStartup, writeGate: switchWriteGate,
                     standby: launchSource != .launchd, trigger: .manualRetry, port: port) {
        continuation.resume(returning: $0)
      }
    }
    hub.flush()
    try result.get()
    await viewer.store.refreshShared()
  }

  @objc func requestAX() {
    guard !AXIsProcessTrusted() else { return }
    let key = "accessibilityPermissionRequested"
    if UserDefaults.standard.bool(forKey: key) {
      SystemPermissions.openPrivacyPane("Privacy_Accessibility")
      return
    }
    UserDefaults.standard.set(true, forKey: key)
    AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
  }
  @objc func pauseHour() {
    guard !awaitingHistoryChoice else { return }
    OperationPublishing.recordButton(.pauseCapture, config: config)
    pause(until: pauseClock().addingTimeInterval(3600))
  }
  @objc func pauseTomorrow() {
    guard !awaitingHistoryChoice else { return }
    OperationPublishing.recordButton(.pauseCapture, config: config)
    pause(until: ViewerTime.dayBounds(pauseClock(), calendar: pauseCalendar).end)
  }
  func pause(until: Date) { applyPause(until: until, observedAt: pauseClock()); updateIcon() }
  @objc func resume() {
    OperationPublishing.recordButton(.resumeCapture, config: config)
    if awaitingHistoryChoice {
      MainActor.assumeIsolated { viewer.show() }
      return
    }
    applyPause(until: nil, observedAt: pauseClock())
    updateIcon()
  }

  @MainActor func finishInitialHistoryChoice() throws {
    try AppSetup.finishInitialHistoryChoice(in: config.dataDir)
    awaitingHistoryChoice = false
    viewer.store.awaitingHistoryChoice = false
    sources.launch(paused: paused)
    startRecordingCaptureState()
    updateIcon()
  }

  @MainActor func restoreHistory(
    _ source: IncrementalBackup.Source, _ point: IncrementalBackup.Point, _ format: HistoryVerification.Format, _ key: String
  ) async throws -> IncrementalBackup.Restored {
    try await remoteSwitch.withClosedLocalHistory {
      var arguments = source.arguments + ["--format", format.rawValue, "--key-stdin"]
      if let id = point.id { arguments += ["--point", id] }
      let response: IncrementalBackup.Restored = try await IncrementalBackup.command(
        config: config, action: "restore-local", arguments: arguments, secret: source.input(key: key))
      return response
    }
  }

  private func applyPause(until: Date?, observedAt: Date, byCommand: Bool = false) {
    let wasPaused = pausedUntil != nil
    var next = capturePause
    next.update(until: until, observedAt: observedAt, byCommand: byCommand)
    plugins.updateGlobalPause(next)
    capturePause = next
    let isPaused = pausedUntil != nil
    if wasPaused != isPaused { observeCaptureState(checkPermissions: false, at: observedAt) }
    sources.applyAll(paused: isPaused)
  }

  @MainActor private func observeCommands() {
    _ = commands.observe(config.dataDir) { [weak self] in
      guard let self, let command = self.commands.value.flatMap(TacitCommand.init) else { return }
      Task { @MainActor in
        let answer = await self.answer(command.action)
        self.lastCommand = command.receipt(answer)
        self.writeStatus()
      }
    }
  }

  /// AI tools run the tacit command, so it never shortens a pause and never ends one the user started: someone who
  /// paused recording must not find it running again because a tool thought it should.
  @MainActor func answer(_ action: TacitCommand.Action) async -> TacitCommand.Answer {
    guard action == .report || !awaitingHistoryChoice else { return .notReady }
    switch action {
    case .report: return .done
    case .pauseHour, .pauseTomorrow:
      let now = pauseClock()
      let previous = pausedUntil.flatMap { $0 > now ? $0 : nil }
      let byCommand = previous == nil || pausedByCommand
      let until = action == .pauseHour ? now.addingTimeInterval(3600) : ViewerTime.dayBounds(now, calendar: pauseCalendar).end
      applyPause(until: max(until, previous ?? until), observedAt: now, byCommand: byCommand)
      updateIcon()
      return .done
    case .resume:
      guard !paused || pausedByCommand else { return .refused }
      if paused { applyPause(until: nil, observedAt: pauseClock()); updateIcon() }
      return .done
    case .recentDeletion:
      // The window may not have been opened since launch, and it is what normally finds out whether this Mac may delete.
      await viewer.store.adminCheck.refresh(using: api)
      guard viewer.store.recentDeletionBinding != nil else { return .unavailable }
      viewer.show(.recentDeletion)
      return .done
    }
  }
  @objc func toggleSource(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String else { return }
    setSource(id, !enabled(id))
  }
  func setSource(_ id: String, _ on: Bool) {
    if on && managingPlugins.contains(id) { return }
    let wasEnabled = sources.isEnabled(id)
    sources.setEnabled(id, on, paused: paused)
    if sources.isEnabled(id) != wasEnabled { observeCaptureState() }
    updateIcon()
  }
  @objc func requestSourcePermission(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String else { return }
    requestCapturePermission(id)
  }
  private func requestCapturePermission(_ id: String) {
    sources.requestPermission(id)
    observeCaptureState()
  }
  @objc func selectMicrophone(_ sender: NSMenuItem) {
    guard let setting = sender.representedObject as? String else { return }
    audio.selectMicrophone(setting)
  }
  @objc func runPlugins() { plugins.runAll() }
  @objc func openHistory() { MainActor.assumeIsolated { viewer.show() } }
  @objc func quit() {
    guard !terminating else { return }
    // 先让右键菜单从 sender.performClick(nil) 返回并收起图标高亮，再进入终止收尾。
    DispatchQueue.main.async { NSApp.terminate(nil) }
  }

  // MARK: 维护

  /// 立即同步全部、重新导入最近 7 天、导入全部历史。整理启用前的历史由窗口直接向 hub 提交请求。
  func runMaintenance(_ task: MaintenanceTask) {
    guard task != .backfill, jobs[task]?.running != true else { return }
    guard plugins.available else { jobs[task] = .init(running: false, text: "安装不完整，请重新安装 Tacit。"); return }
    let names = plugins.plugins.filter(enabled)
    jobs[task] = .init(running: true, text: task == .syncAll ? L10n.text(zh: "正在同步…", en: "Syncing…") : L10n.text(zh: "正在导入…", en: "Importing…"))
    if task == .syncAll { hub.flush() }
    let api = api
    plugins.run(names, since: PluginImport.since(task)) { [weak self] results in
      let accepted = results.values.reduce(0) { $0 + $1.accepted }
      let failed = results.filter { !$0.value.ok }.keys.sorted().map { DataSourceCatalog.descriptor($0)?.title ?? $0 }
      let summary = "新增 \(accepted.formatted()) 条" + (failed.isEmpty ? "" : "，\(failed.joined(separator: "、"))没有成功")
      Task { @MainActor in
        var text = summary
        // 同步全部之后请常驻的提炼进程立即跑一轮；采集端不自己启动提炼。
        if task == .syncAll {
          // 整理进度由下一行的整理请求状态表达，这里不写“正在整理”，免得完成后还挂着。
          do { try await api.requestDistill(kind: "round") }
          catch {
            let fallback = L10n.text(zh: "整理没能开始，请稍后重试。", en: "Summarizing couldn't start. Try again shortly.")
            text += L10n.text(zh: "，", en: " ") + UserFacingError.message(for: error, fallback: fallback)
          }
        }
        let f = DateFormatter(); f.dateFormat = "HH:mm"
        let done = "\(f.string(from: Date())) 完成，" + text
        self?.jobs[task] = .init(running: false, text: done)
      }
    }
  }

  private var statusThrottle = CollectorStatusThrottle()
  private var statusReporting = false

  func writeStatus(forceReport: Bool = false) {
    guard !terminating else { return }
    MainActor.assumeIsolated {
      syncLanguageIfNeeded()
      if config.allowsLocalHub { deviceDiscovery.refreshIfDue(api: api) }
      else { deviceDiscovery.update(nil) }
    }
    let enabledSources = Dictionary(uniqueKeysWithValues: DataSourceCatalog.all.map { ($0.id, enabled($0.id)) })
    let capturePaused = paused
    var control: [String: Any] = [:]
    if let pausedUntil { control = ["pausedUntil": LocalTime.iso(pausedUntil), "pausedByCommand": pausedByCommand] }
    control["lastCommand"] = lastCommand
    nonisolated(unsafe) let reported = control
    captureQueue.async { [self] in
      guard !isTerminating else { return }
      let nowDate = Date()
      let timeText = LocalTime.iso(nowDate)
      let outbox = hub.outboxStatus
      let hubBusy = hub.hubBusy
      let queuePeak = hub.queuePeak
      let deliveryIssue = hub.deliveryIssue
      let hubError = deliveryIssue.message
      let transcription = enabledSources["audio"] == true ? audio.transcriptionStatus() : nil
      var s: [String: Any] = stats
      s["queue"] = hub.pendingCount; s["dropped"] = hub.queue.dropped
      s["hubBusy"] = hubBusy; s["queuePeak"] = queuePeak
      s["sent"] = hub.sent; s["rejected"] = hub.rejected; s["hubError"] = hubError ?? NSNull()
      s["hubErrorCategory"] = deliveryIssue.category?.rawValue ?? NSNull()
      s["axTrusted"] = AXIsProcessTrusted(); s["ocrEnabled"] = enabledSources["ocr"] ?? false; s["ocrGranted"] = ocr.granted
      s["sources"] = enabledSources
      s["paused"] = capturePaused; s["plugins"] = plugins.status()
      s.merge(reported) { $1 }
      s["footprintMB"] = Int(footprintMB()); s["cpuSeconds"] = Int(cpuSeconds()); s["cpuMs"] = CPUMeter.snapshot()
      s["time"] = timeText; s["pid"] = ProcessInfo.processInfo.processIdentifier
      if enabledSources["audio"] == true {
        s["micQuietLevels"] = audio.microphoneQuietLevels().json
        if !capturePaused { s["audioCapture"] = audio.captureReport().json }
      }
      CollectorStatus.write(s, transcription: transcription,
                            outbox: outbox, to: config.dataDir.appendingPathComponent("collector-status.json"))

      let report = CollectorStatusReport(
        time: timeText,
        transcription: transcription,
        outbox: outbox,
        hubBusy: hubBusy,
        queuePeak: queuePeak
      )
      let uptime = ProcessInfo.processInfo.systemUptime
      let hasError = hubError != nil
      guard !statusReporting, statusThrottle.shouldSend(report, hasError: hasError, force: forceReport, now: uptime) else { return }
      statusReporting = true
      let deviceSession = self.deviceSession
      nonisolated(unsafe) weak let weakSelf = self
      let gate = switchWriteGate
      Task {
        let sent: Bool
        if (try? gate.begin()) != nil {
          sent = (try? await deviceSession.send(op: "collector.status", body: report)) != nil
          gate.end()
        } else {
          sent = false
        }
        weakSelf?.captureQueue.async {
          guard let self = weakSelf else { return }
          self.statusReporting = false
          if sent { self.statusThrottle.recordSent(report, hasError: hasError, at: ProcessInfo.processInfo.systemUptime) }
        }
      }
    }
  }
}

/// 与活动监视器的"内存"一致；RSS 会把共享库和映射的模型文件算进来，偏高且可被系统回收。
func footprintMB() -> Double {
  var info = task_vm_info_data_t()
  var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
  let r = withUnsafeMutablePointer(to: &info) {
    $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
  }
  return r == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : 0
}

func cpuSeconds() -> Double {
  var usage = rusage()
  getrusage(RUSAGE_SELF, &usage)
  return Double(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) + Double(usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1e6
}

/// 进程启动时刻：刚启动的一分钟里后台可能还在准备，查看窗口连不上时先等（HubAPI.startupGrace）。
let appLaunchedAt = Date()

if CommandLine.arguments.contains("--probe-front") { runProbe(); exit(0) }
if let i = CommandLine.arguments.firstIndex(of: "--render-icon"), i + 1 < CommandLine.arguments.count {
  do { try AppIconArt.writeIconset(to: URL(fileURLWithPath: CommandLine.arguments[i + 1])); exit(0) }
  catch { FileHandle.standardError.write(Data("\(error)\n".utf8)); exit(1) }
}

@MainActor private func initializeAppPreferences(_ config: Config) {
  let listing: [String]?
  do { listing = try FileManager.default.contentsOfDirectory(atPath: config.dataDir.path) }
  catch CocoaError.fileReadNoSuchFile { listing = [] } // Source install before the hub creates its directory.
  catch { listing = nil } // Cannot distinguish an upgrade from a new installation.
  let priorFiles = Set(listing ?? [])
  let priorDefaults = Bundle.main.bundleIdentifier.flatMap { UserDefaults.standard.persistentDomain(forName: $0) } ?? [:]
  let existing = LanguagePreference.hasExistingInstallation(fileNames: priorFiles, defaultsKeys: Set(priorDefaults.keys))
  let defaults = UserDefaults.standard
  let initialized = defaults.object(forKey: LanguagePreference.defaultsKey) != nil
  let fresh = listing != nil && !existing && !initialized && priorFiles.isDisjoint(with: ["app-setup.json", "collector-status.json", "visual-frames"])
  VisualOptions.prepare(firstUse: fresh, defaults: defaults)
  let saved = defaults.string(forKey: ViewerAppearance.preferenceKey)
  if saved == nil, ViewerAppearance.initial(saved: saved, existing: existing || initialized) == .light {
    defaults.set(ViewerAppearance.light.rawValue, forKey: ViewerAppearance.preferenceKey)
  }
  LanguageStore.shared.initialize(existingInstallation: existing)
}

let explicitDataDir: String? = {
  let args = CommandLine.arguments
  guard let i = args.firstIndex(of: "--data-dir"), i + 1 < args.count else { return nil }
  return args[i + 1]
}()
do {
  try LegacyMigration.migrateDataDirectoryIfNeeded(explicitDataDir: explicitDataDir)
} catch {
  NSLog("tacit: 迁移旧数据目录失败：%@", String(describing: error))
  exit(1)
}
LegacyMigration.migrateUserDefaultsIfNeeded()

let config = Config.load()
// The source installer prepares the Hub before launching the collector.
if CommandLine.arguments.contains("--initialize-language") {
  MainActor.assumeIsolated { initializeAppPreferences(config) }
  exit(0)
}
guard MainActor.assumeIsolated({ AppSetup.checkPlacement() }) else { exit(0) }
let logFile = config.dataDir.appendingPathComponent("logs/collector.log")
let xpcService = ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"]
let launchedByAgent = xpcService?.hasPrefix("\(LegacyMigration.launchAgentPrefix).") == true
  || xpcService?.hasPrefix("\(LegacyMigration.legacyLaunchAgentPrefix).") == true
let launchSource: DiagnosticLog.LaunchSource = launchedByAgent || DiagnosticLog.isFile(logFile, on: STDERR_FILENO)
  ? .launchd : Bundle.main.bundleURL.pathExtension == "app" ? .finder : .unknown
do { try DiagnosticLog.redirectIfNeeded(to: logFile) }
catch { DiagnosticLog.shared.record(.collectorLogOpenFailed) }
DiagnosticLog.installUncaughtExceptionHandler()

// 已经有一个采集端在跑时：访达打开且满足启动窗口规则时，请运行中的实例拿出窗口。
// launchd 拉起的留下待命，正在跑的那份崩溃时接手，正常退出时跟着退出（退出码 0，launchd 不再拉起）。
let lockPath = config.dataDir.appendingPathComponent("collector.lock").path
var instanceLock = InstanceLock.acquire(path: lockPath)
if case .held = instanceLock {
  guard launchedByAgent else {
    if LaunchWindowPolicy.opensWindow(source: launchSource, loginAt: LoginSession.consoleLoginDate(),
                                      firstPreparedAt: AppSetup.firstPreparationDate(in: config.dataDir)) {
      DistributedNotificationCenter.default().postNotificationName(.init(AppDelegate.showWindowNotification), object: nil,
                                                                    userInfo: nil, deliverImmediately: true)
    }
    exit(0)
  }
  guard let lock = InstanceLock.wait(path: lockPath), !CleanQuitMarker.isMarked(in: config.dataDir) else { exit(0) }
  instanceLock = .acquired(lock)
}
MainActor.assumeIsolated { initializeAppPreferences(config) }
CleanQuitMarker.clear(in: config.dataDir)
DiagnosticLog.shared.record(.started(DiagnosticBuild(), launchSource))

Phosphor.register()
let app = NSApplication.shared
let delegate = AppDelegate(config: config)
app.delegate = delegate
app.setActivationPolicy(AppSetup.initialActivationPolicy(in: config.dataDir, source: launchSource))
app.run()

// MARK: 主窗口读取采集状态

extension AppDelegate: CaptureControlling {
  func reloadExtensions() {
    let installed = plugins.installedExtensions()
    for source in sources.sources where source.descriptor.id.hasPrefix("ext-") {
      if !installed.contains(where: { $0.id == source.descriptor.id && $0.manifest.name == source.descriptor.title }) {
        sources.unregister(source.descriptor.id)
      }
    }
    for plugin in installed where sources.source(plugin.id) == nil {
      let source = PluginSource(plugin, scheduler: plugins)
      sources.register(source)
      source.apply(active: !paused && enabled(plugin.id))
    }
    let changed = installedExtensions.map(\.id) != installed.map(\.id)
    installedExtensions = installed
    if changed { observeCaptureState() }
  }
  @MainActor func pluginCommand(_ request: PluginRequest) async throws -> PluginResponse {
    if request.needsLocalBackend && !config.allowsLocalHub {
      throw HubError(message: L10n.Settings.pluginDeletionNeedsLocalBackend, status: 0)
    }
    // 管理和采集共用串行队列：先停用，再等待已运行的进程退出，避免更新/删除时还在写记录。
    let managed = ["install", "uninstall"].contains(request.action) ? request.id : nil
    if let id = managed { managingPlugins.insert(id); setSource(id, false) }
    defer { if let id = managed { managingPlugins.remove(id) } }
    let result = try await plugins.manage(request)
    if result.error == nil && ["install", "uninstall", "configure"].contains(request.action) {
      if request.action == "install", let id = result.plugin?.id { toggles.setEnabled(id, false) }
      if request.action == "uninstall", let id = managed, result.deleted != nil { toggles.forgetUninstalledExtension(id) }
      reloadExtensions()
      updateIcon()
    }
    return result
  }

  func captureSnapshot() -> CaptureSnapshot {
    var c = CaptureSnapshot()
    if awaitingHistoryChoice { c.state = .notStarted }
    else if let p = pausedUntil, paused { c.state = .paused(p) }
    else if missingAX { c.state = .noPermission }
    let delivery = hub.captureDelivery
    c.queue = delivery.pending
    c.sent = hub.sent
    c.saveIssue = delivery.issue
    c.hubError = delivery.diagnostic
    c.sources = sources.statuses()
    c.sessionCapture = plugins.sessionCapture
    c.installedExtensions = installedExtensions
    c.canDeleteExtensionRecords = config.allowsLocalHub
    let recordingEnabled = enabled("audio")
    c.audio = recordingEnabled ? audio.status() : []
    c.meetings = audio.meetingProgress()
    if recordingEnabled && !paused { c.audioCapture = audio.captureReport() }
    c.needsSpeechModel = (!recordingEnabled || awaitingHistoryChoice) && !AudioModelDownload.isReady(in: config.dataDir)
    c.microphone = microphoneSetting
    c.microphones = microphoneChoices(setting: c.microphone)
    c.pluginsAvailable = plugins.available
    c.jobs = jobs
    return c
  }

  func perform(_ action: CaptureAction) {
    switch action {
    case .pauseHour: pauseHour()
    case .pauseTomorrow: pauseTomorrow()
    case .resume: resume()
    case .requestAX: requestAX()
    case .setSource(let id, let on): setSource(id, on)
    case .setSessionEnabled(let source, let on): plugins.setSessionEnabled(source, on)
    case .requestPermission(let id): requestCapturePermission(id)
    case .runSource(let id): sources.runNow(id, paused: paused)
    case .refreshExtensions: if managingPlugins.isEmpty { reloadExtensions() }
    case .maintenance(let task): runMaintenance(task)
    case .selectMicrophone(let setting): audio.selectMicrophone(setting)
    }
  }
}
