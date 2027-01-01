import AppKit
import Observation
import UniformTypeIdentifiers
import struct CollectorCore.HistoryRecord
import struct CollectorCore.HubBinding
import enum CollectorCore.L10n
import struct CollectorCore.LocalMediaClient
import struct CollectorCore.MediaImportFile
import struct CollectorCore.MediaImportOptions
import enum CollectorCore.MediaKind

@MainActor @Observable final class MediaImportBatch: Identifiable {
  struct Entry: Identifiable {
    enum State {
      case checking, invalid(String), ready(MediaImportFile)
      case saving(MediaImportFile, Int), saved(MediaImportFile, LocalMediaClient.Receipt)
      case failed(MediaImportFile, String)

      var file: MediaImportFile? {
        switch self {
        case .checking, .invalid: nil
        case .ready(let file), .saving(let file, _), .saved(let file, _), .failed(let file, _): file
        }
      }
      var pending: MediaImportFile? {
        switch self {
        case .ready(let file), .failed(let file, _): file
        default: nil
        }
      }
    }
    let id = UUID()
    let url: URL
    var state = State.checking
  }

  enum Phase { case editing, saving, finished }
  let id = UUID()
  let binding: HubBinding.Route
  let client: LocalMediaClient
  private(set) var entries: [Entry] = []
  private(set) var phase = Phase.editing
  var options = MediaImportOptions()
  var attachment: HistoryRecord?
  var times = NoteTimes()
  @ObservationIgnored private var transfer: Task<Void, Never>?

  init(binding: HubBinding.Route, client: LocalMediaClient, urls: [URL], attachment: HistoryRecord?) {
    self.binding = binding
    self.client = client
    self.attachment = attachment
    options.groupID = id
    add(urls)
  }

  var requiresPrivate: Bool { attachment?.sensitivity == "private" }
  var canSubmit: Bool {
    phase != .saving && times.problem == nil && entries.contains { $0.state.pending != nil } &&
      !entries.contains { if case .checking = $0.state { return true }; return false } &&
      options.title.utf16.count <= 200 && options.body.utf16.count <= 200_000
  }

  func add(_ urls: [URL]) {
    guard phase == .editing else { return }
    var seen = Set(entries.map(\.url))
    for url in urls where url.isFileURL && seen.insert(url).inserted {
      entries.append(Entry(url: url))
    }
  }

  func remove(_ id: UUID) {
    guard phase == .editing else { return }
    entries.removeAll { $0.id == id }
  }

  func prepare() async {
    for entry in entries {
      guard case .checking = entry.state else { continue }
      let result = await Self.inspect(entry.url)
      guard !Task.isCancelled else { return }
      if let i = entries.firstIndex(where: { $0.id == entry.id }) { entries[i].state = result }
    }
  }

  private nonisolated static func inspect(_ url: URL) async -> Entry.State {
    do { return .ready(try MediaImportFile(url: url)) }
    catch { return .invalid(MediaWords.problem(error)) }
  }

  func submit(onFinish: @escaping @MainActor () -> Void) {
    guard canSubmit, client.isCurrent else { return }
    phase = .saving
    options.occurredAt = times.start.value
    options.attachTo = attachment?.id
    options.isPrivate = options.isPrivate || requiresPrivate
    let options = self.options
    transfer = Task {
      for index in entries.indices {
        guard let file = entries[index].state.pending else { continue }
        if Task.isCancelled || !client.isCurrent { break }
        entries[index].state = .saving(file, 0)
        do {
          let receipt = try await client.upload(file, options: options) { [weak self] sent in
            await self?.progress(index, file: file, sent: sent)
          }
          entries[index].state = .saved(file, receipt)
        } catch {
          let cancelled = Task.isCancelled || error is CancellationError || !client.isCurrent
          entries[index].state = .failed(file, cancelled ? MediaWords.unconfirmed : MediaWords.problem(error))
          if cancelled { break }
        }
      }
      transfer = nil
      let anySaved = entries.contains { if case .saved = $0.state { return true }; return false }
      phase = anySaved ? .finished : .editing
      if client.isCurrent && anySaved { onFinish() }
    }
  }

  private func progress(_ index: Int, file: MediaImportFile, sent: Int) {
    entries[index].state = .saving(file, sent)
  }

  func cancel() { transfer?.cancel() }

  static func selectFiles(_ selected: @escaping @MainActor ([URL]) -> Void) {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = true
    panel.allowedContentTypes = MediaKind.allCases.flatMap(\.extensions).compactMap { UTType(filenameExtension: $0) }
    panel.prompt = MediaWords.choose
    let completion: (NSApplication.ModalResponse) -> Void = { response in
      if response == .OK { selected(panel.urls) }
    }
    if let window = NSApp.keyWindow { panel.beginSheetModal(for: window, completionHandler: completion) }
    else { panel.begin(completionHandler: completion) }
  }
}

extension ViewerStore {
  var mediaBinding: HubBinding.Route? {
    guard !isRemoteBackend, remoteBackend?.frozen != true, remoteBackend?.recovering != true,
          let binding = api.currentBinding, api.localMedia(on: binding) != nil else { return nil }
    return binding
  }

  var canBeginMediaImport: Bool {
    !settingsPresented && !awaitingHistoryChoice && !addingNote && mediaImport == nil && mediaBinding != nil
  }

  func beginMediaImport(_ urls: [URL] = [], attachingTo record: HistoryRecord? = nil) {
    guard canBeginMediaImport, let binding = mediaBinding, let client = api.localMedia(on: binding) else { return }
    let start: @MainActor ([URL]) -> Void = { [weak self] urls in
      guard let self, !urls.isEmpty, client.isCurrent, self.canBeginMediaImport else { return }
      let batch = MediaImportBatch(binding: binding, client: client, urls: urls, attachment: record)
      if self.section == .review, let day = self.reviewDay {
        batch.times = NoteTimes(start: NoteTimeFields.moving(.now, to: day, in: .distantPast...Date(), calendar: .current))
      }
      self.mediaImport = batch
    }
    if urls.isEmpty { MediaImportBatch.selectFiles(start) } else { start(urls) }
  }
}
