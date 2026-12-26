import Foundation

enum WeChatPickedArchive {
  static func read(_ file: URL) -> WeChatForwardBatch? {
    guard file.isFileURL, !Task.isCancelled else { return nil }
    let accessible = file.startAccessingSecurityScopedResource()
    defer { if accessible { file.stopAccessingSecurityScopedResource() } }
    var error: NSError?
    var messages: [WeChatForwardMessage]?
    NSFileCoordinator().coordinate(readingItemAt: file, options: .withoutChanges, error: &error) { readable in
      if !Task.isCancelled { messages = WeChatForwardArchive.read(readable) }
    }
    guard error == nil, let messages else { return nil }
    return WeChatForwardBatch(messages)
  }
}
