import CollectorCore
import SwiftUI

private typealias Copy = L10n.Settings.Watch

struct WatchPairingSheet: View {
  let model: WatchPairing
  let paired: () -> Void
  let close: () -> Void

  var body: some View {
    TimelineView(.periodic(from: .now, by: 1)) { tick in
      let remaining = model.expires.map { max(0, Int(ceil($0.timeIntervalSince(tick.date)))) }
      WatchPairingContent(step: remaining == 0 ? .stopped(.expired) : model.step,
                          remaining: remaining, busy: model.busy, warning: remaining == 0 ? nil : model.warning,
                          approve: { code in Task { await model.approve(code) } },
                          restart: { Task { await model.start() } },
                          cancel: { Task { if await model.cancel() { close() } } }, close: close)
    }
    .frame(minWidth: 320, idealWidth: 420, maxWidth: 420)
    .task(id: model.expires) {
      while model.expires != nil, !Task.isCancelled {
        await WindowVisibility.pause(.seconds(2))
        if !Task.isCancelled { await model.refresh() }
      }
    }
    .task(id: model.step == .paired) {
      guard model.step == .paired else { return }
      paired()
      try? await Task.sleep(for: .milliseconds(1500))
      if !Task.isCancelled { close() }
    }
    .onDisappear { model.dismiss() }
  }
}

struct WatchPairingContent: View {
  let step: WatchPairing.Step
  let remaining: Int?
  let busy: Bool
  let warning: WatchPairing.Warning?
  let approve: (String) -> Void
  let restart: () -> Void
  let cancel: () -> Void
  let close: () -> Void
  @State private var address: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      if step == .paired {
        HStack(spacing: 16) {
          WatchPairedMark()
          Text(L10n.Settings.deviceConnected(Copy.name)).font(.system(size: TextSize.title, weight: .semibold))
        }
      } else {
        Text(title).font(.system(size: TextSize.title, weight: .semibold))
          .accessibilityAddTraits(.isHeader)
        if warning == .cancelFailed {
          Text(Copy.cancelFailed).foregroundStyle(Palette.attention)
        } else {
          bodyText
          if warning == .checking { Text(Copy.checking).foregroundStyle(Palette.attention) }
        }
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) { countdown; Spacer(minLength: 8); actions }
          VStack(alignment: .leading, spacing: 12) {
            countdown
            actions.frame(maxWidth: .infinity, alignment: .trailing)
          }
        }
      }
    }
    .font(.system(size: TextSize.body))
    .foregroundStyle(Palette.ink)
    .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(24)
    .onChange(of: step) {
      if case .waiting = step { return }
      address = nil
    }
  }

  private var title: String {
    if warning == .cancelFailed { return Copy.connect }
    switch step {
    case .verify: return Copy.compare
    case .approved: return Copy.confirmOnWatch
    default: return Copy.connect
    }
  }

  @ViewBuilder private var bodyText: some View {
    switch step {
    case .opening:
      Text(Copy.opening).foregroundStyle(Palette.muted)
    case .waiting(let addresses):
      Text(Copy.enterAddress).lineSpacing(3)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 12) { addressLine(addresses) }
        VStack(alignment: .leading, spacing: 8) { addressLine(addresses) }
      }
      Text(Copy.network).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
    case .verify(let code), .approved(let code):
      Text(verbatim: "\(code.prefix(4))  \(code.suffix(4))")
        .font(.system(size: TextSize.display, weight: .medium).monospacedDigit())
        .lineLimit(1).minimumScaleFactor(0.8)
        .privacySensitive()
        .accessibilityLabel(code.map(String.init).joined(separator: " "))
      Text(step == .verify(code) ? Copy.consent : Copy.approved).lineSpacing(3)
    case .stopped(let failure):
      Text(failure.message).foregroundStyle(Palette.attention)
    case .paired:
      EmptyView()
    }
  }

  @ViewBuilder private func addressLine(_ addresses: [String]) -> some View {
    let current = address.flatMap { addresses.firstIndex(of: $0) } ?? 0
    Text(verbatim: addresses[current])
      .font(.system(size: TextSize.heading, weight: .medium).monospacedDigit())
      .lineLimit(1).minimumScaleFactor(0.8)
      .privacySensitive()
    if addresses.count > 1 {
      Button(Copy.switchAddress) { address = addresses[(current + 1) % addresses.count] }
        .buttonStyle(.neutral)
    }
  }

  @ViewBuilder private var countdown: some View {
    if let remaining, remaining > 0 {
      Text(Copy.remaining(remaining))
        .font(.system(size: TextSize.caption)).monospacedDigit().foregroundStyle(Palette.muted)
        .accessibilityLabel(DeviceInvitationChoices.countdown(remaining))
        .fixedSize()
    }
  }

  private var actions: some View {
    HStack(spacing: 8) {
      if warning == .cancelFailed {
        Button(L10n.Settings.close, action: close).buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(Copy.retryCancel, action: cancel).buttonStyle(.accent)
      } else {
        Button(L10n.Settings.cancel, action: cancel).buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        if case .verify(let code) = step {
          // No default Return shortcut: approval must be an explicit action on this comparison.
          Button(Copy.approve) { approve(code) }.buttonStyle(.accent).disabled(warning != nil)
        } else if case .stopped = step {
          Button(Copy.restart, action: restart).buttonStyle(.accent)
        }
      }
    }.disabled(busy && step != .opening).fixedSize()
  }
}

private extension WatchPairing.Failure {
  var message: String {
    switch self {
    case .expired: Copy.expired
    case .ended: Copy.ended
    case .unavailable: Copy.unavailable
    case .updateRequired: Copy.updateRequired
    case .noAddress: Copy.noAddress
    case .invalid: Copy.invalid
    }
  }
}

private struct WatchPairedMark: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(\.accessibilityReduceMotion) private var reduced
  @State private var progress = 0.0

  var body: some View {
    EnsoMark(size: 36, duration: 0.72, delay: 0.26, gathersInk: true)
      .overlay {
        if !reduced && !Motion.reduced {
          InkSpecks(progress: progress).fill(accent).frame(width: 28, height: 28)
            .offset(y: 8)
            .onAppear { withAnimation(.linear(duration: 0.55).delay(0.84)) { progress = 1 } }
        }
      }
      .accessibilityHidden(true)
  }
}
