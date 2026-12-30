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

  @Test func localReadWarningsRespectPauseAndKeepLastReceived() throws {
    struct Sample: Decodable {
      let scan: String?, paused: Bool?, disabled: Bool?, zh: String?, en: String?
    }
    struct Examples: Decodable { let cases: [Sample] }
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/session-scan-health.json").standardizedFileURL
    let data = try Data(contentsOf: fixture)
    let health = try #require(try HubJSON.decoder().decode(HubAPI.SourceHealthStatus.self, from: data).sourceHealth)
    let key = "codex.session"
    #expect(health.sessionLastReceived?[key] == "2026-12-15T10:00:00Z")
    let suite = "test.tacit.sessions.\(UUID().uuidString)"
    let settings = try #require(UserDefaults(suiteName: suite))
    defer { settings.removePersistentDomain(forName: suite) }
    for sample in try JSONDecoder().decode(Examples.self, from: data).cases {
      var sessions = SessionCapture()
      if sample.disabled == true { sessions.set(key, enabled: false, preferences: settings) }
      if let scan = sample.scan { sessions.recordScan([key: scan]) }
      let recording = sample.paused != true
      #expect(sessions.readWarning(for: key, recording: recording, lang: .zh) == sample.zh)
      #expect(sessions.readWarning(for: key, recording: recording, lang: .en) == sample.en)
    }
  }

  @Test func oldResponseAndUnrecognizedIssuesShowNoHint() throws {
    #expect(try decode("{}") == nil)
    let decoded = try decode(#"{"source_health":{"issues":[{"kind":"unknown"}],"wechat":{"ax":10,"ocr":0}}}"#)
    let health = try #require(decoded)
    #expect(health.hint(for: source("wechat"), paused: false) == nil)
    #expect(health.hint(for: source("agent-sessions"), paused: false) == nil)
  }

  @Test func sessionChoicesSurviveRestartAndIgnoreOnlyTheDisabledReadersAlerts() throws {
    let suite = "test.tacit.sessions.\(UUID().uuidString)"
    let settings = try #require(UserDefaults(suiteName: suite))
    defer { settings.removePersistentDomain(forName: suite) }
    let decoded = try decode("""
      {"source_health":{"issues":[
        {"kind":"quiet_source","source":"workbuddy.session","tool":"WorkBuddy","foreground_minutes":55},
        {"kind":"quiet_source","source":"codex.session","tool":"Codex","foreground_minutes":35}],
        "session_last_received":{"claude_code.session":"2026-12-15T09:10:00Z"}}}
      """)
    let health = try #require(decoded)
    #expect(health.sessionLastReceived?["claude_code.session"] == "2026-12-15T09:10:00Z")
    var sessions = SessionCapture(preferences: settings)
    #expect(AgentTools.sessionSources.allSatisfy { sessions.enabled($0) })
    sessions.set("workbuddy.session", enabled: false, preferences: settings, now: Date(timeIntervalSince1970: 20))
    sessions.set("workbuddy.session", enabled: false, preferences: settings, now: Date(timeIntervalSince1970: 22))
    var restored = SessionCapture(preferences: settings)
    #expect(!restored.enabled("workbuddy.session"))
    let hint = health.hint(for: source("agent-sessions"), paused: false, sessions: restored, lang: .zh)
    #expect(hint?.contains("WorkBuddy") == false)
    #expect(hint?.contains("Codex") == true)
    restored.set("workbuddy.session", enabled: true, preferences: settings, now: Date(timeIntervalSince1970: 40))
    #expect(SessionCapture(preferences: settings).pauses == ["workbuddy.session": [20_000, 40_000]])
  }

  @Test func unreadableChatsWarnOnlyForEnabledToolsAndExistingChoicesSurviveNewReaders() throws {
    let suite = "test.tacit.sessions.\(UUID().uuidString)"
    let settings = try #require(UserDefaults(suiteName: suite))
    defer { settings.removePersistentDomain(forName: suite) }
    settings.set(["workbuddy.session": [Int64(10)]], forKey: "sessionRecordingPauses")
    var sessions = SessionCapture(preferences: settings)
    sessions.recordScan(["trae.session": "no_transcript", "doubaowork.session": "found"])
    #expect(!sessions.enabled("workbuddy.session"))
    #expect(sessions.readFailureHint?.contains("TRAE") == true)
    #expect(sessions.readFailureHint?.contains("豆包工作") == false)
    sessions.set("trae.session", enabled: false, preferences: settings)
    #expect(sessions.readFailureHint == nil)
    #expect(SessionCapture(preferences: settings).enabled("doubaowork.session"))
  }
}
