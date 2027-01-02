import AppKit
import CollectorCore
import SwiftUI

/// Project the Mac switch coordinator's current step. A command is issued only
/// if the same step is still visible and the native model still permits it.
/// Neither the invitation nor a destination URL is taken from a JS command.
@MainActor final class MacReaderService {
  typealias Object = MacReader.Object
  private var last: NSDictionary?
  private var version = 0
  private var active = false

  func reset() {
    last = nil
    version += 1
  }

  func run(_ command: String, _ args: Object, reader: MacReader) async throws -> Any? {
    let store = reader.store
    let model = store.remoteBackend
    let epoch = reader.contentEpoch
    func check() throws {
      try Task.checkCancellation()
      guard reader.binding == store.api.currentBinding, reader.surface != nil, epoch == reader.contentEpoch,
            !WindowVisibility.sessionLocked, model === store.remoteBackend else { throw NSHFailure.changed }
    }
    try check()
    switch command {
    case "waiting_records": return store.capture.queue
    case "offline_hub_port", "set_offline_hub_port":
      guard reader.binding?.remote == nil, let app = store.controls as? AppDelegate else { throw NSHFailure.denied }
      let config = app.config
      let locked = !config.allowsLocalHub || config.fixedPort != nil || ProcessInfo.processInfo.environment["RA_PORT"] != nil
        || AppSetup.activity == .running
      if command == "offline_hub_port" { return ["port": config.hubURL.port ?? 47823, "locked": locked] as Object }
      guard !locked, let value = args["port"] as? Int, (1024...65535).contains(value), !active else { throw NSHFailure.denied }
      active = true
      defer { active = false }
      guard !(await AppSetup.isReachable(config.hubURL)) else { throw NSHFailure.changed }
      try check()
      try await app.prepareBackendAgain(port: value)
      return nil
    case "mac_service_page":
      if let model, !active && !model.busy {
        model.refreshContext()
        await model.restoreReplacement()
        try check()
      }
      let current = Page(store).data
      if last != current as NSDictionary { last = current as NSDictionary; version += 1 }
      return current.merging(["revision": version]) { _, v in v }
    case "mac_service_action":
      let page = Page(store)
      guard !active, let id = args["action"] as? String, let action = page.actions[id],
            version == args["revision"] as? Int, last == page.data as NSDictionary else { throw NSHFailure.changed }
      // Make actions single-use, including confirmation of a prepared switch.
      active = true
      reset()
      defer { active = false }
      await action()
      return nil
    default: throw NSHFailure.invalid
    }
  }

  struct StatusLine {
    var title: String?
    var text: String
    var warning = false
  }

  static func statusLines(_ status: RemoteBackendStatus?) -> [StatusLine] {
    typealias T = L10n.Settings
    var lines = [StatusLine]()
    func row(_ title: String, _ text: String) { lines.append(StatusLine(title: title, text: text)) }
    func note(_ text: String?, warning: Bool = false) {
      if let text { lines.append(StatusLine(text: text, warning: warning)) }
    }
    if let notice = status?.modelSetupNotice { note(notice) }
    else if let progress = status?.modelProgress { row(T.summarize, progress) }
    else {
      switch status?.distill.state {
      case .working: break
      case .waiting: row(T.summarize, T.awaitingFirstSummary)
      case .failing(let reason): note(T.modelFailure(reason, fallback: T.summaryFailure), warning: true)
      case nil: row(T.summarize, T.temporarilyUnavailable)
      }
    }
    if let date = status?.distill.lastOkAt.flatMap(ViewerTime.parse) { row(T.latestSummary, Fmt.dateTime(date)) }
    note(status?.timezoneNotice, warning: true)
    return lines
  }

  @MainActor final class Page {
    typealias T = L10n.Settings
    private var rows = [Object]()
    private var backup = [Object]()
    private var local = true
    var data: Object { ["local": local, "rows": rows, "backup": backup] }
    private(set) var actions = [String: @MainActor () async -> Void]()

    private func row(_ title: String, _ detail: String? = nil, warning: Bool = false) {
      var item: Object = ["type": "row", "title": title, "warning": warning]
      item["detail"] = detail
      rows.append(item)
    }
    private func note(_ detail: String?, warning: Bool = false) {
      if let detail { rows.append(["type": "note", "title": detail, "warning": warning]) }
    }
    private func count(_ title: String, _ amount: Int?, hideZero: Bool = false, warning: Bool = false) {
      if hideZero && amount == 0 { return }
      row(title, amount.map { T.recordCount($0, chineseUsesSystemLocale: true) } ?? T.notCounted, warning: warning)
    }
    private func button(_ id: String, _ label: String, _ enabled: Bool, style: String = "normal",
                        title: String = "", action: @escaping @MainActor () async -> Void) {
      if enabled { actions[id] = action }
      rows.append(["type": "action", "title": title, "label": label, "id": id, "enabled": enabled, "style": style])
    }

    init(_ store: ViewerStore) {
      guard let model = store.remoteBackend else {
        local = store.api.currentBinding?.remote == nil
        return
      }
      let enabled = !model.busy
      local = !model.isRemote && model.step == nil
      if model.isRemote {
        row(model.onlineTitle, (model.channel ?? model.unconfirmedChannel)?.title ?? model.context.link?.hubName)
      } else if local && model.canUseInviteLink {
        button("connect", T.connectEllipsis, enabled, title: T.remoteBackendRow) { model.start() }
      }
      if model.context.returning {
        note(T.returnInterrupted, warning: true)
        button("cancel-return", T.cancelReturn, enabled) { await model.cancelInterruptedReturn() }
      } else if model.recovering {
        note(model.recoveryMessage, warning: true)
        if model.context.rePairing == .recovery(canCancel: true) {
          button("cancel-pair", T.cancelRePairing, model.canCancelRePairing) { await model.cancelRePairing() }
        }
        button("resume", T.resumeSwitch, enabled, style: "primary") { await model.recover() }
      } else if model.frozen && !model.repairing {
        note(T.remoteCannotVerifyMac, warning: true)
        rows.append(["type": "address", "title": T.directAddress])
        button("authenticate", T.restoreConnection, model.canReauthenticate) { await model.reauthenticate() }
        button("repair", T.rePair, enabled, style: "primary") { model.start(repairing: true) }
        if model.busy { note(T.verifyingOriginalConnection) }
      } else if let step = model.step {
        wizard(step, model, store)
        if !model.repairing { note(model.directNotice) }
      } else {
        for link in model.context.retained {
          // Do not accept a user-supplied address for an existing pairing.
          button("retained-" + link.hub_id, T.reconnect(link.hubName ?? T.remoteBackend), enabled) {
            await model.reconnect(link)
          }
        }
        if model.isRemote { button("connect", T.connectRemote, enabled) { model.start() } }
        if model.busy { note(T.checkingConnection) }
      }
      if let notice = model.cleanupNotice {
        note(notice, warning: true)
        button("dismiss", T.gotIt, enabled) { await model.dismissCleanup() }
      }
      note(model.error, warning: true)
      if model.isRemote, let info = model.backup, info.recovery != .emptyLocalBackend {
        let controls = rows
        rows = []
        row(T.backupDate, Fmt.dateTime(info.frozenAt))
        row(T.storageUsed, ByteCountFormatter.string(fromByteCount: info.bytes, countStyle: .file))
        count(T.privateRecords, info.privateCount)
        count(T.notUploaded, info.unuploadedCount)
        row(T.lastReconciled, info.lastReconciledAt.map(Fmt.dateTime) ?? T.notReconciled)
        button("remove-local", T.deleteLocalBackupEllipsis, model.canDelete, style: "danger") { model.confirmDelete = true }
        note(model.backupBlock)
        backup = rows
        rows = controls
      }
    }

    private func wizard(_ step: RemoteBackendSettingsModel.Step, _ model: RemoteBackendSettingsModel, _ store: ViewerStore) {
      let enabled = !model.busy
      if model.repairing { row(step == .target ? step.title : T.rePair) }
      else if step != .remote { row(step.title, step.rawValue <= 3 ? T.setupStep(step.rawValue) : nil) }
      switch step {
      case .choose:
        rows.append(["type": "invitation", "title": T.inviteLink])
        if let invite = model.invitation {
          row(T.serviceName, invite.hubName)
          for origin in invite.addresses { row(T.address, origin.absoluteString) }
          row(T.expires, Fmt.dateTime(invite.expiresAt))
        }
        if model.offerManualAddress { rows.append(["type": "address", "title": T.directAddress]) }
        if model.busy { note(model.checkingMessage) }
        button("cancel", T.cancel, enabled) { await model.cancel() }
        button("check", model.offerManualAddress ? T.retry : T.checkConnection, model.canCheck, style: "primary") {
          if model.offerManualAddress { store.noteDiagnosticButton(.retry) }
          await model.checkConnection()
        }
      case .target:
        if let target = model.target {
          row(T.serviceName, target.name ?? T.remoteBackend)
          row(T.connectionType, target.channel.title)
          note(model.replacementNotice, warning: true)
        } else { note(T.confirmedRemoteUnavailable, warning: true) }
        button("cancel", model.replacementExpired ? T.back : T.cancel, enabled) {
          if model.replacementExpired { model.start(repairing: true) } else { await model.cancel() }
        }
        if model.target != nil {
          button("continue", model.repairing ? T.rePair : T.continueAction, model.canConfirmTarget, style: "primary") {
            if model.repairing {
              store.noteDiagnosticButton(.pair)
              await model.commitReplacement()
            } else { await model.loadSwitchPreview() }
          }
        }
      case .confirm:
        guard let preview = model.preview else { return }
        count(T.readyToUpload, preview.history.total)
        count(T.privateRecordsStayLocal, preview.history.privateCount)
        row(T.backupLocation, preview.path)
        if !preview.phones.isEmpty {
          for phone in preview.phones { row(phone.name) }
          rows.append(["type": "toggle", "title": T.confirmRePairDevices, "id": "phones",
                       "enabled": enabled, "on": model.phonesConfirmed])
          if enabled { actions["phones"] = { model.phonesConfirmed.toggle() } }
        }
        button("cancel", T.cancel, enabled) { await model.cancel() }
        button("switch", T.switchBackend, model.canConfirm, style: "primary") {
          store.noteDiagnosticButton(.pair)
          await model.commit()
        }
      case .sync, .remote:
        let saving = step == .sync
        if saving {
          if let progress = model.progress, let total = progress.total {
            row(T.confirmedRecords(progress.confirmed, total: total))
          } else { note(T.countingHistory) }
          if let progress = model.progress {
            count(T.alreadyPresent, progress.alreadyPresent, hideZero: true)
            count(T.skipped, progress.skipped, hideZero: true)
            count(T.needsAttention, progress.needsAttention, hideZero: true, warning: model.pendingAttention != nil)
          }
        }
        count(saving ? T.newRecordsWaitingToSave : T.waitingToSave, store.capture.queue, hideZero: true)
        if saving { note(model.importNotice) }
        else {
          if let pending = model.pendingAttention { count(T.needsAttention, pending, warning: true) }
          remoteStatus(model.status)
        }
        button("details", T.detailedStatus, true) { model.showDetails = true }
        if saving {
          button("pause", model.progress?.isPaused == true ? T.resumeSync : T.pauseSync, model.canChangePause) {
            await model.changePause()
          }
        } else {
          button("models", T.setUpModels, model.canManageBackend && enabled) { store.openModelSettings() }
        }
        button("return", T.switchBack, model.canReturn) { await model.loadReturnPreview() }
      }
    }

    private func remoteStatus(_ status: RemoteBackendStatus?) {
      for line in MacReaderService.statusLines(status) {
        if let title = line.title { row(title, line.text) }
        else { note(line.text, warning: line.warning) }
      }
    }
  }
}

/// Keep pairing credentials in the existing Swift model. The adjacent NSH
/// rows receive validation state and service metadata, never the pasted URI.
struct MacServiceField: View {
  @Environment(ViewerStore.self) private var store
  @Bindable var model: RemoteBackendSettingsModel
  let invitation: Bool

  var body: some View {
    Group {
      if invitation {
        SecureField(L10n.Settings.inviteLink, text: $model.invitationText, prompt: Text(L10n.Settings.pasteInvite))
          .onChange(of: model.invitationText) { _, _ in store.nativeReader?.send("mac-service-change") }
      } else {
        TextField(L10n.Settings.directAddress, text: $model.manualAddress, prompt: Text(verbatim: "https://tacit.example.com"))
          .onChange(of: model.manualAddress) { _, _ in store.nativeReader?.send("mac-service-change") }
      }
    }
    .labelsHidden().textFieldStyle(.roundedBorder).disabled(model.busy)
    .onSubmit {
      if model.step == .choose, model.canCheck {
        if model.offerManualAddress { store.noteDiagnosticButton(.retry) }
        Task {
          await model.checkConnection()
          store.nativeReader?.send("mac-service-change")
        }
      }
    }
  }
}

struct BackendPresentation: ViewModifier {
  let store: ViewerStore

  func body(content: Content) -> some View {
    let model = store.remoteBackend
    content
      .sheet(isPresented: Binding(get: { model?.showDetails == true }, set: { model?.showDetails = $0 })) {
        if let model { RemoteBackendDetails(model: model) { model.showDetails = false } }
      }
      .sheet(isPresented: Binding(get: { model?.returnPreview != nil }, set: { if !$0 { model?.returnPreview = nil } })) {
        if let model, let preview = model.returnPreview {
          RemoteBackendConfirmation(action: .switchBack(preview), cancel: { model.returnPreview = nil },
                                    confirm: {
                                      store.noteDiagnosticButton(.disconnect)
                                      Task { await model.switchBack() }
                                    }, busy: model.switchingBack)
        }
      }
      .sheet(isPresented: Binding(get: { model?.confirmDelete == true }, set: { model?.confirmDelete = $0 })) {
        if let model {
          RemoteBackendConfirmation(action: .deleteBackup, cancel: { model.confirmDelete = false },
                                    confirm: { Task { await model.deleteBackup() } }, busy: model.busy)
        }
      }
  }
}
