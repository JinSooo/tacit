import Foundation
import Testing
@testable import CollectorCore

@Test(ChineseUITrait()) func sourceOverviewSeparatesEnabledFromPermissionAndPause() {
  var source = DataSourceStatus(id: "screen", title: "屏幕文字", kind: .builtin, enabled: true,
    permission: .denied, permissionName: "辅助功能", lastRun: nil, detail: "", ok: true, canRunNow: false)
  #expect(SourceFilter.enabled.includes(source) && SourceFilter.attention.includes(source))
  #expect(source.overviewStatus(paused: false) == "需要辅助功能权限")
  source.permission = .granted
  #expect(!SourceFilter.attention.includes(source))
  #expect(source.overviewStatus(paused: true) == "记录暂停中")
  source.enabled = false
  #expect(source.overviewStatus(paused: true) == "")
  #expect(!SourceFilter.enabled.includes(source))
}

@Test func catalogRegistersAllSourcesWithLegacyKeys() {
  let ids = DataSourceCatalog.all.map(\.id)
  #expect(ids == ["screen", "ocr", "audio", "wechat", "agent-sessions", "browser"])
  #expect(Set(ids).count == ids.count)
  #expect(DataSourceCatalog.plugins.map(\.id) == ["agent-sessions", "browser"])
  // 升级后沿用原来的开关键，用户之前关掉的 OCR / 录音不会被打开。
  #expect(DataSourceCatalog.descriptor("ocr")?.defaultsKey == "ocrEnabled")
  #expect(DataSourceCatalog.descriptor("audio")?.defaultsKey == "recordingEnabled")
  #expect(DataSourceCatalog.descriptor("browser")?.defaultsKey == "source.browser.enabled")
}

@Test func togglesPersistAndKeepLegacyValues() {
  let store = MemorySettings(["recordingEnabled": false])
  let toggles = SourceToggles(store: store)
  #expect(toggles.isEnabled("screen"))
  #expect(!toggles.isEnabled("ocr"))  // 默认关
  #expect(!toggles.isEnabled("wechat"))  // 微信对话默认关（docs/rules/capture.md）
  #expect(!toggles.isEnabled("audio"))  // 旧键里的选择
  toggles.setEnabled("browser", false)
  toggles.setEnabled("ocr", true)
  #expect(store.values["source.browser.enabled"] as? Bool == false)
  #expect(store.values["ocrEnabled"] as? Bool == true)
  let reloaded = SourceToggles(store: store)
  #expect(!reloaded.isEnabled("browser") && reloaded.isEnabled("ocr"))
  #expect(!reloaded.isEnabled("unknown"))
}

@Test func cleanInstallEnablesPrimarySourcesWithoutAddingWeChat() {
  let toggles = SourceToggles(store: MemorySettings())
  #expect(DataSourceCatalog.all.filter { toggles.isEnabled($0.id) }.map(\.id) == [
    "screen", "audio", "agent-sessions", "browser",
  ])
  #expect(DataSourceCatalog.all.filter { toggles.isAdded($0.id) }.map(\.id) == [
    "screen", "ocr", "audio", "agent-sessions", "browser",
  ])
}

/// 记录每个数据源被调用了什么，验证停用的不启动、不申请权限。
private final class Probe {
  var events: [String] = []
  var permissionChecks = 0
  func source(_ id: String, permission: SourcePermission = .notNeeded, runnable: Bool = false) -> BlockSource {
    BlockSource(id) { s in
      s.permissionName = permission == .notNeeded ? nil : "权限"
      s.permissionCheck = { [unowned self] in self.permissionChecks += 1; return permission }
      s.request = { [unowned self] in self.events.append("\(id).request") }
      s.onEnable = { [unowned self] user in self.events.append("\(id).enable(\(user))") }
      s.onApply = { [unowned self] active in self.events.append("\(id).\(active ? "start" : "stop")") }
      s.last = { Date(timeIntervalSince1970: 100) }
      if runnable { s.run = { [unowned self] in self.events.append("\(id).run") } }
    }
  }
}

@Test(arguments: [nil, false, true] as [Bool?]) func weChatStaysAddedAfterFirstEnable(legacyEnabled: Bool?) {
  let settings = MemorySettings()
  settings.set(legacyEnabled, forKey: "source.wechat.enabled")
  let registry = DataSourceRegistry(toggles: SourceToggles(store: settings))
  let probe = Probe()
  registry.register(probe.source("wechat", permission: .denied))
  registry.launch(paused: false)

  if legacyEnabled == true {
    #expect(registry.statuses().first?.enabled == true)
    #expect(probe.events == ["wechat.enable(false)", "wechat.start"])
  } else {
    #expect(registry.statuses().isEmpty)
    registry.requestPermission("wechat")
    #expect(probe.permissionChecks == 0)
    #expect(probe.events == ["wechat.stop"])
    registry.setEnabled("wechat", true, paused: false)
    #expect(registry.statuses().first?.enabled == true)
    #expect(probe.events.suffix(2) == ["wechat.enable(true)", "wechat.start"])
  }

  registry.setEnabled("wechat", false, paused: false)
  let reopened = DataSourceRegistry(toggles: SourceToggles(store: settings))
  reopened.register(probe.source("wechat", permission: .denied))
  reopened.launch(paused: false)
  #expect(reopened.statuses().first?.enabled == false)
  let checked = probe.permissionChecks
  reopened.requestPermission("wechat")
  #expect(probe.permissionChecks == checked)
  #expect(!probe.events.contains("wechat.request"))
  reopened.setEnabled("wechat", true, paused: false)
  #expect(reopened.statuses().first?.enabled == true)
  #expect(probe.events.suffix(2) == ["wechat.enable(true)", "wechat.start"])
}

@Test func registryStartsOnlyEnabledSourcesAndHonorsPause() {
  let store = MemorySettings(["source.wechat.enabled": false])
  let registry = DataSourceRegistry(toggles: SourceToggles(store: store))
  let probe = Probe()
  // 注册顺序打乱，结果仍按目录顺序。
  registry.register(probe.source("wechat"))
  registry.register(probe.source("screen", permission: .denied))
  #expect(registry.sources.map(\.descriptor.id) == ["screen", "wechat"])

  registry.launch(paused: false)
  #expect(probe.events == ["screen.enable(false)", "screen.start", "wechat.stop"])

  probe.events = []
  registry.applyAll(paused: true)
  #expect(probe.events == ["screen.stop", "wechat.stop"])

  probe.events = []
  registry.setEnabled("wechat", true, paused: false)
  #expect(probe.events == ["wechat.enable(true)", "wechat.start"])
  #expect(store.values["source.wechat.enabled"] as? Bool == true)
  // 重复设置同一个值不触发启动。
  registry.setEnabled("wechat", true, paused: false)
  #expect(probe.events.count == 2)

  probe.events = []
  registry.setEnabled("screen", false, paused: false)
  #expect(probe.events == ["screen.stop"])
  // 暂停期间打开：记下开关并做首次准备，但不开始读取。
  probe.events = []
  registry.setEnabled("screen", true, paused: true)
  #expect(probe.events == ["screen.enable(true)", "screen.stop"])
}

@Test(ChineseUITrait()) func statusesSkipPermissionProbeForDisabledSources() {
  let store = MemorySettings(["ocrEnabled": false])
  let registry = DataSourceRegistry(toggles: SourceToggles(store: store))
  let probe = Probe()
  registry.register(probe.source("ocr", permission: .denied, runnable: true))
  registry.register(probe.source("screen", permission: .denied))
  let rows = registry.statuses()
  #expect(probe.permissionChecks == 1)
  let ocr = rows.first { $0.id == "ocr" }!, screen = rows.first { $0.id == "screen" }!
  #expect(!ocr.enabled && !ocr.needsPermission && !ocr.canRunNow && ocr.lastRun == nil)
  #expect(ocr.detail == "已停用")
  #expect(screen.enabled && screen.needsPermission && screen.lastRun != nil)
  #expect(probe.events.isEmpty)
}

@Test func importWindowsAndPluginArguments() {
  let now = Date(timeIntervalSince1970: 1_800_000_000)
  #expect(PluginImport.since(.reimportRecent, now: now) == now.addingTimeInterval(-7 * 86_400))
  #expect(PluginImport.since(.importAll, now: now) == PluginImport.allHistorySince)
  #expect(PluginImport.since(.syncAll, now: now) == nil)
  #expect(PluginImport.since(.backfill, now: now) == nil)
  #expect(PluginImport.rfc3339(PluginImport.allHistorySince) == "1990-01-01T00:00:00Z")
  #expect(PluginImport.arguments(plugin: "browser", since: PluginImport.allHistorySince) == ["--since", "1990-01-01T00:00:00Z"])
  #expect(PluginImport.arguments(plugin: "browser", since: nil) == [])
  #expect(PluginImport.timeout(since: nil) == 180)
  #expect(PluginImport.timeout(since: now) == 1800)
}

@Test func distillRangeDefaultsToLast30DaysInclusive() {
  var cal = Calendar(identifier: .gregorian)
  cal.timeZone = TimeZone(identifier: "Asia/Tokyo")!
  let now = cal.date(from: DateComponents(year: 2026, month: 11, day: 9, hour: 1))!
  #expect(DistillDateRange.last(now: now, calendar: cal) == DistillDateRange(from: "2026-10-11", to: "2026-11-09"))
  let a = cal.date(from: DateComponents(year: 2026, month: 3, day: 1))!, b = cal.date(from: DateComponents(year: 2026, month: 2, day: 27))!
  // 起止颠倒时自动交换。
  #expect(DistillDateRange(start: a, end: b, calendar: cal) == DistillDateRange(from: "2026-02-27", to: "2026-03-01"))
}

@Test func backfillMapsWholeViewerDaysToTheHubCalendar() throws {
  var viewer = Calendar(identifier: .gregorian)
  viewer.timeZone = try #require(TimeZone(identifier: "Asia/Tokyo"))
  let selected = try #require(ViewerTime.parse("2026-12-04T12:30:00+09:00"))
  let taipei = try #require(TimeZone(identifier: "Asia/Taipei"))
  #expect(DistillDateRange(start: selected, end: selected, calendar: viewer, hubTimeZone: taipei)
    == DistillDateRange(from: "2026-12-03", to: "2026-12-04"))
  viewer.timeZone = try #require(TimeZone(identifier: "America/New_York"))
  let fallBack = try #require(ViewerTime.parse("2026-11-01T12:00:00-05:00"))
  #expect(DistillDateRange(start: fallBack, end: fallBack, calendar: viewer, hubTimeZone: .gmt)
    == DistillDateRange(from: "2026-11-01", to: "2026-11-02"))
}

@Test(ChineseUITrait()) func decodesDistillRequestsAndStatusText() throws {
  let json = #"""
  {"requests":[
    {"id":"A","kind":"backfill","from":"2026-10-11","to":"2026-11-09","status":"running","created_at":"2026-11-09T03:00:00.000Z","started_at":"2026-11-09T03:00:01.000Z","progress":{"done":3,"total":10}},
    {"id":"B","kind":"round","status":"queued","created_at":"2026-11-09T02:00:00.000Z"},
    {"id":"C","kind":"backfill","from":"2026-11-01","to":"2026-11-02","status":"failed","created_at":"2026-11-08T02:00:00.000Z","error":"整理进程中断了"},
    {"id":"D","kind":"backfill","from":"2026-11-01","to":"2026-11-02","status":"done","created_at":"2026-11-07T02:00:00.000Z","progress":{"done":0,"total":0}}
  ]}
  """#
  struct R: Decodable { let requests: [DistillRequestInfo] }
  let r = try HubJSON.decoder().decode(R.self, from: Data(json.utf8)).requests
  #expect(r[0].statusText == "2026-10-11 至 2026-11-09：正在准备，已完成 3 天，共 10 天")
  #expect(!r[0].finished)
  #expect(r[1].statusText == "排队中，等待后台整理")
  #expect(r[2].statusText.hasSuffix("没有成功，整理进程中断了") && r[2].finished)
  #expect(r[3].statusText.hasSuffix("完成，这段日期里没有要整理的记录"))
}

@Test func installedExtensionDefaultsOffAndPersistsIndependently() {
  let memory = MemorySettings(), toggles = SourceToggles(store: MemorySettings())
  #expect(!toggles.isEnabled("ext-example"))
  let saved = SourceToggles(store: memory)
  saved.setEnabled("ext-example", true)
  #expect(SourceToggles(store: memory).isEnabled("ext-example"))
  #expect(!saved.isEnabled("ext-another"))
  #expect(saved.isEnabled("browser"))
  saved.setEnabled("ext-example", false)
  #expect(!SourceToggles(store: memory).isEnabled("ext-example"))
}

@Test func pauseAndUnregisterStopSourcesBeforeRemovingThem() {
  let registry = DataSourceRegistry(toggles: SourceToggles(store: MemorySettings()))
  let probe = Probe()
  registry.register(probe.source("browser"))
  registry.launch(paused: false)
  probe.events = []
  registry.applyAll(paused: true)
  #expect(probe.events == ["browser.stop"])
  probe.events = []
  registry.applyAll(paused: false)
  #expect(probe.events == ["browser.start"])
  probe.events = []
  registry.unregister("browser")
  #expect(probe.events == ["browser.stop"])
  #expect(registry.statuses().isEmpty)
}

// 2026-12-05：切换到英文后，“记录”页每个来源下面的小字还是中文（详情页已经是英文），要等来源下次运行。
@Test func sourceOverviewUsesTheDisplayLanguageLikeTheDetailPage() {
  let wechat = DataSourceStatus(id: "wechat", title: "WeChat", kind: .builtin, enabled: true, permission: .granted,
    permissionName: nil, lastRun: nil, detail: "“研发讨论”新增 12 条", ok: true, canRunNow: false)
  AppLanguage.$scopedLanguage.withValue(.en) { #expect(wechat.overviewStatus(paused: false) == "12 new messages in “研发讨论”") }
  AppLanguage.$scopedLanguage.withValue(.zh) { #expect(wechat.overviewStatus(paused: false) == "“研发讨论”新增 12 条") }
}
