import AppKit
import AudioStore
import CollectorCore

/// 应用包自带的后台运行目录和运行时 Contents/Helpers/Tacit（即 Bun，安装包和 install.sh 构建的应用都有）。
struct Bundled {
  let runtime: String
  let bun: String
  static let current: Bundled? = {
    guard let resources = Bundle.main.resourceURL, let executable = Bundle.main.executableURL else { return nil }
    let runtime = resources.appendingPathComponent("runtime").path
    let bun = executable.deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Helpers/Tacit").path
    guard FileManager.default.fileExists(atPath: runtime + "/hub/src/cli.ts"),
          FileManager.default.isExecutableFile(atPath: bun) else { return nil }
    return Bundled(runtime: runtime, bun: bun)
  }()
}

/// 启动时的安装准备：首次打开或升级后初始化数据与密钥、写后台服务配置并启动；之后每次打开只核对有无变化。
enum AppSetup {
  static func firstPreparationDate(in dataDir: URL) -> Date? {
    let stamp = dataDir.appendingPathComponent("app-setup.json")
    // Upgrades rewrite the stamp in place. Use its creation date so they never look like first runs.
    let attributes = try? FileManager.default.attributesOfItem(atPath: stamp.path)
    if let attributes { return attributes[.creationDate] as? Date ?? .distantPast }
    return FileManager.default.fileExists(atPath: stamp.path) ? .distantPast : nil
  }

  private static func initialHistoryMarker(in dataDir: URL) -> URL {
    dataDir.appendingPathComponent(".initial-history-choice")
  }

  private static func hasLocalState(in dataDir: URL) -> Bool {
    ["app-setup.json", "history.db"].contains {
      FileManager.default.fileExists(atPath: dataDir.appendingPathComponent($0).path)
    }
  }

  // Ask for a normal foreground launch before AppKit finishes handing off from
  // Finder or Privacy & Security. Never surface an existing library this way.
  static func initialActivationPolicy(in dataDir: URL, source: DiagnosticLog.LaunchSource) -> NSApplication.ActivationPolicy {
    guard source == .finder, !hasLocalState(in: dataDir),
          (try? HubBinding.read(from: dataDir))?.phase == .local else { return .accessory }
    return .regular
  }

  static func awaitInitialHistoryChoice(in dataDir: URL) throws -> Bool {
    guard try HubBinding.read(from: dataDir).phase == .local else { return false }
    let files = FileManager.default
    let marker = initialHistoryMarker(in: dataDir)
    if files.fileExists(atPath: marker.path) { return true }
    guard !hasLocalState(in: dataDir) else { return false }
    try files.createDirectory(at: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try PrivateFile.write(Data("pending\n".utf8), to: marker)
    return true
  }

  static func awaitInitialHistoryChoice(in dataDir: URL, retry: () -> Bool) -> Bool? {
    // 已经用过的安装（有设置或记录库）连接配置读不出来，不是“首次准备失败”：照旧启动，由后面的启动流程报它自己的错。
    if hasLocalState(in: dataDir), (try? HubBinding.read(from: dataDir)) == nil { return false }
    while true {
      do { return try awaitInitialHistoryChoice(in: dataDir) }
      catch { if !retry() { return nil } }
    }
  }

  static func finishInitialHistoryChoice(in dataDir: URL) throws {
    do { try FileManager.default.removeItem(at: initialHistoryMarker(in: dataDir)) }
    catch CocoaError.fileNoSuchFile {}
  }

  @MainActor static func checkPlacement() -> Bool {
    let placement = AppPlacement.of(bundlePath: Bundle.main.bundlePath,
                                    home: FileManager.default.homeDirectoryForCurrentUser.path,
                                    hasBundledRuntime: Bundled.current != nil)
    guard placement == .mustMove else { return true }
    askToMove()
    return false
  }

  enum Activity: Equatable {
    case idle, running, finished(SetupStatus.Reason?)

    var failure: SetupStatus.Reason? {
      if case .finished(let reason) = self { return reason }
      return nil
    }
  }

  enum Trigger {
    case initial, manualRetry, recovered
  }

  struct Progress {
    private(set) var activity = Activity.idle
    private var attemptedRecovery = false

    var canResume: Bool { activity == .finished(.serviceUnhealthy) && !attemptedRecovery }

    mutating func begin(_ trigger: Trigger) -> Bool {
      guard activity != .running else { return false }
      switch trigger {
      case .initial:
        guard activity == .idle else { return false }
      case .manualRetry:
        break
      case .recovered:
        guard canResume else { return false }
        attemptedRecovery = true
      }
      activity = .running
      return true
    }

    mutating func finish(_ reason: SetupStatus.Reason?) {
      activity = .finished(reason)
    }
  }

  private static let lock = NSLock()
  private static var progress = Progress()
  static var activity: Activity { lock.withLock { progress.activity } }

  enum ChecklistStep: Equatable {
    case preparing
    case failed(String)
  }

  /// The ordinary viewer requests wait through startup. The checklist needs a single short probe
  /// so a known failure can be shown immediately and offline port settings stay available.
  static func isReachable(_ base: URL) async -> Bool {
    struct Health: Decodable { let ok: Bool }
    let request = URLRequest(url: base.appendingPathComponent("v1/health"),
                             cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
    guard let reply = try? await LocalDeviceLink.request(request, session: .shared), reply.statusCode == 200,
          let health = try? JSONDecoder().decode(Health.self, from: reply.body) else { return false }
    return health.ok
  }

  static func checklistStep(in dataDir: URL, reachable: Bool) -> ChecklistStep? {
    checklistStep(activity: activity, reachable: reachable, inStartupGrace: HubAPI.inStartupGrace(),
                  startupMessage: DiagnosticSummary.startupMessage(in: dataDir))
  }

  static func checklistStep(activity: Activity, reachable: Bool, inStartupGrace: Bool,
                            startupMessage: @autoclosure () -> String?) -> ChecklistStep? {
    if let reason = activity.failure {
      return .failed(L10n.Settings.setupFailure(reason))
    }
    if reachable { return nil }
    if activity == .running || inStartupGrace { return .preparing }
    return .failed(startupMessage() ?? L10n.Settings.setupFailure(.unknown))
  }

  @MainActor static func resumeAfterRecovery(config: Config, startup: LoginStartup, writeGate: RemoteSwitchWriteGate,
                                             standby: Bool) async {
    guard lock.withLock({ progress.canResume }), config.allowsLocalHub, !writeGate.isPaused,
          await isReachable(config.hubURL), !Task.isCancelled else { return }
    start(config: config, startup: startup, writeGate: writeGate, standby: standby,
          trigger: .recovered)
  }

  /// 用户手动打开时，准备完成后让 launchd 起一份待命实例；launchd 拉起的自己就是那份。
  static func start(config: Config, startup: LoginStartup, writeGate: RemoteSwitchWriteGate? = nil, standby: Bool = false,
                    trigger: Trigger = .initial, port: Int? = nil, completion: ((Result<Void, Error>) -> Void)? = nil) {
    guard lock.withLock({ progress.begin(trigger) }) else {
      completion?(.failure(HubError(message: L10n.Settings.preparingBackend, status: 0)))
      return
    }

    DispatchQueue.global(qos: .utility).async {
      var reason: SetupStatus.Reason?
      var result: Result<Void, Error> = .success(())
      defer {
        lock.withLock { progress.finish(reason) }
        completion?(result)
      }
      do {
        try writeGate?.begin()
        defer { writeGate?.end() }
        guard shouldRunBundledSetup(in: config.dataDir), trigger == .initial || config.allowsLocalHub else {
          throw HubError.invalidBinding
        }
        if let port {
          do { try config.writeHubPort(port) }
          catch { throw HubError(message: L10n.Settings.offlinePortSaveFailed, status: 0) }
        }
        let bundle = Bundle.main.bundlePath
        if AppPlacement.of(bundlePath: bundle, home: FileManager.default.homeDirectoryForCurrentUser.path) == .installed {
          if let bundled = Bundled.current {
            reason = run(config: config, app: bundle, bundled: bundled, retry: trigger == .manualRetry).reason
          } else {
            reason = .bundleIncomplete
          }
          if let reason {
            throw HubError(message: L10n.Settings.setupFailure(reason), status: 0)
          }
          if standby { startup.ensureCollectorStandby() }
        } else {
          startup.startServices()
        }
      } catch {
        result = .failure(error)
      }
    }
  }

  /// Remote-aware setup still refreshes the installed collector and AI launch configuration.
  /// A local recovery must restore its definitions before the bundled installer can touch the DB.
  static func shouldRunBundledSetup(in directory: URL) -> Bool {
    guard let binding = try? HubBinding.read(from: directory) else { return false }
    return binding.phase == .committed || LocalServiceStartupPolicy.allowsBackground(in: directory)
  }

  private static func run(config: Config, app: String, bundled: Bundled, retry: Bool) -> SetupStatus {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: bundled.bun)
    p.arguments = [bundled.runtime + "/hub/src/cli.ts", "setup", "--app", app] + (retry ? ["--retry"] : [])
    p.currentDirectoryURL = URL(fileURLWithPath: bundled.runtime)
    var environment = ProcessInfo.processInfo.environment
    environment["RA_DATA_DIR"] = config.dataDir.path
    p.environment = environment
    return SetupStatus.run(p, dataDirectory: config.dataDir)
  }

  @MainActor private static func askToMove() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    if Bundle.main.bundlePath.contains("/AppTranslocation/") {
      // 已经在“应用程序”里，但不是用访达拖进去的（例如命令行复制），macOS 会挪到临时位置运行（2026-11-25 虚拟机实测）。
      alert.messageText = L10n.Settings.temporaryAppLocation
      alert.informativeText = L10n.Settings.moveAppAndBack
    } else {
      alert.messageText = L10n.Settings.moveAppToApplications
      alert.informativeText = L10n.Settings.launchFromApplications
    }
    alert.addButton(withTitle: L10n.Settings.openApplications)
    alert.addButton(withTitle: L10n.Settings.quit)
    if alert.runModal() == .alertFirstButtonReturn {
      NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications"))
    }
  }
}

/// 第一次开启录音时下载本机语音模型（约 280MB），由后台运行时下载并校验。
final class AudioModelDownload {
  private let config: Config
  private let lock = NSLock()
  private var running = false
  private var musicTaggingRunning = false
  private var lastMusicTaggingCheck = Date.distantPast
  private(set) var lastFailure: String?

  init(config: Config) { self.config = config }

  static let files = ["silero_vad.onnx", "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
                      "sense-voice/model.int8.onnx", "sense-voice/tokens.txt"]
  var ready: Bool { Self.isReady(in: config.dataDir) }

  static func isReady(in dataDir: URL) -> Bool {
    let models = dataDir.appendingPathComponent("models")
    return files.allSatisfy { FileManager.default.fileExists(atPath: models.appendingPathComponent($0).path) }
  }
  var inProgress: Bool { lock.lock(); defer { lock.unlock() }; return running }

  /// 已在下载时不重复启动；完成后回调在后台线程。
  func start(completion: @escaping (Bool) -> Void) {
    lock.lock()
    if running { lock.unlock(); return }
    guard let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun) else {
      lastFailure = L10n.Settings.speechModelInstallationMissing(); lock.unlock(); completion(false); return
    }
    running = true; lastFailure = nil; lock.unlock()
    DispatchQueue.global(qos: .utility).async { [self] in
      let result = try? Self.run(config: config, repo: repo, command: "audio-models")
      let ok = result?.status == 0
      lock.lock(); running = false
      if !ok { lastFailure = L10n.Settings.speechModelDownloadMessage(stderr: result?.stderr ?? "") }
      lock.unlock()
      completion(ok)
    }
  }

  /// Optional preparation is scheduled only after recording starts. It has no effect on recording readiness.
  @discardableResult
  func prepareMusicTaggingIfNeeded(at now: Date, completion: @escaping (Bool) -> Void = { _ in }) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !musicTaggingRunning, now.timeIntervalSince(lastMusicTaggingCheck) >= 60 else { return false }
    lastMusicTaggingCheck = now
    let directory = config.dataDir.appendingPathComponent("models/audio-tagging")
    let filenames = ["model.int8.onnx", "class_labels_indices.csv"]
    guard !filenames.allSatisfy({ FileManager.default.isReadableFile(atPath: directory.appendingPathComponent($0).path) }) else {
      return false
    }
    guard let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun) else {
      fputs("audio_tagging_model_download_failed:installation\n", stderr)
      return false
    }
    musicTaggingRunning = true
    DispatchQueue.global(qos: .utility).async { [self] in
      let result = try? Self.run(config: config, repo: repo, command: "music-tagging-models")
      let ok = result?.status == 0
      if !ok {
        let category = RecoveryModelDownloadError(stderr: result?.stderr ?? "")
        fputs("audio_tagging_model_download_failed:\(category)\n", stderr)
      }
      lock.withLock { musicTaggingRunning = false }
      completion(ok)
    }
    return true
  }

  enum PreparationError: Error { case downloadRequired }

  /// Hold the returned lease through the settings write or the one-off worker's exit.
  static func prepareTranscription(_ quality: TranscriptionQuality, config: Config, allowDownload: Bool,
                                   executable: URL? = Bundle.main.executableURL) async throws -> TranscriptionModelUse? {
    guard quality != .fast else { return nil }
    guard let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun),
          FileManager.default.isReadableFile(atPath: qwenLibraryURL(for: executable).path)
    else { throw RecoveryModelDownloadError.installation }
    let use = try TranscriptionModelUse(in: config.dataDir)
    try await Task.detached(priority: .utility) {
      let result = try run(config: config, repo: repo, command: quality.rawValue + "-models",
                           arguments: allowDownload ? [] : ["--installed-only"])
      if !allowDownload, result.status == 20 { throw PreparationError.downloadRequired }
      guard result.status == 0 else { throw RecoveryModelDownloadError(stderr: result.stderr) }
    }.value
    return use
  }

  /// Invoked only for a confirmed recording recovery, including when a cached model needs verification.
  static func prepareRecovery(config: Config, workerURL: URL, store: AudioStore, request: RecordingRecoveryRequest) async throws {
    let library = whisperLibraryURL(for: workerURL).resolvingSymlinksInPath()
    let file = try? library.resourceValues(forKeys: [.isRegularFileKey, .isReadableKey])
    guard file?.isRegularFile == true, file?.isReadable == true,
          let repo = config.repo, FileManager.default.isExecutableFile(atPath: config.bun) else {
      throw RecoveryModelDownloadError.installation
    }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      DispatchQueue.global(qos: .utility).async {
        do {
          _ = try store.resolveRecovery(request)
          let result = try run(config: config, repo: repo, command: "recovery-models")
          guard result.status == 0 else { throw RecoveryModelDownloadError(stderr: result.stderr) }
          continuation.resume()
        } catch { continuation.resume(throwing: error) }
      }
    }
  }

  private static func run(config: Config, repo: String, command: String, arguments: [String] = []) throws -> (status: Int32, stderr: String) {
    let p = Process(), err = Pipe()
    p.executableURL = URL(fileURLWithPath: config.bun)
    p.arguments = [repo + "/hub/src/cli.ts", command] + arguments
    var env = ProcessInfo.processInfo.environment; env["RA_DATA_DIR"] = config.dataDir.path; p.environment = env
    p.standardOutput = FileHandle.nullDevice; p.standardError = err; p.standardInput = FileHandle.nullDevice
    try p.run()
    let data = err.fileHandleForReading.readDataToEndOfFile(); p.waitUntilExit()
    return (p.terminationStatus, String(decoding: data, as: UTF8.self))
  }
}

enum RecoveryModelDownloadError: LocalizedError, Equatable {
  case installation, network, checksum, disk, unknown

  init(stderr: String) {
    switch stderr.split(whereSeparator: \.isNewline).last {
    case "audio_models_error:network": self = .network
    case "audio_models_error:checksum": self = .checksum
    case "audio_models_error:disk": self = .disk
    default: self = .unknown
    }
  }

  var errorDescription: String? {
    switch self {
    case .installation: return L10n.Settings.speechModelInstallationMissing()
    case .network: return L10n.text(zh: "补转模型下载失败，检查网络后可重新补转。", en: "Couldn't download the model. Check your connection, then retry transcription.")
    case .checksum: return L10n.text(zh: "补转模型校验失败，请重新补转以再次下载。", en: "Couldn't verify the model. Retry transcription to download it again.")
    case .disk: return L10n.text(zh: "补转模型无法保存，检查磁盘空间后可重新补转。", en: "Couldn't save the model. Check your free disk space, then retry transcription.")
    case .unknown: return L10n.text(zh: "补转模型暂时无法准备，请稍后重新补转。", en: "Couldn't prepare the model. Try transcribing again shortly.")
    }
  }
}
