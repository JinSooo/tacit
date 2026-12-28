import Foundation
import Testing
@testable import CollectorCore

@Test func settingsLanguageOptionsKeepTheirNativeNames() {
  for language in AppLanguage.allCases {
    #expect(L10n.Settings.languageOption(.zh, lang: language) == "中文")
    #expect(L10n.Settings.languageOption(.en, lang: language) == "English")
  }
  #expect(L10n.Settings.languageOption(.system, lang: .zh) == "跟随系统")
  #expect(L10n.Settings.languageOption(.system, lang: .en) == "Follow system")
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(L10n.Settings.language == "语言")
    #expect(L10n.Settings.displayLanguage == "显示语言")
  }
  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(L10n.Settings.language == "Language")
    #expect(L10n.Settings.displayLanguage == "Display language")
  }
}

@Test(arguments: AppLanguage.allCases)
func audioRetentionUsesTheSameValuesInBothLanguages(_ language: AppLanguage) {
  AppLanguage.$scopedLanguage.withValue(language) {
    #expect(L10n.Settings.audioRetentionValue(keepForever: true, days: 7) == 0)
    #expect(L10n.Settings.audioRetentionValue(keepForever: false, days: 17) == 17)
    #expect(L10n.Settings.audioRetentionValue(keepForever: false, days: 0) == nil)
    #expect(L10n.Settings.audioRetentionValue(keepForever: false, days: 366) == nil)
    #expect(L10n.Settings.neverClearAutomatically == (language == .zh ? "不自动清除" : "Never clear automatically"))
    #expect(L10n.Settings.retentionUnit(1) == (language == .zh ? "天" : "day"))
    #expect(L10n.Settings.retentionUnit(17) == (language == .zh ? "天" : "days"))
    #expect(L10n.Settings.keepOriginalAudio == (language == .zh ? "原始音频保留" : "Original audio retention"))
  }
}

@Test func collectPermissionHelpStatesTheTimelineRestrictionInBothLanguages() {
  let expected: [(AppLanguage, String, String)] = [
    (.zh, "采集", "只上传本机记录，看不到时间线。"),
    (.en, "Collect", "Upload records from this device only, with no timeline access."),
  ]
  for (language, title, note) in expected {
    AppLanguage.$scopedLanguage.withValue(language) {
      let first = L10n.Settings.devicePermissionNotes.first
      #expect(first?.title == title)
      #expect(first?.detail == note)
    }
  }
}

@Test func modelFailureUsesPlainLanguageInBothSettingsLocales() {
  let expected: [(AppLanguage, String)] = [
    (.zh, "模型返回的内容不合格式，可以换个模型试试。"),
    (.en, "The model returned an unexpected format. Try a different model."),
  ]
  for (language, message) in expected {
    AppLanguage.$scopedLanguage.withValue(language) {
      #expect(L10n.Settings.modelFailure("schema_mismatch", fallback: "Fallback") == message)
    }
  }
  // 内容审核拦下某一段只关乎那一段，不让用户去查设置。
  #expect(!ModelErrorText.needsUser("content_refused:422"))
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(ModelErrorText.plain("content_refused:422") == "模型服务的内容审核没让这段内容通过，已跳过。")
  }
}

@Test func settingsEnglishLocalizesStatusWithoutTranslatingChatNames() {
  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(L10n.Settings.sourceStatus("“研发讨论”新增 1 条", source: "wechat", succeeded: true) == "1 new message in “研发讨论”")
    #expect(L10n.Settings.sourceStatus("“研发讨论”新增 12 条", source: "wechat", succeeded: true) == "12 new messages in “研发讨论”")
    #expect(L10n.Settings.recordCount(1) == "1 record")
    #expect(L10n.Settings.recordCount(1234) == "1,234 records")
  }
}

@Test func relaySettingsUseEnglishCountsAndKeepChineseFormatting() throws {
  let settings = try HubJSON.decoder().decode(RelaySettings.self, from: Data("""
    {
      "mode": "custom",
      "connected": false,
      "unprocessable": 0,
      "devices": [{"device": "phone-test", "pending": 1}],
      "retiring": [],
      "usage": {"day": "2026-11-26", "requests": 1234, "by_kind": {}}
    }
    """.utf8))

  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(L10n.Settings.relayPending(settings) == "1 item")
    #expect(L10n.Settings.relayUsage(settings)?.text == "1,234 requests")
    #expect(L10n.Settings.relayConnection(settings) == "Can't reach the mailbox. Check the address and your network.")
  }
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(L10n.Settings.relayPending(settings) == RelaySettingsText.pending(settings))
    #expect(L10n.Settings.relayUsage(settings)?.text == RelaySettingsText.usage(settings)?.text)
    #expect(L10n.Settings.relayConnection(settings) == RelaySettingsText.connection(settings))
  }
}

@Test(arguments: AppLanguage.allCases)
func agentConnectionFailuresKeepKnownAdviceAndHideUnexpectedText(_ language: AppLanguage) {
  AppLanguage.$scopedLanguage.withValue(language) {
    let tool = "Codex"
    let launch = HubError(serviceMessage: "没能连接 Codex，请确认它能正常启动后重试。", status: 500)
    let config = HubError(serviceMessage: "没能更新 Codex 的配置文件，请检查它是否损坏后重试。", status: 500)
    let unknown = HubError(serviceMessage: "错误详细信息 /private/example.json", status: 500)
    #expect(L10n.Settings.agentConnectionError(launch, tool: tool, connecting: true) ==
      (language == .zh ? "确认 Codex 能正常启动后再试。" : "Check that Codex opens normally, then try again."))
    #expect(L10n.Settings.agentConnectionError(config, tool: tool, connecting: false) ==
      (language == .zh ? "检查 Codex 的配置文件后再试。" : "Check the Codex configuration file, then try again."))
    #expect(L10n.Settings.agentConnectionError(unknown, tool: tool, connecting: true) == L10n.Settings.agentOperationFailed)
  }
}
