import Foundation
import Testing
@testable import Collector
import CollectorCore

@Suite struct SettingsSourceHealthTests {
  private func decode(_ json: String) throws -> HubAPI.SourceHealthStatus.Health? {
    try HubJSON.decoder().decode(HubAPI.SourceHealthStatus.self, from: Data(json.utf8)).sourceHealth
  }

  private func source(_ id: String, enabled: Bool = true) -> DataSourceStatus {
    DataSourceStatus(id: id, title: id, kind: .plugin, enabled: enabled, permission: .notNeeded,
                     permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: false)
  }

  @Test func alertsAreLocalizedAndAppearOnlyOnTheMatchingEnabledRow() throws {
    let decoded = try decode("""
      {"source_health":{"issues":[
        {"kind":"quiet_source","source":"antigravity.session","tool":"Antigravity","foreground_minutes":120},
        {"kind":"quiet_source","source":"codex.session","tool":"Codex","foreground_minutes":30},
        {"kind":"wechat_ocr_only","source":"mac.wechat"}
      ],"wechat":{"ax":0,"ocr":20}}}
      """)
    let health = try #require(decoded)
    #expect(health.hint(for: source("agent-sessions"), paused: false, lang: .zh) ==
            "过去 24 小时，这台 Mac 使用 Antigravity（约 2 小时）、Codex（约 30 分钟） 时没记到对话")
    #expect(health.hint(for: source("agent-sessions"), paused: false, lang: .en) ==
            "Some sessions on this Mac may be missing from the past 24 hours for Antigravity (about 2 hr of use), Codex (about 30 min of use).")
    #expect(health.hint(for: source("wechat"), paused: false, lang: .zh) == "微信最近都在截图认字，可能读不全")
    #expect(health.hint(for: source("wechat"), paused: false, lang: .en) ==
            "Recent WeChat messages were read from screenshots, so some may be missing.")
    #expect(health.hint(for: source("browser"), paused: false) == nil)
    #expect(health.hint(for: source("agent-sessions", enabled: false), paused: false) == nil)
    #expect(health.hint(for: source("wechat"), paused: true) == nil)
  }

  @Test func oldResponseAndUnrecognizedIssuesShowNoHint() throws {
    #expect(try decode("{}") == nil)
    let decoded = try decode(#"{"source_health":{"issues":[{"kind":"unknown"}],"wechat":{"ax":10,"ocr":0}}}"#)
    let health = try #require(decoded)
    #expect(health.hint(for: source("wechat"), paused: false) == nil)
    #expect(health.hint(for: source("agent-sessions"), paused: false) == nil)
  }
}
