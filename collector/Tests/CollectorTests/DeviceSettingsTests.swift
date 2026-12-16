import AppKit
@testable import CollectorCore
import SwiftUI
import Testing
@testable import Collector

private func device(_ id: String, _ name: String, _ platform: String, _ role: DeviceSettings.Role) -> DeviceSettings.Device {
  .init(id: id, name: name, platform: platform, pairedAt: "2026-11-23T08:00:00Z",
        lastSeen: LocalTime.iso(Date.now.addingTimeInterval(-300)), records: 0, pendingChanges: 0, role: role)
}

private func fixture() -> DeviceSettings {
  .init(hubId: nil, lan: .init(open: false, port: 47824, addrs: []), pairing: nil, devices: [
    device("android-demo", "随身手机", "android", .collect),
    device("mac-studio", "书房的 Mac", "mac", .view),
    device("win-desktop", "台式机", "windows", .admin),
    device("agent-demo", "Tacit AI", "agent", .agent),
    device("mac-local", "我的 Mac", "mac", .admin),
  ], currentDeviceId: "mac-local")
}

@Test func deviceListMovesCurrentMacFirstAndOmitsAgent() {
  let settings = fixture()
  #expect(settings.displayedDevices.map(\.id) == ["mac-local", "android-demo", "mac-studio", "win-desktop"])
}

@Test func deviceActionsFollowPlatformAndRoleAndProtectCurrentMac() {
  let cases: [(String, DeviceSettings.Role, [DeviceSettings.Role], Bool)] = [
    ("mac", .admin, [.view, .collect], true),
    ("mac", .view, [.collect], true),
    ("mac", .collect, [.view], true),
    ("mac", .agent, [], false),
    ("windows", .admin, [.view, .collect], true),
    ("windows", .view, [.collect], true),
    ("windows", .collect, [.view], true),
    ("windows", .agent, [], false),
    ("android", .collect, [.view], true),
    ("android", .view, [.collect], true),
    ("android", .admin, [], true),
    ("android", .agent, [], false),
    ("agent", .agent, [], false),
  ]
  for (platform, role, expected, removable) in cases {
    let row = device("device-fixture", "合成设备", platform, role)
    #expect(row.offeredRoles(isCurrent: false) == expected)
    #expect(row.canRemove(isCurrent: false) == removable)
    #expect(row.offeredRoles(isCurrent: true).isEmpty)
    #expect(!row.canRemove(isCurrent: true))
  }
}

@Test(ChineseUITrait()) func deviceActionsPreserveHubConflictAndForbiddenMessages() async {
  let messages = ["devices.remove": HubError(message: "不能移除最后一台管理设备", status: 409),
                  "devices.role.update": HubError(message: "手机只能使用采集权限", status: 403)]
  let api = HubAPI(base: { URL(string: "http://unused.test")! }, token: { nil }, deviceAction: { op, _, _, _ in
    let reply = try #require(messages[op])
    throw AdaptiveViewerDataSource.mapDeviceError(.operationError(op: op, status: reply.status, message: reply.message))
  })
  let actions: [(HubError, () async throws -> Void)] = [
    (messages["devices.remove"]!, { try await api.removeDevice("mac-fixture") }),
    (messages["devices.role.update"]!, { try await api.updateDeviceRole("mac-fixture", change: ["role": "view"]) }),
  ]
  for (expected, action) in actions {
    do {
      try await action()
      Issue.record("应保留后台服务的操作错误")
    } catch {
      #expect((error as? HubError)?.status == expected.status)
      #expect((error as? HubError)?.needsAction == true)
      #expect(UserFacingError.message(for: error, fallback: "fallback") == expected.message)
    }
  }
}

@MainActor @Test(ChineseUITrait()) func viewingDevicesKeepsDatedSecurityEventUntilAcknowledged() async throws {
  let at = "2026-11-23T16:25:00.000Z"
  let event = TimelineSecurityEvent(id: "fixture-event", action: .modelKeyChange, at: at)
  let api = HubAPI(base: { URL(string: "http://unused.test")! }, token: { nil }, deviceAction: { op, fields, _, _ in
    switch op {
    case "settings.security-events.list":
      let body: [String: DeviceJSON] = ["events": .array([.object(["id": .string(event.id), "action": .string("key.set"), "at": .string(at)])])]
      return try .init(status: 200, body: body, bodyData: JSONEncoder().encode(body))
    case "settings.security-events.ack":
      #expect(fields == ["id": .string(event.id)])
      return .init(status: 200, body: [:], bodyData: Data())
    default:
      Issue.record("意外的设备操作")
      throw CancellationError()
    }
  })
  let state = TimelineSecurityEventState()
  await state.refresh(using: api)
  #expect(state.events.map(\.message) == ["另一台设备修改了 AI 模型的密钥"])
  let pending = try #require(state.events.first)
  #expect(pending.occurredAt == ViewerTime.parse(at))
  let store = ViewerStore(api: api, device: "mac-fixture", controls: nil)
  let storedGroup = UserDefaults.standard.object(forKey: "settings.group")
  defer { UserDefaults.standard.set(storedGroup, forKey: "settings.group") }
  store.showDeviceSettings()
  #expect(store.section == .settings && store.focusDeviceList)
  #expect(UserDefaults.standard.string(forKey: "settings.group") == SettingsGroup.devices.rawValue)
  #expect(state.events.map(\.id) == [event.id])
  await state.acknowledge(pending, using: api)
  #expect(state.events.isEmpty)
}

@MainActor @Test func renderDeviceSettingsSnapshots() throws {
  let output = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent(".build/ui-snapshots")
  try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

  for scheme: ColorScheme in [.light, .dark] {
    let variant = scheme == .light ? "light" : "dark"
    func render(_ name: String, _ content: some View) throws {
      let renderer = ImageRenderer(content: content.environment(\.colorScheme, scheme))
      renderer.scale = 2
      let appearance = try #require(NSAppearance(named: scheme == .light ? .aqua : .darkAqua))
      var image: CGImage?
      appearance.performAsCurrentDrawingAppearance { image = renderer.cgImage }
      let bitmap = NSBitmapImageRep(cgImage: try #require(image))
      let data = try #require(bitmap.representation(using: .png, properties: [:]))
      try data.write(to: output.appendingPathComponent("\(name)-\(variant).png"))
    }

    func settingsList(withRelayPending: Bool) -> some View {
      let settings = fixture()
      return VStack(alignment: .leading, spacing: 10) {
        Text("设备").font(.system(size: TextSize.title, weight: .semibold))
        VStack(spacing: 8) {
          ForEach(settings.displayedDevices) { row in
            DeviceSettingsRow(device: row, isCurrent: row.id == settings.currentDeviceId,
                              relayPending: withRelayPending && row.id == "android-demo" ? 2 : 0,
                              changeRole: { _ in }, remove: {})
            Divider()
          }
          Button("添加设备") {}.frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12).card()
      }
      .font(.system(size: TextSize.body))
      .padding(20).frame(width: 520)
      .background(Palette.paper)
      .tint(Palette.accent)
    }

    func invitation(_ step: DeviceInvitationChoices.Step) -> some View {
      DeviceInvitationChoices(step: step, busy: false, error: nil, selectMac: {},
                              invite: { _, _ in }, cancel: {}, back: {})
        .background(Palette.paperRaised)
    }

    try render("device-list", settingsList(withRelayPending: false))
    try render("device-actions", settingsList(withRelayPending: true))
    try render("add-device", invitation(.type))
    try render("confirm-admin", invitation(.confirmAdmin))
    try render("security-event", TimelineSecurityEventLine(
      event: .init(id: "fixture-event", action: .modelKeyChange, at: "2026-11-23T16:25:00Z"), openDevices: {}, acknowledge: {}
    ).padding(20).frame(width: 620).background(Palette.paper))
  }
}

@Test func deviceRolesExposeSummariesAndHelpCoversAllThreeLevels() {
  for language: AppLanguage in [.zh, .en] {
    AppLanguage.$scopedLanguage.withValue(language) {
      let note = L10n.Settings.devicesNote
      for role: DeviceSettings.Role in [.collect, .view, .admin] {
        #expect(!role.summary.isEmpty)
        #expect(note.contains(role.title))
      }
    }
  }
}

@Test(ChineseUITrait(), arguments: [(-5, "剩余 0 秒"), (45, "剩余 45 秒"), (60, "剩余 1 分钟"), (300, "剩余 5 分钟"), (305, "剩余 5 分 5 秒")])
func deviceInvitationCountdown(_ seconds: Int, _ expected: String) {
  #expect(DeviceInvitationChoices.countdown(seconds) == expected)
}

// 回归：朋友装好后“设备”“中转信箱”只显示“暂时无法读取”，看不出是连不上、超时还是加密连接没建好。
@Test func settingsReadFailureNamesTheReasonButKeepsActionableMessages() {
  AppLanguage.$scopedLanguage.withValue(.zh) {
    let link = HubError(message: L10n.deviceConnectionUnavailable, status: 0, kind: .deviceLink)
    #expect(settingsReadFailure(link, fallback: L10n.Settings.devicesUnavailable, section: .devices)
      == "暂时无法读取设备：这台 Mac 和后台之间的加密连接还没建好。")
    let slow = HubError(message: L10n.serviceTimedOut, status: 0, kind: .timedOut)
    #expect(settingsReadFailure(slow, fallback: L10n.Settings.relaySettingsUnavailable, section: .relay)
      == "暂时无法读取信箱设置：后台服务没有响应，可能正忙。")
    #expect(settingsReadFailure(HubError(serviceMessage: "请求失败（500）", status: 500), fallback: L10n.Settings.devicesUnavailable, section: .devices)
      == "暂时无法读取设备：后台服务出错了。")
    #expect(settingsReadFailure(HubError(serviceMessage: "当前设备权限不足", status: 403), fallback: L10n.Settings.devicesUnavailable, section: .devices)
      == "当前设备权限不足")
    #expect(settingsReadFailure(CancellationError(), fallback: L10n.Settings.devicesUnavailable, section: .devices)
      == "暂时无法读取设备。")
  }
  AppLanguage.$scopedLanguage.withValue(.en) {
    let down = HubError(message: L10n.cantReachBackgroundService, status: 0, kind: .unreachable)
    #expect(settingsReadFailure(down, fallback: L10n.Settings.devicesUnavailable, section: .devices)
      == "Can't read devices right now: can't reach the background service.")
  }
}


@Test func invitationAndMailboxGuidanceSupportsWindowsAndDirectConnections() {
  for language: AppLanguage in [.zh, .en] {
    AppLanguage.$scopedLanguage.withValue(language) {
      #expect(L10n.Settings.anotherComputer.contains("Windows"))
      #expect(L10n.Settings.computerInviteNote.contains("Windows"))
      #expect(L10n.Settings.computerInviteNote.contains(L10n.Settings.backendAndConnection))
      #expect(L10n.Settings.devicesNote.contains("Windows"))
      #expect(L10n.Settings.inviteDirectNote.contains("Tailscale"))
      #expect(L10n.Settings.disableRelayNote.contains("Tailscale"))
      #expect(L10n.Settings.tailscaleInstructions.contains("47824"))
      #expect(!L10n.Settings.tailscaleInstructions.contains("47823"))
    }
  }
}

@Test func sharedManagementKeepsViewerRoleAndRequiresAnExplicitGrant() throws {
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/phone-shared-management.json").standardizedFileURL
  let contract = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
  var phone = device("phone", "Phone", "android", .view)
  #expect(phone.offeredRoles(isCurrent: false) == [.collect])
  for key in ["revoke", "grant"] {
    let option = try #require(contract[key] as? [String: Any])
    let json = option.merging(["id": "phone", "platform": "android", "name": "Phone",
                               "paired_at": "2026-12-16T00:00:00Z", "records": 0, "pending_changes": 0]) { value, _ in value }
    let updated = try HubJSON.decoder().decode(DeviceSettings.Device.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(updated.role == .view)
    #expect(updated.displayRole == (key == "revoke" ? .view : .manageShared))
    #expect(!updated.offeredRoles(isCurrent: false).contains(.admin))
    #expect(updated.offeredRoles(isCurrent: true).isEmpty)
    if key == "grant" {
      #expect(phone.offeredRoles(isCurrent: false).contains(.manageShared))
      #expect(NSDictionary(dictionary: phone.roleChange(.manageShared)).isEqual(to: option))
      #expect(updated.offeredRoles(isCurrent: false) == [.view, .collect])
      let revoke = try #require(contract["revoke"] as? [String: Any])
      #expect(NSDictionary(dictionary: updated.roleChange(.view)).isEqual(to: revoke))
    }
    phone = updated
  }
}
