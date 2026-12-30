import AppKit
import SwiftUI
import Testing
@testable import Collector
@testable import CollectorCore

@MainActor @Test func shortOverviewsAvoidAOneWordLastLineWithoutAddingHeight() {
  _ = NSApplication.shared
  AppLanguage.$scopedLanguage.withValue(.en) {
    let pointSize = TextSize.overview
    func phrase(_ n: Int) -> String { Array(repeating: "harbor", count: n).joined(separator: " ") }
    @MainActor func measure(_ view: some View, width: CGFloat) -> CGSize {
      NSHostingController(rootView: view.fixedSize(horizontal: false, vertical: true))
        .sizeThatFits(in: CGSize(width: width, height: 1200))
    }
    func plain(_ text: String) -> some View { SwiftUI.Text(text).font(.serif(pointSize)) }
    let gap = TextSize.serifLineSpacing(pointSize)
    // Leave enough room for nine words. The original wrap strands the last one.
    let width = measure(plain(phrase(9)), width: 1200).width + 2
    for count in [19, 28] {
      let words = phrase(count)
      let normal = measure(plain(words).lineSpacing(gap), width: width)
      let lead = measure(ReviewHeadline(text: words, size: pointSize), width: width)
      #expect(lead.height == normal.height)
      #expect(lead.width < normal.width)
    }
  }
}

@MainActor @Test func recentClockKeepsRowsAlignedWithoutReservingAnUnusedDayPeriod() {
  _ = NSApplication.shared
  func measure(_ value: String, latest: Bool) -> CGSize {
    NSHostingView(rootView: RecentClock(value: value, latest: latest, accent: Palette.accent)).fittingSize
  }
  let compact = measure("17:40", latest: true)
  let extended = measure("11:55\u{202f}AM", latest: false)
  #expect(measure("9:05", latest: false).width == compact.width)
  #expect(measure("4:10 PM", latest: true).width == extended.width)
  #expect(compact.width < extended.width)
  #expect(compact.height == extended.height)
}

@MainActor @Test func detailedTimeColumnOnlyReservesSpaceForAVisibleDayPeriod() {
  for scale in [CGFloat(1), 1.25] {
    let compact = RecordRow.timeWidth(scale, lang: .zh, region: "US")
    #expect(RecordRow.timeWidth(scale, lang: .en, region: "GB") == compact)
    #expect(RecordRow.timeWidth(scale, lang: .en, region: "US") > compact)
  }
}

@MainActor @Test func activityEngravingPreservesGapsAndClipsBothLayers() {
  let start = Date(timeIntervalSinceReferenceDate: 0)
  let range = start...start.addingTimeInterval(100)
  let size = CGSize(width: 100, height: 32)
  func marks(_ from: Double, _ to: Double, scale: CGFloat) -> [CGRect] {
    let span = DateInterval(start: start.addingTimeInterval(from), end: start.addingTimeInterval(to))
    var result: [CGRect] = []
    ActivityEngraving.cuts(span, in: range, size: size, scale: scale) { wash, ink in
      #expect(wash.contains(ink))
      result.append(wash)
    }
    return result
  }
  for scale in [CGFloat(1), 2] {
    for (from, to) in [(-8.0, 23.0), (35.1, 35.45), (55.0, 120.0)] {
      let strokes = marks(from, to, scale: scale)
      #expect(!strokes.isEmpty)
      #expect(strokes == marks(from, to, scale: scale))
      for rect in strokes {
        #expect(rect.minX >= max(from, 0) - 0.0001)
        #expect(rect.maxX <= min(to, 100) + 0.0001)
        #expect(rect.minY >= 0 && rect.maxY <= size.height)
      }
    }
    #expect(marks(-8, -3, scale: scale).isEmpty)
    #expect(marks(100, 104, scale: scale).isEmpty)
    #expect(marks(21, 21, scale: scale).isEmpty)
  }
}

@MainActor @Test func searchFiltersWrapInANarrowReadingColumn() {
  _ = NSApplication.shared
  func height(in width: CGFloat) -> CGFloat {
    let host = NSHostingView(rootView: FlowLayout(spacing: 8) {
      FilterChipLabel(title: "November 14 through December 12", active: true)
      FilterChipLabel(title: "Community Archive Workstation", active: true)
      FilterChipLabel(title: "Marked quotes only", active: true, menu: false)
      Button("Clear filters") {}
    }.frame(width: width))
    return host.fittingSize.height
  }

  let wide = height(in: 700)
  let narrow = height(in: 270)
  #expect(wide >= 26)
  #expect(narrow >= wide + 26)
}

@MainActor @Test func searchProjectChipTakesNoSpaceWithoutProjects() throws {
  _ = NSApplication.shared
  let projects = try HubJSON.decoder().decode([Project].self, from: Data("""
    [{"id":"garden","name":"Garden Lantern Workshop","confirmed":true}]
    """.utf8))
  func width(with projects: [Project], selection: String? = nil) -> CGFloat {
    NSHostingView(rootView: FlowLayout(spacing: 8) {
      FilterChipLabel(title: "Source", active: false)
      SearchProjectChip(projects: projects, project: .constant(selection))
      FilterChipLabel(title: "Marked quotes only", active: false, menu: false)
    }.menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain)).fittingSize.width
  }
  let withoutChip = NSHostingView(rootView: FlowLayout(spacing: 8) {
    FilterChipLabel(title: "Source", active: false)
    FilterChipLabel(title: "Marked quotes only", active: false, menu: false)
  }).fittingSize.width
  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(width(with: []) == withoutChip)
    #expect(width(with: projects) > withoutChip)
    #expect(width(with: projects, selection: "garden") > width(with: projects))
  }
}

@MainActor @Test func detailedActivityUsesEmptyRecordCountSpaceForItsTitleAndProject() throws {
  _ = NSApplication.shared
  let decoder = JSONDecoder()
  let activity = try decoder.decode(HistorySegment.self, from: Data("""
    {"id":"activity","kind":"thread","startMs":0,"endMs":420000,"activeSeconds":420,
     "thread":{"id":"task","title":"Bind the winter field atlas","projectName":"Cedar Observatory"},
     "apps":[{"source":"mac.audio","records":1,"seconds":420}],"recordIds":["record"],"private":0}
    """.utf8))
  let record = try HubJSON.decoder().decode(HistoryRecord.self, from: Data("""
    {"id":"record","source":"mac.audio","t_start":"2026-02-03T09:00:00Z","t_end":"2026-02-03T09:07:00Z"}
    """.utf8))
  let block = SegmentBlock(segment: activity, records: [record])
  func height(in width: CGFloat, largestRecordCount: Int = 0) -> CGFloat {
    let row = SegmentRow(block: block, selected: false, expanded: false,
                         largestRecordCount: largestRecordCount, action: {})
    return NSHostingView(rootView: row.frame(width: width)).fittingSize.height
  }

  AppLanguage.$scopedLanguage.withValue(.en) {
    let fullHeight = height(in: 700)
    #expect(height(in: 530) == fullHeight)
    #expect(height(in: 345) > fullHeight)
    // 960-point window with the original open. The count column of a
    // neighboring group must not squeeze the title onto an extra line.
    #expect(height(in: 284, largestRecordCount: 12) == height(in: 284))
  }

  for language in AppLanguage.allCases {
    AppLanguage.$scopedLanguage.withValue(language) {
      @MainActor func width(records: [HistoryRecord], largestRecordCount: Int) -> CGFloat {
        let block = SegmentBlock(segment: activity, records: records)
        let row = SegmentRow(block: block, selected: false, expanded: false,
                             largestRecordCount: largestRecordCount, action: {})
        return NSHostingView(rootView: row).fittingSize.width
      }

      let compact = width(records: [record], largestRecordCount: 1)
      let reserved = width(records: [record], largestRecordCount: 12)
      let withCount = width(records: [record, record], largestRecordCount: 12)
      #expect(reserved > compact)
      #expect(abs(reserved - withCount) < 1)
    }
  }
}

@MainActor @Test func foldedTimelineKeepsLongEarlierSummariesToOneLine() throws {
  _ = NSApplication.shared
  @MainActor func height(_ description: String, width: CGFloat, open: Bool = false) throws -> CGFloat {
    let data = try JSONSerialization.data(withJSONObject: [
      "id": "proof", "title": "校对图录", "description": description, "active_seconds": 60,
      "t_start": "2026-05-10T11:05:00+08:00", "t_end": "2026-05-10T11:06:00+08:00",
      "sources": ["codex.session"], "evidence": [Any](),
    ])
    let item = try HubJSON.decoder().decode(DayDiary.Item.self, from: data)
    let view = TimelineFoldedRow(count: 3, open: open, activity: item, times: .init(start: "11:06")) {}
    return NSHostingView(rootView: view.frame(width: width)).fittingSize.height
  }
  for width in [CGFloat(380), TimelineReadingLayout.width] {
    let short = try height("样张已送印。", width: width)
    let long = try height(String(repeating: "样张已送印，封底仍需校色。", count: 8), width: width)
    let open = try height("样张已送印。", width: width, open: true)
    #expect(abs(short - long) < 1)
    #expect(open < short)
  }
}
