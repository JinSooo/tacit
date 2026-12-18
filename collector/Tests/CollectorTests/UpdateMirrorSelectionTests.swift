import Foundation
import Sparkle
import Testing
@testable import Collector

@Test @MainActor func sparkleRecognizesTheDownloadAndFailureCallbacks() {
  let delegate = UpdaterDelegate()
  #expect(delegate.responds(to: #selector(SPUUpdaterDelegate.updater(_:willDownloadUpdate:with:))))
  #expect(delegate.responds(to: #selector(SPUUpdaterDelegate.updater(_:failedToDownloadUpdate:error:))))
  #expect(delegate.responds(to: #selector(SPUUpdaterDelegate.updater(_:didAbortWithError:))))
  #expect(delegate.responds(to: #selector(SPUUpdaterDelegate.updater(_:didFinishUpdateCycleFor:error:))))
}

// 用户报告：应用语言是中文，更新窗口仍是英文（系统语言为英文、应用不声明本地化时 Sparkle 只给英文）。
@Test @MainActor func sparkleUpdateWindowFollowsTheAppLanguage() {
  let defaults = UserDefaults.standard
  let saved = defaults.string(forKey: "languagePreference")
  defer { defaults.set(saved, forKey: "languagePreference") }
  SparkleBundle.followAppLanguage()
  let bundle = Bundle(identifier: SparkleBundle.identifier)!
  defaults.set("zh", forKey: "languagePreference")
  #expect(bundle.localizedString(forKey: "Downloading update…", value: nil, table: "Sparkle") == "正在下载更新…")
  #expect(String(format: bundle.localizedString(forKey: "Updating %@", value: nil, table: "Sparkle"), "Tacit") == "正在更新Tacit")
  defaults.set("en", forKey: "languagePreference")
  #expect(bundle.localizedString(forKey: "Downloading update…", value: nil, table: "Sparkle") == "Downloading update…")
}

@Test func sparkleRetriesWithTheNextSourceForThisVersion() {
  let original = URL(string: "https://example.com/Tacit.dmg")!
  let fast = URL(string: "https://fast.example.com/Tacit.dmg")!
  let other = URL(string: "https://other.example.com/Tacit.dmg")!
  var sources = UpdateSourceSelection(version: "0.7.0")

  #expect(sources.begin(version: "0.7.0", original: original) == original)
  sources.fail(version: "0.7.0")
  sources.recordRanking(primary: original, [fast, original, other])

  #expect(sources.begin(version: "0.7.0", original: original) == fast)
  sources.fail(version: "0.7.0")
  #expect(sources.begin(version: "0.7.0", original: original) == other)
  sources.finish()
  // Finishing or cancelling a cycle without a download error doesn't exclude its source.
  #expect(sources.begin(version: "0.7.0", original: original) == other)
}

@Test func sparkleKeepsItsRequestForAnotherVersionOrAnotherEnclosure() {
  let original = URL(string: "https://example.com/Tacit.dmg")!
  let mirror = URL(string: "https://mirror.example.com/Tacit.dmg")!
  let stale = URL(string: "https://old.example.com/Tacit.dmg")!
  var sources = UpdateSourceSelection(version: "0.7.0")
  sources.recordRanking(primary: stale, [mirror, stale])

  #expect(sources.begin(version: "0.8.0", original: original) == nil)
  #expect(sources.begin(version: "0.7.0", original: original) == original)
}

@Test func probeReadsTheMatchingFullSparkleEnclosure() {
  let feed = Data("""
    <rss xmlns:s="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel>
      <item><s:version>0.8.0</s:version><enclosure url="https://example.com/new.dmg"/></item>
      <item>
        <s:version>0.7.0</s:version>
        <s:deltas><enclosure url="https://example.com/update.delta"/></s:deltas>
        <enclosure url="https://example.com/Tacit.dmg"/>
      </item>
    </channel></rss>
    """.utf8)
  #expect(UpdateSourceProbe.source(in: feed, version: "0.7.0")?.absoluteString == "https://example.com/Tacit.dmg")
  #expect(UpdateSourceProbe.source(in: feed, version: "0.9.0") == nil)
}

@Test func downloadProbeUsesSparkleTransportWithoutSharingUserState() {
  let probe = UpdateSourceProbe.downloadProbeConfiguration()
  #expect(probe.isDiscretionary == URLSessionConfiguration.default.isDiscretionary)
  #expect(probe.httpCookieStorage == nil)
  #expect(!probe.httpShouldSetCookies)
  #expect(probe.urlCredentialStorage == nil)
  #expect(probe.urlCache == nil)
}
