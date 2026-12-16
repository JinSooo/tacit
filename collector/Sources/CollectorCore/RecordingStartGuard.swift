import Foundation

/// A crash while opening a device leaves a durable marker. Allow one automatic
/// recovery per input. A second crash during recovery needs an explicit retry.
public final class RecordingStartGuard {
  public let marker: URL
  public private(set) var blocked: Bool
  private var depth = 0
  private var recovering = false
  private static let retryMarker = Data("retrying\n".utf8)
  public init(dataDirectory: URL, track: AudioTrack = .mic) {
    marker = dataDirectory.appendingPathComponent(track == .mic ? "collector-recording-starting" : "collector-system-starting")
    blocked = FileManager.default.fileExists(atPath: marker.path)
  }
  public func prepareAutomaticRetry() {
    guard blocked, let previous = try? Data(contentsOf: marker),
          previous == Data("starting\n".utf8) else { return }
    recovering = true
    blocked = false
  }
  public func allowManualRetry() throws {
    try clear()
    blocked = false
  }
  /// 嵌套启动只由最外层清标记；普通错误也清理，进程崩溃则保留。
  public func attempt(_ operation: () throws -> Void) throws {
    if depth == 0 { try begin() }
    depth += 1
    do {
      try operation()
    } catch {
      depth -= 1
      if depth == 0 { try clear() }
      throw error
    }
    depth -= 1
    if depth == 0 { try clear() }
  }
  public func begin() throws {
    guard !blocked else { throw CocoaError(.userCancelled) }
    try FileManager.default.createDirectory(at: marker.deletingLastPathComponent(), withIntermediateDirectories: true)
    try DurableFile.write(recovering ? Self.retryMarker : Data("starting\n".utf8), to: marker)
  }
  public func clear() throws {
    if FileManager.default.fileExists(atPath: marker.path) {
      try FileManager.default.removeItem(at: marker)
      try DurableFile.syncDirectory(marker.deletingLastPathComponent())
    }
    recovering = false
  }
}
