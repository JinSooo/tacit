import AVFoundation
import CollectorCore
import CoreAudio
import Foundation
import Testing
@testable import Collector

/// Keep the first device active while the second starts and stops, so the
/// process itself never goes idle. Output is silence and input is discarded.
private let checkLiveAudio = ProcessInfo.processInfo.environment["TACIT_CHECK_AUDIO_TRANSITIONS"] == "1"

@available(macOS 14.2, *)
@Test(.enabled(if: checkLiveAudio), .serialized, arguments: [AudioTrack.sys, .mic])
func liveMeetingObserverNoticesAudioTransitions(first: AudioTrack) throws {
  try #require(AVCaptureDevice.authorizationStatus(for: .audio) == .authorized)
  try #require(!meetingProcesses().contains(where: { $0.input }), "A meeting app is using the microphone")
  let devices = try MicrophoneDevices.inputs()
  let input = try #require(devices.first(where: { $0.descriptor.isBuiltIn })?.id)
  let output = try #require(MicrophoneDevices.defaultOutput())
  try #require(input != output)
  let ioQueue = DispatchQueue(label: "test.tacit.silent-io")
  var outputIO: AudioDeviceIOProcID?
  try check(AudioDeviceCreateIOProcIDWithBlock(&outputIO, output, ioQueue) { _, _, _, buffers, _ in
    for buffer in UnsafeMutableAudioBufferListPointer(buffers) {
      if let bytes = buffer.mData { memset(bytes, 0, Int(buffer.mDataByteSize)) }
    }
  }, "create silent playback")
  let playback = try #require(outputIO)
  defer { AudioDeviceDestroyIOProcID(output, playback) }
  var inputIO: AudioDeviceIOProcID?
  try check(AudioDeviceCreateIOProcIDWithBlock(&inputIO, input, ioQueue) { _, _, _, _, _ in }, "create input")
  let microphone = try #require(inputIO)
  defer { AudioDeviceDestroyIOProcID(input, microphone) }

  let mic = (device: input, io: microphone, flag: kAudioProcessPropertyIsRunningInput)
  let speaker = (device: output, io: playback, flag: kAudioProcessPropertyIsRunningOutput)
  let (steady, changing) = first == .sys ? (speaker, mic) : (mic, speaker)
  try check(AudioDeviceStart(steady.device, steady.io), "start first device")
  defer { AudioDeviceStop(steady.device, steady.io) }

  var pid = ProcessInfo.processInfo.processIdentifier
  var property = MicrophoneDevices.property(kAudioHardwarePropertyTranslatePIDToProcessObject)
  var object: AudioObjectID = 0
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  try check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &property,
                                      UInt32(MemoryLayout<pid_t>.size), &pid, &size, &object), "resolve test process")
  try #require(object != kAudioObjectUnknown)
  let process = object
  @Sendable func running(_ selector: AudioObjectPropertySelector) -> Bool? {
    var key = MicrophoneDevices.property(selector)
    var value: UInt32 = 0
    var bytes = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(process, &key, 0, nil, &bytes, &value) == noErr else { return nil }
    return value == 1
  }
  let steadyFlag = steady.flag, changingFlag = changing.flag
  try #require(running(steadyFlag) == true)
  try #require(running(changingFlag) == false)
  let opened = DispatchSemaphore(value: 0), closed = DispatchSemaphore(value: 0)
  let watcher = MicrophoneDeviceObserver(queue: DispatchQueue(label: "test.tacit.meeting-events"), activityChanged: {
    guard running(steadyFlag) == true, let active = running(changingFlag) else { return }
    (active ? opened : closed).signal()
  }, changed: {})
  defer { watcher.stop() }
  try #require(watcher.watchMeetings([process]))
  try check(AudioDeviceStart(changing.device, changing.io), "start second device")
  var started = true
  defer { if started { AudioDeviceStop(changing.device, changing.io) } }
  try #require(opened.wait(timeout: .now() + 2) == .success, "No notification when both directions became active")
  // Discard any notifications from before both devices were active.
  while closed.wait(timeout: .now()) == .success {}
  try check(AudioDeviceStop(changing.device, changing.io), "stop second device")
  started = false
  try #require(closed.wait(timeout: .now() + 2) == .success, "No notification when one direction stopped")
}
