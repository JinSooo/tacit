import AppKit
import CoreText
import SwiftUI
import Testing
@testable import Collector
@testable import CollectorCore

/// Render the actual AppKit-backed controls offscreen, without starting the application or a service.
@MainActor @Test func renderWatchPairingSnapshots() async throws {
  let output = ProcessInfo.processInfo.environment["TACIT_WATCH_PAIRING_FRAMES"].map { URL(fileURLWithPath: $0) }
  if let output { try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true) }
  let fonts = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../Resources/Phosphor/Phosphor.ttf").standardizedFileURL
  CTFontManagerRegisterFontsForURL(fonts as CFURL, .process, nil)
  for lang: AppLanguage in [.zh, .en] {
    try await AppLanguage.$scopedLanguage.withValue(lang) { @MainActor in
      for scheme: ColorScheme in [.light, .dark] {
        let appearance = try #require(NSAppearance(named: scheme == .light ? .aqua : .darkAqua))
        let prefix = lang.rawValue + (scheme == .light ? "-light-" : "-dark-")
        @MainActor func render(_ name: String, _ view: some View, width: CGFloat = 420, large: Bool = false) async throws {
          let host = NSHostingView(rootView: view.frame(width: width).background(Palette.paperRaised)
            .environment(\.colorScheme, scheme)
            .environment(\.dynamicTypeSize, large ? .accessibility3 : .large))
          host.appearance = appearance
          let size = host.fittingSize
          #expect(abs(size.width - width) < 1 && size.height > 40 && size.height < 520)
          host.frame = CGRect(origin: .zero, size: size)
          let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
          window.appearance = appearance
          window.contentView = host
          defer { window.contentView = nil }
          host.layoutSubtreeIfNeeded()
          guard let output else { return }
          @MainActor func capture(_ frame: String) throws {
            host.layoutSubtreeIfNeeded()
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            appearance.performAsCurrentDrawingAppearance { host.cacheDisplay(in: host.bounds, to: bitmap) }
            let data = try #require(bitmap.representation(using: .png, properties: [:]))
            try data.write(to: output.appendingPathComponent(prefix + frame + ".png"))
          }
          if name == "paired" {
            try await Task.sleep(for: .milliseconds(580))
            try capture("paired-stroke")
            try await Task.sleep(for: .milliseconds(650))
          }
          try capture(name)
        }
        @MainActor func panel(_ step: WatchPairing.Step, _ warning: WatchPairing.Warning? = nil) -> some View {
          let countdown: Int?
          switch step {
          case .opening, .paired, .stopped: countdown = nil
          default: countdown = 288
          }
          return WatchPairingContent(step: step, remaining: countdown, busy: false, warning: warning,
                                     approve: { _ in }, restart: {}, cancel: {}, close: {})
        }
        let waiting = WatchPairing.Step.waiting(["192.168.1.46", "192.168.204.176:49152"])
        try await render("waiting", panel(waiting))
        try await render("verify", panel(.verify("00734186")))
        try await render("narrow", panel(.verify("00734186")), width: 320, large: true)
        try await render("alternate-narrow", panel(.waiting(["192.168.204.176:49152", "192.168.1.46"])), width: 320, large: true)
        if output != nil {
          try await render("choices", DeviceInvitationChoices(step: .type, busy: false, error: nil, selectWatch: {},
                                                            selectMac: {}, invite: { _, _ in }, cancel: {}, back: {}), width: 380)
          try await render("opening", panel(.opening))
          try await render("alternate", panel(.waiting(["192.168.204.176:49152", "192.168.1.46"])))
          try await render("compact", panel(.verify("00734186")), width: 380)
          try await render("approved", panel(.approved("00734186")))
          try await render("paired", panel(.paired))
          try await render("checking", panel(.verify("00734186"), .checking))
          try await render("cancel-failed", panel(.approved("00734186"), .cancelFailed))
          try await render("expired", panel(.stopped(.expired)))
          try await render("ended", panel(.stopped(.ended)))
          try await render("no-address", panel(.stopped(.noAddress)))
          try await render("update", panel(.stopped(.updateRequired)))
          try await render("unavailable", panel(.stopped(.unavailable)))
          try await render("invalid", panel(.stopped(.invalid)))
          let watch = DeviceSettings.Device(id: "watch-ax6bcd27", name: "Apple Watch", platform: "watch",
                                             pairedAt: "", lastSeen: nil, records: 0, pendingChanges: 0, role: .collect)
          try await render("row", DeviceSettingsRow(device: watch, label: watch.name, isCurrent: false,
                                                    changeRole: { _ in }, rename: {}, remove: {}).padding(16), width: 380)
        }
      }
    }
  }
}

@MainActor @Test func hostedWatchPairingRefreshesTheListOnlyWithACompletedPair() async throws {
  let expiry = Date.now.addingTimeInterval(290).ISO8601Format()
  var state = "waiting"
  let model = WatchPairing { _ in
    .init(state: state, session: "desk-sample", expiresAt: expiry, addrs: ["192.168.1.46"],
          code: state == "verify" || state == "approved" ? "00734186" : nil,
          deviceId: state == "paired" ? "watch-ax6bcd27" : nil, ok: nil)
  }
  await model.start()
  var refreshes = 0
  let host = NSHostingView(rootView: WatchPairingSheet(model: model, paired: { refreshes += 1 }, close: {}))
  let size = host.fittingSize
  #expect((320...420).contains(size.width))
  host.frame = CGRect(origin: .zero, size: size)
  let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
  window.contentView = host
  defer { window.contentView = nil; model.dismiss() }
  host.layoutSubtreeIfNeeded()
  state = "verify"
  await model.refresh()
  state = "approved"
  await model.approve("00734186")
  host.layoutSubtreeIfNeeded()
  #expect(model.step == .approved("00734186") && refreshes == 0)
  state = "paired"
  await model.refresh()
  host.layoutSubtreeIfNeeded()
  for _ in 0..<50 where refreshes == 0 { try await Task.sleep(for: .milliseconds(10)) }
  #expect(refreshes == 1)
  #expect(!window.isVisible)
}
