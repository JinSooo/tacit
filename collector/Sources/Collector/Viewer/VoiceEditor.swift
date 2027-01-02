import enum CollectorCore.AudioPolicy
import enum CollectorCore.L10n
import Observation
import SwiftUI

extension VoiceSample {
  var date: String {
    guard let date = AudioPolicy.date(at) else { return at }
    return Fmt.dateTimeSeconds(date)
  }

  var duration: String { L10n.text(zh: "\(seconds) 秒", en: "\(seconds) sec") }
}

@MainActor @Observable final class VoicePlayer {
  private let player = LocalAudioPlayback<VoiceTarget, VoiceTarget>()
  @ObservationIgnored private var hold: SegmentCutWithdrawal.Hold?
  private(set) var failed: VoiceTarget?
  var selection: VoiceTarget? { player.selection }

  func stop() {
    player.stop()
    hold?.cancel()
    hold = nil
    failed = nil
  }

  func toggle(_ target: VoiceTarget, root: String, library: FamiliarVoiceLibrary) {
    let wasPlaying = selection == target
    stop()
    if wasPlaying { return }
    hold = SegmentCutWithdrawal.shared.hold(.playback, roots: [root]) { [weak self] in self?.stop() }
    player.play([target], selection: target, fetch: { try await library.audio($0) }) { [weak self] _, _, _ in
      self?.failed = target
    }
  }
}

struct VoiceListen: View {
  let target: VoiceTarget
  let root: String
  let player: VoicePlayer
  let library: FamiliarVoiceLibrary

  var body: some View {
    let playing = player.selection == target
    let title: String = switch target {
    case .line: L10n.text(zh: "听这次的声音", en: "Listen to this speaker")
    case .sample: L10n.text(zh: "听样本", en: "Listen to sample")
    }
    if player.failed == target {
      Text(L10n.text(zh: "原声不可用", en: "Audio unavailable")).foregroundStyle(Palette.muted)
    } else {
      Button {
        player.toggle(target, root: root, library: library)
      } label: {
        HStack(spacing: 4) {
          PhIcon(playing ? "pause" : "play", size: 12)
          Text(playing ? L10n.text(zh: "停止", en: "Stop") : title)
        }
      }
      .buttonStyle(.link)
      .accessibilityLabel(playing ? L10n.text(zh: "停止播放", en: "Stop playing") : title)
    }
  }
}

struct VoiceEditor: View {
  @Bindable var edit: ConversationAliasEdit
  let target: VoiceTarget
  let library: FamiliarVoiceLibrary
  let store: ViewerStore
  @State private var player = VoicePlayer()
  @State private var picking = false
  @State private var unavailable = false

  private func choose(_ name: String) {
    player.stop()
    edit.teach = false
    edit.input = name
    picking = false
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      if let review = edit.review {
        if let match = review.match {
          HStack(spacing: 6) {
            Text(L10n.text(zh: "声音相近", en: "Sounds similar")).foregroundStyle(Palette.muted)
            Text(match.name).lineLimit(1)
            Spacer(minLength: 0)
            Button(L10n.text(zh: "用这个名字", en: "Use this name")) { choose(match.name) }
              .buttonStyle(.link).disabled(edit.name == match.name)
          }
          HStack {
            if match.playable {
              VoiceListen(target: .sample(match.id), root: match.root, player: player, library: library)
            } else {
              Text(L10n.text(zh: "原声已不可用", en: "Audio unavailable"))
            }
            Text(match.date).lineLimit(1)
          }
          .foregroundStyle(Palette.muted)
        }
        if review.canBrowse {
          Button(L10n.text(zh: "从熟人声纹选名字", en: "Choose from saved voices")) {
            player.stop()
            picking = true
          }.buttonStyle(.link)
        }
        HStack {
          VoiceListen(target: target, root: edit.root, player: player, library: library)
          Text(L10n.text(zh: "\(review.seconds) 秒", en: "\(review.seconds) sec"))
            .foregroundStyle(Palette.muted)
        }
        if review.saved {
          Text(L10n.text(zh: "本机已记住这个声音，改名只影响本场。",
                         en: "Voice saved here. Name changes apply only to this conversation."))
            .foregroundStyle(Palette.muted)
        } else {
          Toggle(L10n.text(zh: "在本机记住这个声音", en: "Remember this voice on this Mac"), isOn: $edit.teach)
            .toggleStyle(.checkbox).disabled(edit.name?.isEmpty != false)
          if edit.teach {
            Text(L10n.text(zh: "请先征得对方同意，声纹会加密保留到你忘记它或删除来源记录。",
                           en: "Ask permission first. The encrypted voiceprint stays until you forget it or delete the source record."))
              .foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
          }
        }
      } else if unavailable {
        Text(L10n.text(zh: "暂时无法比对声音，仍可给本场起名。", en: "Voice comparison is unavailable. You can still assign a name."))
          .foregroundStyle(Palette.muted)
      }
    }
    .font(.system(size: TextSize.meta))
    .task(id: store.momentWindowVisible) {
      guard store.momentWindowVisible else {
        player.stop()
        picking = false
        edit.teach = false
        edit.review = nil
        return
      }
      do {
        edit.review = try await library.review(target, compare: edit.compare)
        unavailable = false
      } catch is CancellationError {
      } catch {
        unavailable = true
      }
    }
    .onChange(of: edit.busy) { _, busy in if busy { player.stop() } }
    .onDisappear { player.stop() }
    .sheet(isPresented: $picking) {
      VStack(alignment: .leading, spacing: 12) {
        Text(VoiceDirectory.title).font(.headline)
        VoiceDirectory(store: store, choose: choose)
        HStack {
          Spacer()
          Button(L10n.cancel) { picking = false }.keyboardShortcut(.cancelAction)
        }
      }
      .padding(20).frame(width: 480, height: 460)
    }
  }
}
