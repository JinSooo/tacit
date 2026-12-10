import Foundation
import Testing
import CollectorCore

@Test func macUpdateManifestKeepsOnlyDistinctAnonymousHTTPSMirrors() {
  let feed = Data("""
    {"mac":{"version":"0.7.0","url":"https://example.com/release","mirrors":[
      "https://mirror.example.com/Tacit.dmg", "http://mirror.example.com/Tacit.dmg", false,
      "https://", "https://user:pass@mirror.example.com/Tacit.dmg", "https://mirror.example.com/Tacit.dmg",
      "https://other.example.com/Tacit.dmg"
    ]}}
    """.utf8)
  let mirrors = UpdateManifest.newer(than: "0.6.9", in: feed)?.mirrors.map(\.absoluteString)
  #expect(mirrors == ["https://mirror.example.com/Tacit.dmg", "https://other.example.com/Tacit.dmg"])
}

@Test func malformedMacMirrorsDoNotSuppressTheUpdate() {
  let feed = Data("""
    {"mac":{"version":"0.7.0","url":"https://example.com/release","mirrors":"https://mirror.example.com/Tacit.dmg"}}
    """.utf8)
  #expect(UpdateManifest.newer(than: "0.6.9", in: feed)?.mirrors == [])
}
