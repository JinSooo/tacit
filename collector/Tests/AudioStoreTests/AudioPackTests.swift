import CollectorCore
import CryptoKit
import Foundation
import Testing
@testable import AudioStore

@Suite struct AudioPackTests {
  @Test func sharedBackupFixture() throws {
    struct Sample: Decodable { var id, name: String; var audio, pack: Data; var testKeyByte: UInt8 }
    var path = URL(fileURLWithPath: #filePath)
    for _ in 0..<4 { path.deleteLastPathComponent() }
    let fixture = try JSONDecoder().decode(Sample.self, from: Data(contentsOf: path.appendingPathComponent("schema/fixtures/audio-pack.json")))
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let key = SymmetricKey(data: Data(repeating: fixture.testKeyByte, count: 32))
    let store = try AudioStore(dataDirectory: root, key: key)
    let disk = CutDisk(directory: root.appendingPathComponent(fixture.id), key: key)
    try FileManager.default.createDirectory(at: disk.directory, withIntermediateDirectories: true)
    try fixture.pack.write(to: disk.packURL)
    let pack = try #require(try AudioPack(disk))
    #expect(try store.decryptSegment(pack.read(fixture.name)) == fixture.audio)
    #expect(try !pack.read(fixture.name + ".timing").isEmpty)
    let other = CutDisk(directory: root.appendingPathComponent(ULID.make()), key: key)
    #expect(throws: (any Error).self) { try AudioPack(other, at: disk.packURL) }
  }
}
