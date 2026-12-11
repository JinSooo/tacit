import Foundation

package struct CloudTranscriptionSecrets {
  private let service: String
  private let runner: SecurityCLI.Runner

  package init(service: String = SecurityCLI.service, runner: @escaping SecurityCLI.Runner = { try SecurityCLI.run($0, stdin: $1) }) {
    self.service = service
    self.runner = runner
  }

  package func read(for preset: String) throws -> String? {
    let (status, hex) = try SecurityCLI.findGenericPassword(account: account(preset), service: service, legacyService: nil, runner: runner)
    if status == 44 { return nil }
    guard status == 0, hex.count.isMultiple(of: 2) else { throw SecurityCLI.Failure(status: status) }
    var data = Data()
    var index = hex.startIndex
    while index < hex.endIndex {
      let end = hex.index(index, offsetBy: 2)
      guard let byte = UInt8(hex[index..<end], radix: 16) else { throw SecurityCLI.Failure(status: -2) }
      data.append(byte)
      index = end
    }
    guard let key = String(data: data, encoding: .utf8), Self.isValidKey(key) else { throw SecurityCLI.Failure(status: -2) }
    return key
  }

  package func save(_ key: String, for preset: String) throws {
    guard Self.isValidKey(key) else { throw SecurityCLI.Failure(status: -2) }
    let hex = key.utf8.map { String(format: "%02x", $0) }.joined()
    let command = try SecurityCLI.addGenericPasswordCommand(service: service, account: account(preset), hexValue: hex, replace: true)
    let result = try runner(["-i"], command)
    guard try read(for: preset) == key else { throw SecurityCLI.Failure(status: result.status == 0 ? -3 : result.status) }
  }

  package func clear(for preset: String) throws {
    let status = try SecurityCLI.deleteGenericPassword(account: account(preset), service: service, legacyService: nil, runner: runner)
    guard status == 0 || status == 44 else { throw SecurityCLI.Failure(status: status) }
  }

  package static func isValidKey(_ key: String) -> Bool {
    !key.isEmpty && key.utf8.count <= 1024 && key.utf8.allSatisfy { (33...126).contains($0) }
  }

  private func account(_ preset: String) throws -> String {
    guard CloudTranscriptionPreset.all.contains(where: { $0.id == preset }) else { throw SecurityCLI.Failure(status: -2) }
    return "transcription:\(preset)"
  }
}
