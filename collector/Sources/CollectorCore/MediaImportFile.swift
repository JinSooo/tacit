import Darwin
import Foundation

/// Keep only the choice in memory. Reopen that same regular file on confirmation.
package struct MediaImportFile: Sendable {
  package let url: URL
  package let kind: MediaKind
  package var size: Int { identity.size }
  private let identity: Identity

  private struct Identity: Equatable, Sendable {
    let device: dev_t
    let inode: ino_t
    let size: Int
    let seconds: Int
    let nanoseconds: Int

    init(_ file: FileHandle) throws {
      var info = stat()
      guard fstat(file.fileDescriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { throw Failure.unreadable }
      device = info.st_dev
      inode = info.st_ino
      size = Int(info.st_size)
      seconds = info.st_mtimespec.tv_sec
      nanoseconds = info.st_mtimespec.tv_nsec
    }
  }

  package enum Failure: Error {
    case unsupported, unreadable, empty, tooLarge, changed, invalidName, rejected
  }

  package init(url: URL) throws {
    guard url.isFileURL, url.host?.isEmpty != false, let kind = MediaKind(file: url) else { throw Failure.unsupported }
    let name = url.lastPathComponent
    guard name.utf16.count <= 512, name.rangeOfCharacter(from: .controlCharacters.union(.newlines).union(CharacterSet(charactersIn: "\\/:"))) == nil
    else { throw Failure.invalidName }
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let file = try Self.openFile(url)
    defer { try? file.close() }
    let identity = try Identity(file)
    guard identity.size > 0 else { throw Failure.empty }
    guard ImportedMedia.sizes.contains(identity.size) else { throw Failure.tooLarge }
    self.url = url
    self.kind = kind
    self.identity = identity
  }

  private static func openFile(_ url: URL) throws -> FileHandle {
    let descriptor = url.withUnsafeFileSystemRepresentation { path in
      path.map { open($0, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC) } ?? -1
    }
    guard descriptor >= 0 else { throw Failure.unreadable }
    return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
  }

  func openForUpload() throws -> FileHandle {
    let file = try Self.openFile(url)
    try verify(file)
    return file
  }

  func verify(_ file: FileHandle) throws {
    guard try Identity(file) == identity else { throw Failure.changed }
  }
}

package struct MediaImportOptions: Sendable {
  package var groupID = UUID()
  package var title = ""
  package var body = ""
  package var isPrivate = false
  package var attachTo: String?
  package var occurredAt: Date?
  package var project: String?
  package var tags: [String] = []

  package init() {}

  package func metadata(for file: MediaImportFile) throws -> Data {
    let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
    var fields: [String: Any] = [
      "file_name": file.url.lastPathComponent, "size": file.size,
      "group_id": groupID.uuidString.lowercased(), "sensitivity": isPrivate ? "private" : "normal",
    ]
    if !title.isEmpty { fields["title"] = title }
    if !body.isEmpty { fields["body"] = body }
    if let attachTo { fields["attach_to"] = attachTo }
    if let occurredAt { fields["occurred_at"] = LocalTime.iso(occurredAt) }
    if let project { fields["project"] = project }
    if !tags.isEmpty { fields["tags"] = tags }
    return try JSONSerialization.data(withJSONObject: fields)
  }
}
