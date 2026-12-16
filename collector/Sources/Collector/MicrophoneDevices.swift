import AudioToolbox
import CoreAudio
import Foundation
import CollectorCore

struct InputAudioDevice: Equatable {
  let id: AudioDeviceID
  let uid: String
  let name: String
  let transport: UInt32
  var descriptor: MicrophoneDevice {
    MicrophoneDevice(uid: uid, name: name, isBuiltIn: transport == kAudioDeviceTransportTypeBuiltIn)
  }
}

/// 只查询属性，不启动设备，不改变系统默认输入。
enum MicrophoneDevices {
  static func property(_ selector: AudioObjectPropertySelector, scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
  }

  static func selection(_ micSetting: String) throws -> (device: UInt32, description: String) {
    let devices = try MicrophoneDevices.inputs()
    let selection = MicrophoneSelection.resolve(devices: devices.map(\.descriptor), setting: micSetting)
    guard let device = selection.inputID(devices: devices.reduce(into: [:]) { $0[$1.uid] = $1.id },
                                         defaultInput: MicrophoneDevices.defaultInput) else {
      throw AudioCaptureError("没有可用的系统默认输入")
    }
    let name = devices.first { $0.id == device }?.name ?? "系统默认输入"
    return (device, "麦克风：\(name)" + (selection.notice.map { " · \($0)" } ?? ""))
  }

  static func inputs() throws -> [InputAudioDevice] {
    var a = property(kAudioHardwarePropertyDevices), size: UInt32 = 0
    let system = AudioObjectID(kAudioObjectSystemObject)
    try check(AudioObjectGetPropertyDataSize(system, &a, 0, nil, &size), "枚举音频设备")
    guard size > 0 else { return [] }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.stride)
    let status = ids.withUnsafeMutableBytes { AudioObjectGetPropertyData(system, &a, 0, nil, &size, $0.baseAddress!) }
    try check(status, "读取音频设备列表")
    return ids.prefix(Int(size) / MemoryLayout<AudioDeviceID>.stride).compactMap { id in
      var streams = property(kAudioDevicePropertyStreams, scope: kAudioDevicePropertyScopeInput)
      var bytes: UInt32 = 0
      guard AudioObjectGetPropertyDataSize(id, &streams, 0, nil, &bytes) == noErr, bytes > 0,
            let uid = string(id, kAudioDevicePropertyDeviceUID), let name = string(id, kAudioObjectPropertyName),
            let transport = number(id, kAudioDevicePropertyTransportType) else { return nil }
      return InputAudioDevice(id: id, uid: uid, name: name, transport: transport)
    }.sorted { $0.uid < $1.uid }
  }

  static func defaultInput() -> AudioDeviceID? { number(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultInputDevice) }
  static func defaultOutput() -> AudioDeviceID? { number(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice) }
  static func playing(on device: AudioDeviceID?) -> Bool {
    guard let device, device != 0 else { return false }
    return number(device, kAudioDevicePropertyDeviceIsRunningSomewhere) == 1
  }

  static func inputFormats(_ id: AudioDeviceID) throws -> [PCMInputFormat] {
    var a = property(kAudioDevicePropertyStreams, scope: kAudioDevicePropertyScopeInput)
    var size: UInt32 = 0
    try check(AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size), "读取麦克风输入流")
    guard size > 0, Int(size) % MemoryLayout<AudioStreamID>.size == 0 else { throw AudioCaptureError("麦克风没有输入流") }
    var streams = [AudioStreamID](repeating: 0, count: Int(size) / MemoryLayout<AudioStreamID>.size)
    try check(streams.withUnsafeMutableBytes { AudioObjectGetPropertyData(id, &a, 0, nil, &size, $0.baseAddress!) }, "读取麦克风输入流列表")
    return try streams.prefix(Int(size) / MemoryLayout<AudioStreamID>.size).map { stream in
      var format = AudioStreamBasicDescription()
      var bytes = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
      var virtual = property(kAudioStreamPropertyVirtualFormat)
      var status = AudioObjectGetPropertyData(stream, &virtual, 0, nil, &bytes, &format)
      if status != noErr, streams.count == 1 {
        var deviceFormat = property(kAudioDevicePropertyStreamFormat, scope: kAudioDevicePropertyScopeInput)
        bytes = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        status = AudioObjectGetPropertyData(id, &deviceFormat, 0, nil, &bytes, &format)
      }
      try check(status, "读取所选麦克风格式")
      guard bytes == MemoryLayout<AudioStreamBasicDescription>.size else { throw PCMInputError.format }
      return try PCMInputFormat(format)
    }
  }

  private static func number(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
    var a = property(selector), value: UInt32 = 0, size = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr else { return nil }
    return value
  }
  private static func string(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var a = property(selector), value: Unmanaged<CFString>?, size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr else { return nil }
    return value?.takeRetainedValue() as String?
  }
}

/// 添加和移除使用同一个 block / listenerQueue；回调异步转交到音频协调队列，
/// 避免在音频队列自身内调用 AudioObjectRemovePropertyListenerBlock 时与 CoreAudio HAL 发生死锁。
final class MicrophoneDeviceObserver: @unchecked Sendable {
  private let listenerQueue = DispatchQueue(label: "tacit.audio.device-listener", qos: .utility)
  private let stateLock = NSLock()
  private let listener: AudioObjectPropertyListenerBlock
  private let activity: AudioObjectPropertyListenerBlock
  private var selectors: [AudioObjectPropertySelector] = []
  private var watched: [AudioObjectPropertySelector: Set<AudioObjectID>] = [:]
  private var observingProcesses = false
  private var stopped = false

  init(queue: DispatchQueue, activityChanged: @escaping @Sendable () -> Void = {},
       changed: @escaping @Sendable () -> Void) {
    listener = { _, _ in
      queue.async { changed() }
    }
    activity = { _, _ in queue.async { activityChanged() } }
  }

  func observe(systemDefault: Bool) throws {
    stateLock.lock()
    defer { stateLock.unlock() }
    guard !stopped else { return }
    let wanted = [kAudioHardwarePropertyDevices, kAudioHardwarePropertyDefaultOutputDevice] +
      (systemDefault ? [kAudioHardwarePropertyDefaultInputDevice] : [])
    for selector in selectors where !wanted.contains(selector) {
      var a = MicrophoneDevices.property(selector)
      try check(AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &a, listenerQueue, listener), "取消输入设备监听")
      selectors.removeAll { $0 == selector }
    }
    for selector in wanted where !selectors.contains(selector) {
      var a = MicrophoneDevices.property(selector)
      try check(AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &a, listenerQueue, listener), "监听输入设备变化")
      selectors.append(selector)
    }
  }

  // Subscribe only to supported apps. No repeated enumeration on an idle Mac.
  @discardableResult
  func watchMeetings(_ processes: Set<AudioObjectID>?) -> Bool {
    stateLock.withLock {
      guard !stopped else { return false }
      return updateProcesses(processes)
    }
  }

  private func updateProcesses(_ processes: Set<AudioObjectID>?) -> Bool {
    guard #available(macOS 14.2, *) else { return true }
    let system = AudioObjectID(kAudioObjectSystemObject)
    var property = MicrophoneDevices.property(kAudioHardwarePropertyProcessObjectList)
    if processes != nil, !observingProcesses {
      observingProcesses = AudioObjectAddPropertyListenerBlock(system, &property, listenerQueue, activity) == noErr
    } else if processes == nil, observingProcesses {
      AudioObjectRemovePropertyListenerBlock(system, &property, listenerQueue, activity)
      observingProcesses = false
    }
    let target = processes ?? []
    var complete = processes == nil || observingProcesses
    // Some Macs accept both running-state listeners but only report changes
    // to the process's input/output device lists. Re-read the actual flags on
    // those notifications too, including when only the mic starts or stops.
    for selector in [kAudioProcessPropertyIsRunningInput, kAudioProcessPropertyIsRunningOutput,
                     kAudioProcessPropertyDevices] {
      let old = watched[selector] ?? []
      var registered = old.intersection(target)
      var address = MicrophoneDevices.property(selector)
      if selector == kAudioProcessPropertyDevices { address.mScope = kAudioObjectPropertyScopeWildcard }
      for id in old.subtracting(target) {
        AudioObjectRemovePropertyListenerBlock(id, &address, listenerQueue, activity)
      }
      for id in target.subtracting(old) {
        if AudioObjectAddPropertyListenerBlock(id, &address, listenerQueue, activity) == noErr {
          registered.insert(id)
        } else { complete = false }
      }
      watched[selector] = registered
    }
    return complete
  }

  func stop() {
    stateLock.lock()
    defer { stateLock.unlock() }
    guard !stopped else { return }
    stopped = true
    _ = updateProcesses(nil)
    for selector in selectors {
      var a = MicrophoneDevices.property(selector)
      AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &a, listenerQueue, listener)
    }
    selectors = []
  }

  deinit { stop() }
}
