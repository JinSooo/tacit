import AppKit
import Sparkle
import SwiftUI
import struct CollectorCore.UpdateManifest
import enum CollectorCore.L10n
import enum CollectorCore.AppLanguage

/// 每天看一次官网的 latest.json，有新的 Mac 版就在时间线顶部提一行；点“更新”交给 Sparkle 在应用内下载、校验、替换并重开。
/// 请求不带 Cookie、不带本机信息，失败就安静地等下一次。Sparkle 自己不定时检查（Info.plist 关了），不会自己弹窗。
@MainActor @Observable final class UpdateNotice {
  private static let skippedKey = "update.skippedVersion"
  private static let checkedKey = "update.checkedAt"
  /// 官网上比当前新的版本；时间线那一行还要再排除用户跳过的版本。
  private(set) var latest: UpdateManifest?
  private(set) var available: UpdateManifest?
  /// 设置里手动检查的结果：nil 是还没手动查过。
  private(set) var manual: ManualCheck?
  enum ManualCheck: Equatable { case checking, upToDate, failed }
  @ObservationIgnored private var timer: Timer?
  /// 第一次点“更新”才启动；没有公钥的开发构建没有它，退回打开下载页。
  @ObservationIgnored private let updaterDelegate = UpdaterDelegate()
  @ObservationIgnored private lazy var updater: SPUStandardUpdaterController? = {
    guard Bundle.main.object(forInfoDictionaryKey: "SUPublicEDKey") != nil,
          Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") != nil else { return nil }
    SparkleBundle.followAppLanguage()
    return SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: updaterDelegate, userDriverDelegate: nil)
  }()

  func start() {
    guard timer == nil, currentVersion != nil else { return }
    // 启动后稍等，免得和后台准备抢网络；之后每小时看一眼是否满 24 小时。
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self] in self?.checkIfDue() }
    timer = Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.checkIfDue() }
    }
  }

  func skip() {
    guard let available else { return }
    UserDefaults.standard.set(available.version, forKey: Self.skippedKey)
    Motion.animate { self.available = nil }
  }

  func install() {
    if let updater, updater.updater.canCheckForUpdates {
      // 菜单栏应用默认不在前台，先激活，Sparkle 的窗口才不会落在别的窗口后面。
      NSApp.activate(ignoringOtherApps: true)
      updater.checkForUpdates(nil)
      return
    }
    guard let page = (available ?? latest)?.page else { return }
    NSWorkspace.shared.open(page)
  }

  /// 设置里的“检查更新”：不管离上次多久都立刻查，结果留在那一行里。
  func checkNow() {
    guard manual != .checking else { return }
    manual = .checking
    Task {
      let ok = await check()
      manual = !ok ? .failed : latest == nil ? .upToDate : nil
    }
  }

  /// 离开设置时清掉上次手动检查的结果，下次进来又能点“检查更新”；不然“已是最新”会一直留到应用重启。
  func clearManualResult() {
    if manual != .checking { manual = nil }
  }

  var canCheck: Bool { currentVersion != nil }

  var currentVersion: String? {
    Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
  }

  private func checkIfDue() {
    let last = UserDefaults.standard.double(forKey: Self.checkedKey)
    // 上次查到的新版本也记着，重开应用不用等一天才再出现。
    if let cached = UserDefaults.standard.data(forKey: Self.checkedKey + ".body") { apply(cached) }
    guard Date().timeIntervalSince1970 - last >= 24 * 3600 else { return }
    Task { await check() }
  }

  @discardableResult private func check() async -> Bool {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.urlCache = nil
    configuration.timeoutIntervalForRequest = 15
    configuration.httpAdditionalHeaders = ["User-Agent": "Tacit"]
    let session = URLSession(configuration: configuration)
    defer { session.finishTasksAndInvalidate() }
    guard let (data, response) = try? await session.data(from: UpdateManifest.url),
          (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 16 * 1024 else { return false }
    UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.checkedKey)
    UserDefaults.standard.set(data, forKey: Self.checkedKey + ".body")
    apply(data)
    return true
  }

  private func apply(_ data: Data) {
    let newest = UpdateManifest.newer(than: currentVersion, in: data)
    let skipped = UserDefaults.standard.string(forKey: Self.skippedKey)
    let next = newest?.version == skipped ? nil : newest
    latest = newest
    updaterDelegate.prepareSources(for: newest)
    if next != available { Motion.animate { self.available = next } }
  }
}

/// Sparkle 的更新窗口按主程序声明的语言挑翻译，而 Tacit 不声明任何语言（见 collector/build.sh），中文用户也只看到英文。
/// 把 Sparkle 这一个 bundle 换成子类，按应用自己的语言设置取它自带的 zh_CN 翻译；其他 bundle 不受影响。
final class SparkleBundle: Bundle, @unchecked Sendable {
  static let identifier = "org.sparkle-project.Sparkle"

  static func followAppLanguage() {
    guard let bundle = Bundle(identifier: identifier), !(bundle is SparkleBundle) else { return }
    object_setClass(bundle, SparkleBundle.self)
  }

  private static let chinese: [String: [String: String]] = {
    guard let bundle = Bundle(identifier: identifier) else { return [:] }
    var tables: [String: [String: String]] = [:]
    for url in bundle.urls(forResourcesWithExtension: "strings", subdirectory: nil, localization: "zh_CN") ?? [] {
      tables[url.deletingPathExtension().lastPathComponent] = NSDictionary(contentsOf: url) as? [String: String]
    }
    return tables
  }()

  override func localizedString(forKey key: String, value: String?, table tableName: String?) -> String {
    if AppLanguage.current == .zh, let text = Self.chinese[tableName ?? "Localizable"]?[key] { return text }
    return super.localizedString(forKey: key, value: value, table: tableName)
  }
}

/// Sparkle 默认拿 CFBundleVersion 比新旧，而 Tacit 的 CFBundleVersion 是构建时间（collector/build.sh；后台准备也靠它认出换了构建）。
/// appcast 里的 sparkle:version 写短版本号，这里把本机的构建号换成短版本号再比。
@MainActor final class UpdaterDelegate: NSObject, SPUUpdaterDelegate {
  let comparator: ShortVersionComparator
  private var manifest: UpdateManifest?
  private var probe: Task<Void, Never>?
  private var sources: UpdateSourceSelection?
  init(comparator: ShortVersionComparator = ShortVersionComparator()) { self.comparator = comparator }
  func versionComparator(for updater: SPUUpdater) -> (any SUVersionComparison)? { comparator }

  func prepareSources(for update: UpdateManifest?) {
    if manifest != update {
      probe?.cancel()
      probe = nil
      manifest = update
      sources = update.map { UpdateSourceSelection(version: $0.version) }
    }
    guard let update, !update.mirrors.isEmpty, sources?.primary == nil, probe == nil,
          let feed = Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") as? String,
          let appcast = UpdateManifest.httpsURL(feed) else { return }
    probe = Task {
      let ranked = await UpdateSourceProbe.rank(appcast: appcast, version: update.version, mirrors: update.mirrors)
      guard !Task.isCancelled else { return }
      if let ranked { sources?.recordRanking(primary: ranked.primary, ranked.urls) }
      probe = nil
    }
  }

  func updater(_ updater: SPUUpdater, willDownloadUpdate item: SUAppcastItem, with request: NSMutableURLRequest) {
    guard !item.isDeltaUpdate, let original = request.url,
          let selected = sources?.begin(version: item.versionString, original: original) else { return }
    if selected != original { request.url = selected }
  }

  func updater(_ updater: SPUUpdater, failedToDownloadUpdate item: SUAppcastItem, error: any Error) {
    sources?.fail(version: item.versionString)
  }

  func updater(_ updater: SPUUpdater, didAbortWithError error: any Error) {
    // Sparkle may report a corrupt package after the download, during signature validation or extraction.
    let invalidPackage = [SUError.signatureError, .validationError, .unarchivingError].map { Int($0.rawValue) }
    var reason: NSError? = error as NSError
    while let current = reason {
      if current.domain == SUSparkleErrorDomain, invalidPackage.contains(current.code) {
        if let manifest { sources?.fail(version: manifest.version) }
        break
      }
      reason = current.userInfo[NSUnderlyingErrorKey] as? NSError
    }
  }

  func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: (any Error)?) {
    sources?.finish()
  }
}

struct UpdateSourceSelection {
  let version: String
  private(set) var primary: URL?
  private var ranked: [URL] = []
  private var failed: Set<URL> = []
  private var active: URL?

  mutating func recordRanking(primary: URL, _ ranked: [URL]) {
    self.primary = primary
    self.ranked = ranked
  }

  mutating func begin(version: String, original: URL) -> URL? {
    active = nil
    guard version == self.version else { return nil }
    var selected = original
    if primary == original {
      if let next = ranked.first(where: { !failed.contains($0) }) {
        selected = next
      } else {
        // All sources have been tried. A later retry can recover after the network comes back.
        failed.removeAll()
      }
    }
    active = selected
    return selected
  }

  mutating func fail(version: String) {
    guard version == self.version, let active else { return }
    failed.insert(active)
    finish()
  }

  mutating func finish() { active = nil }
}

enum UpdateSourceProbe {
  static func rank(appcast: URL, version: String, mirrors: [URL]) async -> (primary: URL, urls: [URL])? {
    guard let primary = await appcastSource(appcast, version: version), !Task.isCancelled else { return nil }
    var seen = Set<URL>()
    let sources = ([primary] + mirrors).filter { seen.insert($0).inserted }
    return await withTaskGroup(of: (Int, Double).self) { group in
      for (index, url) in sources.enumerated() {
        group.addTask { (index, await speed(url)) }
      }
      var speeds = Array(repeating: 0.0, count: sources.count)
      for await (index, speed) in group { speeds[index] = speed }
      let ordered = sources.indices.sorted { speeds[$0] == speeds[$1] ? $0 < $1 : speeds[$0] > speeds[$1] }
      return (primary, ordered.map { sources[$0] })
    }
  }

  private static func appcastSource(_ feed: URL, version: String) async -> URL? {
    let session = session(timeout: 5)
    defer { session.invalidateAndCancel() }
    guard let (data, response) = try? await session.data(from: feed),
          (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 64 * 1024 else { return nil }
    return source(in: data, version: version)
  }

  static func source(in data: Data, version: String) -> URL? {
    guard let xml = try? XMLDocument(data: data, options: .nodeLoadExternalEntitiesNever),
          let items = try? xml.nodes(forXPath: "/rss/channel/item") else { return nil }
    for case let item as XMLElement in items {
      let versions = item.elements(forLocalName: "version", uri: "http://www.andymatuschak.org/xml-namespaces/sparkle")
      guard versions.first?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) == version,
            let value = item.elements(forName: "enclosure").first?.attribute(forName: "url")?.stringValue,
            let url = UpdateManifest.httpsURL(value) else { continue }
      return url
    }
    return nil
  }

  private static func speed(_ url: URL) async -> Double {
    let sample = 256 * 1024
    let session = URLSession(configuration: downloadProbeConfiguration(), delegate: UpdateProbeRedirects(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    var request = URLRequest(url: url)
    request.setValue("bytes=0-\(sample - 1)", forHTTPHeaderField: "Range")
    request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    let start = ProcessInfo.processInfo.systemUptime
    guard let (bytes, response) = try? await session.bytes(for: request),
          let http = response as? HTTPURLResponse, [200, 206].contains(http.statusCode) else { return 0 }
    var count = 0
    do {
      for try await _ in bytes {
        count += 1
        if count == sample { return Double(sample) / max(ProcessInfo.processInfo.systemUptime - start, 0.001) }
      }
    } catch { return 0 }
    return 0
  }

  private static func session(timeout: TimeInterval) -> URLSession {
    URLSession(configuration: configuration(.ephemeral, timeout: timeout), delegate: UpdateProbeRedirects(), delegateQueue: nil)
  }

  // Use the same persistent transport history as Sparkle, including previously advertised HTTP/3.
  // A fresh ephemeral transport can pass the probe on a route that fails for the actual download.
  static func downloadProbeConfiguration() -> URLSessionConfiguration {
    configuration(.default, timeout: 3)
  }

  private static func configuration(_ config: URLSessionConfiguration, timeout: TimeInterval) -> URLSessionConfiguration {
    config.httpShouldSetCookies = false
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = timeout
    config.timeoutIntervalForResource = timeout
    config.httpAdditionalHeaders = ["User-Agent": "Tacit"]
    return config
  }
}

private final class UpdateProbeRedirects: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
    let allowed = request.url.flatMap { UpdateManifest.httpsURL($0.absoluteString) }
    completionHandler(allowed == nil ? nil : request)
  }
}

final class ShortVersionComparator: NSObject, SUVersionComparison {
  private let build: String?
  private let short: String?
  init(build: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
       short: String? = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) {
    self.build = build
    self.short = short
  }
  func compareVersion(_ versionA: String, toVersion versionB: String) -> ComparisonResult {
    let map = { (version: String) in version == self.build ? (self.short ?? version) : version }
    return SUStandardVersionComparator.default.compareVersion(map(versionA), toVersion: map(versionB))
  }
}

struct TimelineUpdateLine: View {
  @Environment(\.viewerAccent) private var accent
  let notice: UpdateNotice
  let update: UpdateManifest

  var body: some View {
    HStack(spacing: 8) {
      PhIcon("arrow-clockwise", size: 14)
      Text(L10n.updateAvailable(update.version))
      Spacer(minLength: 8)
      Button(L10n.skipThisVersion) { notice.skip() }.buttonStyle(.accentLink).foregroundStyle(Palette.muted).fixedSize()
      Button(L10n.installUpdate) { notice.install() }.buttonStyle(.accentLink).fixedSize()
    }
    .font(.system(size: TextSize.body))
    .foregroundStyle(accent)
    .padding(.vertical, 4)
  }
}

/// 通用 › 软件更新。版本号常驻，手动检查的结果只替换右侧操作。
struct SettingsVersionRow: View {
  @Environment(ViewerStore.self) private var store
  let notice: UpdateNotice

  var body: some View {
    SettingsRow(icon: "arrow-up-right") {
      if notice.canCheck { HStack(spacing: 12) { trailing } }
    } label: {
      Text(L10n.Settings.softwareUpdate)
      Text(notice.currentVersion.map(L10n.Settings.appVersion) ?? L10n.Settings.developmentBuild)
        .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
    }
    .onDisappear { notice.clearManualResult() }
  }

  @ViewBuilder private var trailing: some View {
    if let latest = notice.latest {
      Button(L10n.Settings.updateTo(latest.version)) { notice.install() }.fixedSize()
    } else {
      switch notice.manual {
      case .checking: ProgressView().controlSize(.small)
      case .upToDate: Text(L10n.Settings.upToDate).foregroundStyle(Palette.muted)
      case .failed:
        Text(L10n.Settings.updateCheckFailed).foregroundStyle(Palette.muted)
        checkButton
      case nil: checkButton
      }
    }
  }

  private var checkButton: some View {
    Button(L10n.Settings.checkForUpdates) {
      store.noteDiagnosticButton(.checkUpdate)
      notice.checkNow()
    }.fixedSize()
  }
}
