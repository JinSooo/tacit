import SwiftUI
import Testing
import CryptoKit
@testable import AudioStore
@testable import Collector
@testable import CollectorCore

private final class RecoveryFixture: RecordingRecoveryService {
  var listing = AudioCoordinator.RecoveryDay(route: .local, recordings: [])
  var unavailable = false
  func recoverableRecordings(from: Date, to: Date) async throws -> AudioCoordinator.RecoveryDay {
    if unavailable { throw RecordingRecoveryError.unavailable }
    return listing
  }
  func playRecovery(_ request: RecordingRecoveryRequest, on route: HubBinding.Route) async throws -> Data {
    Issue.record("Showing the notice must not play audio")
    return Data()
  }
  func retryRecording(_ request: RecordingRecoveryRequest, on route: HubBinding.Route) async throws {
    Issue.record("Showing the notice must not run transcription")
  }
}

private func recording(_ id: String, _ start: Date, reason: AudioStatus = .failed, length: TimeInterval = 8) -> RecoverableRecording {
  let end = start.addingTimeInterval(length)
  let segment = AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: end, dbfs: -21)
  return .init(id: id, start: LocalTime.iso(start), end: LocalTime.iso(end), reason: reason, version: id,
               clips: [.init(segment: segment, fingerprint: id)])
}

@MainActor @Test func recoveryNoticeKeepsTheStartDayAndAcknowledgesOnlyOpenedFailures() async throws {
  let today = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
  let now = today.addingTimeInterval(3600)
  let start = today.addingTimeInterval(-120), older = start.addingTimeInterval(-86400)
  let due = now.addingTimeInterval(300)
  let audio = RecoveryFixture(), state = RecordingRecoveryDay()
  let skips = (0..<100).map { recording("skip-\($0)", now, reason: .skipped) }
  let failed = recording("failed", start)
  let first = ExpiringRecording(recording: failed, deadline: due)
  let next = ExpiringRecording(recording: recording("next", start.addingTimeInterval(30)), deadline: due.addingTimeInterval(30))
  let later = ExpiringRecording(recording: recording("later", older), deadline: due.addingTimeInterval(60))
  audio.listing = .init(route: .local, recordings: skips, expiring: [
    .init(recording: recording("brief", start, length: 2), deadline: due),
    .init(recording: recording("skip", start, reason: .skipped), deadline: due),
    first, next, later,
  ])
  await state.reload(audio, day: today)
  var visits = ViewedFailures()
  func notice() -> RecordingRecoveryTarget? { state.notice(today: today, now: now, viewed: visits, meetings: []) }
  #expect(state.recordings.count == 100 && state.failedCount == 0 && state.briefCount == 0)
  let target = try #require(notice())
  #expect(target.day == Calendar.current.startOfDay(for: start))
  #expect(target.ids == [failed.id, next.recording.id] && target.deadline == due)
  #expect(state.notice(today: older, now: now, viewed: visits, meetings: []) == nil)
  let selection = RecordingRecoverySelection(day: today, route: .local, target: target)
  visits.note(target.ids, today: today, route: .local)
  #expect(notice()?.ids == ["later"])
  #expect(state.rows(for: selection, now: now) == [failed, next.recording])
  state.expire(at: due)
  #expect(state.rows(for: selection, now: due) == [next.recording])
  #expect(state.rows(for: selection, now: next.deadline).isEmpty)
  #expect(visits.seen(today: today.addingTimeInterval(86400), route: .local).isEmpty)
  // An unchanged daily menu must not mask changes in the older failures.
  audio.listing.expiring = [first]
  await state.reload(audio, day: today)
  #expect(notice() == nil)
  state.expire(at: due)
  #expect(state.expiring.isEmpty)
  audio.listing.expiring = [later]
  await state.reload(audio, day: today)
  #expect(notice()?.ids == ["later"])
  #expect(state.rows(for: selection, now: now).isEmpty)
  audio.unavailable = true
  await state.reload(audio, day: today)
  #expect(notice() == nil && state.recordings.isEmpty)
}

@MainActor @Test func recoveryNoticeDoesNotRepeatMeetingsOrFollowAnotherBinding() async throws {
  let today = Calendar.current.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
  let now = today.addingTimeInterval(3600), start = today.addingTimeInterval(-10)
  let audio = RecoveryFixture(), state = RecordingRecoveryDay()
  let failed = recording("overnight", start, length: 20)
  let due = ExpiringRecording(recording: failed, deadline: now.addingTimeInterval(120))
  var meeting = AudioMetadata(id: failed.id, start: start)
  meeting.segments = failed.clips.map(\.segment)
  meeting.meeting_apps = ["example.meeting"]
  meeting.t_end = failed.end
  let progress = try #require(MeetingProgress(meeting))
  audio.listing = .init(route: .local, recordings: [], expiring: [due])
  await state.reload(audio, day: today)
  #expect(state.notice(today: today, now: now, viewed: .init(), meetings: [progress]) == nil)
  let target = try #require(state.notice(today: today, now: now, viewed: .init(), meetings: []))
  let selection = RecordingRecoverySelection(day: today, route: .local, target: target)
  audio.listing = .init(route: .local, recordings: [failed], expiring: [due])
  await state.reload(audio, day: today)
  #expect(state.notice(today: today, now: now, viewed: .init(), meetings: []) == nil)
  let route = try WizardFixture().binding(.committed, generation: 1).route
  audio.listing = .init(route: route, recordings: [], expiring: [due])
  await state.reload(audio, day: today)
  #expect(state.notice(today: today, now: now, viewed: .init(), meetings: []) == nil)
  #expect(state.rows(for: selection, now: now).isEmpty)
}

@MainActor @Test func recoveryNoticeRejectsAnotherDeviceAndOutstandingBackendSwitches() throws {
  let suite = "recovery-scope-" + UUID().uuidString
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture-mac", controls: nil, preferences: preferences)
  let fixture = try WizardFixture(), backend = fixture.model()
  store.remoteBackend = backend
  #expect(store.canShowRecovery(on: .local, device: "fixture-mac"))
  #expect(!store.canShowRecovery(on: .local, device: "fixture-phone"))
  backend.context.frozen = true
  #expect(!store.canShowRecovery(on: .local))
  backend.context = .init(binding: fixture.binding(.preparing, generation: 0))
  #expect(!store.canShowRecovery(on: .local))
  backend.context = .init(binding: fixture.binding(.committed, generation: 1))
  #expect(!store.canShowRecovery(on: .local))
  backend.context = .init(binding: fixture.binding(.local, generation: 2))
  #expect(!store.canShowRecovery(on: .local))
  #expect(store.canShowRecovery(on: backend.context.binding.route))
}

@Test func recoveryNoticeDoesNotUseSavedRetentionWhenTheLocalPolicyIsUnavailable() async throws {
  // This installation only has a saved policy. With no token, no network request can be made.
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let store = try AudioStore(dataDirectory: root, key: SymmetricKey(size: .bits256))
  try Data(#"{"retention_days":7}"#.utf8).write(to: root.appendingPathComponent("collector-audio-state.json"))
  let today = try #require(Calendar.current.dateInterval(of: .day, for: Date()))
  let end = Date().addingTimeInterval(-6.5 * 86400), start = end.addingTimeInterval(-8)
  var meta = AudioMetadata(start: start)
  let clip = AudioSegment(file: "mic-0001.enc", track: .mic, start: start, end: end, dbfs: -18)
  meta.segments = [clip]
  meta.t_end = LocalTime.iso(end)
  try meta.transition(to: .closed, at: end)
  for _ in 0..<3 { try meta.transition(to: .failed, at: end, error: "fixture") }
  try store.writeSegment(AudioCodec.encode([Float](repeating: 0.2, count: 64_000)), file: clip.file, meta: meta)
  try store.writeMetadata(meta)
  let coordinator = AudioCoordinator(config: Config(dataDir: root, bun: ""), initialStorage: (.local, store))
  let now = try await coordinator.recoverableRecordings(from: today.start, to: today.end)
  #expect(now.expiring.isEmpty && now.recordings.isEmpty)
  let earlier = try #require(Calendar.current.dateInterval(of: .day, for: start))
  let day = try await coordinator.recoverableRecordings(from: earlier.start, to: earlier.end)
  let row = try #require(day.recordings.first)
  #expect(row.id == meta.id && day.expiring.isEmpty)
  let request = row.request(for: row.clips)
  await #expect(throws: RecordingRecoveryError.unavailable) { _ = try await coordinator.playRecovery(request, on: day.route) }
  await #expect(throws: RecordingRecoveryError.unavailable) { try await coordinator.retryRecording(request, on: day.route) }
}

@MainActor @Test func recoveryNoticeWrapsAndNamesBothDatesInEachLanguage() throws {
  _ = NSApplication.shared
  let suite = "recovery-notice-" + UUID().uuidString
  let preferences = try #require(UserDefaults(suiteName: suite))
  defer { preferences.removePersistentDomain(forName: suite) }
  let store = ViewerStore(api: ViewerFixtureProtocol.api(), device: "fixture-mac", controls: nil, preferences: preferences)
  let start = Date(timeIntervalSince1970: 1_800_000_000)
  let target = RecordingRecoveryTarget(day: start, ids: ["one", "two"], deadline: start.addingTimeInterval(7 * 86400))
  for language in AppLanguage.allCases {
    AppLanguage.$scopedLanguage.withValue(language) {
      #expect(target.title.contains(Fmt.date(start)))
      #expect(target.title.contains(Fmt.dateTime(target.deadline)))
      #expect(target.title.contains(language == .zh ? "2 段录音" : "2 recordings"))
      let line = RecordingRecoveryNotice(report: { .init(.recordingRecovery) }, failed: 2, target: target) {}
      @MainActor func height(_ width: CGFloat) -> CGFloat {
        NSHostingView(rootView: line.frame(width: width).environment(store)).fittingSize.height
      }
      #expect(height(310) > height(800))
    }
  }
}
