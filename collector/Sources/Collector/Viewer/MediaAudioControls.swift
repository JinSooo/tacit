import AVFoundation
import CollectorCore
import SwiftUI

/// AVPlayerView's video controls overlap at the height of an audio row, especially in the inspector.
struct MediaAudioControls: View {
  let playback: MediaPlayback
  @Environment(\.readingScale) private var scale
  @Environment(\.viewerAccent) private var accent
  @State private var position = 0.0
  @State private var duration = 0.0
  @State private var playing = false
  @State private var dragging = false
  @State private var observer: Any?

  var body: some View {
    HStack(spacing: 10) {
      Button(action: playback.toggle) {
        PhIcon(playing ? "pause" : "play", size: TextSize.scaled(18, scale)).frame(width: 28, height: 32)
      }
      .buttonStyle(.accentLink)
      .accessibilityLabel(playing ? L10n.Menu.pause : L10n.text(zh: "播放", en: "Play"))
      Text(clock(position)).fixedSize()
      Slider(value: $position, in: 0...max(duration, 0.001)) { editing in
        dragging = editing
        if !editing { playback.seek(seconds: position) }
      }
      .disabled(duration <= 0).controlSize(.small).tint(accent)
      .accessibilityLabel(L10n.text(zh: "播放进度", en: "Playback position"))
      .accessibilityValue(clock(position))
      Text(clock(duration)).fixedSize()
    }
    .font(.clock(TextSize.scaled(TextSize.meta, scale)))
    .foregroundStyle(Palette.muted)
    .onReceive(playback.player.publisher(for: \.timeControlStatus)) { playing = $0 != .paused }
    .onReceive(playback.playerItem.publisher(for: \.duration)) { time in
      if time.seconds.isFinite && time.seconds > 0 { duration = time.seconds }
    }
    .onAppear {
      guard observer == nil else { return }
      observer = playback.player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 4), queue: .main) { time in
        MainActor.assumeIsolated {
          if !dragging, time.seconds.isFinite { position = min(duration, max(0, time.seconds)) }
        }
      }
    }
    .onDisappear {
      if let observer { playback.player.removeTimeObserver(observer) }
      observer = nil
    }
  }

  private func clock(_ time: Double) -> String {
    let seconds = Int(time)
    if seconds < 3600 { return String(format: "%02d:%02d", seconds / 60, seconds % 60) }
    return String(format: "%02ld:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60)
  }
}
