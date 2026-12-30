import CollectorCore
import AppKit
import SwiftUI
import enum CollectorCore.ViewerFormat
import enum CollectorCore.ViewerTime

private func deviceMessage(_ error: Error, fallback: String) -> String {
  UserFacingError.message(for: error, fallback: fallback)
}

/// 设置页读取失败：能让用户处理的照原话说，其他的在原句后补一句原因，并在诊断信息里记下固定类别。
func settingsReadFailure(_ error: Error, fallback: String, section: DiagnosticLog.SettingsSection) -> String {
  let hubError = error as? HubError
  DiagnosticLog.shared.record(.settingsReadFailed(section, reason: (hubError?.reason ?? .other).rawValue))
  if let message = hubError?.displayableServiceMessage { return message }
  let reason: String? = switch hubError?.reason {
  case .unreachable: L10n.Settings.reasonUnreachable
  case .timedOut: L10n.Settings.reasonTimedOut
  case .deviceLink: L10n.Settings.reasonDeviceLink
  case .badResponse: L10n.Settings.reasonBadResponse
  case .server: L10n.Settings.reasonServer
  case .other, nil: nil
  }
  return reason.map { L10n.Settings.unavailable(fallback, because: $0) } ?? UserFacingError.message(for: error, fallback: fallback)
}

struct DeviceSettingsSection: View {
  @Environment(\.viewerAccent) private var accent
  static let scrollAnchor = "settings.devices"
  private struct Session: Identifiable {
    let id = UUID()
    let invitation: DeviceInvitation
    let expires: Date
    let role: DeviceSettings.Role
    let platform: String
    let previousDevices: Set<String>
    let qr: CGImage?
  }

  var relaySettings: RelaySettings? = nil
  /// 读到设备列表后告诉设备页，用来决定要不要列出 Tailscale 和中转信箱。
  var onLoad: (DeviceSettings?) -> Void = { _ in }

  @Environment(ViewerStore.self) private var store
  @State private var settings: DeviceSettings?
  @State private var readRevision = 0
  @State private var needsUpdate = false
  @State private var showPermissions = false
  @State private var busy = false
  @State private var error: String?
  @State private var sheetError: String?
  @State private var session: Session?
  @State private var sheetOpen = false
  @State private var connectedDevice: String?
  @State private var copied = false
  @State private var renaming: RenameTarget?
  private struct RenameTarget: Identifiable {
    let device: DeviceSettings.Device
    let binding: HubBinding.Route
    var id: String { device.id }
  }
  @State private var deviceToRemove: DeviceSettings.Device?
  @State private var demotion: Demotion?
  private struct Demotion { let device: DeviceSettings.Device; let role: DeviceSettings.Role }
  @State private var step = DeviceInvitationChoices.Step.type

  private var relayEnabled: Bool? { relaySettings.map { $0.mode == .custom } }
  private var watchBinding: HubBinding.Route? {
    guard store.canManageBackend, !store.isRemoteBackend, store.remoteBackend?.frozen != true,
          store.remoteBackend?.recovering != true else { return nil }
    return store.api.watchPairingBinding
  }
  private func relayPending(for deviceId: String) -> Int {
    guard relaySettings?.mode == .custom else { return 0 }
    return relaySettings?.devices.first { $0.device == deviceId }?.pending ?? 0
  }

  var body: some View {
    let activeSession = session
    let names = settings?.displayNames ?? [:]
    let binding = watchBinding
    Section {
      if showPermissions {
        // Keep every device and its current access visible while comparing permissions.
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 230), spacing: 24, alignment: .topLeading)],
                  alignment: .leading, spacing: 16) {
          ForEach(L10n.Settings.devicePermissionNotes, id: \.title) { section in
            SettingsExplanation(title: section.title, text: section.detail)
          }
        }
        .padding(.vertical, 8)
      }
      if needsUpdate {
        SettingsMessage(text: L10n.Settings.updateBackendForDevices, warning: false)
      } else {
        if let settings {
          ForEach(settings.displayedDevices.filter { $0.platform != "watch" || binding != nil }) { device in
            DeviceSettingsRow(device: device, label: names[device.id] ?? device.name, isCurrent: device.id == settings.currentDeviceId,
                              relayPending: relayPending(for: device.id)) { role in
              // 远程不能升回管理：取消管理权限前先确认，其他改动直接生效。
              if device.role == .admin && role != .admin { demotion = Demotion(device: device, role: role) }
              else { changeRole(device, role) }
            } rename: {
              guard let binding = store.api.currentBinding else { error = L10n.Settings.devicesUnavailable; return }
              renaming = RenameTarget(device: device, binding: binding)
            } remove: {
              deviceToRemove = device
            }
            .disabled(busy)
          }
        }
        if let error {
          SettingsMessage(text: error)
          if settings == nil {
            Button(L10n.Settings.retry) {
              store.noteDiagnosticButton(.retry)
              Task { await reload() }
            }.disabled(busy)
          }
        } else if settings == nil {
          Text(L10n.Settings.loadingDevices).foregroundStyle(Palette.muted)
        }
      }
    } header: {
      HStack(spacing: 4) {
        Text(L10n.Settings.devicePermissions)
        Button { showPermissions.toggle() } label: {
          PhIcon("info", fill: showPermissions, size: 16)
            .foregroundStyle(showPermissions ? accent : Palette.muted)
            .frame(width: 22, height: 22).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.Settings.aboutSetting(L10n.Settings.devicePermissions))
        .accessibilityValue(showPermissions ? L10n.Settings.expanded : L10n.Settings.collapsed)
        .help(L10n.Settings.aboutSetting(L10n.Settings.devicePermissions))
      }
      .id(Self.scrollAnchor)
    }
    .onChange(of: binding) {
      if renaming?.device.platform == "watch" { renaming = nil }
      if deviceToRemove?.platform == "watch" { deviceToRemove = nil }
    }
    // 换后台时整页根视图也会重建（resetForBindingChange）；这里再把本组状态清干净，免得旧后台的弹窗或配对留下来。
    .task(id: store.remoteBackend?.context.binding.route) {
      settings = nil; error = nil; needsUpdate = false; deviceToRemove = nil; demotion = nil; renaming = nil
      copied = false; step = .type
      closeSheet()
      await reload()
      while !Task.isCancelled {
        await WindowVisibility.pause(.seconds(5))
        guard !Task.isCancelled, !busy, !sheetOpen, renaming == nil else { continue }
        await loadSettings(preserveExistingOnFailure: true)
      }
    }
    // 用 presenting：点按钮时 isPresented 先置 false 清掉 demotion，按钮里再读 @State 就是 nil。
    .alert(demotion.map { L10n.Settings.removeAdminQuestion(names[$0.device.id] ?? $0.device.name) } ?? "", isPresented: Binding(
      get: { demotion != nil },
      set: { if !$0 { demotion = nil } }
    ), presenting: demotion) { pending in
      Button(L10n.Settings.cancel, role: .cancel) {}
      Button(L10n.Settings.changeRole(pending.role.title), role: .destructive) { changeRole(pending.device, pending.role) }
    } message: { _ in
      Text(L10n.Settings.demoteDeviceNote)
    }
    .alert(deviceToRemove.map { L10n.Settings.removeDeviceQuestion(names[$0.id] ?? $0.name) } ?? "", isPresented: Binding(
      get: { deviceToRemove != nil },
      set: { if !$0 { deviceToRemove = nil } }
    ), presenting: deviceToRemove) { device in
      Button(L10n.Settings.cancel, role: .cancel) {}
      Button(L10n.Settings.remove, role: .destructive) {
        if device.platform == "watch", binding == nil || binding != watchBinding { return }
        store.noteDiagnosticButton(.disconnect)
        Task { await mutate(failure: L10n.Settings.removeDeviceFailed) {
          try await store.api.removeDevice(device.id, on: device.platform == "watch" ? binding : nil)
        } }
      }
    } message: { _ in
      Text(L10n.Settings.removeDeviceNote)
    }
    .sheet(item: $renaming) { target in
      RenameDeviceSheet(device: target.device) { name in
        guard store.canManageBackend else { throw HubError.invalidBinding }
        try await store.api.renameDevice(target.id, name: name, on: target.binding)
        await reload()
      }
    }
    .sheet(isPresented: $sheetOpen, onDismiss: closeSheet) {
      if let activeSession {
        pairingSheet(activeSession)
          .task(id: activeSession.id) { await waitForDevice(activeSession) }
          .interactiveDismissDisabled()
      } else {
        // Existing watches stay manageable. New watch invitations wait for the watch app.
        DeviceInvitationChoices(step: step, busy: busy, error: sheetError, selectWatch: nil) {
          // 桌面端只接收管理邀请，配好后可以在列表里改为查看。
          step = .confirmAdmin
          sheetError = nil
        } invite: { role, platform in
          store.noteDiagnosticButton(.pair)
          Task { await createInvitation(role, platform: platform) }
        } cancel: {
          closeSheet()
        } back: {
          step = .type
          sheetError = nil
        }
        .interactiveDismissDisabled(busy)
      }
    }
    .tint(accent)
    Section {
      if settings != nil, !needsUpdate {
        SettingsLinkRow(title: L10n.Settings.addDevice, icon: "plus") {
          step = .type
          sheetOpen = true
        }
        .disabled(busy)
      }
      if let model = store.remoteBackend, model.canUseInviteLink {
        SettingsLinkRow(title: L10n.Settings.useInviteLink, icon: "link") {
          // 从向导返回后再进来，保留已粘贴的链接。
          if model.step == nil { model.start() }
          store.path.append(.settings(.backend))
        }
        .disabled(model.busy || busy)
      }
    }
  }

  private func pairingSheet(_ session: Session) -> some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(L10n.Settings.addDevice).font(.system(size: TextSize.title, weight: .semibold))
      if let connectedDevice {
        Text(L10n.Settings.deviceConnected(connectedDevice))
      } else {
        TimelineView(.periodic(from: .now, by: 1)) { timeline in
          let remaining = max(0, Int(ceil(session.expires.timeIntervalSince(timeline.date))))
          VStack(alignment: .leading, spacing: 12) {
            if remaining > 0 {
              if session.platform == "mac" {
                Text(L10n.Settings.computerInviteNote)
                  .fixedSize(horizontal: false, vertical: true)
              } else if let qr = session.qr {
                Image(decorative: qr, scale: 1)
                  .interpolation(.none)
                  .accessibilityHidden(true)
                  .frame(maxWidth: .infinity)
                Text(L10n.Settings.scanQRCode)
                  .fixedSize(horizontal: false, vertical: true)
              } else {
                Text(L10n.Settings.qrCodeUnavailable)
              }
              if let relayEnabled {
                Text(relayEnabled ? L10n.Settings.inviteRelayEnabledNote : L10n.Settings.inviteDirectNote)
                  .font(.system(size: TextSize.caption))
                  .foregroundStyle(Palette.muted)
                  .fixedSize(horizontal: false, vertical: true)
              }
              HStack {
                Button(copied ? L10n.Settings.copied : L10n.Settings.copyInviteLink) { copyInvitation(session) }
                  .buttonStyle(.neutral).disabled(busy)
                  .accessibilityHint(L10n.Settings.inviteLink)
                Spacer()
                Text(DeviceInvitationChoices.countdown(remaining))
                  .font(.system(size: TextSize.caption))
                  .monospacedDigit()
                  .foregroundStyle(Palette.muted)
              }
            } else {
              Text(L10n.Settings.inviteExpired)
              Button(L10n.Settings.generateAgain) { Task { await createInvitation(session.role, platform: session.platform) } }
                .buttonStyle(.neutral).disabled(busy)
            }
          }
        }
        if let sheetError { SettingsMessage(text: sheetError) }
        HStack {
          Spacer()
          Button(L10n.Settings.cancel) { Task { await cancelInvitation() } }
            .buttonStyle(.neutral).keyboardShortcut(.cancelAction)
            .disabled(busy)
        }
      }
    }
    .font(.system(size: TextSize.body))
    .padding(24)
    .frame(width: 380)
  }

  private func reload() async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    await loadSettings()
  }

  private func loadSettings(preserveExistingOnFailure: Bool = false) async {
    guard store.canManageBackend, !Task.isCancelled else { return }
    // A poll started before a save must not overwrite the subsequent read.
    readRevision += 1
    let revision = readRevision
    do {
      let result = try await store.api.deviceSettings()
      guard !Task.isCancelled, revision == readRevision, store.canManageBackend else { return }
      settings = result
      needsUpdate = result == nil
      error = nil
      if let result { store.adoptDeviceNames(result) }
      onLoad(result)
      store.onDeviceSettingsUpdate?(result, nil)
    } catch is CancellationError {
    } catch {
      guard !Task.isCancelled, revision == readRevision, store.canManageBackend else { return }
      if !preserveExistingOnFailure { settings = nil }
      self.error = settingsReadFailure(error, fallback: L10n.Settings.devicesUnavailable, section: .devices)
    }
  }

  private func createInvitation(_ role: DeviceSettings.Role, platform: String) async {
    guard !busy, store.canManageBackend else { return }
    busy = true
    defer { busy = false }
    error = nil
    sheetError = nil
    do {
      // 创建前重新取基准，已有设备不能被当成这次配对的结果。
      guard let before = try await store.api.deviceSettings() else {
        needsUpdate = true
        closeSheet()
        store.onDeviceSettingsUpdate?(nil, nil)
        return
      }
      settings = before
      guard store.canManageBackend else { return }
      let invitation = try await store.api.createDeviceInvitation(role: role.rawValue)
      guard let expires = ViewerTime.parse(invitation.expiresAt) else {
        throw HubError(message: L10n.Settings.invalidInviteExpiry, status: 0)
      }
      let active = Session(invitation: invitation, expires: expires, role: role, platform: platform,
                           previousDevices: Set(before.devices.map(\.id)), qr: platform == "android" ? invitation.qrCode() : nil)
      copied = false
      session = active
      sheetOpen = true
    } catch {
      let message = deviceMessage(error, fallback: L10n.Settings.createInviteFailed)
      if sheetOpen { sheetError = message }
      else { self.error = message }
    }
  }

  private func waitForDevice(_ active: Session) async {
    // 第一次读打开邀请后的监听状态，之后只用两秒轮询确认配对结果。
    var updateDiscovery = true
    while !Task.isCancelled && store.canManageBackend {
      if !busy {
        do {
          let result = try await store.api.deviceSettings()
          guard !Task.isCancelled, session?.id == active.id else { return }
          if !busy {
            guard let result else {
              needsUpdate = true
              store.onDeviceSettingsUpdate?(nil, nil)
              closeSheet()
              return
            }
            settings = result
            if updateDiscovery {
              let sameInvitation = result.pairing.flatMap { ViewerTime.parse($0.expiresAt) } == active.expires
              let hubId = sameInvitation ? active.invitation.hubId : nil
              store.onDeviceSettingsUpdate?(result, hubId)
              updateDiscovery = false
            }
            // 兼容精度只到整秒的配对时间。
            let duration: TimeInterval = active.role == .admin ? 300 : 600
            let issuedAt = Date(timeIntervalSince1970: floor(active.expires.timeIntervalSince1970) - duration)
            if result.pairing == nil, let device = result.displayedDevices.first(where: {
              let platformMatches = active.platform == "mac"
                ? ($0.platform == "mac" || $0.platform == "windows")
                : $0.platform == active.platform
              return !active.previousDevices.contains($0.id) && $0.role == active.role &&
                platformMatches &&
                (ViewerTime.parse($0.pairedAt) ?? .distantPast) >= issuedAt
            }) {
              store.onDeviceSettingsUpdate?(result, nil)
              connectedDevice = result.displayNames[device.id] ?? device.name
              try await Task.sleep(for: .milliseconds(1500))
              if session?.id == active.id { closeSheet() }
              return
            }
          }
        } catch is CancellationError {
          return
        } catch {
          if (error as? HubError)?.needsAction == true {
            sheetError = UserFacingError.message(for: error, fallback: L10n.Settings.devicesUnavailable)
            return
          }
          // 连接暂时中断时，保留邀请并在下一轮再检查。
        }
      }
      do { try await Task.sleep(for: .seconds(2)) } catch { return }
    }
  }

  private func cancelInvitation() async {
    guard !busy, store.canManageBackend, connectedDevice == nil else { return }
    busy = true
    defer { busy = false }
    sheetError = nil
    do {
      try await store.api.cancelDeviceInvitation()
      closeSheet()
      await loadSettings()
    } catch {
      // 过期后服务端可能已清掉邀请，此时仍可退出弹窗。
      if let session, session.expires <= Date() {
        closeSheet()
        await loadSettings()
      } else {
        sheetError = deviceMessage(error, fallback: L10n.Settings.cancelInviteFailed)
      }
    }
  }

  private func changeRole(_ device: DeviceSettings.Device, _ role: DeviceSettings.Role) {
    Task { await mutate(failure: L10n.Settings.changeDeviceRoleFailed) {
      try await store.api.updateDeviceRole(device.id, change: device.roleChange(role))
    } }
  }

  private func mutate(failure: String, operation: () async throws -> Void) async {
    guard !busy, store.canManageBackend else { return }
    busy = true
    defer { busy = false }
    error = nil
    do {
      try await operation()
      await loadSettings()
    } catch {
      self.error = deviceMessage(error, fallback: failure)
    }
  }

  private func closeSheet() {
    sheetOpen = false
    session = nil
    connectedDevice = nil
    sheetError = nil
  }

  private func copyInvitation(_ session: Session) {
    guard session.expires > Date() else { return }
    let clipboard = NSPasteboard.general
    let invitation = NSPasteboardItem()
    invitation.setString(session.invitation.uri, forType: .string)
    // 一次性配对码不进入 Tacit 的剪贴板记录。
    invitation.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
    clipboard.clearContents()
    copied = clipboard.writeObjects([invitation])
    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
  }
}

struct DeviceSettingsRow: View {
  let device: DeviceSettings.Device
  let label: String
  let isCurrent: Bool
  var relayPending: Int = 0
  let changeRole: (DeviceSettings.Role) -> Void
  let rename: () -> Void
  let remove: () -> Void

  private var roles: [DeviceSettings.Role] { device.offeredRoles(isCurrent: isCurrent) }
  private var canRemove: Bool { device.canRemove(isCurrent: isCurrent) }

  var body: some View {
    let lastConnection = device.lastSeen.flatMap(ViewerTime.parse).map {
      L10n.Settings.lastConnection(ViewerFormat.relative($0))
    } ?? L10n.Settings.noRecentConnection
    HStack(spacing: 8) {
      Image(systemName: device.platform == "watch" ? "applewatch" : device.platform == "android" ? "iphone" : device.platform == "windows" ? "desktopcomputer" : "laptopcomputer")
        .frame(width: 20).foregroundStyle(Palette.muted).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 8) {
          Text(label).lineLimit(1).help(label)
          if isCurrent {
            Text(L10n.Settings.thisDevice).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
          }
        }
        if !isCurrent {
          Text(device.platform != "watch" && device.updateRequired == true
            ? L10n.text(zh: "同步已暂停，请更新手机上的 Tacit", en: "Sync paused. Update Tacit on your phone.")
            : lastConnection).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
        }
        if device.platform != "watch", relayPending > 0 {
          Text(L10n.Settings.deviceRelayPending(relayPending))
            .font(.system(size: TextSize.caption))
            .monospacedDigit()
            .foregroundStyle(Palette.muted)
        }
      }
      Spacer(minLength: 8)
      if device.platform == "watch" {
        Text(L10n.Settings.Watch.receiveOnly).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
          .help(L10n.Settings.Watch.purpose)
      } else if let currentRole = device.displayRole {
        if roles.isEmpty {
          Text(currentRole.title).foregroundStyle(Palette.muted)
        } else {
          Menu {
            roleOptions(currentRole)
          } label: {
            Text(currentRole.title)
          }
          .fixedSize()
          .help(currentRole.summary)
          .accessibilityLabel("\(label) · \(L10n.Settings.devicePermissions)")
          .accessibilityValue(currentRole.title)
        }
      }
      Menu {
        nameAndRemovalActions
      } label: {
        Image(systemName: "ellipsis")
      }
      .menuStyle(.borderlessButton)
      .menuIndicator(.hidden)
      .fixedSize()
      .foregroundStyle(Palette.muted)
      .accessibilityLabel(L10n.Settings.deviceActions(label))
    }
    .font(.system(size: TextSize.body))
    .contentShape(Rectangle())
    .contextMenu { actions() }
  }

  @ViewBuilder private func roleOptions(_ current: DeviceSettings.Role) -> some View {
    Button {} label: {
      Label(current.title, systemImage: "checkmark")
      Text(current.summary)
    }
    .disabled(true)
    ForEach(roles, id: \.self) { role in
      Button { changeRole(role) } label: {
        Text(role.title)
        Text(role.summary)
      }
    }
  }

  @ViewBuilder private func actions() -> some View {
    ForEach(roles, id: \.self) { role in
      Button { changeRole(role) } label: {
        Text(L10n.Settings.changeRole(role.title))
        if !role.summary.isEmpty { Text(role.summary) }
      }
    }
    if !roles.isEmpty { Divider() }
    nameAndRemovalActions
  }

  @ViewBuilder private var nameAndRemovalActions: some View {
    Button(L10n.rename, action: rename)
    if canRemove {
      Divider()
      Button(L10n.Settings.remove, role: .destructive, action: remove)
    }
  }
}

struct RenameDeviceSheet: View {
  @Environment(\.dismiss) private var dismiss
  @FocusState private var focused: Bool
  @State private var name: String
  @State private var saving = false
  @State private var error: String?
  private let original: String
  private let save: (String) async throws -> Void

  init(device: DeviceSettings.Device, save: @escaping (String) async throws -> Void) {
    _name = State(initialValue: device.name)
    original = device.name
    self.save = save
  }

  var body: some View {
    let value = DeviceSettings.normalizedName(name)
    VStack(alignment: .leading, spacing: 12) {
      Text(L10n.Settings.renameDevice).font(.system(size: TextSize.title, weight: .semibold))
      TextField(L10n.Settings.deviceDisplayName, text: $name)
        .accessibilityLabel(L10n.Settings.deviceDisplayName).focused($focused)
        .onSubmit { submit(value) }
      if value == nil { Text(L10n.Settings.invalidDeviceName).foregroundStyle(Palette.muted) }
      if let error { Text(error).foregroundStyle(Palette.attention) }
      HStack {
        Spacer()
        Button(L10n.Settings.cancel) { dismiss() }.buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        Button(L10n.Settings.save) { submit(value) }
          .buttonStyle(.accent).keyboardShortcut(.defaultAction)
          .disabled(value == nil || value == original).disabledWhileComposing()
      }
    }
    .font(.system(size: TextSize.body)).padding(24).frame(width: 400)
    .awaitingSave(saving)
    .onAppear { focused = true }
    .onChange(of: name) { _, _ in error = nil }
  }

  private func submit(_ value: String?) {
    guard !saving, let value, value != original else { return }
    saving = true
    Task {
      defer { saving = false }
      do {
        try await save(value)
        dismiss()
      } catch {
        self.error = deviceMessage(error, fallback: L10n.Settings.renameDeviceFailed)
      }
    }
  }
}

struct DeviceInvitationChoices: View {
  @Environment(\.viewerAccent) private var accent
  enum Step { case type, confirmAdmin }

  let step: Step
  let busy: Bool
  let error: String?
  var selectWatch: (() -> Void)? = nil
  let selectMac: () -> Void
  let invite: (DeviceSettings.Role, String) -> Void
  let cancel: () -> Void
  let back: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text(title).font(.system(size: TextSize.title, weight: .semibold))
      if step == .type {
        VStack(spacing: 0) {
          choice("iphone", L10n.Settings.phone, L10n.Settings.addPhoneNote) { invite(.view, "android") }
          if let selectWatch {
            Divider().padding(.horizontal, 12)
            choice("applewatch", L10n.Settings.Watch.name, L10n.Settings.Watch.purpose, action: selectWatch)
          }
          Divider().padding(.horizontal, 12)
          choice("laptopcomputer", L10n.Settings.anotherComputer, L10n.Settings.addComputerNote, action: selectMac)
        }
        .settingsGroup().disabled(busy)
      } else if step == .confirmAdmin {
        Text(L10n.Settings.grantComputerAdminNote)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let error { SettingsMessage(text: error) }
      HStack(spacing: 8) {
        if step != .type { Button(L10n.Settings.back, action: back).buttonStyle(.neutral) }
        Spacer()
        Button(L10n.Settings.cancel, action: cancel).buttonStyle(.neutral).keyboardShortcut(.cancelAction)
        if step == .confirmAdmin {
          Button(L10n.Settings.generateInvite) { invite(.admin, "mac") }
            .buttonStyle(.accent).keyboardShortcut(.defaultAction)
        }
      }
      .disabled(busy)
    }
    .font(.system(size: TextSize.body))
    .padding(24).frame(width: 380)
    .tint(accent)
  }

  private func choice(_ icon: String, _ title: String, _ note: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: icon).font(.system(size: 17)).foregroundStyle(Palette.muted).frame(width: 24)
        VStack(alignment: .leading, spacing: 4) {
          Text(title)
          Text(note).font(.system(size: TextSize.caption)).foregroundStyle(Palette.muted)
        }
        Spacer(minLength: 0)
        PhIcon("caret-right", size: 12).foregroundStyle(Palette.muted)
      }
      .padding(12).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  static func countdown(_ remaining: Int) -> String {
    let (minutes, seconds) = max(0, remaining).quotientAndRemainder(dividingBy: 60)
    return L10n.Settings.inviteCountdown(minutes: minutes, seconds: seconds)
  }

  private var title: String {
    switch step {
    case .type: L10n.Settings.addDevice
    case .confirmAdmin: L10n.Settings.grantAdminQuestion
    }
  }
}
