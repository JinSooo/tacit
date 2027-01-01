import AudioAnalysis
import AudioStore
import CollectorCore
import Foundation
import Testing
@testable import ra_audio_worker

private enum SyntheticCloud {
  static let key = "sk-synthetic"
  static let settings = CloudTranscriptionSettings(mode: .cloud, preset: "openai-compatible",
    baseURL: "http://127.0.0.1:18080/v1", model: "whisper-synthetic")

  static func fixture() throws -> [String: Any] {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: root.appendingPathComponent("schema/fixtures/transcription-requests.json"))
    return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
  }
}

@Test func cloudTranscriptionSharedRequests() throws {
  let fixture = try SyntheticCloud.fixture()
  let audio = try #require(fixture["audio"] as? [String: Any])
  let pcm = try #require(audio["pcm16"] as? [Int16])
  let samples = pcm.map { Float($0) / 32_768 }
  let base64 = try #require(audio["wav_base64"] as? String)
  let wav = try #require(Data(base64Encoded: base64))
  let requests = try #require(fixture["requests"] as? [[String: Any]])
  for example in requests {
    let name = try #require(example["name"] as? String)
    let preset = try #require(example["preset"] as? String)
    let baseURL = try #require(example["base_url"] as? String)
    let model = try #require(example["model"] as? String)
    let settings = CloudTranscriptionSettings(mode: .cloud, preset: preset, workspaceID: "ws-synthetic-42",
      baseURL: baseURL, model: model)
    let endpoint = try #require(settings.endpoint)
    let expected = try #require(example["expect"] as? [String: Any])
    let response = try #require(example["response"])
    let client = CloudTranscriptionClient { request in
      #expect(request.httpMethod == expected["method"] as? String, "\(name)")
      #expect(request.url?.absoluteString == expected["url"] as? String, "\(name)")
      #expect(request.value(forHTTPHeaderField: "Authorization") == expected["authorization"] as? String, "\(name)")
      #expect(request.timeoutInterval == 30)
      let body = try #require(request.httpBody)
      if let json = expected["json"] as? NSDictionary {
        #expect(request.value(forHTTPHeaderField: "Content-Type") == expected["content_type"] as? String)
        #expect(try JSONSerialization.jsonObject(with: body) as? NSDictionary == json)
      } else {
        let contentType = try #require(request.value(forHTTPHeaderField: "Content-Type"))
        let prefix = "multipart/form-data; boundary="
        try #require(contentType.hasPrefix(prefix))
        let boundary = String(contentType.dropFirst(prefix.count))
        let form = try #require(expected["multipart"] as? [String: Any])
        let file = try #require(form["file"] as? [String: String])
        let filename = try #require(file["filename"])
        let mime = try #require(file["content_type"])
        let modelField = try #require(form["model"] as? String)
        var expectedBody = Data(("--\(boundary)\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n\(modelField)\r\n" +
          "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(filename)\"\r\n" +
          "Content-Type: \(mime)\r\n\r\n").utf8)
        expectedBody.append(wav)
        expectedBody.append(Data("\r\n--\(boundary)--\r\n".utf8))
        #expect(body == expectedBody, "\(name)")
      }
      return (try JSONSerialization.data(withJSONObject: response), 200)
    }
    #expect(try client.recognize(samples, endpoint: endpoint, key: SyntheticCloud.key) == example["text"] as? String, "\(name)")
  }
}

@Test func cloudTranscriptionConnectionTestAcceptsEmptyTextAndSendsSilence() throws {
  let endpoint = try #require(SyntheticCloud.settings.endpoint)
  let client = CloudTranscriptionClient { request in
    let wav = WorkerLogic.wav(Array(repeating: 0, count: 16_000))
    let body = try #require(request.httpBody)
    #expect(body.range(of: wav) != nil)
    return (Data(#"{"text":""}"#.utf8), 200)
  }
  try client.testConnection(endpoint: endpoint, key: SyntheticCloud.key)
}

@Test func cloudTranscriptionSharedFailures() throws {
  let fixture = try SyntheticCloud.fixture()
  let failures = try #require(fixture["failures"] as? [[String: Any]])
  let endpoint = try #require(SyntheticCloud.settings.endpoint)
  for example in failures {
    let name = try #require(example["name"] as? String)
    let rawKind = try #require(example["kind"] as? String)
    let kind = try #require(CloudTranscriptionError(rawValue: rawKind))
    let status = try #require(example["status"] as? Int)
    let body = try failureBody(example)
    let client = CloudTranscriptionClient { _ in (body, status) }
    #expect(throws: kind, "\(name)") {
      try client.recognize([0], endpoint: endpoint, key: SyntheticCloud.key)
    }
  }
}

private func failureBody(_ example: [String: Any]) throws -> Data {
  if let raw = example["raw"] as? String { return Data(raw.utf8) }
  return try JSONSerialization.data(withJSONObject: try #require(example["body"]))
}

@Test(arguments: ["bad key", "rate limited", "not json", "timeout", "offline"])
func cloudTranscriptionWorkerFallsBack(name: String) async throws {
  let examples = try #require(SyntheticCloud.fixture()["failures"] as? [[String: Any]])
  let result: Result<(Data, Int), URLError>
  if let example = examples.first(where: { $0["name"] as? String == name }) {
    result = .success((try failureBody(example), try #require(example["status"] as? Int)))
  } else {
    result = .failure(URLError(name == "timeout" ? .timedOut : .notConnectedToInternet))
  }
  let samples = (0..<64_000).map { Float(sin(Double($0) * 0.1) * 0.2) }
  let (root, store, _) = try fixture([samples])
  defer { try? FileManager.default.removeItem(at: root) }
  let hub = FakeHub(), models = FakeModels()
  var requests = 0
  let cloud = CloudTranscription(settings: { SyntheticCloud.settings }, readKey: { _ in SyntheticCloud.key },
    client: CloudTranscriptionClient { _ in requests += 1; return try result.get() })
  let worker = Worker(store: store, hub: hub, device: "mac-test", cloud: cloud) { models }
  #expect(try await worker.run() == 0)
  #expect(requests == 1)
  #expect(models.transcriptions == 1)
  let record = try #require(hub.records.first?["body"] as? String)
  #expect(record.contains("合成测试文字"))
}

@Test func cloudTranscriptionSkipsUnconfiguredAndOversizeClips() throws {
  let local = SyntheticCloud.settings
  let dashscope = CloudTranscriptionSettings(mode: .cloud, preset: "dashscope", workspaceID: "test-42")
  let unconfigured = [CloudTranscriptionSettings(), .init(mode: .cloud),
    .init(mode: .cloud, preset: "openai-compatible", model: "synthetic"),
    .init(mode: .cloud, preset: "openai-compatible", baseURL: local.baseURL)]
  let client = CloudTranscriptionClient { _ in
    Issue.record("A clip that should stay on the device was uploaded.")
    return (Data(), 200)
  }

  for settings in unconfigured {
    let cloud = CloudTranscription(settings: { settings }, readKey: { _ in SyntheticCloud.key }, client: client)
    #expect(try cloud.recognize([0]) == nil)
  }
  let noKey = CloudTranscription(settings: { local }, readKey: { _ in nil }, client: client)
  #expect(try noKey.recognize([0]) == nil)

  let duration = CloudTranscription(settings: { dashscope }, readKey: { _ in SyntheticCloud.key }, client: client)
  #expect(try duration.recognize(Array(repeating: 0, count: 180 * 16_000 + 1)) == nil)
  let silicon = CloudTranscriptionSettings(mode: .cloud, preset: "siliconflow")
  let size = CloudTranscription(settings: { silicon }, readKey: { _ in SyntheticCloud.key }, client: client)
  #expect(try size.recognize(Array(repeating: 0, count: (52_428_800 - 44) / 2 + 1)) == nil)
}

@Test func cloudTranscriptionSecretOnlyUsesKeychainInputAndAuthorization() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("cloud-key-test-\(UUID().uuidString)")
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let key = "sk-fictional-only-\(UUID().uuidString)"
  let hex = key.utf8.map { String(format: "%02x", $0) }.joined()
  let service = "tacit-transcription-test"
  var saved = ""
  let secrets = CloudTranscriptionSecrets(service: service) { arguments, input in
    for value in arguments {
      #expect(!value.contains(key))
      #expect(!value.contains(hex))
    }
    if let input {
      #expect(arguments == ["-i"])
      #expect(String(decoding: input, as: UTF8.self) == "add-generic-password -U -s \(service) -a transcription:openai-compatible -w \(hex)\n")
      saved = hex
      return (0, "")
    }
    if arguments.first == "delete-generic-password" {
      #expect(arguments == ["delete-generic-password", "-s", service, "-a", "transcription:openai-compatible"])
      saved = ""
      return (0, "")
    }
    #expect(arguments == ["find-generic-password", "-s", service, "-a", "transcription:openai-compatible", "-w"])
    return saved.isEmpty ? (44, "") : (0, saved)
  }
  try SyntheticCloud.settings.save(in: root)
  try secrets.save(key, for: "openai-compatible")
  #expect(try secrets.read(for: "openai-compatible") == key)
  for token in [key, hex] {
    #expect(!CommandLine.arguments.joined().contains(token))
    #expect(!ProcessInfo.processInfo.environment.values.joined().contains(token))
  }
  // Saving settings also creates the model lock directory. Check every file
  // underneath the test root, including files in that directory.
  for path in try FileManager.default.subpathsOfDirectory(atPath: root.path) {
    let file = root.appendingPathComponent(path)
    if try file.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true { continue }
    let contents = try String(contentsOf: file, encoding: .utf8)
    #expect(!contents.contains(key))
    #expect(!contents.contains(hex))
  }
  try secrets.clear(for: "openai-compatible")
  #expect(try secrets.read(for: "openai-compatible") == nil)
}
