@testable import CollectorCore
import Testing
@testable import Collector

struct SourceInfoTests {
  @Test(arguments: AppLanguage.allCases)
  func searchAndOriginalsKeepUninstalledPluginsDistinct(_ language: AppLanguage) {
    AppLanguage.$scopedLanguage.withValue(language) {
      let known = "plugin.ext_example_calendar"
      let missing = "plugin.ext_removed"
      let anotherMissing = "plugin.ext_other_removed"
      let catalog = [DataSourceStatus(id: "ext-example-calendar", title: "Example calendar", kind: .plugin,
                                      enabled: false, permission: .notNeeded, permissionName: nil, lastRun: nil,
                                      detail: "", ok: true, canRunNow: false)]
      let other = language == .zh ? "其他来源" : "Other sources"
      let options = SourceInfo.searchSources([known, missing, anotherMissing, "mac.audio", ""], catalog: catalog)
      #expect(options.first { $0.source == known }?.name == "Example calendar")
      #expect(options.first { $0.source == missing }?.name == "ext-removed")
      #expect(options.first { $0.source == anotherMissing }?.name == "ext-other-removed")
      #expect(options.first { $0.source.isEmpty }?.name == other)
      #expect(options.first { $0.source == "mac.audio" }?.name == (language == .zh ? "录音" : "Recording"))
      #expect(SourceInfo.name(known, catalog: catalog) == "Example calendar")
      #expect(SourceInfo.name(missing, catalog: catalog) == "ext-removed")
      #expect(SourceInfo.name("mac.audio", catalog: catalog) == (language == .zh ? "对话" : "Conversation"))
    }
  }
}
