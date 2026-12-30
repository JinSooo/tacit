import Combine
import Foundation
@testable import CollectorCore
import Testing
@testable import Collector

struct CaptureSaveStatusTests {
  @MainActor @Test func theListeningMarkCoastsBetweenBatchesAndSettlesOnce() async throws {
    let meter = LiveAudioLevel()
    let now = Date(timeIntervalSinceReferenceDate: 100)
    var samples: [LiveAudioLevel.Sample] = []
    let subscription = meter.updates.sink { samples.append($0) }
    defer { subscription.cancel() }

    meter.push(dbfs: -20, speaking: false, at: now)
    meter.push(dbfs: -24, speaking: true, at: now)
    let quiet = now.addingTimeInterval(0.52)
    meter.push(dbfs: -20, speaking: false, at: quiet)
    meter.push(dbfs: -45, speaking: false, at: quiet.addingTimeInterval(0.52))
    // Drain deliveries already enqueued on the main queue, without a timer.
    await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
    try #require(samples.count == 3)
    #expect(samples[0].loudness == 0)
    #expect(samples[1].level(at: quiet) > 0)
    #expect(samples[1].level(at: now.addingTimeInterval(0.7)) == 0)
    #expect(samples[2].level(at: quiet) == 0)
    #expect(samples[2].settledAt == quiet.addingTimeInterval(0.4))
  }

  @Test func screenAuthorizationDoesNotHideControlsForOtherSources() {
    var capture = CaptureSnapshot()
    capture.sources = [.init(id: "screen", title: "Screen", kind: .builtin, enabled: true,
                             permission: .granted, permissionName: nil, lastRun: nil, detail: "",
                             ok: true, canRunNow: false)]
    capture.state = .noPermission
    #expect(capture.needsScreenAccess && !capture.canPause)
    let permissionOnly = capture.statusTitle
    capture.sources.append(.init(id: "audio", title: "Audio", kind: .builtin, enabled: true,
                                 permission: .granted, permissionName: nil, lastRun: nil, detail: "",
                                 ok: true, canRunNow: false))
    capture.audioCapture.mic.phase = .receiving
    #expect(capture.needsScreenAccess && capture.canPause && capture.showsListeningMark)
    #expect(capture.statusTitle != permissionOnly)
    capture.audioCapture.sys.phase = .stalled
    #expect(capture.audioInterrupted && !capture.showsListeningMark)
    #expect(capture.audioGuidance != nil && capture.statusTitle == capture.audioCapture.headline())
    capture.state = .paused(Date(timeIntervalSince1970: 1_800_000_000))
    #expect(!capture.canPause && capture.isPaused && !capture.audioInterrupted && !capture.needsScreenAccess)
    capture.state = .notStarted
    #expect(!capture.canPause && !capture.isPaused && !capture.canShowAgentReads && !capture.showsListeningMark)
    #expect(!capture.audioInterrupted && !capture.needsScreenAccess)
    AppLanguage.$scopedLanguage.withValue(.en) { #expect(capture.statusTitle == "Not recording yet") }
    AppLanguage.$scopedLanguage.withValue(.zh) { #expect(capture.statusTitle == "还没开始记录") }
  }

  @Test func storageIssuesReplaceTheRecordingHeadlineOnBothSurfaces() {
    var capture = CaptureSnapshot()
    capture.sources = [.init(id: "screen", title: "Example source", kind: .builtin, enabled: true,
                             permission: .granted, permissionName: nil, lastRun: nil, detail: "",
                             ok: true, canRunNow: false)]
    let recording = capture.statusTitle
    #expect(capture.canShowAgentReads)

    capture.saveIssue = .encryptedOnDisk
    #expect(capture.statusTitle != recording)
    #expect(!capture.canShowAgentReads)
    #expect(capture.saveIssue?.needsAttention == false)

    capture.saveIssue = .retryingInMemory
    #expect(capture.statusTitle != recording)
    #expect(capture.saveIssue?.needsAttention == true)
    #expect(CaptureSaveIssue.retryingInMemory.message != CaptureSaveIssue.encryptedOnDisk.message)
    #expect(CaptureSaveIssue.saveFailed.message != CaptureSaveIssue.retryingInMemory.message)
  }
}

extension CaptureSaveStatusTests {
  @Test func aRealMicrophoneSignalAndNoInterruptionAreRequiredForTheListeningMark() throws {
    var capture = CaptureSnapshot()
    capture.sources = [.init(id: "audio", title: "Audio", kind: .builtin, enabled: true, permission: .granted,
                             permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: false)]
    let normal = capture.statusTitle
    #expect(!capture.showsListeningMark)
    capture.audioCapture.mic.phase = .starting
    #expect(!capture.showsListeningMark)
    capture.audioCapture.mic.phase = .receiving
    capture.audioCapture.sys.phase = .idle
    #expect(capture.showsListeningMark)
    let from = Date(timeIntervalSince1970: 1_800_000_000)
    capture.audioCapture.sys = .init(phase: .stalled, interruptedAt: from)
    #expect(capture.statusTitle != normal)
    #expect(capture.needsCaptureAttention && !capture.showsListeningMark && !capture.canShowAgentReads)
    #expect(capture.audioCapture.guidance(lang: .zh)?.contains("麦克风仍在录音") == true)
    #expect(capture.audioCapture.headline(lang: .en) == "System audio interrupted")
    #expect(capture.audioCapture.interruptions(lang: .zh).count == 1)
    capture.audioCapture.sys = .init(phase: .receiving, interruptedAt: from, recoveredAt: from.addingTimeInterval(6))
    #expect(capture.statusTitle == normal && capture.showsListeningMark)
    #expect(capture.audioCapture.interruptions(lang: .en).first?.contains("recovered") == true)
    let json = try #require(capture.audioCapture.json["sys"] as? [String: Any])
    #expect(Set(json.keys) == ["state", "interrupted_at", "recovered_at"])
    capture.audioCapture.mic.phase = .blocked
    #expect(!capture.showsListeningMark && capture.needsCaptureAttention)
    #expect(capture.audioCapture.guidance(lang: .zh)?.contains("关闭再打开") == true)
    capture.saveIssue = .saveFailed
    #expect(capture.statusTitle != capture.audioCapture.headline())
    capture.saveIssue = nil
    capture.state = .paused(from)
    #expect(!capture.audioInterrupted && !capture.showsListeningMark)
  }
}
