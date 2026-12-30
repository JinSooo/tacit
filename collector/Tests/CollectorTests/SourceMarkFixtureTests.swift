import CollectorCore
import Foundation
import Testing
@testable import Collector

/// 没有应用图标时画什么，和 Android 共用 schema/fixtures/source-marks.json。
struct SourceMarkFixtureTests {
  struct Fixture: Decodable { let cases: [Case] }
  struct Case: Decodable { let source: String; let family: String; let tone: String; let glyph: String }

  static func load() throws -> Fixture {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../schema/fixtures/source-marks.json").standardizedFileURL
    return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: file))
  }

  @Test func marksFollowTheSharedFixture() throws {
    let fixture = try Self.load()
    for c in fixture.cases {
      let glyph = SourceMarks.glyph(source: c.source, symbol: TimelineSourceIdentity(source: c.source, app: nil).symbol)
      #expect(glyph == c.glyph, "\(c.source)")
      #expect(SourceMarks.family(glyph).rawValue == c.family, "\(c.source)")
      #expect(SourceMarks.tone(glyph).rawValue == c.tone, "\(c.source)")
    }
  }

  @MainActor @Test func watchRecordingsKeepTheirOwnSourceAndDevice() {
    let source = "watch.audio"
    let identity = TimelineSourceIdentity(source: source, app: "com.apple.Safari")
    #expect(identity.nativeBundles.isEmpty)
    #expect(identity.groupKey == source)
    #expect(identity.label == SourceInfo.name(source))
    #expect(SourceInfo.searchSources(AudioSource.sources).first { $0.source == source }?.name == identity.label)
    #expect(Lane.of(source) == .voice)
    #expect(RecordTitles.display("对话记录", source: source, lang: .zh) == "手表录音")
    #expect(RecordTitles.display("对话记录", source: source, lang: .en) == "Apple Watch recording")
    #expect(HistoryDeviceFilter.label("watch-abcde234") == "Apple Watch")
  }

  /// 自己画的图形都有坐标，替身的名字都在 Phosphor 字体表里，不会画成空白。
  @Test func everyGlyphHasSomethingToDraw() throws {
    let fixture = try Self.load()
    for c in fixture.cases {
      #expect(SourceMarkGlyph.drawn[c.glyph] != nil || !PhosphorGlyphs.character(c.glyph).isEmpty, "\(c.glyph)")
    }
  }
}
