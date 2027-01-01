import CryptoKit
import Foundation

enum SpeechSetupError: Error { case needed, unavailable, invalid }

struct SpeechResource: Decodable, Sendable {
  let file: String
  let bytes: Int
  let sha256: String
  let optional: Bool
  let urls: [URL]

  static func catalog() throws -> [Self] {
    guard let manifest = Bundle.main.url(forResource: "SpeechModels", withExtension: "json") else {
      throw SpeechSetupError.invalid
    }
    let files = try JSONDecoder().decode([Self].self, from: Data(contentsOf: manifest))
    guard !files.isEmpty, files.contains(where: { !$0.optional }) else { throw SpeechSetupError.invalid }
    return files
  }

  func hasExpectedSize(_ url: URL) throws -> Bool {
    let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
    return info.isRegularFile == true && info.isSymbolicLink != true && info.fileSize == bytes
  }

  func verified(_ url: URL) throws -> Bool {
    guard try hasExpectedSize(url) else { return false }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hash = SHA256()
    while let block = try handle.read(upToCount: 256 * 1024), !block.isEmpty {
      try Task.checkCancellation()
      hash.update(data: block)
    }
    return hash.finalize().map { String(format: "%02x", $0) }.joined() == sha256
  }
}

// Never buffer a whole model in memory or put a second copy in the URL cache.
private final class SpeechDownload: NSObject, URLSessionDownloadDelegate {
  let limit: Int
  init(limit: Int) { self.limit = limit }

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                  totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
    if totalBytesWritten > limit || totalBytesExpectedToWrite > limit { downloadTask.cancel() }
  }

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(request.url?.scheme == "https" ? request : nil)
  }

  static func fetch(_ url: URL, _ limit: Int) async throws -> URL {
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.timeoutIntervalForRequest = 30
    config.timeoutIntervalForResource = 1200
    let session = URLSession(configuration: config)
    defer { session.finishTasksAndInvalidate() }
    let (temporary, reply) = try await session.download(from: url, delegate: SpeechDownload(limit: limit))
    guard (reply as? HTTPURLResponse)?.statusCode == 200, reply.url?.scheme == "https" else {
      try? FileManager.default.removeItem(at: temporary)
      throw SpeechSetupError.unavailable
    }
    return temporary
  }
}

// One writer per app. Keep verified siblings after a failed download. A restart
// verifies local files again before passing any of them to native inference.
actor SpeechInstaller {
  struct Installation: Sendable { let directory: URL; let music: Bool }
  typealias Fetch = @Sendable (URL, Int) async throws -> URL
  static let shared = SpeechInstaller(directory: URL.applicationSupportDirectory.appending(path: "Speech"))
  private let directory: URL
  private let resources: [SpeechResource]?
  private let fetch: Fetch
  private var pending: Task<Installation, Error>?

  init(directory: URL, resources: [SpeechResource]? = nil, fetch: @escaping Fetch = { try await SpeechDownload.fetch($0, $1) }) {
    self.directory = directory
    self.resources = resources
    self.fetch = fetch
  }

  // Estimate the first download without hashing hundreds of MB at app startup.
  // Installation always verifies content before native code can open it.
  func missingBytes() throws -> Int {
    let files = try resources ?? SpeechResource.catalog()
    return files.reduce(0) { total, resource in
      let present = (try? resource.hasExpectedSize(directory.appending(path: resource.file))) == true
      return present ? total : total + resource.bytes
    }
  }

  // Opening material the user picked must never initiate a download, even
  // when a file exists at the expected size but fails verification.
  func installed() throws -> Installation {
    let files = try resources ?? SpeechResource.catalog()
    var music = true
    for resource in files {
      if (try? resource.verified(directory.appending(path: resource.file))) == true { continue }
      guard resource.optional else { throw SpeechSetupError.needed }
      music = false
    }
    return Installation(directory: directory, music: music)
  }

  func prepare() async throws -> Installation {
    if let pending { return try await pending.value }
    let task = Task(priority: .utility) { try await self.install() }
    pending = task
    do { return try await task.value }
    catch { pending = nil; throw error }
  }

  private func install() async throws -> Installation {
    let files = try resources ?? SpeechResource.catalog()
    let fm = FileManager.default
    var root = directory
    try fm.createDirectory(at: root, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try root.setResourceValues(values)
    var music = true
    for resource in files {
      if resource.optional && !music { continue }
      let file = root.appending(path: resource.file)
      if (try? resource.verified(file)) == true { continue }
      try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      var installed = false
      for url in resource.urls where url.scheme == "https" {
        try Task.checkCancellation()
        let temporary: URL
        do { temporary = try await fetch(url, resource.bytes) } catch { continue }
        defer { try? fm.removeItem(at: temporary) }
        guard (try? resource.verified(temporary)) == true else { continue }
        try fm.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                             ofItemAtPath: temporary.path)
        // One atomic rename. A bad response can never replace an existing file.
        guard rename(temporary.path, file.path) == 0 else { throw LocalError.storage }
        installed = true
        break
      }
      if !installed {
        guard resource.optional else { throw SpeechSetupError.unavailable }
        music = false
      }
    }
    return Installation(directory: root, music: music)
  }
}
