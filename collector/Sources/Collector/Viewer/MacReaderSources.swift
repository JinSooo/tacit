import AppKit
import CollectorCore

extension MacReader {
  // A Mac reports permission and capture state per registered source. In
  // particular, a missing Screen Recording grant need not stop the microphone.
  static func sourceRows(_ capture: CaptureSnapshot) -> [String: Object] {
    var rows = [String: Object]()
    let notes = SourceDetail.summaries
    for source in capture.sources {
      var row: Object = [
        "title": source.title, "enabled": source.enabled, "running": source.running,
        "summary": source.overviewStatus(paused: capture.isPaused), "attention": source.needsAttention,
        "canRun": source.canRunNow, "ran": source.canRunNow || source.lastRun != nil || source.running,
      ]
      row["note"] = notes[source.id]
      if !source.detail.isEmpty {
        row["result"] = L10n.Settings.sourceStatus(source.detail, source: source.id, succeeded: source.ok)
      }
      if source.needsPermission, let name = source.permissionName { row["permission"] = L10n.Settings.permissionLabel(name) }
      if let lastRun = source.lastRun { row["time"] = Fmt.dateTime(lastRun) }
      rows[source.id] = row
    }
    return rows
  }

  func microphones() -> Object {
    let c = store.capture
    var lines = [Object]()
    func note(_ text: String, warning: Bool) {
      if !text.isEmpty { lines.append(["text": text, "warning": warning]) }
    }
    for line in c.audio.dropFirst(2) {
      note(L10n.Settings.recordingStatus(line), warning: !L10n.Settings.isDownloadingSpeechModel(line))
    }
    if let guidance = c.audioGuidance { note(guidance, warning: true) }
    for line in c.audioCapture.interruptions() { note(line, warning: false) }
    let choices: [Object] = c.microphones.map { ["value": $0.value, "title": $0.title, "disabled": !$0.selectable] }
    var data: Object = ["setting": c.microphone, "devices": [], "listed": true, "choices": choices, "messages": lines]
    if let mic = c.audio.dropFirst().first.flatMap({ MicrophoneChoices.statusLines([$0]).first }) {
      data["device"] = L10n.Settings.recordingStatus(mic)
    }
    return data
  }

  func requestPermission(_ id: String?) throws {
    guard let id, store.capture.source(id)?.needsPermission == true else { throw NSHFailure.denied }
    store.perform(.requestPermission(id))
  }

  func selectMicrophone(_ value: String?) throws {
    guard let value, store.capture.microphones.contains(where: { $0.value == value && $0.selectable })
      else { throw NSHFailure.denied }
    store.perform(.selectMicrophone(value))
    // The audio queue persists the selection on its next snapshot.
    store.capture.microphone = value
  }

  func importSessions(_ args: Object) async throws -> Object {
    guard let key = args["source"] as? String, AgentTools.session(source: key) != nil,
          store.sessionImport?.running != true else { throw NSHFailure.denied }
    let previous = store.sessionImport
    await store.importRecentSession(key)
    guard binding == store.api.currentBinding, !Task.isCancelled else { throw NSHFailure.changed }
    guard let job = store.sessionImport, job.source == key, job.finished != previous?.finished,
          let result = job.receipt else { throw NSHFailure.unavailable }
    var info: Object = ["accepted": result.accepted, "duplicates": result.duplicates,
                        "skippedLines": result.skippedLines, "failed": result.failed]
    info["scan"] = result.scan
    return info
  }
}
