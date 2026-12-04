import SwiftUI
import Observation
import enum CollectorCore.L10n
import enum CollectorCore.ViewerTime
import enum CollectorCore.ViewerFormat
import enum CollectorCore.UserFacingError
import struct CollectorCore.HubError
import struct CollectorCore.HubBinding

struct TimelineSecurityEvent: Decodable, Identifiable {
  enum Action: String, Decodable {
    case managementPairing = "pair.complete"
    case roleChange = "device.role_change"
    case modelKeyChange = "key.set"
  }

  let id: String
  let action: Action
  let at: String?

  var occurredAt: Date? { at.flatMap(ViewerTime.parse) }

  var message: String {
    switch action {
    case .managementPairing: L10n.managingDeviceConnected
    case .roleChange: L10n.devicePermissionsChanged
    case .modelKeyChange: L10n.modelKeyChanged
    }
  }
}

@MainActor @Observable final class TimelineSecurityEventState {
  private(set) var events: [TimelineSecurityEvent] = []
  private(set) var acknowledging = false
  private(set) var error: String?
  // A successful read of this admin-only feed confirms the current device can manage this Hub.
  private(set) var adminBinding: HubBinding.Route?
  private var revision = 0

  func refresh(using api: HubAPI) async {
    let current = api.currentBinding
    if let previous = adminBinding, previous != current {
      adminBinding = nil
      events = []
      error = nil
    }
    guard !acknowledging, let binding = current else { return }
    let requestRevision = revision
    do {
      let pending = try await api.pendingSecurityEvents(on: binding)
      guard !Task.isCancelled, requestRevision == revision else { return }
      events = pending
      adminBinding = binding
    } catch {
      guard !Task.isCancelled, requestRevision == revision, api.currentBinding == binding else { return }
      // A missed poll says nothing about this binding's last confirmed role.
      guard let problem = error as? HubError, [401, 403, 404].contains(problem.status) else { return }
      adminBinding = nil
      events = []
      self.error = nil
    }
  }

  func acknowledge(_ event: TimelineSecurityEvent, using api: HubAPI) async {
    guard !acknowledging else { return }
    acknowledging = true
    revision += 1
    error = nil
    defer { acknowledging = false }
    do {
      try await api.acknowledgeSecurityEvent(event.id)
      events.removeAll { $0.id == event.id }
    } catch let problem as HubError where problem.status == 404 {
      // The audit retention window may have expired since the line was shown.
      events.removeAll { $0.id == event.id }
    } catch {
      self.error = UserFacingError.message(for: error, fallback: L10n.acknowledgeFailed)
    }
  }
}

struct TimelineSecurityEventLine: View {
  @Environment(\.viewerAccent) private var accent
  let event: TimelineSecurityEvent
  let openDevices: () -> Void
  let acknowledge: () -> Void

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "checkmark.shield").frame(width: 14).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(event.message)
        if let time = event.occurredAt {
          Text("\(ViewerFormat.date(time)) \(ViewerFormat.clock(time))")
            .font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
        }
      }
      Spacer(minLength: 8)
      Button(L10n.viewDevices, action: openDevices).buttonStyle(.accentLink).fixedSize()
      Button(L10n.gotIt, action: acknowledge).buttonStyle(.accentLink).fixedSize()
    }
    .font(.system(size: TextSize.body))
    .foregroundStyle(accent)
    .padding(.vertical, 4)
  }
}
