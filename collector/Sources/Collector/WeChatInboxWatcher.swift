import AppKit
import CollectorCore

/// Hands chats the share extension leaves in the inbox to the import window, then deletes them.
@MainActor final class WeChatInboxWatcher {
  private let directory: URL
  private let receive: ([URL]) -> Void
  private var source: DispatchSourceFileSystemObject?

  init(directory: URL, receive: @escaping ([URL]) -> Void) {
    self.directory = directory
    self.receive = receive
  }

  /// Takes what arrived while Tacit was not running, then watches for more. False when the inbox can't be watched.
  @discardableResult
  func start() -> Bool {
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let descriptor = open(directory.path, O_EVTONLY)
    guard descriptor >= 0 else { return false }
    let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: .write, queue: .main)
    source.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.collect() } }
    source.setCancelHandler { close(descriptor) }
    source.resume()
    self.source = source
    collect()
    return true
  }

  func stop() {
    source?.cancel()
    source = nil
  }

  private func collect() {
    let archives = WeChatInbox.pending(in: directory)
    guard !archives.isEmpty else { return }
    // The import window retains each open file before returning, so the plain-text copies go right away.
    receive(archives)
    for archive in archives { try? FileManager.default.removeItem(at: archive) }
  }
}

/// Tacit's share extension starts out switched off, like every other app's. Tacit switches it on when nobody has
/// chosen yet and leaves it alone once the user switched it off in System Settings.
enum ShareExtensionSetup {
  static func run(appex: URL, failed: @escaping @Sendable () -> Void) {
    DispatchQueue.global(qos: .utility).async {
      let id = WeChatInbox.extensionBundleID
      func election() -> ExtensionElection? {
        pluginkit(["-m", "-i", id]).map { ExtensionElection(pluginkitOutput: $0, bundleID: id) }
      }
      var state = election()
      if state == .missing {
        // A copy that was just installed may not be registered yet.
        _ = pluginkit(["-a", appex.path])
        state = election()
      }
      switch state {
      case .undecided?: if pluginkit(["-e", "use", "-i", id]) == nil { failed() }
      case .enabled?, .disabled?: break
      case .missing?, nil: failed()
      }
    }
  }

  private static func pluginkit(_ arguments: [String]) -> String? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/pluginkit")
    process.arguments = arguments
    let output = Pipe()
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { return nil }
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return process.terminationStatus == 0 ? String(decoding: data, as: UTF8.self) : nil
  }
}
