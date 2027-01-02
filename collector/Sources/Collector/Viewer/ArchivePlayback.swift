import AudioStore
import CollectorCore
import Foundation

/// No filenames or times cross the reader boundary. The grant authorizes
/// exactly this registered line on the current installation and archive.
enum ArchivePlayback {
  struct Selection: Codable, Sendable, Equatable {
    let id, revision: String
    let line: Int
    let grant: String

    init(_ row: [String: Any]) throws {
      guard row.count == 4, let id = row["id"] as? String, let revision = row["revision"] as? String,
            AudioPolicy.validID(id), AudioPolicy.validID(revision),
            let line = row["line"] as? Int, line >= 0, let grant = row["grant"] as? String,
            grant.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { throw NSHFailure.invalid }
      self.id = id
      self.revision = revision
      self.line = line
      self.grant = grant
    }
    var object: [String: Any] { ["id": id, "revision": revision, "line": line, "grant": grant] }
    var record: [String: String] { ["id": id, "revision": revision] }
  }

  private struct Header: Decodable {
    let codec, grant: String
    let bytes, count, first, limit: Int
  }

  static func audio(_ packet: Data, for selection: Selection) throws -> Data {
    guard let end = packet.prefix(512).firstIndex(of: 10) else { throw NSHFailure.unavailable }
    let header = try JSONDecoder().decode(Header.self, from: packet[..<end])
    guard header.grant == selection.grant, header.codec == "aac", header.bytes == packet.count - end - 1,
          header.bytes > 0, header.bytes <= 8 * 1024 * 1024, header.first >= 0, header.first < header.limit,
          header.limit <= header.count, header.count <= 180 * 16000 else { throw NSHFailure.unavailable }
    // AudioCodec writes one 1024-frame AAC-LC unit per 16 kHz mono ADTS
    // packet. Bound decoded memory before invoking the system converter.
    let leading = WorkerLogic.aacPriming
    var offset = end + 1, frames = 0
    while offset < packet.count {
      guard packet.count - offset >= 7, packet[offset] == 0xff, packet[offset + 1] == 0xf1,
            packet[offset + 2] == 0x60, packet[offset + 3] & 0xfc == 0x40,
            packet[offset + 6] & 3 == 0 else { throw NSHFailure.unavailable }
      let length = Int(packet[offset + 3] & 3) << 11 | Int(packet[offset + 4]) << 3 | Int(packet[offset + 5]) >> 5
      guard length > 7, length <= packet.count - offset else { throw NSHFailure.unavailable }
      offset += length
      frames += 1024
    }
    guard (0..<1024).contains(frames - leading - header.count) else { throw NSHFailure.unavailable }
    try Task.checkCancellation()
    var samples = try AudioCodec.decode(packet.subdata(in: end + 1..<packet.count))
    defer { samples.withUnsafeMutableBytes { _ = $0.initializeMemory(as: UInt8.self, repeating: 0) } }
    guard samples.count == frames else { throw NSHFailure.unavailable }
    return WorkerLogic.wav(Array(samples[(leading + header.first)..<(leading + header.limit)]))
  }

  private static func request(_ config: Config, _ route: HubBinding.Route, _ payload: [String: Any]) throws -> Data {
    let binding = try HubBinding.read(from: config.dataDir)
    guard binding.phase == .local, route.remote == nil, binding.route == route,
          let token = config.token else { throw NSHFailure.denied }
    let paired = try LocalDeviceLink.Files(directory: config.dataDir).collector()?.device_id
    var input = payload
    input["devices"] = Array(Set([config.device, paired].compactMap { $0 }))
    input["generation"] = route.generation
    input["token"] = token
    let data = try JSONSerialization.data(withJSONObject: input)
    guard data.count <= 64 * 1024 else { throw NSHFailure.invalid }
    return data
  }

  static func available(_ records: [[String: String]], _ config: Config, _ route: HubBinding.Route) async throws -> [Selection] {
    let query = try request(config, route, ["records": records])
    let data = try await ArchiveAudioChild().run(config, query)
    try Task.checkCancellation()
    let result = try JSONDecoder().decode([Selection].self, from: data)
    guard result.allSatisfy({ records.contains($0.record) }) else { throw NSHFailure.changed }
    return result
  }

  static func load(_ selection: Selection, _ config: Config, _ route: HubBinding.Route) async throws -> Data {
    let query = try request(config, route, ["selection": selection.object])
    var packet = try await ArchiveAudioChild().run(config, query)
    defer { packet.resetBytes(in: packet.indices) }
    try Task.checkCancellation()
    let wav = try audio(packet, for: selection)
    packet.resetBytes(in: packet.indices)
    try Task.checkCancellation()
    // Decoding runs off the main actor. Recheck after it, before the player
    // can see a single sample. This lookup only reads the local receipt.
    guard try await available([selection.record], config, route).contains(selection) else { throw NSHFailure.changed }
    return wav
  }
}

/// One bounded exchange on anonymous pipes. Cancelling a pending play kills
/// its own child, including a download blocked in the network stack.
private final class ArchiveAudioChild: @unchecked Sendable {
  private let process = Process()
  private let lock = NSLock()
  private var cancelled = false
  private var launched = false

  private func cancel() {
    let running = lock.withLock { cancelled = true; return launched }
    if running && process.isRunning { kill(process.processIdentifier, SIGKILL) }
  }

  func run(_ config: Config, _ input: Data) async throws -> Data {
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async { [self] in
          continuation.resume(with: Result { try exchange(config, input) })
        }
      }
    } onCancel: { self.cancel() }
  }

  private func exchange(_ config: Config, _ input: Data) throws -> Data {
    guard let repo = config.repo, !lock.withLock({ cancelled }) else { throw NSHFailure.unavailable }
    let stdin = Pipe(), stdout = Pipe()
    process.executableURL = URL(fileURLWithPath: config.bun)
    process.currentDirectoryURL = URL(fileURLWithPath: repo)
    process.arguments = ["--no-install", repo + "/hub/src/cli.ts", "backup", "archive-audio", "--data-dir", config.dataDir.path]
    process.environment = ProcessInfo.processInfo.environment.merging(["RA_DATA_DIR": config.dataDir.path]) { _, value in value }
    process.standardInput = stdin
    process.standardOutput = stdout
    process.standardError = FileHandle.nullDevice
    let exited = DispatchGroup()
    exited.enter()
    process.terminationHandler = { _ in exited.leave() }
    do { try process.run() } catch { exited.leave(); throw NSHFailure.unavailable }
    defer {
      try? stdin.fileHandleForWriting.close()
      try? stdout.fileHandleForReading.close()
      if process.isRunning { kill(process.processIdentifier, SIGKILL) }
      exited.wait()
    }
    guard lock.withLock({ launched = true; return !cancelled }) else { throw CancellationError() }
    DispatchQueue.global().asyncAfter(deadline: .now() + 60) { [weak self] in self?.cancel() }
    guard FrozenHistoryCommands.writeInput(input, to: stdin.fileHandleForWriting.fileDescriptor) else { throw NSHFailure.unavailable }
    try stdin.fileHandleForWriting.close()
    let maximum = 8 * 1024 * 1024 + 512
    var packet = Data()
    while let data = try stdout.fileHandleForReading.read(upToCount: 64 * 1024), !data.isEmpty {
      guard packet.count + data.count <= maximum else { throw NSHFailure.unavailable }
      packet.append(data)
    }
    exited.wait()
    guard !lock.withLock({ cancelled }), process.terminationStatus == 0, !packet.isEmpty else { throw NSHFailure.unavailable }
    return packet
  }
}
