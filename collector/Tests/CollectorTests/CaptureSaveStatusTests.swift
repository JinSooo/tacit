import Foundation
import CollectorCore
import Testing
@testable import Collector

struct CaptureSaveStatusTests {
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
