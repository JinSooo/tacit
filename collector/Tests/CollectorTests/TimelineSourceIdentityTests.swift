import CollectorCore
import Foundation
import Testing
@testable import Collector

struct TimelineIconFixtures: Decodable {
  struct Case: Decodable {
    let id: String
    let source: String
    let app: String?
    let name: String?
    let kind: String
    let label: String

    var activityApp: [String: Any] {
      var result: [String: Any] = ["source": source, "records": 1, "seconds": 1400]
      result["app"] = app
      result["name"] = name
      return result
    }
  }

  let cases: [Case]

  static func load() throws -> [Case] {
    let root = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: root.appendingPathComponent("schema/fixtures/timeline-app-icons.json"))
    return try JSONDecoder().decode(Self.self, from: data).cases
  }
}

@MainActor @Test(ChineseUITrait()) func detailedTimelineUsesRecordedAppNamesAndSharedIconKinds() throws {
  let cases = try TimelineIconFixtures.load()
  var keys: [String: String] = [:]
  for fixture in cases {
    let data = try JSONSerialization.data(withJSONObject: fixture.activityApp)
    let app = try HubJSON.decoder().decode(HistorySegment.App.self, from: data)
    let identity = TimelineSourceIdentity(source: app.source, app: app.app, name: app.name)
    let segment = HistorySegment(id: fixture.id, kind: "app", startMs: 0, endMs: 1, thread: nil,
                                 apps: [app], activeSeconds: 1, recordIds: [], privateCount: 0)
    #expect(SegmentText.title(SegmentBlock(segment: segment, records: [])) == fixture.label, "\(fixture.id)")
    #expect(identity.kind?.rawValue == fixture.kind, "\(fixture.id)")
    #expect(!PhosphorGlyphs.character(identity.symbol).isEmpty, "\(fixture.id)")
    keys[fixture.id] = identity.groupKey
  }
  #expect(keys["distinct-uninstalled-app-a"] != keys["distinct-uninstalled-app-b"])
  #expect(keys["helper-without-bundle"] != keys["unidentified-window"])
  #expect(TimelineSourceIdentity(source: "windows.screen", app: "ZED.EXE").nativeBundles == ["dev.zed.Zed"])
  #expect(TimelineSourceIdentity(source: "windows.screen", app: "editor-lookalike.exe", name: "Zed").nativeBundles.isEmpty)
  #expect(TimelineSourceIdentity(source: "codex.session", app: "unknown").nativeBundles.isEmpty)
  #expect(TimelineSourceIdentity(source: "codex.session", app: "unknown").symbol == "open-ai-logo")
  #expect(TimelineSourceIdentity(source: "opencode.session", app: nil).symbol == "terminal-window")
  #expect(TimelineSourceIdentity(source: "mac.screen", app: "unknown").symbol == "app-window")
  #expect(TimelineSourceIdentity(source: "android.usage", app: nil).symbol == "device-mobile")
  #expect(TimelineSourceIdentity(source: "android.notification", app: nil).symbol == "chat-circle-dots")
}

@MainActor @Test(ChineseUITrait()) func sessionHeadingDoesNotRepeatTheFirstQuestionOrHideACustomTitle() throws {
  let data = try JSONSerialization.data(withJSONObject: [
    "id": "fictional-seeds", "source": "codex.session", "t_start": "2026-11-20T12:00:00Z",
    "title": "Codex · seeds · 怎么写标签？", "context": ["repo": "/demo/seeds"]
  ])
  let record = try HubJSON.decoder().decode(HistoryRecord.self, from: data)
  let body = "[我] 怎么写标签？\n\n[AI] 标注播种月份。"
  #expect(RecordText.sessionHeading(record, title: "怎么写标签？", body: body) == "seeds")
  #expect(RecordText.sessionHeading(record, title: "怎么写", body: body) == nil)
  #expect(RecordText.sessionHeading(record, title: "标签改版", body: body) == nil)
  #expect(RecordText.sessionHeading(record, title: "怎么写标签？", body: nil) == nil)
}

@MainActor @Test func sessionSourceMatchesTheInspectorEvenWhenItsHostHasAnotherName() {
  for host in ["ChatGPT", "Studio Preview", nil] {
    let session = TimelineSourceIdentity(source: "codex.session", app: "com.openai.codex", name: host)
    #expect(session.label == "Codex")
    #expect(session.label == SourceInfo.name("codex.session"))
  }
  let window = TimelineSourceIdentity(source: "mac.screen", app: "com.openai.codex", name: "Studio Preview")
  #expect(window.label == "Studio Preview")
}

@MainActor @Test(ChineseUITrait()) func searchAndOriginalKeepLegacyWindowNamesWithoutPromotingUnknownIdentifiers() throws {
  func record(app: String, title: String) throws -> HistoryRecord {
    let data = try JSONSerialization.data(withJSONObject: [
      "id": "synthetic-window", "source": "mac.screen", "t_start": "2026-11-20T12:00:00Z",
      "title": title, "context": ["app": app]
    ])
    return try HubJSON.decoder().decode(HistoryRecord.self, from: data)
  }

  let named = try record(app: "unknown", title: "orchard-test-helper · 样例窗口")
  let legacy = try #require(SegmentBlocks.join([], records: [named]).first)
  #expect(SegmentText.title(legacy) == "orchard-test-helper")
  #expect(TimelineSourceIdentity(record: named).appLabel == "orchard-test-helper")
  #expect(RecordText.title(named) == "样例窗口")
  #expect(RecordText.title(named, appShown: false) == "orchard-test-helper：样例窗口")
  let heading = RecordText.title(named, appShown: false)
  let same = SearchSnippet.forSearchResult("样例窗口", query: "窗口")
  #expect(RecordText.searchHeading(named, title: heading, snippet: same) == "orchard-test-helper")
  let different = SearchSnippet.forSearchResult("还有另一个样例窗口", query: "窗口")
  #expect(RecordText.searchHeading(named, title: heading, snippet: different) == heading)
  #expect(RecordText.searchHeading(named, title: heading, snippet: nil) == heading)
  let unknown = try record(app: "unknown", title: "UNKNOWN")
  #expect(RecordText.title(unknown) == "应用活动")
  let rawBundle = try record(app: "org.example.placeholder", title: "org.example.placeholder · 样例窗口")
  #expect(RecordText.title(rawBundle, appShown: false) == "应用活动：样例窗口")
}


@MainActor @Test func dayDraftAndProjectReadingItemsPreserveRecordedAppName() throws {
  let testApps = try TimelineIconFixtures.load()
  let helper = try #require(testApps.first { $0.id == "helper-without-bundle" })
  let item: [String: Any] = [
    "id": helper.id, "title": "样例窗口", "description": "从虚构记录读取", "excerpt": "从虚构记录读取",
    "t_start": "2026-11-20T12:00:00Z", "t_end": "2026-11-20T12:03:00Z", "active_seconds": 180,
    "sources": [helper.source], "apps": [helper.activityApp], "record_ids": ["synthetic-window"], "evidence": []
  ]
  let data = try JSONSerialization.data(withJSONObject: item)
  let decoder = HubJSON.decoder()
  let draft = try decoder.decode(DayDiary.Draft.self, from: data)
  let project = try decoder.decode(DayDiary.Item.self, from: data)
  for entry in [draft.item, project] {
    let app = try #require(entry.apps?.first)
    let identity = TimelineSourceIdentity(source: app.source, app: app.app, name: app.name)
    #expect(identity.label == helper.label)
  }
}
