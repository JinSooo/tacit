import SwiftUI

@main
struct TacitWatch: App {
  @State private var courier = WatchCourier()

  var body: some Scene {
    WindowGroup { WristScreen(courier: courier) }
      .backgroundTask(.watchConnectivity) { await courier.receiveBackground() }
  }
}

struct WristScreen: View {
  let courier: WatchCourier
  @State private var reviewing = false
  @State private var pairing = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var phase
  @Environment(\.isLuminanceReduced) private var dimmed
  #if DEBUG
  struct Geometry: Equatable, Sendable {
    let size: CGSize
    let insets: EdgeInsets
  }
  static var geometry: Geometry?
  #endif

  var body: some View {
    let mic = courier.recorder
    GeometryReader { proxy in
      // Don't subscribe to per-packet progress while the display is asleep.
      // The stop control stays live and the next wake reads persisted frames.
      let quiet = mic.phase == .recording && (dimmed || phase != .active)
      WristFace(layout: WristFaceLayout(size: proxy.size, insets: proxy.safeAreaInsets),
                phase: mic.phase, frames: quiet ? 0 : mic.frames, problem: mic.problem, delivery: courier.delivery,
                reduceMotion: reduceMotion || quiet, action: courier.press, review: { reviewing = true },
                quiet: quiet, transferred: courier.link.onPhone, resuming: mic.resumeToken != nil,
                computer: { pairing = true }, linked: courier.desktop.computer != nil)
    }
      .onChange(of: phase, initial: true) {
        courier.setActive(phase == .active, background: phase == .background)
      }
      .sheet(isPresented: $reviewing) {
        WristCopies(items: courier.copies, retry: courier.retry, remove: courier.removeLocalCopy,
                    authorize: { try courier.requestTranscription($0) },
                    player: WristListening(active: courier.playback.active, preparing: courier.playback.preparing,
                                           elapsed: Int(courier.playback.elapsed), failed: courier.playback.failed,
                                           enabled: mic.phase == .idle && mic.resumeToken == nil,
                                           listen: courier.listen, stop: courier.playback.stop))
      }
      .sheet(isPresented: $pairing) { WristPairing(courier: courier) }
      #if DEBUG
      .onGeometryChange(for: Geometry.self) { Geometry(size: $0.size, insets: $0.safeAreaInsets) }
        action: { Self.geometry = $0 }
      #endif
  }
}
