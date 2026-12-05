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
