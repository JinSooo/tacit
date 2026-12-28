import AppKit
import SwiftUI
import Testing
@testable import Collector
@testable import CollectorCore

@MainActor struct SidebarLayoutTests {
  @Test func navigationTargetsLeaveSpaceAroundLabelsWithoutLooseRows() {
    let group = SettingsGroup.advanced
    let rows = [(L10n.timeline, "clock-counter-clockwise"), ("Tide Atlas", "folder"), (group.title, group.icon)]
    for (title, icon) in rows {
      func height(selected: Bool) -> CGFloat {
        NSHostingView(rootView: SidebarLabel(title: title, icon: icon, selected: selected)
          .frame(width: 176)).fittingSize.height
      }
      let selected = height(selected: true)
      let label = NSFont.systemFont(ofSize: TextSize.body)
      let line = NSLayoutManager().defaultLineHeight(for: label)
      // The list adds its own gap between rows: a 36pt row made the sidebar look loose (2026-12-13 report).
      #expect(selected >= line + 8, "Keep the selection fill clear of \(title)")
      #expect(selected <= line + 14, "Keep \(title) close to native sidebar density")
      #expect(selected == height(selected: false))
    }
  }

  @Test(arguments: AppLanguage.allCases)
  func recordingControlsStayPutWithAnAuditCountOrPauseTime(_ language: AppLanguage) throws {
    try AppLanguage.$scopedLanguage.withValue(language) {
      let store = try recordingStore()
      let width = Sidebar.minimumWidth
      let baseline = footerHeight(store, width: width)
      let now = Date()
      store.sidebarReadCounter.update(.init(day: Calendar.current.startOfDay(for: now), scope: 0, count: 327,
                                            sampledAt: now, visible: true, canShow: true, reduced: true), now: now)
      #expect(store.capture.canShowAgentReads)
      #expect(store.sidebarReadCounter.display?.count == 327)
      // The empty footer reserves one caption line below the controls. A
      // three-digit count must fit it, and pausing must not move the buttons.
      #expect(footerHeight(store, width: width) == baseline)
      store.capture.state = .paused(now.addingTimeInterval(3600))
      #expect(footerHeight(store, width: width) == baseline)
      store.capture.state = .recording
      #expect(footerHeight(store, width: width) == baseline)
    }
  }

  @Test func theFirstHistoryChoicePrecedesCaptureStatusAndControls() throws {
    let store = try recordingStore()
    let width = Sidebar.minimumWidth
    store.awaitingHistoryChoice = true
    #expect(footerHeight(store, width: width) == 0)
    store.awaitingHistoryChoice = false
    #expect(footerHeight(store, width: width) > 0)
  }

  @Test func longSavingErrorsDoNotPushTheFooterOutOfTheWindow() throws {
    let store = try recordingStore()
    store.capture.saveIssue = .refusedOnDisk
    AppLanguage.$scopedLanguage.withValue(.en) {
      // AppKit probes both dimensions at zero before it assigns the sidebar its minimum width.
      let atMinimum = footerHeight(store, width: Sidebar.minimumWidth)
      let probe = footerHeight(store, width: 0)
      #expect(probe <= atMinimum)
      #expect(atMinimum < ViewerWindow.minimumContentSize.height / 3)
    }
  }

  private func footerHeight(_ store: ViewerStore, width: CGFloat) -> CGFloat {
    NSHostingView(rootView: CaptureFooter().environment(store).frame(width: width)).fittingSize.height
  }

  private func recordingStore() throws -> ViewerStore {
    let suite = "test.tacit.footer.\(UUID().uuidString)"
    let preferences = try #require(UserDefaults(suiteName: suite))
    defer { preferences.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture", controls: nil, preferences: preferences)
    store.capture.sources = [
      .init(id: "screen", title: "Screen", kind: .builtin, enabled: true, permission: .granted,
            permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: false),
    ]
    return store
  }
}
