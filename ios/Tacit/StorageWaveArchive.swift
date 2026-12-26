import Foundation
import CoreTransferable
import UniformTypeIdentifiers

// Only an explicit WAV export creates plaintext. Until Files takes its copy
// keep it protected, outside Backups, and discard partial or cancelled results.
final class StorageWaveFile: Transferable, Sendable {
  private static let directory = URL.temporaryDirectory.appending(path: "TacitWaveExports", directoryHint: .isDirectory)
  let url: URL

  init() throws {
    try FileManager.default.createDirectory(at: Self.directory, withIntermediateDirectories: true)
    url = Self.directory.appending(path: UUID().uuidString + ".zip")
    try Data().write(to: url, options: [.withoutOverwriting, .completeFileProtection])
  }

  deinit { try? FileManager.default.removeItem(at: url) }

  static func discardInterruptedExports() {
    guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else { return }
    for file in files where file.pathExtension == "zip" && UUID(uuidString: file.deletingPathExtension().lastPathComponent) != nil {
      try? FileManager.default.removeItem(at: file)
    }
  }

  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(exportedContentType: .zip) { file in SentTransferredFile(file.url) }
  }
}

final class StorageWaveArchive {
  private let file: StorageWaveFile
  private let stream: FileHandle
  private var index = StorageZIPIndex()

  init() throws {
    let file = try StorageWaveFile()
    self.file = file
    stream = try FileHandle(forWritingTo: file.url)
  }

  func append(_ pcm: Data) throws {
    try Task.checkCancellation()
    guard pcm.count <= 4 * 1024 * 1024 else { throw StorageError.tooLarge }
    let wav = Self.wave(pcm)
    let name = "recording-\(Int(index.count) + 1).wav"
    try stream.write(contentsOf: index.header(name, bytes: wav))
    try stream.write(contentsOf: wav)
  }

  func finish() throws -> StorageWaveFile {
    try stream.write(contentsOf: index.finish())
    try stream.close()
    return file
  }

  private static func wave(_ pcm: Data) -> Data {
    let rate = UInt32(PCM.rate)
    var wav = Data("RIFF".utf8)
    wav.storageAppend(UInt32(pcm.count + 36))
    wav.append(contentsOf: "WAVEfmt ".utf8)
    wav.storageAppend(UInt32(16))
    wav.storageAppend(UInt16(1))
    wav.storageAppend(UInt16(1))
    wav.storageAppend(rate)
    wav.storageAppend(rate * 2)
    wav.storageAppend(UInt16(2))
    wav.storageAppend(UInt16(16))
    wav.append(contentsOf: "data".utf8)
    wav.storageAppend(UInt32(pcm.count))
    wav.append(pcm)
    return wav
  }
}
