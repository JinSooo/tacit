import AppKit
import SwiftUI
import CTacitNSH

/// The only Swift owner of an embedded NSH engine. Calls arrive on the JS
/// thread. An ID, never an unretained Swift pointer, crosses that boundary.
@MainActor final class NSHSurface {
  typealias Object = [String: Any]
  typealias Handler = @MainActor (String, Object) async throws -> Any?
  private static var serial: UInt64 = 0
  private static var owners: [UInt64: WeakOwner] = [:]
  private final class WeakOwner {
    weak var surface: NSHSurface?
    init(_ surface: NSHSurface) { self.surface = surface }
  }
  private var handle: OpaquePointer?
  private let id: UInt64
  private let handler: Handler
  private var tasks: [OpaquePointer: Task<Void, Never>] = [:]
  private let systemControl: @MainActor (Object) -> AnyView
  private(set) var view: NSView!

  init(params: Object, control: @escaping @MainActor (Object) -> AnyView, handler: @escaping Handler) {
    Self.serial += 1
    id = Self.serial
    self.handler = handler
    self.systemControl = control
    Self.owners[id] = WeakOwner(self)
    let bytes = Self.encode(params)!
    handle = bytes.withUnsafeBytes { buffer in
      tacit_nsh_open(id, buffer.baseAddress!.assumingMemoryBound(to: UInt8.self), buffer.count,
        { id, call, raw, count in
          guard let call, let raw else { return }
          let request = NSHReply(call: call, bytes: Data(bytes: raw, count: count))
          Task { @MainActor in
            guard let owner = NSHSurface.owners[id]?.surface else { return }
            owner.receive(request)
          }
        }, { id in
          let control = MainActor.assumeIsolated {
            let control = SystemControl()
            control.owner = NSHSurface.owners[id]?.surface
            return control
          }
          return Unmanaged.passRetained(control).toOpaque()
        }, { ptr, bytes, n in
          MainActor.assumeIsolated {
            guard let ptr, let bytes else { return }
            let control = Unmanaged<SystemControl>.fromOpaque(ptr).takeUnretainedValue()
            let props = (try? JSONSerialization.jsonObject(with: Data(bytes: bytes, count: n))) as? Object
            control.apply(props)
          }
        })
    }
    if let handle, let ptr = tacit_nsh_view(handle) {
      view = Unmanaged<NSView>.fromOpaque(ptr).takeUnretainedValue()
    } else {
      view = NSTextField(labelWithString: "Tacit")
    }
  }

  private func receive(_ request: NSHReply) {
    let key = request.key
    tasks[key] = Task { [weak self, handler] in
      defer { self?.tasks[key] = nil }
      do {
        try Task.checkCancellation()
        let message = try JSONSerialization.jsonObject(with: request.bytes) as? Object
        guard let command = message?["command"] as? String else { throw NSHFailure.invalid }
        let response = try await handler(command, message?["args"] as? Object ?? [:])
        try Task.checkCancellation()
        if let data = response as? Data { request.finish(data) }
        else if let response {
          guard let data = Self.encode(response) else { throw NSHFailure.invalid }
          request.finish(data)
        } else { request.finish(nil) }
      } catch {
        // No native paths, backend replies or error descriptions in engine logs.
        if let failure = error as? IncrementalBackup.Failure, failure.code.wholeMatch(of: #/backup_[a-z_]+/#) != nil {
          request.reject(failure.code)
        } else {
          request.reject((error as? NSHFailure)?.rawValue ?? "unavailable")
        }
      }
    }
  }

  private static func encode(_ data: Any) -> Data? {
    try? JSONSerialization.data(withJSONObject: data, options: [.fragmentsAllowed, .withoutEscapingSlashes])
  }

  func send(_ event: String, _ payload: Any = NSNull()) {
    guard let handle, let bytes = Self.encode(payload) else { return }
    bytes.withUnsafeBytes { buf in
      tacit_nsh_send(handle, event, buf.baseAddress?.assumingMemoryBound(to: UInt8.self), buf.count)
    }
  }

  func stop() {
    guard let handle else { return }
    self.handle = nil
    Self.owners[id] = nil
    for task in tasks.values { task.cancel() }
    tasks.removeAll()
    tacit_nsh_close(handle)
  }

  deinit {
    MainActor.assumeIsolated { stop() }
  }

  @MainActor private final class SystemControl: NSView {
    weak var owner: NSHSurface?
    private var hosted: NSHostingView<AnyView>?
    func apply(_ props: Object?) {
      guard let props, let owner else {
        hosted?.removeFromSuperview()
        hosted = nil
        return
      }
      let root = owner.systemControl(props)
      if let hosted { hosted.rootView = root; return }
      let child = NSHostingView(rootView: root)
      child.sizingOptions = []
      child.frame = bounds
      child.autoresizingMask = [.width, .height]
      addSubview(child)
      hosted = child
    }
  }
}

enum NSHFailure: String, Error {
  case modelTestBusy = "model_test_busy", pluginOperation = "plugin_operation"
  case transcriptionKey = "transcription_key_failed", transcriptionDownload = "transcription_download_required"
  case busy, network, response, server, key
  case invalidApp = "invalid_app", invalidSite = "invalid_site"
  case localSpaceBusy = "local_space_busy", localSpaceChanged = "local_space_changed"
  case invalid = "invalid_request", unavailable, changed, cancelled, denied
  case folderExists = "export_folder_exists", exportChanged = "export_records_changed", invalidImport = "import_invalid"
}

/// The engine owns a pending call until exactly one reply or cancellation.
/// A closed surface can therefore discard an in-flight request safely.
private final class NSHReply: @unchecked Sendable {
  let key: OpaquePointer
  let bytes: Data
  private var pending = true
  init(call: OpaquePointer, bytes: Data) {
    key = call
    self.bytes = bytes
  }
  @MainActor func finish(_ bytes: Data?) {
    guard pending else { return }
    pending = false
    if let bytes, !bytes.isEmpty {
      bytes.withUnsafeBytes { buf in
        tacit_nsh_reply(key, buf.baseAddress?.assumingMemoryBound(to: UInt8.self), buf.count, nil)
      }
    } else {
      tacit_nsh_reply(key, nil, 0, nil)
    }
  }
  @MainActor func reject(_ reason: String) {
    guard pending else { return }
    pending = false
    tacit_nsh_reply(key, nil, 0, reason)
  }
  deinit { if pending { tacit_nsh_reply(key, nil, 0, "cancelled") } }
}
