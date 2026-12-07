import Darwin
import Foundation

enum ShadowError: String, Error {
  case arguments = "Invalid arguments."
  case dataDirectory = "The data directory must be an existing local directory."
  case modelsDirectory = "The models directory must be an existing local directory."
  case outputDirectory = "The output must name a file in an existing directory."
  case outputInsideDataDirectory = "The output must be outside the data directory."
  case outputExists = "The output already exists."
  case outputWrite = "Could not write the output."
  case voiceprint = "The voiceprint must contain nonzero 512-dimensional centroids and a threshold from 0 to 1."
  case metadata = "Could not read the recording inventory."
  case musicTagger = "Could not start the local music tagger."
}

final class ShadowOutput {
  let dataDirectory: URL
  private let source: FileHandle
  private let parent: FileHandle
  private let name: String

  init(dataPath: String, outputPath: String) throws {
    // Keep the directories open so changing an input symlink cannot redirect the report.
    source = try Self.openDirectory(dataPath, error: .dataDirectory)
    var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    guard fcntl(source.fileDescriptor, F_GETPATH, &path) == 0 else { throw ShadowError.dataDirectory }
    dataDirectory = URL(fileURLWithPath: String(cString: path), isDirectory: true)

    if let slash = outputPath.lastIndex(of: "/") {
      name = String(outputPath[outputPath.index(after: slash)...])
      let prefix = String(outputPath[..<slash])
      parent = try Self.openDirectory(prefix.isEmpty ? "/" : prefix, error: .outputDirectory)
    } else {
      name = outputPath
      parent = try Self.openDirectory(".", error: .outputDirectory)
    }
    guard !name.isEmpty, name != ".", name != ".." else { throw ShadowError.outputDirectory }
    try validateParent()
    var existing = stat()
    if fstatat(parent.fileDescriptor, name, &existing, AT_SYMLINK_NOFOLLOW) == 0 { throw ShadowError.outputExists }
    guard errno == ENOENT else { throw ShadowError.outputDirectory }
  }

  private static func openDirectory(_ path: String, error: ShadowError) throws -> FileHandle {
    let descriptor = open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    guard descriptor >= 0 else { throw error }
    return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
  }

  private func validateParent() throws {
    // Compare directory identities, including on case-insensitive volumes and through aliases.
    var data = stat()
    guard fstat(source.fileDescriptor, &data) == 0 else { throw ShadowError.dataDirectory }
    var current = parent
    while true {
      var info = stat()
      guard fstat(current.fileDescriptor, &info) == 0 else { throw ShadowError.outputDirectory }
      if info.st_dev == data.st_dev, info.st_ino == data.st_ino { throw ShadowError.outputInsideDataDirectory }
      let ancestor = openat(current.fileDescriptor, "..", O_RDONLY | O_DIRECTORY | O_CLOEXEC)
      guard ancestor >= 0 else { throw ShadowError.outputDirectory }
      let handle = FileHandle(fileDescriptor: ancestor, closeOnDealloc: true)
      var ancestorInfo = stat()
      guard fstat(ancestor, &ancestorInfo) == 0 else { throw ShadowError.outputDirectory }
      if info.st_dev == ancestorInfo.st_dev, info.st_ino == ancestorInfo.st_ino { return }
      current = handle
    }
  }

  func write(_ data: Data) throws {
    try validateParent()
    let fd = openat(parent.fileDescriptor, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw errno == EEXIST ? ShadowError.outputExists : ShadowError.outputWrite }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    do {
      try file.write(contentsOf: data)
      try file.close()
    } catch {
      var created = stat(), current = stat()
      if fstat(fd, &created) == 0, fstatat(parent.fileDescriptor, name, &current, AT_SYMLINK_NOFOLLOW) == 0,
         created.st_ino == current.st_ino, created.st_dev == current.st_dev {
        _ = unlinkat(parent.fileDescriptor, name, 0)
      }
      throw ShadowError.outputWrite
    }
  }
}
