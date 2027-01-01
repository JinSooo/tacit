import Foundation
import os

package struct CloudTranscriptionPreset: Decodable, Identifiable, Sendable {
  enum WireFormat: String, Decodable, Sendable {
    case transcriptions = "openai-transcriptions"
    case chatAudio = "chat-input-audio"
  }

  package let id, label, labelEN: String
  let wireFormat: WireFormat
  let baseURL, model: String
  let workspacePlaceholder: String?
  package let keyURL: URL?
  let maxSeconds, maxBytes: Int

  package var needsWorkspace: Bool { workspacePlaceholder != nil }
  package var needsCustomEndpoint: Bool { baseURL.isEmpty }

  private enum CodingKeys: String, CodingKey {
    case id, label, labelEN = "label_en", wireFormat = "protocol", baseURL = "base_url", model
    case workspacePlaceholder = "workspace_placeholder", keyURL = "key_url"
    case maxSeconds = "max_seconds", maxBytes = "max_bytes"
  }

  package static let all = (try? JSONDecoder().decode([Self].self, from: Data(TranscriptionPresetCatalog.json.utf8))) ?? []
}

package struct CloudTranscriptionSettings: Codable, Equatable, Sendable {
  package enum Mode: String, Codable, Sendable { case local, cloud }

  // Stored per installation. A missing quality keeps pre-existing installations on SenseVoice.
  package var quality: String?
  package var localQuality: TranscriptionQuality {
    mode == .local ? quality.flatMap(TranscriptionQuality.init(rawValue:)) ?? .fast : .fast
  }
  package var mode: Mode
  package var preset: String
  package var workspaceID, baseURL, model: String

  package init(mode: Mode = .local, preset: String = "dashscope", workspaceID: String = "",
               baseURL: String = "", model: String = "") {
    self.mode = mode
    self.preset = preset
    self.workspaceID = workspaceID
    self.baseURL = baseURL
    self.model = model
  }

  package var provider: CloudTranscriptionPreset? { CloudTranscriptionPreset.all.first { $0.id == preset } }

  package var endpoint: CloudTranscriptionEndpoint? {
    guard mode == .cloud, let provider else { return nil }
    var address = provider.needsCustomEndpoint ? trim(baseURL) : provider.baseURL
    if let placeholder = provider.workspacePlaceholder {
      let workspace = trim(workspaceID)
      guard workspace.wholeMatch(of: #/[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?/#) != nil else { return nil }
      address = address.replacingOccurrences(of: placeholder, with: workspace)
    }
    guard var url = URLComponents(string: address), ["http", "https"].contains(url.scheme ?? ""),
          let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
          url.query == nil, url.fragment == nil else { return nil }
    while url.percentEncodedPath.hasSuffix("/") { url.percentEncodedPath.removeLast() }
    url.percentEncodedPath += provider.wireFormat == .chatAudio ? "/chat/completions" : "/audio/transcriptions"
    let model = provider.needsCustomEndpoint ? trim(self.model) : provider.model
    guard !model.isEmpty, !model.contains(where: \.isNewline), let target = url.url else { return nil }
    return CloudTranscriptionEndpoint(preset: provider, url: target, model: model)
  }

  private func trim(_ value: String) -> String { value.trimmingCharacters(in: .whitespacesAndNewlines) }
  private static let filename = "transcription-settings.json"

  package static func load(in directory: URL) -> Self {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent(filename)),
          let settings = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
    return settings
  }

  // Cleanup must keep the last local choice even in cloud mode. Only a genuinely
  // absent preference means Fast. An unreadable or unknown choice protects both.
  static func storedQuality(in directory: Int32) throws -> TranscriptionQuality? {
    let fd = openat(directory, filename, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    if fd < 0 { return errno == ENOENT ? .fast : nil }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
          info.st_size <= 65_536,
          let data = try FileHandle(fileDescriptor: fd, closeOnDealloc: false).read(upToCount: 65_537),
          data.count == info.st_size else { return nil }
    let settings = try JSONDecoder().decode(Self.self, from: data)
    guard let quality = settings.quality else { return .fast }
    return TranscriptionQuality(rawValue: quality)
  }

  package func save(in directory: URL) throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let use = try TranscriptionModelUse(in: directory)
    defer { use.release() }
    try PrivateFile.write(JSONEncoder().encode(self), to: directory.appendingPathComponent(Self.filename))
  }
}

package struct CloudTranscriptionEndpoint: Sendable {
  let preset: CloudTranscriptionPreset
  let url: URL
  let model: String

  func accepts(sampleCount: Int) -> Bool {
    sampleCount > 0 && sampleCount <= preset.maxSeconds * 16_000 && sampleCount <= (preset.maxBytes - 44) / 2
  }
}

package enum CloudTranscriptionError: String, Error, Equatable {
  case key, busy, server, response, network
}

package struct CloudTranscriptionClient {
  package typealias Transport = (URLRequest) throws -> (Data, Int)
  private let transport: Transport

  package init(transport: @escaping Transport) { self.transport = transport }
  package init() { self.init(transport: Self.send) }

  package func testConnection(endpoint: CloudTranscriptionEndpoint, key: String) throws {
    _ = try recognize(Array(repeating: 0, count: 16_000), endpoint: endpoint, key: key)
  }

  package func recognize(_ samples: [Float], endpoint: CloudTranscriptionEndpoint, key: String) throws -> String {
    let wav = WorkerLogic.wav(pcm16: samples.lazy.map { sample in
      Int16(clamping: Int((max(-1, min(1, sample)) * 32_768).rounded()))
    })
    var request = URLRequest(url: endpoint.url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
    request.httpMethod = "POST"
    request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
    switch endpoint.preset.wireFormat {
    case .chatAudio:
      let content = ["type": "input_audio", "input_audio": ["data": "data:audio/wav;base64,\(wav.base64EncodedString())"]] as [String: Any]
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: [
        "model": endpoint.model, "stream": false,
        "messages": [["role": "user", "content": [content]]],
        "asr_options": ["enable_itn": false],
      ])
    case .transcriptions:
      let boundary = UUID().uuidString
      request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
      var body = Data(("--\(boundary)\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n\(endpoint.model)\r\n" +
        "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\n" +
        "Content-Type: audio/wav\r\n\r\n").utf8)
      body.append(wav)
      body.append(Data("\r\n--\(boundary)--\r\n".utf8))
      request.httpBody = body
    }

    let (data, status): (Data, Int)
    do { (data, status) = try transport(request) }
    catch let error as CloudTranscriptionError { throw error }
    catch { throw CloudTranscriptionError.network }
    switch status {
    case 200..<300: break
    case 401, 403: throw CloudTranscriptionError.key
    case 429: throw CloudTranscriptionError.busy
    case 500..<600: throw CloudTranscriptionError.server
    default: throw CloudTranscriptionError.response
    }
    guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      throw CloudTranscriptionError.response
    }
    let text: String?
    switch endpoint.preset.wireFormat {
    case .chatAudio:
      let choice = (json["choices"] as? [[String: Any]])?.first
      text = (choice?["message"] as? [String: Any])?["content"] as? String
    case .transcriptions:
      text = json["text"] as? String
    }
    guard let text else { throw CloudTranscriptionError.response }
    return text.replacingOccurrences(of: #"<\|[^<>]*?\|>"#, with: "", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static let timeout: TimeInterval = 30

  // The analyzer is synchronous. Only URLSession's callback queue delivers the result.
  private static func send(_ request: URLRequest) throws -> (Data, Int) {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForResource = timeout
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    let session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let done = DispatchSemaphore(value: 0)
    let result = OSAllocatedUnfairLock<Result<(Data, Int), CloudTranscriptionError>>(initialState: .failure(.network))
    session.dataTask(with: request) { data, response, error in
      defer { done.signal() }
      guard error == nil else { return }
      result.withLock {
        if let data, let http = response as? HTTPURLResponse {
          $0 = .success((data, http.statusCode))
        } else {
          $0 = .failure(.response)
        }
      }
    }.resume()
    guard done.wait(timeout: .now() + timeout) == .success else { throw CloudTranscriptionError.network }
    return try result.withLock { try $0.get() }
  }

  private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
      completionHandler(nil)
    }
  }
}

package struct CloudTranscription {
  let settings: () -> CloudTranscriptionSettings
  package var localQuality: TranscriptionQuality { settings().localQuality }
  package var usesFastLocal: Bool {
    let current = settings()
    return current.mode == .local && current.localQuality == .fast
  }
  let readKey: (String) throws -> String?
  let client: CloudTranscriptionClient

  package init(settings: @escaping () -> CloudTranscriptionSettings, readKey: @escaping (String) throws -> String?,
               client: CloudTranscriptionClient = CloudTranscriptionClient()) {
    self.settings = settings
    self.readKey = readKey
    self.client = client
  }

  package func recognize(_ samples: [Float]) throws -> String? {
    guard let endpoint = settings().endpoint, endpoint.accepts(sampleCount: samples.count),
          let key = try? readKey(endpoint.preset.id), !key.isEmpty else { return nil }
    return try client.recognize(samples, endpoint: endpoint, key: key)
  }
}
