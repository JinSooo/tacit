import AppKit
import SwiftUI
import CollectorCore

/// NSH owns the navigation and view-local state. The existing store remains
/// the target for system menus, deep links, notifications and background work.
struct NSHWorkspace: NSViewRepresentable {
  let store: ViewerStore
  let prepared: MacReader?
  @AppStorage("viewer.sidebarVisible") private var sidebar = true
  @AppStorage(ReadingTextSize.preferenceKey) private var size = "standard"
  @AppStorage(ViewerTheme.preferenceKey) private var accent = "ultramarine"
  @AppStorage(ViewerAppearance.preferenceKey) private var appearance = "system"
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
  @ObservedObject private var language = LanguageStore.shared

  func makeCoordinator() -> MacReader {
    if let prepared, let view = prepared.surface?.view, view.superview == nil {
      if prepared === store.nativeReader, prepared.binding == store.api.currentBinding,
         !WindowVisibility.sessionLocked { return prepared }
      prepared.stop()
    }
    return MacReader(store: store)
  }
  func makeNSView(context: Context) -> NSView {
    context.coordinator.surface?.view ?? context.coordinator.start()
  }
  func updateNSView(_ view: NSView, context: Context) {
    // SwiftUI invalidates the host when Accessibility changes. The panel
    // reads the same live value on its own status updates.
    _ = (reduceTransparency, contrast)
    context.coordinator.update()
  }
  static func dismantleNSView(_ view: NSView, coordinator: MacReader) { coordinator.stop() }
}

@MainActor final class MacReader {
  typealias Object = NSHSurface.Object
  struct Place {
    let binding: HubBinding.Route
    let revision: Int
    let state: Object

    init?(_ source: Object, binding: HubBinding.Route?, revision: Int) {
      guard let binding, let day = source["day"] as? String, TimelineDay.date(day) != nil else { return nil }
      self.binding = binding
      self.revision = revision
      var fields: Object = ["day": day, "detailed": source["detailed"] as? Bool ?? false]
      for key in ["simpleY", "detailY", "recordY", "conversationY"] {
        let offset = source[key] as? Double ?? 0
        fields[key] = offset.isFinite ? max(offset, 0) : 0.0
      }
      // Never put record contents, drafts, searches, local paths or tokens
      // in the window bookmark. This object lives only for this app launch.
      for key in ["id", "block", "selected", "device", "open", "source"] {
        if let value = source[key] as? String, value.utf8.count <= 180 {
          fields[key] = value
        }
      }
      state = fields
    }
  }

  let store: ViewerStore
  private var sequence = 0
  private var ready = false
  private(set) var openingDays: OpeningDays?
  private var holdingCut = false
  private var withdrawal: [String: CheckedContinuation<Void, Error>] = [:]
  private(set) var contentEpoch = 0
  private var awaitingLocation: Object?
  private(set) var surface: NSHSurface?
  private(set) var modal = false
  let audio = MacReaderAudio()
  let storage = MacReaderStorage()
  let service = MacReaderService()
  let plugins = MacReaderPlugins()
  let backup = MacReaderBackup()
  let models = MacReaderModels()
  let transcription = MacReaderTranscription()
  let screen = MacReaderScreen()
  private(set) var title: String?
  var lastMedia: Data?
  var invitation: DeviceInvitation?
  var selectedFolder: ExportSelection?
  var pendingAnswers: [String: Task<Data, Error>] = [:]
  private var lastLocation: Location?
  private var lastPreferences: [String: String] = [:]
  private var lastCapture: CaptureSnapshot?
  private var lastRefresh = 0
  private var lastRevision = 0
  var issuePreview: DiagnosticShare?
  private var shownReads: (day: String, count: Int)?
  private var lastLanguage: AppLanguage?
  let binding: HubBinding.Route?

  init(store: ViewerStore) {
    self.store = store
    binding = store.api.currentBinding
  }

  private weak var panel: MacStatusContent?

  func start(panel: MacStatusContent? = nil, opening: Bool = false) -> NSView {
    self.panel = panel
    if panel == nil { store.nativeReader = self }
    let here = Location(store)
    lastLocation = here
    if panel == nil, let binding, !WindowVisibility.sessionLocked,
       here.json["page"] as? String == "timeline", store.remoteBackend?.frozen != true,
       store.remoteBackend?.recovering != true {
      openingDays = OpeningDays(day: here.day, binding: binding, revision: store.revision,
                                refresh: store.contentRefresh) { [api = store.api] path in
        try await api.request(path, expectedBinding: binding)
      }
    }
    lastCapture = store.capture
    lastRefresh = store.contentRefresh
    lastRevision = store.revision
    lastLanguage = AppLanguage.current
    lastPreferences = preferences
    var params: Object = ["mac": true, "panel": panel != nil, "preferences": lastPreferences, "location": here.json,
                          "appearance": ViewerAppearance.saved(in: store.preferences).rawValue]
    // Give the first render its immutable configuration immediately. No
    // window, live JS runtime or record bodies are kept warm after close.
    var local = localSettings()
    local["firstWeekday"] = Calendar.current.firstWeekday - 1
    params["startup"] = ["local": local, "status": status(), "locked": WindowVisibility.sessionLocked,
                         "openingDay": opening && openingDays != nil] as Object
    if panel == nil, let place = store.nativePlace, place.binding == binding, place.revision == store.revision {
      params["place"] = place.state
    }
    let next = NSHSurface(params: params, control: { [weak self] in
      self?.control($0) ?? AnyView(EmptyView())
    }, handler: { [weak self] command, args in
      guard let self, self.surface != nil else { throw NSHFailure.cancelled }
      return try await self.perform(command, args)
    })
    surface = next
    return next.view
  }

  func stop() {
    if store.nativeReader === self { store.nativeReader = nil }
    clearTransientState()
    surface?.stop()
    surface = nil
    for ticket in Array(withdrawal.keys) { acknowledge(ticket) }
  }

  /// The engine owns draft and share text as well as the visible transcript.
  /// Do not acknowledge a cut to storage until the old scene is gone. An
  /// unresponsive window must fail closed and leave recovery to the coordinator.
  func withdrawForCut() async throws {
    guard surface != nil else { return }
    clearTransientState()
    guard withdrawal.isEmpty else { throw NSHFailure.unavailable }
    holdingCut = true
    contentEpoch += 1
    send("reader-visibility", ["visible": false, "sessionLocked": true, "gainedFocus": false])
    let ticket = UUID().uuidString
    let timer = Task { @MainActor [weak self] in
      do { try await Task.sleep(for: .seconds(3)) } catch { return }
      self?.withdrawal.removeValue(forKey: ticket)?.resume(throwing: NSHFailure.unavailable)
    }
    defer { timer.cancel() }
    try await withCheckedThrowingContinuation { continuation in
      withdrawal[ticket] = continuation
      send("segment-cut-withdraw", ["all": true, "roots": [String](), "origins": [String](), "ticket": ticket] as Object)
    }
    try Task.checkCancellation()
  }

  func resumeAfterCut() {
    guard holdingCut else { return }
    holdingCut = false
    withdraw()
    visibility(gained: true)
  }

  private func acknowledge(_ ticket: String) {
    withdrawal.removeValue(forKey: ticket)?.resume()
  }

  func send(_ name: String, _ content: Any = NSNull()) { surface?.send(name, content) }

  func visibility(gained: Bool) {
    let locked = WindowVisibility.sessionLocked
    if !WindowVisibility.visible || locked { audio.stop() }
    if holdingCut { return }
    // AppKit sends key/occlusion events as the window is created. The
    // mac_ready handshake publishes the final state after the initial reads
    // are mounted. A lock must still withdraw the surface immediately.
    if !ready && !locked { return }
    send("reader-visibility", ["visible": WindowVisibility.visible && !locked, "sessionLocked": locked, "gainedFocus": gained])
  }

  private func clearTransientState() {
    openingDays?.cancel()
    openingDays = nil
    issuePreview = nil
    audio.clear()
    storage.reset()
    service.reset()
    plugins.clear(store)
    backup.clear()
    models.clear()
    transcription.dismiss()
    screen.clear()
    pendingAnswers.values.forEach { $0.cancel() }
    pendingAnswers.removeAll()
    invitation = nil
    selectedFolder = nil
    lastMedia = nil
  }

  func withdraw() {
    clearTransientState()
    lastRevision = store.revision
    contentEpoch += 1
    send("mac-refresh", ["remove": true, "epoch": contentEpoch] as Object)
  }

  func navigate(_ target: Object) {
    openingDays?.cancel()
    sequence += 1
    var message = target
    message["sequence"] = sequence
    lastLocation = Location(store)
    if ready { send("mac-location", message) }
    else { awaitingLocation = message }
  }

  /// Compare the observed Swift projection to the last state acknowledged
  /// by this engine. An acknowledgement must not push a second navigation.
  func update() {
    guard surface != nil else { return }
    if panel == nil { syncMedia() }
    let next = Location(store)
    if panel == nil && next != lastLocation {
      navigate(next.json)
    }
    let values = preferences
    if lastPreferences != values {
      lastPreferences = values
      send("preferences", values)
    }
    if lastRefresh != store.contentRefresh || lastRevision != store.revision {
      let remove = lastRevision != store.revision
      lastRefresh = store.contentRefresh
      lastRevision = store.revision
      if remove { withdraw() }
      else { send("mac-refresh", ["remove": false, "epoch": contentEpoch] as Object) }
    }
    if lastCapture != store.capture || lastLanguage != AppLanguage.current {
      lastCapture = store.capture
      lastLanguage = AppLanguage.current
      send("status-changed", status())
    }
  }

  var preferences: [String: String] {
    let p = store.preferences
    let text = ReadingTextSize(preference: p.string(forKey: ReadingTextSize.preferenceKey))
    var values = [
      "tacit.appearance": ViewerAppearance.saved(in: p).rawValue,
      "mac.glass": String(SystemLook.hasGlass),
      "mac.increaseContrast": String(NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast),
      "mac.reduceTransparency": String(NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency),
      "tacit.textSize": String(Int(text.readingSize)),
      "tacit.accent": ViewerTheme(preference: p.string(forKey: ViewerTheme.preferenceKey)).rawValue,
      "tacit.sidebarCollapsed": String(p.object(forKey: "viewer.sidebarVisible") as? Bool == false),
      "tacit.projects": String(p.object(forKey: "viewer.projectsExpanded") as? Bool != false),
      "tacit.settings.group": store.settingsGroup.rawValue,
      "tacit.setupCollapsedWith": p.string(forKey: "setupChecklist.collapsedWith") ?? "",
      "tacit.firstAgentRead": p.bool(forKey: FirstAgentRead.preferenceKey) ? "1" : "0",
    ]
    if let snoozed = p.object(forKey: BackupReminder.snoozeKey) as? Date {
      values["tacit.backupSnoozedUntil"] = String(Int64(snoozed.timeIntervalSince1970 * 1000))
    }
    // A new NSH runtime is created for each window. The Swift store counts
    // hints once per app launch, even across close/reopen cycles.
    for hint in EditHints.Kind.allCases {
      values["tacit.hint." + hint.rawValue] = store.editHints.shouldShow(hint, hasContent: true) ? "0" : "-1"
    }
    return values
  }

  private func save(_ args: Object) throws {
    let key = args["key"] as? String, value = args["value"] as? String
    let p = store.preferences
    switch key {
    case "tacit.sidebarCollapsed": p.set(value != "true", forKey: "viewer.sidebarVisible")
    case "tacit.projects": p.set(value != "false", forKey: "viewer.projectsExpanded")
    case "tacit.textSize":
      let size = ReadingTextSize.allCases.first { String(Int($0.readingSize)) == (value ?? "15") }
      guard let size else { throw NSHFailure.invalid }
      p.set(size.rawValue, forKey: ReadingTextSize.preferenceKey)
    case "tacit.appearance":
      guard let value, let mode = ViewerAppearance(rawValue: value) else { throw NSHFailure.invalid }
      p.set(mode.rawValue, forKey: ViewerAppearance.preferenceKey)
    case "tacit.backupSnoozedUntil":
      p.set(BackupReminder.snoozed(from: Date()), forKey: BackupReminder.snoozeKey)
    case "tacit.firstAgentRead":
      if value == "1" { store.markFirstAgentReadSeen() }
    case "tacit.setupCollapsedWith":
      let items = (value ?? "").split(separator: "|").filter { ["backend", "microphone", "models"].contains(String($0)) }
      p.set(items.joined(separator: "|"), forKey: "setupChecklist.collapsedWith")
    case "tacit.hint.timeline", "tacit.hint.conversation":
      let kind: EditHints.Kind = key == "tacit.hint.timeline" ? .timeline : .conversation
      if value == "-1" { store.editHints.recordCompletion(kind) }
      else { store.editHints.recordAppearance(kind, visible: true) }
    case "tacit.settings.group":
      if let value, let group = SettingsGroup(rawValue: value) { p.set(group.rawValue, forKey: SettingsGroup.preferenceKey) }
    default: throw NSHFailure.invalid
    }
  }

  private func readState(_ state: Object) {
    guard !WindowVisibility.sessionLocked, (state["epoch"] as? Int ?? 0) == contentEpoch,
          (state["sequence"] as? Int ?? 0) == sequence, panel == nil,
          store.nativeReader === self, binding == store.api.currentBinding else { return }
    if let location = lastLocation, location != Location(store) {
      // A system menu or URL may have arrived while the JS thread was
      // rendering. Don't let that older acknowledgement undo navigation.
      navigate(Location(store).json)
      return
    }
    modal = state["modal"] as? Bool ?? false
    if let group = state["group"] as? String, let selection = SettingsGroup(rawValue: group) {
      if !store.settingsPresented || store.settingsGroup != selection { store.showSettings(selection) }
      let detail = (state["sub"] as? Object).flatMap(Self.systemRoute)
      let path = detail.map { [$0] } ?? []
      if store.path != path { store.path = path }
    } else {
      if store.settingsPresented { store.closeSettings() }
      switch state["base"] as? String {
      case "search": store.section = .search
      case "project":
        if let id = state["project"] as? String { store.section = .project(id) }
      default:
        store.section = .review
        if let key = state["date"] as? String, let date = TimelineDay.date(key) {
          store.reviewDay = Calendar.current.isDateInToday(date) ? nil : date
        }
        store.timelineDensity = state["detailed"] as? Bool == true ? .detailed : .compact
      }
      if let place = state["place"] as? Object {
        store.nativePlace = Place(place, binding: binding, revision: store.revision)
      }
      let page = state["page"] as? String
      let id = state["id"] as? String
      let path: [Route]
      switch page {
      case "record": path = id.map { [.reviewRecord($0)] } ?? []
      case "task": path = id.map { [.threadStory($0)] } ?? []
      default: path = []
      }
      if store.path != path { store.path = path }
      if page != "pending", store.timelinePendingExpanded { store.timelinePendingExpanded = false }
      if store.wantsSearchFocus { store.wantsSearchFocus = false }
      if store.historyFocus != nil { store.historyFocus = nil }
    }
    lastLocation = Location(store)
  }

  struct Location: Equatable {
    let section: Page
    let group: SettingsGroup
    let route: Route?
    let day: String
    let record: String?
    let detailed: Bool
    let query: String
    let find: Bool
    let pending: Bool
    @MainActor init(_ store: ViewerStore) {
      section = store.section
      group = store.settingsGroup
      route = store.path.last
      day = TimelineDay.key(store.reviewDay ?? .now)
      record = store.historyFocus?.record
      detailed = store.timelineDensity == .detailed
      query = store.timelineSearch
      find = store.wantsSearchFocus
      pending = store.timelinePendingExpanded
    }

    var json: Object {
      switch route {
      case .reviewRecord(let id, _): return ["page": "record", "id": id, "date": day, "detailed": detailed]
      case .threadStory(let id), .thread(let id, _): return ["page": "task", "id": id]
      case .project(let id): return ["page": "project", "id": id]
      default: break
      }
      switch section {
      case .review:
        if pending { return ["page": "pending"] }
        var data: Object = ["page": "timeline", "date": day, "detailed": detailed]
        if let record { data["record"] = record }
        return data
      case .search:
        var data: Object = ["page": "search", "find": find]
        if !query.isEmpty { data["query"] = query }
        return data
      case .project(let id): return ["page": "project", "id": id]
      case .settings:
        var data: Object = ["page": "settings", "group": group.rawValue]
        if case .settings(let sub) = route {
          if case .modelTask(let id) = sub { data["sub"] = ["page": "modelTask", "id": id] }
          else { data["sub"] = ["page": String(describing: sub)] }
        }
        if case .source(let id) = route { data["sub"] = ["page": "source", "id": id] }
        if route == .runtime { data["sub"] = ["page": "runLog"] }
        return data
      }
    }
  }

  func control(_ props: Object) -> AnyView {
    let store = store
    let inner: AnyView
    if props["page"] as? String == "frame", let root = frameRoot, let id = props["id"] as? String {
      inner = AnyView(FramePreview(root: root, recordID: id).id(id))
    } else if let page = props["page"] as? String, page == "invitation" || page == "address", let model = store.remoteBackend {
      inner = AnyView(MacServiceField(model: model, invitation: page == "invitation"))
    } else if let page = props["page"] as? String, page.hasPrefix("media") {
      inner = AnyView(mediaControl(props))
    } else {
      inner = AnyView(EmptyView())
    }
    return AnyView(AppLanguageScope {
      ViewerAppearanceScope { inner.environment(store) }
    }.defaultAppStorage(store.preferences))
  }

  func presentRecentDeletion() {
    guard ready, panel == nil, let request = store.recentDeletionRequest else { return }
    defer { store.recentDeletionRequest = nil }
    if request.binding == binding, !WindowVisibility.sessionLocked {
      send("mac-delete-recent", request.binding.generation)
    }
  }

  private var frameRoot: URL? {
    guard !WindowVisibility.sessionLocked, let binding, binding.remote == nil, binding == store.api.currentBinding else { return nil }
    return (store.controls as? AppDelegate)?.config.dataDir
  }

  func perform(_ command: String, _ args: Object) async throws -> Any? {
    if command == "withdrawn", let ticket = args["ticket"] as? String {
      acknowledge(ticket)
      return nil
    }
    if (WindowVisibility.sessionLocked || holdingCut) && !["mac_ready", "reader_state", "set_reader_title", "get_status",
                                          "settings_local", "calendar_week_start", "set_theme"].contains(command) {
      throw NSHFailure.denied
    }
    if let binding, binding != store.api.currentBinding { throw NSHFailure.changed }
    if let panel {
      switch command {
      case "get_status", "settings_local", "calendar_week_start", "app_icon", "set_recording_pause", "reads_shown",
           "mac_request_screen_access", "note_page_reload", "set_theme": break
      case "hub_request":
        guard (args["method"] as? String ?? "GET") == "GET" else { throw NSHFailure.denied }
      default: return try panel.handle(command, args)
      }
    }
    switch command {
    case "authorize_openrouter", "cancel_openrouter", "settings_test_model", "test_openrouter", "save_openrouter":
      return try await models.run(command, args: args, reader: self)
    case "mac_maintenance":
      guard let key = args["task"] as? String,
            let task = ["sync": MaintenanceTask.syncAll, "recent": .reimportRecent, "all": .importAll][key],
            store.capture.jobs[task]?.running != true, store.capture.pluginsAvailable else { throw NSHFailure.denied }
      store.perform(.maintenance(task))
      store.refreshCapture()
      return status()
    case "mac_service_page", "mac_service_action", "waiting_records", "offline_hub_port", "set_offline_hub_port":
      return try await service.run(command, args, reader: self)
    case "settings_linked_recordings":
      guard let app = store.controls as? AppDelegate, let binding, surface != nil,
            store.remoteBackend?.frozen != true, store.remoteBackend?.recovering != true else { throw NSHFailure.denied }
      let request = try LinkedRecordingRequest(args, on: binding)
      let epoch = contentEpoch
      let result = try await app.linkedRecordings.perform(request) { [weak self] secret in
        try Task.checkCancellation()
        guard let self, self.surface?.view.window?.isKeyWindow == true, self.contentEpoch == epoch,
              !WindowVisibility.sessionLocked, self.store.api.currentBinding == binding else { throw NSHFailure.changed }
        return KeyBackup.copySecret(secret)
      }
      // Locking and withdrawing a reader can leave the same backend connected.
      guard surface != nil, contentEpoch == epoch, !WindowVisibility.sessionLocked,
            store.api.currentBinding == binding else { throw NSHFailure.changed }
      return result
    case "mac_copy_keys", "mac_verify_history", "settings_pick_backup_destination", "settings_create_backup",
         "settings_local_usage", "settings_local_space", "settings_idle_models", "settings_remove_idle_model":
      return try await storage.run(command, args: args, reader: self)
    case "mac_media_choose", "mac_media_action": return try await mediaAction(command, args)
    case "get_status": return status()
    case "settings_local": return localSettings()
    case "calendar_week_start": return Calendar.current.firstWeekday - 1
    case "app_icon": return sourceIcon(args)
    case "open_link": return openLink(args)
    case "reveal_task_path": return reveal(args)
    case "share_text": try share(args)
    case "audio_recovery_day", "audio_recovery_play", "audio_recovery_retry", "mac_audio_available", "mac_audio_play",
         "recording_retention", "set_recording_retention", "passage_audio_available", "passage_audio_play",
         "voice_review", "voice_remember", "remembered_voices", "voice_rename", "voice_forget", "voice_example_play",
         "archive_audio_available", "archive_audio_play",
         "mac_voice_peaks", "voice_sample_play", "control_playback", "audio_voice_resolved",
         "audio_refinement_options", "audio_refinement_start", "audio_refinement_state":
      return try await audio.run(command, args: args, reader: self)
    case "mac_permission": try requestPermission(args["source"] as? String)
    case "audio_microphones": return microphones()
    case "audio_set_microphone": try selectMicrophone(args["setting"] as? String)
    case "audio_open_microphone_settings": try requestPermission("audio")
    case "import_recent_session": return try await importSessions(args)
    case "audio_transcription_status", "audio_transcription_save", "audio_transcription_quality",
         "mac_transcription_key", "audio_transcription_key", "audio_transcription_test":
      return try await transcription.run(command, args, reader: self)
    case "mac_frame_exists":
      guard let root = frameRoot, let id = args["id"] as? String,
            let url = try? FrameVault(root: root).file(id) else { return false }
      return FileManager.default.fileExists(atPath: url.path)
    case "visual_settings": return screen.options(self)
    case "visual_update": return try await screen.update(args, reader: self)
    case "screen_exclusions", "pick_exclusion_app", "set_screen_exclusion":
      return try await screen.exclusionsAction(command, args, reader: self)
    case "diagnostic_button", "refresh_device_discovery", "copy_secret", "agent_open_installer",
         "panel_invalidate_reads", "prepare_backend_again":
      try await systemAction(command, args)
    case "mac_issue", "mac_diagnostics", "diagnostic_open_issue":
      return try await diagnosticAction(command, args)
    case "settings_pick_folder": return try await chooseFolder(args)
    case "settings_import_records", "settings_export_records": return try await useFolder(command, args)
    case "mac_refresh_extensions":
      store.perform(.refreshExtensions)
    case "extension_manage", "extension_run", "extension_pick_path":
      return try await plugins.run(command, args, reader: self)
    case "set_source_enabled", "settings_run_source", "set_session_tool_enabled", "session_tools":
      return try sourceAction(command, args)
    case "settings_language": try changeLanguage(args)
    case "autostart_is_enabled": return store.loginStartup?.enabled == true
    case "autostart_set":
      guard let on = args["enabled"] as? Bool, let startup = store.loginStartup, startup.installed else { throw NSHFailure.unavailable }
      try startup.setEnabled(on)
    case "check_update": return try await checkUpdate()
    case "install_update": store.update.install()
    case "skip_update": store.update.skip()
    case "update_notice":
      let version = args["includeSkipped"] as? Bool == true ? store.update.latest : store.update.available
      return version.map { ["version": $0.version] }
    case "settings_incremental_backup_status", "settings_estimate_backup", "settings_backup_space",
         "settings_archive_status", "settings_archive_enable", "settings_archive_disable", "settings_archive_check",
         "settings_prune_backup", "settings_disconnect_cloud_backup", "settings_disconnect_drive_backup",
         "settings_save_incremental_backup", "settings_pack_backup", "mac_backup_folder", "mac_backup_sheet":
      return try await backup.run(command, args, reader: self)
    case "settings_open_status":
      guard let url = store.api.statusPageURL(section: args["section"] as? String == "usage" ? "usage" : nil)
        else { throw NSHFailure.denied }
      NSWorkspace.shared.open(url)
    case "open_data_folder", "open_logs_folder":
      guard let app = store.controls as? AppDelegate else { throw NSHFailure.unavailable }
      let directory = app.config.dataDir
      NSWorkspace.shared.activateFileViewerSelecting([command == "open_data_folder" ? directory : directory.appendingPathComponent("logs")])
    case "note_page_reload":
      guard let key = args["reason"] as? String, let reason = PageReloadStats.Reason(rawValue: key) else { throw NSHFailure.invalid }
      PageReloads.note(reason)
    case "catch_up_today": return try await catchUp(args)
    case "reads_shown":
      guard let day = args["day"] as? String, let count = args["count"] as? Int,
            args["scope"] as? String == binding.map({ String($0.generation) }) else { return nil }
      defer { shownReads = (day, count) }
      return shownReads?.day == day ? shownReads?.count : nil
    case "set_theme":
      surface?.view.window?.appearance = ViewerAppearance.saved(in: store.preferences).windowAppearance
    case "save_preference": try save(args)
    case "reader_state": readState(args)
    case "take_window_target", "take_agent_link": return nil
    case "mac_ready":
      ready = true
      presentRecentDeletion()
      if let pending = awaitingLocation { send("mac-location", pending); awaitingLocation = nil }
      visibility(gained: false)
    case "set_reader_title": title = args["title"] as? String
    case "close_reader_window": surface?.view.window?.performClose(nil)
    case "drag_reader":
      if let event = NSApp.currentEvent, event.type == .leftMouseDragged { surface?.view.window?.performDrag(with: event) }
    case "maximize_reader": surface?.view.window?.performZoom(nil)
    case "mac_request_screen_access":
      if store.capture.needsScreenAccess { store.perform(.requestAX) }
    case "set_recording_pause":
      guard store.capture.canPause || store.capture.isPaused else { throw NSHFailure.denied }
      switch args["action"] as? String {
      case "hour": store.perform(.pauseHour)
      case "tomorrow": store.perform(.pauseTomorrow)
      case "resume": store.perform(.resume)
      default: throw NSHFailure.invalid
      }
      return status()
    case "hub_cancel_ask":
      if let id = args["id"] as? String { pendingAnswers[id]?.cancel() }
    case "hub_request": return try await backend(args)
    default:
      throw NSHFailure.unavailable
    }
    return nil
  }
}
