#if os(watchOS)
import AVFoundation

@MainActor
protocol WristPlaybackOutput: AnyObject {
  var running: Bool { get }
  func activate(lost: @escaping @MainActor @Sendable () -> Void) async throws -> Bool
  func schedule(_ buffer: AVAudioPCMBuffer, played: @escaping @MainActor @Sendable () -> Void) throws
  func start(ifAllowed: () -> Bool) throws
  func stop()
}

/// Keep route choice and session ownership separate from the audio graph.
/// Offline renders provide a simulated route without touching the shared session.
@MainActor
protocol WristPlaybackSession: AnyObject {
  var playbackPorts: [(uid: String, type: AVAudioSession.Port)] { get }
  var usesPlaybackPolicy: Bool { get }
  func requestPlayback() async throws -> Bool
  func releasePlayback()
}

private extension WristPlaybackSession {
  var hasAccessory: Bool {
    playbackPorts.contains { $0.type != .builtInSpeaker && $0.type != .builtInReceiver }
  }
}

extension AVAudioSession: WristPlaybackSession {
  var playbackPorts: [(uid: String, type: AVAudioSession.Port)] {
    currentRoute.outputs.map { ($0.uid, $0.portType) }
  }

  var usesPlaybackPolicy: Bool { category == .playback && routeSharingPolicy == .longFormAudio }

  func requestPlayback() async throws -> Bool {
    try setCategory(.playback, mode: .default, policy: .longFormAudio, options: [])
    return try await activate()
  }

  func releasePlayback() {
    try? setActive(false, options: .notifyOthersOnDeactivation)
  }
}

/// Each instance owns a single activation, never a microphone or an input node.
@MainActor
final class WristPlaybackAudio: WristPlaybackOutput {
  private let session: WristPlaybackSession
  private let accessoryAtTap: Bool
  private let center: NotificationCenter
  private let makeEngine: () -> AVAudioEngine
  private var activated = false
  private var route = [(uid: String, type: AVAudioSession.Port)]()
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var observers = [NSObjectProtocol]()
  private var lost: (@MainActor @Sendable () -> Void)?

  convenience init() {
    self.init(session: AVAudioSession.sharedInstance(), center: .default, makeEngine: { AVAudioEngine() })
  }

  init(session: WristPlaybackSession, center: NotificationCenter, makeEngine: @escaping () -> AVAudioEngine) {
    self.session = session
    accessoryAtTap = session.hasAccessory
    self.center = center
    self.makeEngine = makeEngine
  }

  private var ownsSession: Bool { activated && session.usesPlaybackPolicy }

  private var sameRoute: Bool {
    ownsSession && !route.isEmpty && session.playbackPorts.elementsEqual(route) {
      $0.uid == $1.uid && $0.type == $1.type
    }
  }

  var running: Bool {
    sameRoute && engine?.isRunning == true && player?.isPlaying == true
  }

  func activate(lost: @escaping @MainActor @Sendable () -> Void) async throws -> Bool {
    self.lost = lost
    for name in WristInterruption.notifications(for: session as? AVAudioSession) {
      observers.append(center.addObserver(forName: name, object: session, queue: nil) { note in
        guard let event = WristInterruption(note) else { return }
        if case .ended = event { return } // a new tap is always required
        Task { @MainActor in lost() }
      })
    }
    for name in [AVAudioSession.mediaServicesWereLostNotification, AVAudioSession.mediaServicesWereResetNotification] {
      observers.append(center.addObserver(forName: name, object: nil, queue: nil) { _ in
        Task { @MainActor in lost() }
      })
    }
    observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification,
                                        object: session, queue: nil) { [weak self] note in
      let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt)
        .flatMap(AVAudioSession.RouteChangeReason.init)
      Task { @MainActor in
        guard let self else { return }
        // Category changes and the initial route selection can be our own.
        if reason == .oldDeviceUnavailable || reason == .noSuitableRouteForCategory ||
            (self.activated && !self.sameRoute) { lost() }
      }
    })

    // Never force the speaker over headphones disappearing during activation.
    let accessory = accessoryAtTap || session.hasAccessory
    activated = try await session.requestPlayback()
    guard activated, !Task.isCancelled else { return false }
    let outputs = session.playbackPorts
    if accessory && outputs.contains(where: { $0.type == .builtInSpeaker }) { return false }
    route = outputs
    return sameRoute
  }

  func schedule(_ buffer: AVAudioPCMBuffer, played: @escaping @MainActor @Sendable () -> Void) throws {
    guard sameRoute else { throw WristTransfer.Failure.inaccessible }
    if player == nil {
      let graph = makeEngine()
      let hardware = graph.outputNode.outputFormat(forBus: 0)
      guard hardware.channelCount > 0, hardware.sampleRate > 0 else { throw WristTransfer.Failure.inaccessible }
      let node = AVAudioPlayerNode()
      graph.attach(node)
      if #available(watchOS 27, *) {
        try graph.connectNode(node, to: graph.mainMixerNode, format: buffer.format)
      } else {
        graph.connect(node, to: graph.mainMixerNode, format: buffer.format)
      }
      engine = graph
      player = node
      observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: graph, queue: nil) { [lost] _ in
        Task { @MainActor in lost?() }
      })
    }
    guard let player else { throw WristTransfer.Failure.inaccessible }
    player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable kind in
      // AVFAudio can also call back when stopped. Never tear down from its queue.
      guard kind == .dataPlayedBack else { return }
      Task { @MainActor in played() }
    }
  }

  func start(ifAllowed: () -> Bool) throws {
    guard sameRoute, let engine, let player else { throw WristTransfer.Failure.inaccessible }
    try engine.start()
    guard engine.isRunning, sameRoute, ifAllowed() else { throw WristTransfer.Failure.inaccessible }
    if #available(watchOS 27, *) { try player.playAudio() }
    else { player.play() }
    guard running else { throw WristTransfer.Failure.inaccessible }
  }

  func stop() {
    for observer in observers { center.removeObserver(observer) }
    observers = []
    lost = nil
    player?.stop()
    engine?.stop()
    player = nil
    engine = nil
    if ownsSession { session.releasePlayback() }
    activated = false
  }
}
#endif
