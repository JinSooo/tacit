import AVKit
import CollectorCore
import SwiftUI

@MainActor final class MediaPlayback {
  let loader: MediaAssetLoader
  let player: AVPlayer
  let playerItem: AVPlayerItem
  private let client: LocalMediaClient

  init(_ item: ImportedMedia, client: LocalMediaClient) {
    self.client = client
    loader = MediaAssetLoader(item, client: client)
    playerItem = AVPlayerItem(asset: loader.asset)
    player = AVPlayer(playerItem: playerItem)
    player.allowsExternalPlayback = false
  }

  func jump(to cue: ImportedMedia.Cue) {
    play(at: cue.atMs)
  }

  func play(at milliseconds: Int) {
    guard client.isCurrent, milliseconds >= 0 else { return }
    player.seek(to: CMTime(value: Int64(milliseconds), timescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
    player.play()
  }

  func seek(seconds: Double) {
    guard client.isCurrent, seconds.isFinite, seconds >= 0 else { return }
    player.seek(to: CMTime(seconds: seconds, preferredTimescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
  }

  func toggle() {
    guard player.timeControlStatus == .paused, client.isCurrent else { return player.pause() }
    if player.currentTime() >= playerItem.duration { seek(seconds: 0) }
    player.play()
  }

  func stop() {
    player.pause()
    player.replaceCurrentItem(with: nil)
    loader.stop()
  }
}

struct MediaPlayerControls: View {
  let playback: MediaPlayback
  let video: Bool
  @State private var failed = false

  var body: some View {
    Group {
      if failed {
        Text(L10n.text(zh: "这台 Mac 无法播放此文件。", en: "This Mac can’t play this file."))
          .foregroundStyle(Palette.attention)
      } else if video {
        PlayerView(player: playback.player)
          .aspectRatio(16.0 / 9.0, contentMode: .fit).frame(maxHeight: 440)
      } else {
        MediaAudioControls(playback: playback)
      }
    }
    .onReceive(playback.playerItem.publisher(for: \.status)) { failed = $0 == .failed }
    .onInkWindowHide { playback.player.pause() }
    .onDisappear { playback.player.pause() }
  }

  private struct PlayerView: NSViewRepresentable {
    let player: AVPlayer
    func makeNSView(context: Context) -> AVPlayerView {
      let view = AVPlayerView()
      view.controlsStyle = .inline
      view.showsSharingServiceButton = false
      view.showsFullScreenToggleButton = true
      view.allowsPictureInPicturePlayback = false
      view.videoGravity = .resizeAspect
      view.player = player
      return view
    }
    func updateNSView(_ view: AVPlayerView, context: Context) {
      if view.player !== player { view.player = player }
    }
    static func dismantleNSView(_ view: AVPlayerView, coordinator: ()) {
      view.player?.pause()
      view.player = nil
    }
  }
}

struct MediaCueList: View {
  let cues: [ImportedMedia.Cue]
  let jump: (ImportedMedia.Cue) -> Void
  @Environment(\.readingScale) private var scale
  @State private var showAll = false

  var body: some View {
    LazyVStack(alignment: .leading, spacing: 12) {
      ForEach(0..<(showAll ? cues.count : min(40, cues.count)), id: \.self) { index in
        let cue = cues[index]
        HStack(alignment: .firstTextBaseline, spacing: 12) {
          Button { jump(cue) } label: {
            HStack(spacing: 4) {
              PhIcon("play", size: 12).accessibilityHidden(true)
              Text(cue.clock)
            }
          }
          .buttonStyle(.accentLink).font(.clock(TextSize.scaled(TextSize.meta, scale))).fixedSize()
          .accessibilityLabel(MediaWords.playFrom(cue.clock))
          VStack(alignment: .leading, spacing: 4) {
            if cue.kind == "ocr" {
              Text(L10n.text(zh: "画面文字", en: "On-screen text"))
                .font(.system(size: TextSize.scaled(TextSize.meta, scale))).foregroundStyle(Palette.muted)
            }
            Text(cue.text).readingText().textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          }
        }
      }
      if cues.count > 40 {
        Button(showAll ? L10n.collapse : L10n.showAll) { showAll.toggle() }.buttonStyle(.accentLink)
      }
    }
  }
}
