import AVFoundation
import SwiftUI

@Observable @MainActor
final class MediaPlayback {
  private let reader: MediaReader
  let item: AVPlayerItem
  let player: AVPlayer
  let duration: Double
  let aspect: CGFloat?
  private(set) var active = false
  private(set) var position = 0.0
  var issue: String?

  init(reader: MediaReader, startMS: Int) async throws {
    self.reader = reader
    let asset = reader.asset
    let (time, playable) = try await asset.load(.duration, .isPlayable)
    guard playable, time.seconds.isFinite, time.seconds > 0 else { throw MediaFailure.unsupported }
    duration = time.seconds
    if let track = try await asset.loadTracks(withMediaType: .video).first {
      let (size, transform) = try await track.load(.naturalSize, .preferredTransform)
      let display = size.applying(transform)
      aspect = display.height == 0 ? 1 : abs(display.width / display.height)
    } else { aspect = nil }
    item = AVPlayerItem(asset: asset)
    player = AVPlayer(playerItem: item)
    player.allowsExternalPlayback = false
    player.audiovisualBackgroundPlaybackPolicy = .pauses
    if startMS > 0 { seek(to: Double(startMS) / 1000) }
  }

  static func clock(_ seconds: Double) -> String {
    guard let time = Int(exactly: seconds.rounded(.down)), time >= 0 else { return "0:00" }
    return time >= 3600 ? String(format: "%d:%02d:%02d", time / 3600, time / 60 % 60, time % 60) :
      String(format: "%d:%02d", time / 60, time % 60)
  }

  func seek(to seconds: Double) {
    position = min(duration, max(0, seconds))
    player.seek(to: CMTime(seconds: position, preferredTimescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
  }

  func play(_ phone: Phone) async {
    guard !active, item.status != .failed else { return }
    issue = nil
    active = true
    if position >= duration { seek(to: 0) }
    do {
      guard try await phone.prepareMediaPlayback(stop: { [weak self] in
        self?.player.pause()
        self?.active = false
      }) else { active = false; return }
      if active { player.play() }
    } catch {
      active = false
      if case PlaybackError.outputChanged = error {
        issue = words("播放设备已改变，请确认后再播放。", "Audio output changed. Check it before playing again.")
      } else { issue = words("暂时无法播放，请稍后重试。", "Can’t play right now. Try again shortly.") }
    }
  }

  func pause(_ phone: Phone) {
    guard active else { return }
    active = false
    player.pause()
    phone.stopPlayback()
  }

  func playbackFailed(_ phone: Phone) {
    pause(phone)
    if issue == nil { issue = words("这台 iPhone 无法播放这个文件。", "This iPhone can’t play this file.") }
  }

  func update() {
    let seconds = player.currentTime().seconds
    if seconds.isFinite { position = min(duration, max(0, seconds)) }
  }
}

private struct MediaPicture: UIViewRepresentable {
  let player: AVPlayer
  final class Surface: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
  }
  func makeUIView(context: Context) -> Surface { Surface() }
  func updateUIView(_ view: Surface, context: Context) {
    (view.layer as? AVPlayerLayer)?.player = player
  }
}

struct MediaPlaybackView: View {
  @Environment(Phone.self) private var phone
  @Environment(\.verticalSizeClass) private var height
  @Environment(\.dynamicTypeSize) private var typeSize
  let playback: MediaPlayback
  @State private var dragging: Double?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let aspect = playback.aspect {
        MediaPicture(player: playback.player).aspectRatio(aspect, contentMode: .fit)
          .frame(maxWidth: .infinity, maxHeight: height == .compact ? 96 : typeSize.isAccessibilitySize ? 160 : 270)
          .background(Color.black)
      }
      HStack(spacing: 10) {
        Button {
          if playback.active { playback.pause(phone) }
          else { Task { await playback.play(phone) } }
        } label: {
          ActionIcon(name: playback.active ? "pause.fill" : "play.fill",
                     label: playback.active ? words("暂停", "Pause") : words("播放", "Play"))
        }.buttonStyle(.plain).foregroundStyle(Paper.accent)
          .accessibilityHint(phone.status == .recording ? words("播放时会暂停录音", "Recording pauses during playback") : "")
        Slider(value: Binding(get: { dragging ?? playback.position }, set: { dragging = $0 }),
               in: 0...playback.duration) { editing in
          if !editing, let value = dragging { playback.seek(to: value); dragging = nil }
        }
        .accessibilityLabel(words("播放进度", "Playback position"))
        .accessibilityValue(MediaPlayback.clock(dragging ?? playback.position))
        if !typeSize.isAccessibilitySize { times }
      }
      if typeSize.isAccessibilitySize { times }
      if let message = playback.issue {
        SwiftUI.Text(message).font(Paper.body).foregroundStyle(Paper.warning)
      }
    }
    .task(id: playback.active) {
      while playback.active {
        do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
        playback.update()
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.didPlayToEndTimeNotification,
                                                     object: playback.item)) { _ in
      playback.pause(phone)
      playback.seek(to: playback.duration)
    }
    .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification,
                                                     object: playback.item)) { _ in
      playback.playbackFailed(phone)
    }
    .onReceive(playback.item.publisher(for: \.status).receive(on: RunLoop.main)) { status in
      if status == .failed { playback.playbackFailed(phone) }
    }
  }

  private var times: some View {
    let current = MediaPlayback.clock(dragging ?? playback.position)
    let total = MediaPlayback.clock(playback.duration)
    return SwiftUI.Text(current + " / " + total)
      .font(.footnote.monospacedDigit()).foregroundStyle(Paper.muted).fixedSize(horizontal: false, vertical: true)
  }
}
