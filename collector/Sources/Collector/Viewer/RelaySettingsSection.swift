import SwiftUI
import CollectorCore

struct RelaySettingsSection: View {
  @Environment(\.viewerAccent) private var accent
  private enum Action: Equatable { case test, save, disable }
  private enum MailboxChoice: Hashable {
    case officialSync, selfHostedSync

    var label: String {
      switch self {
      case .officialSync: L10n.Settings.officialSync
      case .selfHostedSync: L10n.Settings.selfHostedSync
      }
    }
  }

  var onUpdate: (RelaySettings?) -> Void = { _ in }
  @Environment(ViewerStore.self) private var store
  @State private var settings: RelaySettings?
  @State private var showTailscale = false
  @State private var editing = false
  // nil 时显示后台服务保存的地址，开始编辑后只有用户操作才能清掉草稿。
  @State private var draftAddress: String?
  @State private var draftChoice: MailboxChoice?
  @State private var code = ""
  @State private var action: Action?
  @State private var configurationRevision = 0
  @State private var confirmDisable = false
  @State private var refreshError: String?
  @State private var actionError: String?
  @State private var testPassed = false

  var body: some View {
    Section(L10n.Settings.crossNetworkConnections) {
      SettingsRow("Tailscale") {
        Button(showTailscale ? L10n.Settings.hideConnectionInstructions : L10n.Settings.tailscaleSetup) {
          showTailscale.toggle()
        }
        .accessibilityValue(showTailscale ? L10n.Settings.expanded : L10n.Settings.collapsed)
      }
      if showTailscale {
        SettingsMessage(text: L10n.Settings.tailscaleInstructions, warning: false)
      }
      if store.canManageBackend {
        SettingsRow {
          HStack(spacing: 8) {
            if let settings {
              let configured = settings.mode == .custom
              if settings.syncPending == true {
                Text(L10n.Settings.syncPending).foregroundStyle(Palette.muted)
              } else if configured {
                Text(settings.sync == true ? savedChoice.label : L10n.Settings.relayConfigured)
                  .foregroundStyle(Palette.muted)
              }
              Button(editing ? L10n.Settings.hideMailboxSettings : (configured || settings.syncPending == true) ? L10n.Settings.editRelay : L10n.Settings.setUpEllipsis) {
                editing.toggle()
              }
              .accessibilityValue(editing ? L10n.Settings.expanded : L10n.Settings.collapsed)
            } else if refreshError == nil {
              Text(L10n.Settings.loadingRelaySettings).foregroundStyle(Palette.muted)
            }
          }
        } label: {
          HStack(spacing: 4) {
            Text(L10n.Settings.relayMailbox)
            SettingsHelp(topic: L10n.Settings.relayMailbox, text: L10n.Settings.relayNote)
          }
        }
        if let settings {
          if editing {
            syncFields
            if settings.mode == .custom {
              relayStatistics(settings)
            }
            if settings.mode == .custom || settings.syncPending == true {
              Button(L10n.Settings.disableRelay, role: .destructive) { confirmDisable = true }
                .disabled(action != nil)
            }
          }
          if settings.mode == .custom, let connection = L10n.Settings.relayConnection(settings) {
            SettingsMessage(text: connection)
          }
          if let retirement = L10n.Settings.relayRetirement(settings) {
            SettingsMessage(text: retirement, warning: false)
          }
        }
        if let refreshError { SettingsMessage(text: refreshError) }
        if let actionError { SettingsMessage(text: actionError) }
        if testPassed { SettingsMessage(text: L10n.Settings.relayTestPassed, warning: false) }
      }
    }
    .tint(accent)
    .onChange(of: address) {
      actionError = nil
      testPassed = false
    }
    .onChange(of: code) { actionError = nil }
    .alert(L10n.Settings.disableRelayQuestion, isPresented: $confirmDisable) {
      Button(L10n.Settings.cancel, role: .cancel) {}
      Button(L10n.Settings.disableRelay, role: .destructive) { Task { await perform(.disable) } }
    } message: {
      Text(L10n.Settings.disableRelayNote)
    }
    .task(id: store.remoteBackend?.context.binding.route) {
      // 开通码属于旧后台，换后台时清掉；递增版本让旧请求的结果不再写回。
      settings = nil; onUpdate(nil); draftAddress = nil; draftChoice = nil; code = ""; confirmDisable = false; editing = false
      refreshError = nil; actionError = nil; testPassed = false; configurationRevision += 1
      while !Task.isCancelled {
        await refresh()
        await WindowVisibility.pause(.seconds(5))
      }
    }
  }

  @ViewBuilder private func relayStatistics(_ settings: RelaySettings) -> some View {
    if let savedAddress = settings.url, savedAddress != address {
      SettingsRow(L10n.Settings.currentAddress) {
        Text(verbatim: savedAddress).foregroundStyle(Palette.muted)
          .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      }
    }
    if let lastFetch = L10n.Settings.relayLastFetch(settings) {
      SettingsRow(L10n.Settings.lastMailboxFetch) { Text(lastFetch).monospacedDigit().foregroundStyle(Palette.muted) }
    }
    if let usage = L10n.Settings.relayUsage(settings) {
      SettingsRow(L10n.Settings.mailboxRequestsToday) {
        Text(usage.text).monospacedDigit().foregroundStyle(usage.limited ? Palette.attention : Palette.muted)
      }
    }
    if let pending = L10n.Settings.relayPending(settings) {
      SettingsRow(L10n.Settings.awaitingRetrieval) { Text(pending).monospacedDigit().foregroundStyle(Palette.muted) }
    }
  }

  private var savedChoice: MailboxChoice {
    settings?.usesSelfHostedSync == true ? .selfHostedSync : .officialSync
  }

  private var choice: MailboxChoice { draftChoice ?? savedChoice }
  private var address: String {
    if choice == .officialSync { return RelaySettings.officialSyncURL }
    return draftAddress ?? (savedChoice == .officialSync ? "" : settings?.url ?? "")
  }

  private var hasChanges: Bool {
    choice != savedChoice || (choice == .selfHostedSync && address != (settings?.url ?? "")) || !code.isEmpty
  }

  private var syncFields: some View {
    Group {
      SettingsRow(L10n.Settings.relayMailboxMode) {
        Picker(L10n.Settings.relayMailboxMode, selection: Binding(get: { choice }, set: { selected in
          draftChoice = selected
          code = ""
          actionError = nil
          testPassed = false
        })) {
          Text(MailboxChoice.officialSync.label).tag(MailboxChoice.officialSync)
          Text(MailboxChoice.selfHostedSync.label).tag(MailboxChoice.selfHostedSync)
        }
        .labelsHidden().pickerStyle(.menu)
      }
      if choice != .officialSync {
        SettingsRow(L10n.Settings.relayAddress) {
          TextField(L10n.Settings.relayAddress, text: Binding(get: { address }, set: { draftAddress = $0 }),
                    prompt: Text("https://"))
            .labelsHidden().textFieldStyle(.roundedBorder).frame(maxWidth: 380)
        }
        SettingsRow(L10n.Settings.activationCode) {
          SecureField(L10n.Settings.activationCode, text: Binding(get: { code }, set: editCode), prompt: Text(L10n.Settings.optionalField))
            .labelsHidden().textFieldStyle(.roundedBorder).frame(maxWidth: 380)
        }
      }
      SettingsMessage(text: L10n.Settings.syncPrivacy, warning: false)
      HStack(spacing: 8) {
        Spacer()
        if settings?.mode == .custom && hasChanges {
          Button(L10n.Settings.revertChanges) {
            draftChoice = nil
            draftAddress = nil
            code = ""
            actionError = nil
            testPassed = false
          }
        }
        Button(action == .test ? L10n.Settings.testing : L10n.Settings.testConnection) { Task { await perform(.test) } }
        if settings?.sync != true || hasChanges || action == .save {
          Button(action == .save ? L10n.Settings.saving : L10n.Settings.save) {
            Task { await perform(.save) }
          }
        }
      }
    }
    .disabled(action != nil)
  }

  private func editCode(_ value: String) {
    // 输入开通码时也固定地址，避免刷新把同一份草稿带到别的信箱。
    if choice != .officialSync && draftAddress == nil && !value.isEmpty { draftAddress = address }
    code = value
  }

  private func refresh() async {
    guard store.canManageBackend, !Task.isCancelled, action != .save, action != .disable else { return }
    let revision = configurationRevision
    do {
      let updated = try await store.api.relaySettings()
      guard !Task.isCancelled, revision == configurationRevision else { return }
      settings = updated
      onUpdate(updated)
      refreshError = nil
    } catch is CancellationError {
    } catch {
      guard !Task.isCancelled, revision == configurationRevision else { return }
      refreshError = settingsReadFailure(error, fallback: L10n.Settings.relaySettingsUnavailable, section: .relay)
    }
  }

  private func perform(_ operation: Action) async {
    guard store.canManageBackend, action == nil else { return }
    action = operation
    actionError = nil
    testPassed = false
    defer { action = nil }
    do {
      let updated: RelaySettings
      let started: Int
      if operation == .disable {
        configurationRevision += 1
        started = configurationRevision
        updated = try await store.api.disableRelay()
      } else {
        guard let validatedAddress = RelaySettingsText.validatedAddress(address) else {
          actionError = L10n.Settings.invalidRelayAddress
          return
        }
        if operation == .test {
          let result = try await store.api.testRelay(address: validatedAddress)
          testPassed = result.tacitRelay == 1 && result.tacitSync == 1
          if !testPassed { actionError = L10n.Settings.relayFailure(400) }
          return
        }
        configurationRevision += 1
        started = configurationRevision
        let selected = choice
        updated = try await store.api.saveRelay(address: selected == .officialSync ? nil : validatedAddress, code: code)
        if updated.sync != true { throw HubError(status: 0, kind: .badResponse) }
      }
      // 等待期间换了后台，结果属于旧后台，不写回。
      guard started == configurationRevision else { return }
      settings = updated
      onUpdate(updated)
      draftChoice = nil
      draftAddress = nil
      code = ""
      refreshError = nil
    } catch is CancellationError {
    } catch {
      let hubError = error as? HubError
      if let hubError, hubError.status > 0 {
        actionError = hubError.displayableServiceMessage ?? L10n.Settings.relayFailure(hubError.status)
      } else {
        actionError = UserFacingError.message(for: error, fallback: L10n.Settings.relayFailure(hubError?.status))
      }
    }
  }
}
