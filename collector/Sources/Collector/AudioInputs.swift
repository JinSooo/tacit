import Foundation
import CoreAudio
import AudioToolbox
import Darwin
import CollectorCore

func check(_ status: OSStatus, _ step: String) throws {
    guard status == noErr else { throw AudioCaptureError("卡在「\(step)」，OSStatus=\(status)；检查录音权限、PID 和输出设备") }
}
func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}
struct AudioCaptureError: Error, CustomStringConvertible { let description: String; init(_ text: String) { description = text } }
private let hostTicksPerSecond: Double = {
    var timebase = mach_timebase_info_data_t()
    guard mach_timebase_info(&timebase) == KERN_SUCCESS, timebase.numer > 0 else { return 24_000_000 }
    return Double(timebase.denom) / Double(timebase.numer) * 1_000_000_000
}()

final class Microphone {
    let buffer: CaptureBuffer
    let device: AudioDeviceID
    private(set) var actualDevice: AudioDeviceID?
    private var io: AudioDeviceIOProcID?
    private var started = false
    private let queue = DispatchQueue(label: "tacit.audio.microphone")
    private var batcher = PCMBatcher()
    init(buffer: CaptureBuffer, device: AudioDeviceID) { self.buffer = buffer; self.device = device }

    func start() throws {
        guard device != 0 else { throw AudioCaptureError("没有可用的麦克风设备") }
        // 属性查询只针对选中的 ID；不创建 AVAudioEngine，也不打开默认输入。
        let formats = try MicrophoneDevices.inputFormats(device)
        guard let rate = formats.first?.rate, formats.allSatisfy({ $0.rate == rate }) else {
            throw AudioCaptureError("麦克风各输入流采样率不一致")
        }
        batcher = PCMBatcher()
        do {
            try check(AudioDeviceCreateIOProcIDWithBlock(&io, device, queue) { [weak self, buffer] _, input, inputTime, _, _ in
                guard let self else { return }
                guard inputTime.pointee.mFlags.contains(.hostTimeValid) else { buffer.fail(); return }
                let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
                do {
                    let buffers = try list.map { value -> PCMInputBuffer in
                        guard value.mData != nil || value.mDataByteSize == 0 else { throw PCMInputError.buffers }
                        return PCMInputBuffer(channels: Int(value.mNumberChannels),
                            bytes: UnsafeRawBufferPointer(start: value.mData, count: Int(value.mDataByteSize)))
                    }
                    let mono = try PCMInputFormat.downmix(formats: formats, buffers: buffers)
                    if !mono.isEmpty {
                        self.batcher.append(mono, rate: rate, host: inputTime.pointee.mHostTime, ticksPerSecond: hostTicksPerSecond) {
                            buffer.append($0, rate: $1, host: $2)
                        }
                    }
                } catch { buffer.fail() }
            }, "创建麦克风 IOProc")
            try check(AudioDeviceStart(device, io), "启动指定麦克风")
            started = true; actualDevice = device
        } catch { stop(); throw error }
    }
    func stop() {
        if started { AudioDeviceStop(device, io); started = false }
        if let io { AudioDeviceDestroyIOProcID(device, io); self.io = nil }
        queue.sync {
            batcher.flush { buffer.append($0, rate: $1, host: $2) }
        }
        actualDevice = nil
    }
    deinit { stop() }
}
@available(macOS 14.2, *)
final class SystemTap {
    var tap: AudioObjectID = 0, device: AudioObjectID = 0
    var io: AudioDeviceIOProcID?
    var started = false
    let buffer: CaptureBuffer
    let processes: [AudioObjectID]
    init(buffer: CaptureBuffer, processes: [AudioObjectID]) {
        self.buffer = buffer
        self.processes = processes
    }
    let queue = DispatchQueue(label: "tacit.audio.tap")
    private var batcher = PCMBatcher()
    func start() throws {
        let description = processes.isEmpty
          ? CATapDescription(stereoGlobalTapButExcludeProcesses: [])
          : CATapDescription(stereoMixdownOfProcesses: processes)
        description.name = "Tacit"
        description.uuid = UUID()
        description.isPrivate = true
        description.muteBehavior = .unmuted
        try check(AudioHardwareCreateProcessTap(description, &tap), "创建 process tap")
        var a = address(kAudioTapPropertyFormat), asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        try check(AudioObjectGetPropertyData(tap, &a, 0, nil, &size, &asbd), "读取 tap 实际格式")
        // 只接受明确可解码的 Float32 PCM，避免误读或静默产生错误录音。
        guard asbd.mFormatID == kAudioFormatLinearPCM, asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              asbd.mBitsPerChannel == 32, asbd.mFormatFlags & kAudioFormatFlagIsBigEndian == 0,
              asbd.mSampleRate.isFinite, (8000...384000).contains(asbd.mSampleRate), asbd.mChannelsPerFrame > 0 else {
            throw AudioCaptureError("tap 返回非 Float32 little-endian PCM；无法解码该格式")
        }
        let config: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Tacit Audio", kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true, kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString,
                                             kAudioSubTapDriftCompensationKey: true]]]
        try check(AudioHardwareCreateAggregateDevice(config as CFDictionary, &device), "创建 aggregate device")
        let sampleRate = asbd.mSampleRate, expectedChannels = Int(asbd.mChannelsPerFrame)
        batcher = PCMBatcher()
        try check(AudioDeviceCreateIOProcIDWithBlock(&io, device, queue) { [weak self, buffer] _, input, inputTime, _, _ in
            guard let self else { return }
            guard inputTime.pointee.mFlags.contains(.hostTimeValid) else { buffer.fail(); return }
            let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
            guard let audio = try? PCMInputFormat.downmixTap(buffers, channels: expectedChannels) else {
                buffer.fail(); return
            }
            guard audio.frames > 0 else { return }
            buffer.heardCallback()
            if audio.samples.isEmpty {
                self.batcher.appendZeroFrames(count: audio.frames, rate: sampleRate, host: inputTime.pointee.mHostTime, ticksPerSecond: hostTicksPerSecond) {
                    buffer.append($0, rate: $1, host: $2)
                }
                return
            }
            self.batcher.append(audio.samples, rate: sampleRate, host: inputTime.pointee.mHostTime, ticksPerSecond: hostTicksPerSecond) {
                buffer.append($0, rate: $1, host: $2)
            }
        }, "创建 IOProc")
        try check(AudioDeviceStart(device, io), "启动 aggregate device")
        started = true
    }
    func stop() {
        if started { try? check(AudioDeviceStop(device, io), "停止 aggregate device"); started = false }
        if let io { try? check(AudioDeviceDestroyIOProcID(device, io), "销毁 IOProc"); self.io = nil }
        // 等串行回调队列排空后再读取数据和销毁 tap。
        queue.sync {
            batcher.flush { buffer.append($0, rate: $1, host: $2) }
        }
        if device != 0 { try? check(AudioHardwareDestroyAggregateDevice(device), "销毁 aggregate device"); device = 0 }
        if tap != 0 { try? check(AudioHardwareDestroyProcessTap(tap), "销毁 process tap"); tap = 0 }
    }
    deinit { stop() }
}

/// All access to Core Audio devices goes through the same boundary. Replay can
/// run the coordinator, real VAD and encrypted writer with no physical input.
struct AudioInputProvider {
  var selection: (String) throws -> (device: UInt32, description: String) = MicrophoneDevices.selection
  var defaultOutput: () -> UInt32? = MicrophoneDevices.defaultOutput
  var playing: (UInt32?) -> Bool = MicrophoneDevices.playing
  var processes: () -> [MeetingProcess] = meetingProcesses
  var microphone: (CaptureBuffer, UInt32) -> any AudioInput = { Microphone(buffer: $0, device: $1) }
  var tap: (CaptureBuffer, [UInt32]) throws -> any AudioInput = { buffer, ids in
    guard #available(macOS 14.2, *) else { throw AudioCaptureError("系统声音录音需要 macOS 14.2 或更新版本") }
    return SystemTap(buffer: buffer, processes: ids)
  }
  var observe: (DispatchQueue, @escaping @Sendable () -> Void, @escaping @Sendable () -> Void) -> MicrophoneDeviceObserver? = {
    MicrophoneDeviceObserver(queue: $0, activityChanged: $1, changed: $2)
  }
}
