import CollectorCore
import CoreAudio
import Foundation

/// 只查询进程对象，不申请权限、不启动录音；不可用或读取失败时不认定为使用中。
func meetingProcesses() -> [MeetingProcess] {
  guard #available(macOS 14.2, *) else { return [] }
  let system = AudioObjectID(kAudioObjectSystemObject)
  var property = address(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  let stride = MemoryLayout<AudioObjectID>.stride
  guard AudioObjectGetPropertyDataSize(system, &property, 0, nil, &size) == noErr,
        size > 0, Int(size) % stride == 0 else { return [] }
  var processes = [AudioObjectID](repeating: 0, count: Int(size) / stride)
  let status = processes.withUnsafeMutableBytes {
    AudioObjectGetPropertyData(system, &property, 0, nil, &size, $0.baseAddress!)
  }
  guard status == noErr, Int(size) <= processes.count * stride, Int(size) % stride == 0 else { return [] }

  func uint32(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
    var property = address(selector)
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(object, &property, 0, nil, &size, &value) == noErr,
          size == MemoryLayout<UInt32>.size else { return nil }
    return value
  }

  let currentPID = UInt32(ProcessInfo.processInfo.processIdentifier)
  var result = [MeetingProcess]()
  for process in processes.prefix(Int(size) / stride) {
    var property = address(kAudioProcessPropertyBundleID)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    // Each Core Audio property is a separate query. Only meeting apps need PID and activity checks.
    guard AudioObjectGetPropertyData(process, &property, 0, nil, &size, &value) == noErr,
          let bundle = value?.takeRetainedValue() as String?,
          MeetingMicrophoneHistory.meetingBundles.contains(bundle),
          let pid = uint32(process, kAudioProcessPropertyPID), pid != currentPID else { continue }
    let input = uint32(process, kAudioProcessPropertyIsRunningInput) == 1
    let output = uint32(process, kAudioProcessPropertyIsRunningOutput) == 1
    result.append(.init(id: process, bundle: bundle, input: input, output: output))
  }
  return result
}

struct MeetingProcess: Equatable {
  let id: AudioObjectID
  let bundle: String
  let input: Bool
  let output: Bool
}

struct MeetingRoute: Equatable {
  let app: String
  let processes: [AudioObjectID]
  private let hasOutput: Bool
  private static let dedicated: Set<String> = [
    "com.tencent.meeting", "com.tencent.wemeet", "us.zoom.xos", "com.apple.FaceTime", "Cisco-Systems.Spark"
  ]

  /// An instant messenger recording a voice message isn't sufficient evidence
  /// of a call. After a confirmed call, follow continuous output from the same
  /// process through mute. Neither a browser nor a fresh playback can opt in.
  static func resolve(_ processes: [MeetingProcess], continuing previous: Self?) -> Self? {
    let active = processes.filter { ($0.input || $0.output) && MeetingMicrophoneHistory.meetingBundles.contains($0.bundle) }
    let candidates = Dictionary(grouping: active, by: \.bundle).compactMap { app, group -> Self? in
      let input = group.contains(where: \.input)
      let outputs = group.filter(\.output).map(\.id)
      if !input {
        guard let previous, previous.app == app, previous.hasOutput else { return nil }
        // Do not transfer a muted call to a new playback process, even if it
        // starts playing before the original process stops.
        let remaining = outputs.filter { previous.processes.contains($0) }
        guard !remaining.isEmpty else { return nil }
        return Self(app: app, processes: remaining.sorted(), hasOutput: true)
      }
      guard !outputs.isEmpty || dedicated.contains(app) else { return nil }
      // A dedicated app may open its input before playback. Keep the tap
      // scoped to that app even then. An empty process list means global mix.
      let target = outputs.isEmpty ? group.map(\.id) : outputs
      return Self(app: app, processes: target.sorted(), hasOutput: !outputs.isEmpty)
    }
    return candidates.count == 1 ? candidates[0] : nil
  }
}
