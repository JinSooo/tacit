import AudioAnalysis
import Foundation
import AudioStore
import CollectorCore

@main struct Entry {
  static func main() async {
    do {
      let args = Array(CommandLine.arguments.dropFirst())
      if args.first == "media-import" {
        exit(await MediaImport.run(args))
      }
      // A finished watch memo has its own authorization and no data directory.
      if args.first == "watch-audio" {
        exit(WatchAudio.run(args))
      }
      if args.count == 2, ["--pack-audio", "--unpack-audio"].contains(args[0]) {
        let directory = URL(fileURLWithPath: args[1], isDirectory: true)
        let result: (changed: Int, speakers: Int, failed: Int)
        if args[0] == "--unpack-audio" {
          result = try AudioStore.unpackAudio(dataDirectory: directory)
        } else {
          guard let store = try AudioStore.openExisting(dataDirectory: directory) else { throw WorkerError.arguments }
          result = try store.rearrangeAudio(unpack: false)
        }
        print("changed=\(result.changed) speakers=\(result.speakers) failed=\(result.failed)")
        if result.failed != 0 { exit(1) }
        return
      }
      if args.count == 2, args[0] == "--tag-music" {
        try MusicTaggerProcess.serve(directory: URL(fileURLWithPath: args[1], isDirectory: true))
        return
      }
      var flags: [String: String] = [:]
      guard args.count % 2 == 0 else { throw WorkerError.arguments }
      for i in stride(from: 0, to: args.count, by: 2) {
        guard ["--data-dir", "--device", "--hub", "--models", "--transport", "--remote-delivery", "--retry", "--refine"].contains(args[i]), flags[args[i]] == nil else { throw WorkerError.arguments }
        flags[args[i]] = args[i+1]
      }
      guard let path = flags["--data-dir"] ?? ProcessInfo.processInfo.environment["RA_DATA_DIR"],
        let device = flags["--device"], device.range(of: "^[a-z0-9][a-z0-9-]{0,62}$", options: .regularExpression) != nil else { throw WorkerError.arguments }
      let root = URL(fileURLWithPath: path, isDirectory: true)
      let models = flags["--models"].map { URL(fileURLWithPath: $0) } ?? root.appendingPathComponent("models")
      let transport: any HubTransport
      let env = ProcessInfo.processInfo.environment
      let diagnosticRoot = env["RA_DATA_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
      var scope = env["RA_OPERATION_SCOPE"]
      if let mode = flags["--transport"] {
        guard mode == "stdio", flags["--hub"] == nil else { throw WorkerError.arguments }
        // 在加载任何原生模型库之前接管 fd 0/1，防止原生库日志污染 JSONL 代理通道。
        transport = StdioHubTransport(channel: StdioLineChannel.captureStandardIO())
      } else {
        guard let hubText = flags["--hub"], let hubURL = URL(string: hubText), ["http", "https"].contains(hubURL.scheme), hubURL.host != nil,
          hubURL.user == nil, hubURL.password == nil else { throw WorkerError.arguments }
        let token = try String(contentsOf: root.appendingPathComponent("token"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else { throw WorkerError.arguments }
        transport = Hub(base: hubURL, token: token)
        // Legacy diagnostics follow only the local Hub authenticated by this worker's token.
        let route = diagnosticRoot.flatMap { try? HubBinding.read(from: $0).route }
        if hubURL.host != "127.0.0.1" || route.flatMap({ $0.remote == nil ? $0 : nil })
          .map({ OperationRecorder.scope(route: $0, device: device, identity: token) }) != scope {
          scope = nil
        }
      }
      let remoteDelivery = flags["--remote-delivery"] == "yes" && flags["--transport"] == "stdio"
      let store = try AudioStore(dataDirectory: root)
      let recorder = diagnosticRoot.flatMap { directory in scope.flatMap { store.operationRecorder(directory: directory, scope: $0) } }
      let launch = env["RA_OPERATION_WORKER"].flatMap { recorder?.trace(.transcription, subject: $0) }
      let settingsDirectory = remoteDelivery ? diagnosticRoot ?? root : root
      let cloud = CloudTranscription(settings: { CloudTranscriptionSettings.load(in: settingsDirectory) },
                                     readKey: CloudTranscriptionSecrets().read)
      let worker = Worker(store: store, hub: transport, device: device, remoteDelivery: remoteDelivery,
                          recorder: recorder, launch: launch, cloud: cloud, modelsDirectory: models, newRecordingsDone: {
        // 剩下的是旧录音的整理和重听，没人在等，让到系统最低档。
        setpriority(PRIO_DARWIN_PROCESS, 0, PRIO_DARWIN_BG)
      }, loadMusicTagger: {
        try MusicTaggerProcess.load(directory: models.appendingPathComponent("audio-tagging", isDirectory: true),
                                    executable: URL(fileURLWithPath: CommandLine.arguments[0]))
      }) { try Models(directory: models) }
      if let request = flags["--refine"] {
        let parts = request.components(separatedBy: ",")
        guard flags["--retry"] == nil, let quality = TranscriptionQuality(rawValue: parts[0]),
              quality != .fast else { throw WorkerError.arguments }
        let roots = Array(parts.dropFirst())
        do {
          let count = try await worker.refine(roots: roots) { try Qwen(models: models, quality: quality) }
          await worker.flushDiagnostics()
          if count != roots.count { exit(count == 0 ? 10 : 15) }
        } catch AudioError.busy { exit(13) }
          catch WorkerError.deliveryPaused { exit(12) }
        return
      }
      await run(worker, retry: flags["--retry"], models: models)
    } catch WorkerError.deliveryPaused { return }
    catch { fputs("转写进程失败（参数、同步或本机资源不可用）\n", stderr); exit(1) }
  }

  private static func run(_ worker: Worker, retry: String?, models: URL) async {
    let result: Int32
    do {
      result = try await runStatus(worker, retry: retry, models: models)
    } catch WorkerError.deliveryPaused {
      result = 0
    } catch {
      fputs("转写进程失败（参数、同步或本机资源不可用）\n", stderr)
      await worker.flushDiagnostics()
      exit(1)
    }
    await worker.flushDiagnostics()
    if result != 0 { exit(result) }
  }

  private static func runStatus(_ worker: Worker, retry: String?, models: URL) async throws -> Int32 {
    if let retry {
      do { try await worker.recover(retry) { try Whisper(modelDirectory: models) } }
      catch RecordingRecoveryError.expired { return 10 }
      catch RecordingRecoveryError.noSpeech { return 11 }
      catch WorkerError.pendingDelivery { return 12 }
      catch WorkerError.deliveryPaused { return 12 }
      catch AudioError.busy { return 13 }
      catch RecordingRecoveryError.unconfirmedSelection { return 14 }
      return 0
    }
    return try await worker.run() > 0 ? 1 : 0
  }
}
