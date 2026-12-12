import Darwin
import Foundation
import Testing
@testable import CollectorCore

@Test func durableWritePublishesPrivateBytesBetweenFileAndDirectorySyncs() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
  defer { try? FileManager.default.removeItem(at: root) }
  let file = root.appendingPathComponent("state")
  let old = Data([1]), new = Data([2, 3])
  try DurableFile.write(old, to: file)
  try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path)
  var observations: [Data] = []
  try DurableFile.write(new, to: file) { fd in
    var info = stat()
    guard fstat(fd, &info) == 0, let visible = try? Data(contentsOf: file) else { return false }
    #expect(info.st_mode & S_IFMT == (observations.isEmpty ? S_IFREG : S_IFDIR))
    observations.append(visible)
    return DurableFile.sync(fd)
  }
  #expect(observations == [old, new])
  let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
  #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
}

@Test func durableWriteRejectsLinksAndCleansUpFailedWrites() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  let fm = FileManager.default
  try fm.createDirectory(at: root, withIntermediateDirectories: false)
  defer { try? fm.removeItem(at: root) }
  let file = root.appendingPathComponent("state"), link = root.appendingPathComponent("link")
  try fm.createSymbolicLink(at: link, withDestinationURL: file)
  #expect(throws: (any Error).self) { try DurableFile.write(Data(), to: link) }
  try DurableFile.write(Data([1]), to: file)
  #expect(throws: (any Error).self) { try DurableFile.write(Data(), to: link) }
  #expect(try fm.destinationOfSymbolicLink(atPath: link.path) == file.path)
  #expect(throws: POSIXError.self) { try DurableFile.write(Data(), to: file) { _ in false } }
  #expect(try Data(contentsOf: file) == Data([1]))
  #expect(throws: POSIXError.self) { try DurableFile.write(Data([2]), to: file) { fd in
    var info = stat()
    return fstat(fd, &info) == 0 && info.st_mode & S_IFMT == S_IFREG
  } }
  #expect(try Data(contentsOf: file) == Data([2]))
  #expect(try fm.contentsOfDirectory(atPath: root.path).sorted() == ["link", "state"])
}
