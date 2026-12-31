import AVFoundation
import Foundation

struct RecordingProgress: Equatable {
  let end: Date
  let input: AVAudioSession.Port?
}

enum PlaybackError: Error { case outputChanged }

/// Hardware and session ownership stay together. The recorder decides when it
/// is allowed to open either side. Tests drive the same recorder with PCM only.
@MainActor
protocol PhoneAudioDevice: AnyObject {
  var permission: AVAudioApplication.recordPermission { get }
  var playingOutLoud: Bool { get }
  var running: Bool { get }
  var routeChanged: Bool { get }
  var accessoryOutputs: [String] { get }
  var input: AVAudioSession.Port? { get }
  var configurationChanged: (() -> Void)? { get set }
  func prepareInput() throws -> Double
  func startInput(_ writer: CaptureWriter) throws
  func prepareOutput() throws
  func play(_ audio: PCM, finished: @escaping @MainActor @Sendable () -> Void) throws
  func stop()
}

@MainActor
final class SystemPhoneAudio: PhoneAudioDevice {
  private let session = AVAudioSession.sharedInstance()
  private var active = false
  private var engine: AVAudioEngine?
  private var tapped: AVAudioInputNode?
  private var player: AVAudioPlayerNode?
  private var observer: NSObjectProtocol?
  private var route: [String]?
  var configurationChanged: (() -> Void)?

  var permission: AVAudioApplication.recordPermission { AVAudioApplication.shared.recordPermission }
  var running: Bool { engine?.isRunning == true }
  var input: AVAudioSession.Port? { session.currentRoute.inputs.first?.portType }
  var playingOutLoud: Bool {
    session.isOtherAudioPlaying && session.currentRoute.outputs.contains {
      $0.portType == .builtInSpeaker || $0.portType == .builtInReceiver
    }
  }

  // Never persist or display device names or UIDs. Ignore category-change
  // notifications from our own activation if the selected ports didn't move.
  private var ports: [String] {
    let current = session.currentRoute
    return current.inputs.map(\.uid) + [""] + current.outputs.map(\.uid)
  }
  var routeChanged: Bool { route.map { $0 != ports } ?? false }

  // Remember only the selection for this playback request, never a device
  // name. Switching from receiver to speaker during activation is normal.
  var accessoryOutputs: [String] {
    session.currentRoute.outputs.filter {
      $0.portType != .builtInReceiver && $0.portType != .builtInSpeaker
    }.map(\.uid)
  }

  private func activate(_ category: AVAudioSession.Category, options: AVAudioSession.CategoryOptions) throws -> AVAudioEngine {
    try session.setCategory(category, mode: .default, options: options)
    try session.setActive(true)
    active = true
    let graph = AVAudioEngine()
    engine = graph
    route = ports
    observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange,
                                                        object: graph, queue: nil) { [weak self, weak graph] _ in
      // AVFAudio posts on its own queue. Tearing down the graph in this
      // callback can deadlock. Ignore notices from a retired graph.
      Task { @MainActor [weak self, weak graph] in
        guard let self, let graph, self.engine === graph else { return }
        self.configurationChanged?()
      }
    }
    return graph
  }

  func prepareInput() throws -> Double {
    // Don't force the built-in speaker over the user's headphones, or switch
    // a Bluetooth playback route into telephony mode to get a microphone.
    let graph = try activate(.playAndRecord, options: [.mixWithOthers, .allowBluetoothA2DP])
    guard session.isInputAvailable, !session.currentRoute.inputs.isEmpty else { throw LocalError.unavailable }
    let input = graph.inputNode
    let hardware = input.inputFormat(forBus: 0)
    let format = input.outputFormat(forBus: 0)
    guard hardware.channelCount > 0, hardware.sampleRate > 0,
          format.channelCount > 0, format.sampleRate > 0, !format.isInterleaved,
          format.commonFormat == .pcmFormatFloat32 else { throw LocalError.unavailable }
    return format.sampleRate
  }

  func startInput(_ writer: CaptureWriter) throws {
    guard let engine, !routeChanged else { throw LocalError.unavailable }
    let input = engine.inputNode
    // Let the node own its hardware format. A route can change between the
    // format query and installation. The writer checks every delivered buffer.
    #if compiler(>=6.4)
    if #available(iOS 27, *) {
      try input.installAudioTap(onBus: 0, bufferSize: 4096, format: nil) { @Sendable [weak writer] buffer, time in
        writer?.accept(buffer, at: time)
      }
    } else {
      installLegacyTap(input, writer: writer)
    }
    #else
    installLegacyTap(input, writer: writer)
    #endif
    tapped = input
    engine.prepare()
    try engine.start()
  }

  @available(iOS, introduced: 18, obsoleted: 27)
  private func installLegacyTap(_ input: AVAudioInputNode, writer: CaptureWriter) {
    input.installTap(onBus: 0, bufferSize: 4096, format: nil) { @Sendable [weak writer] buffer, time in
      writer?.accept(buffer, at: time)
    }
  }

  func prepareOutput() throws {
    if player == nil { _ = try activate(.playback, options: .mixWithOthers) }
  }

  func play(_ audio: PCM, finished: @escaping @MainActor @Sendable () -> Void) throws {
    guard audio.hasFrames, let count = AVAudioFrameCount(exactly: audio.count),
          let format = AVAudioFormat(standardFormatWithSampleRate: Double(PCM.rate), channels: 1),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count),
          let data = buffer.floatChannelData?[0] else { throw LocalError.missing }
    buffer.frameLength = count
    audio.samples.withUnsafeBufferPointer { data.update(from: $0.baseAddress!, count: $0.count) }
    let node: AVAudioPlayerNode
    if let player {
      guard running, !routeChanged else { throw LocalError.unavailable }
      player.stop()
      node = player
    } else {
      guard let graph = engine else { throw LocalError.unavailable }
      node = AVAudioPlayerNode()
      graph.attach(node)
      graph.connect(node, to: graph.mainMixerNode, format: format)
      player = node
      try graph.start()
    }
    guard !routeChanged else { throw PlaybackError.outputChanged }
    node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable _ in
      Task { @MainActor in finished() }
    }
    node.play()
  }

  func stop() {
    if let observer { NotificationCenter.default.removeObserver(observer) }
    observer = nil
    route = nil
    tapped?.removeTap(onBus: 0)
    tapped = nil
    player?.stop()
    player = nil
    engine?.stop()
    engine = nil
    if active {
      try? session.setActive(false, options: .notifyOthersOnDeactivation)
      active = false
    }
  }

  deinit {
    if let observer { NotificationCenter.default.removeObserver(observer) }
  }
}

enum PhoneAudioEvent: Equatable {
  case interrupted, ended(resume: Bool), reset, route(AVAudioSession.RouteChangeReason)

  static var notifications: [Notification.Name] {
    let common = [AVAudioSession.routeChangeNotification, AVAudioSession.mediaServicesWereLostNotification,
                  AVAudioSession.mediaServicesWereResetNotification]
    #if compiler(>=6.4)
    if #available(iOS 27, *) {
      return common + [AVAudioSession.didBecomeInactiveNotification, AVAudioSession.resumptionRecommendationNotification]
    }
    #endif
    return common + [AVAudioSession.interruptionNotification]
  }

  init?(_ note: Notification) {
    let info = note.userInfo ?? [:]
    #if compiler(>=6.4)
    if #available(iOS 27, *) {
      if note.name == AVAudioSession.didBecomeInactiveNotification {
        guard let context = info[AVAudioSession.deactivationContextKey] as? AVAudioSession.DeactivationContext,
              context.source == .system else { return nil }
        self = .interrupted
        return
      }
      if note.name == AVAudioSession.resumptionRecommendationNotification {
        guard let context = info[AVAudioSession.resumptionContextKey] as? AVAudioSession.ResumptionContext else { return nil }
        self = .ended(resume: context.recommendation == .shouldResume)
        return
      }
    }
    #endif
    switch note.name {
    case AVAudioSession.interruptionNotification:
      guard let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: raw) else { return nil }
      if type == .began { self = .interrupted }
      else if type == .ended {
        let raw = info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        self = .ended(resume: AVAudioSession.InterruptionOptions(rawValue: raw).contains(.shouldResume))
      } else { return nil }
    case AVAudioSession.routeChangeNotification:
      guard let raw = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
            let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return nil }
      self = .route(reason)
    case AVAudioSession.mediaServicesWereLostNotification, AVAudioSession.mediaServicesWereResetNotification:
      self = .reset
    default: return nil
    }
  }
}
