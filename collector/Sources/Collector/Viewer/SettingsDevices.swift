import SwiftUI
import CollectorCore

/// 设置 › 设备：设备列表和“添加设备”；Tailscale 和中转信箱只在用得上时出现；连着远端后台时写明是哪个。
struct DevicesSettingsView: View {
  @Environment(\.viewerAccent) private var accent
  @Environment(ViewerStore.self) private var store
  @State private var relay: RelaySettings?
  @State private var relayFailed = false
  @State private var otherDevices = 0

  private var relayProblem: Bool {
    relayFailed || relay.map { $0.mode == .custom && L10n.Settings.relayConnection($0) != nil } == true
  }

  var body: some View {
    ScrollViewReader { proxy in
      SettingsForm {
        if store.canManageBackend {
          DeviceSettingsSection(relaySettings: relay) { settings in
            otherDevices = settings.map { s in s.displayedDevices.filter { $0.id != s.currentDeviceId }.count } ?? 0
          }
        }
        if RelaySectionVisibility.shows(canManage: store.canManageBackend, otherDevices: otherDevices,
                                        relay: relay, relayProblem: relayProblem) {
          RelaySettingsSection { if let latest = $0 { relay = latest } }
        }
        if let model = store.remoteBackend, model.isRemote {
          Section {
            SettingsLinkRow(title: L10n.Settings.currentBackend, icon: "devices", value: model.context.link?.hubName ?? L10n.Settings.remoteBackend) {
              store.path.append(.settings(.backend))
            }
          }
        }
      }
      .onChange(of: store.focusDeviceList && store.canManageBackend, initial: true) { _, requested in
        guard requested else { return }
        proxy.scrollTo(DeviceSettingsSection.scrollAnchor, anchor: .top)
        store.focusDeviceList = false
      }
    }
    .tint(accent)
    .task(id: store.remoteBackend?.context.binding.route) {
      relay = nil; relayFailed = false; otherDevices = 0
      while !Task.isCancelled {
        if store.canManageBackend {
          do {
            relay = try await store.api.relaySettings()
            relayFailed = false
          } catch is CancellationError {
          } catch {
            relayFailed = true
          }
        }
        await WindowVisibility.pause(.seconds(5))
      }
    }
  }
}
