import Foundation
import Testing
@testable import CollectorCore

@Test func sidebarSubtitleSaysHowOftenAIReadRecordsOnlyWhenItDid() {
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(CaptureFooterSubtitle.recording(enabledSources: 4, agentReadsToday: 43) == "AI 今天查了 43 次")
    #expect(CaptureFooterSubtitle.recording(enabledSources: 4, agentReadsToday: 0) == nil)
    #expect(CaptureFooterSubtitle.recording(enabledSources: 4, agentReadsToday: nil) == nil)
    #expect(CaptureFooterSubtitle.recording(enabledSources: 0, agentReadsToday: 43) == L10n.allSourcesAreOff)
  }
  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(CaptureFooterSubtitle.recording(enabledSources: 4, agentReadsToday: 1) == "AI read your records 1 time today")
    #expect(CaptureFooterSubtitle.recording(enabledSources: 4, agentReadsToday: 1200) == "AI read your records 1,200 times today")
  }
}

@Test func backupReminderAppearsForALargeLocalLibraryWithoutBackupUntilSnoozed() {
  let now = Date(timeIntervalSince1970: 1_800_000_000)
  func shows(local: Bool = true, on: Bool? = false, records: Int? = 93_354, snoozed: Date? = nil) -> Bool {
    BackupReminder.shows(localBackend: local, autoBackupOn: on, records: records, snoozedUntil: snoozed, now: now)
  }
  #expect(shows())
  #expect(shows(records: 1000))
  #expect(!shows(records: 999))
  #expect(!shows(records: nil))
  #expect(!shows(on: true))
  #expect(!shows(on: nil))
  #expect(!shows(local: false))

  var utc = Calendar(identifier: .gregorian)
  utc.timeZone = TimeZone(secondsFromGMT: 0)!
  let snoozed = BackupReminder.snoozed(from: now, calendar: utc)
  #expect(snoozed.timeIntervalSince(now) == 30 * 86_400)
  #expect(!shows(snoozed: snoozed))
  #expect(BackupReminder.shows(localBackend: true, autoBackupOn: false, records: 93_354, snoozedUntil: snoozed,
                               now: snoozed.addingTimeInterval(1)))
}

@Test func unbackedRecordCountIsWrittenInTenThousands() {
  #expect(L10n.Settings.chineseCount(93_354) == "9.3 万")
  #expect(L10n.Settings.chineseCount(10_000) == "1 万")
  #expect(L10n.Settings.chineseCount(99_999) == "10 万")
  #expect(L10n.Settings.chineseCount(1_234) == "1234")
  #expect(L10n.Settings.recordsNotBackedUp(93_354, lang: .zh) == "9.3 万条记录还没有备份")
  #expect(L10n.Settings.recordsNotBackedUp(1_234, lang: .zh) == "1234 条记录还没有备份")
  #expect(L10n.Settings.recordsNotBackedUp(93_354, lang: .en) == "93,354 records aren’t backed up yet")
}

@Test func relaySectionAppearsOnlyWhenItIsNeeded() throws {
  let decoder = HubJSON.decoder()
  func relay(_ json: String) throws -> RelaySettings { try decoder.decode(RelaySettings.self, from: Data(json.utf8)) }
  let untouched = try relay(#"{"mode":"off","url":null,"connected":false,"unprocessable":0,"devices":[],"retiring":[]}"#)
  let custom = try relay(#"{"mode":"custom","url":"https://relay.example","connected":true,"unprocessable":0,"devices":[],"retiring":[]}"#)
  let disabled = try relay(#"{"mode":"off","url":null,"connected":false,"unprocessable":0,"devices":[],"retiring":[{"url":"https://relay.example","retire_at":"2026-12-12T00:00:00.000Z"}]}"#)

  #expect(!RelaySectionVisibility.shows(canManage: true, otherDevices: 0, relay: untouched, relayProblem: false))
  #expect(!RelaySectionVisibility.shows(canManage: true, otherDevices: 0, relay: nil, relayProblem: false))
  #expect(RelaySectionVisibility.shows(canManage: true, otherDevices: 1, relay: untouched, relayProblem: false))
  #expect(RelaySectionVisibility.shows(canManage: true, otherDevices: 0, relay: custom, relayProblem: false))
  #expect(RelaySectionVisibility.shows(canManage: true, otherDevices: 0, relay: disabled, relayProblem: false))
  #expect(RelaySectionVisibility.shows(canManage: true, otherDevices: 0, relay: nil, relayProblem: true))
  #expect(RelaySectionVisibility.shows(canManage: false, otherDevices: 0, relay: nil, relayProblem: false))
}
