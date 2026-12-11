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
