import CryptoKit
import Foundation

enum StorageProvider: String, Codable { case webdav, s3 }

enum StoragePreset: String, Codable, CaseIterable, Identifiable {
  case webdav, s3, r2, b2, infinicloud, jianguoyun

  var id: Self { self }
  var provider: StorageProvider { [.s3, .r2, .b2].contains(self) ? .s3 : .webdav }
  var label: String {
    switch self {
    case .webdav: return "WebDAV"
    case .s3: return "S3"
    case .r2: return "Cloudflare R2"
    case .b2: return "Backblaze B2"
    case .infinicloud: return "InfiniCLOUD"
    case .jianguoyun: return words("坚果云", "Nutstore")
    }
  }

  var storageQuota: Int64? {
    switch self {
    case .r2, .b2: return 10_000_000_000
    case .infinicloud: return 20_000_000_000
    default: return nil
    }
  }
  var monthlyUploadQuota: Int64? { self == .jianguoyun ? 1_000_000_000 : nil }

  func account(address: String, user: String, password: String, bucket: String, region: String) throws -> StorageAccount {
    let input = address.trimmingCharacters(in: .whitespacesAndNewlines)
    let area = region.trimmingCharacters(in: .whitespacesAndNewlines)
    let endpoint: String
    switch self {
    case .r2:
      guard input.storageMatches("[A-Fa-f0-9]{32}") else { throw StorageError.address }
      endpoint = "https://\(input.lowercased()).r2.cloudflarestorage.com"
    case .b2:
      guard area.storageMatches("[a-z]{2}(-[a-z]+)+-[0-9]{3}") else { throw StorageError.address }
      endpoint = "https://s3.\(area).backblazeb2.com"
    case .jianguoyun:
      let folder = input.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
      guard !folder.contains("%"), !folder.contains("\\"),
            folder.isEmpty || folder.components(separatedBy: "/").allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." })
      else { throw StorageError.address }
      var parts = URLComponents()
      parts.scheme = "https"
      parts.host = "dav.jianguoyun.com"
      parts.path = folder.isEmpty ? "/dav/" : "/dav/\(folder)/"
      guard let value = parts.string else { throw StorageError.address }
      endpoint = value
    default: endpoint = input
    }
    let account = StorageAccount(preset: self, endpoint: endpoint, user: user.trimmingCharacters(in: .whitespacesAndNewlines),
                                 password: password, bucket: bucket.trimmingCharacters(in: .whitespacesAndNewlines),
                                 region: self == .r2 ? "auto" : area)
    _ = try account.base()
    return account
  }
}

struct StorageAccount: Codable, Equatable {
  let preset: StoragePreset
  let endpoint: String
  let user: String
  let password: String
  let bucket: String
  let region: String

  func base() throws -> URL {
    func valid(_ value: String, max: Int) -> Bool {
      !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && value.utf8.count <= max &&
        value.rangeOfCharacter(from: .controlCharacters) == nil
    }
    guard valid(endpoint, max: 2048), valid(user, max: 512), valid(password, max: 2048),
          var parts = URLComponents(string: endpoint), parts.scheme == "https",
          let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
          parts.query == nil, parts.fragment == nil, (1...65535).contains(parts.port ?? 443),
          !parts.path.contains("\\"), !parts.percentEncodedPath.lowercased().contains("%2f"),
          !parts.path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }),
          parts.path.rangeOfCharacter(from: .controlCharacters) == nil
    else { throw StorageError.address }

    if preset.provider == .s3 {
      guard parts.path.isEmpty || parts.path == "/", bucket.storageMatches("[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]"),
            !bucket.contains(".."), region.storageMatches("[a-z0-9-]{1,63}"),
            user.storageMatches("[A-Za-z0-9_.-]{1,512}") else { throw StorageError.address }
      parts.host = host.lowercased()
      parts.path = "/\(bucket)/"
    } else {
      guard !user.contains(":") else { throw StorageError.address }
      if preset == .infinicloud {
        guard host.lowercased().storageMatches("[a-z0-9-]+\\.(teracloud\\.jp|infini-cloud\\.net)"),
              parts.port ?? 443 == 443, !parts.path.isEmpty, parts.path != "/" else { throw StorageError.address }
      }
      if !parts.percentEncodedPath.hasSuffix("/") { parts.percentEncodedPath += "/" }
    }
    guard let url = parts.url else { throw StorageError.address }
    return url
  }

  func request(_ method: String, object: String, body: Data? = nil, match: String? = nil,
               create: Bool = false, version: String? = nil, at now: Date = Date()) throws -> URLRequest {
    guard object.storageMatches("[a-z0-9-]{1,160}"),
          version?.storageMatches("[A-Za-z0-9_-]{1,256}") ?? true,
          match?.storageStrongTag ?? true else { throw StorageError.invalid }
    let url = try base().appending(path: object)
    guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw StorageError.address }
    if let version { parts.percentEncodedQuery = "versionId=\(version)" }
    guard let target = parts.url else { throw StorageError.address }
    var request = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 45)
    request.httpMethod = method
    request.httpBody = body
    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    if let match { request.setValue(match, forHTTPHeaderField: "If-Match") }
    if create { request.setValue("*", forHTTPHeaderField: "If-None-Match") }
    if body != nil { request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type") }
    if preset.provider == .s3 {
      let signature = try s3Headers(method, parts: parts, body: body ?? Data(), now: now)
      for (key, value) in signature { request.setValue(value, forHTTPHeaderField: key) }
    } else {
      let token = Data("\(user):\(password)".utf8).base64EncodedString()
      request.setValue("Basic \(token)", forHTTPHeaderField: "Authorization")
    }
    return request
  }

  private func s3Headers(_ method: String, parts: URLComponents, body: Data, now: Date) throws -> [String: String] {
    guard var host = parts.host?.lowercased() else { throw StorageError.address }
    if let port = parts.port, port != 443 { host += ":\(port)" }
    let clock = DateFormatter()
    clock.calendar = Calendar(identifier: .gregorian)
    clock.locale = Locale(identifier: "en_US_POSIX")
    clock.timeZone = TimeZone(secondsFromGMT: 0)
    clock.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
    let instant = clock.string(from: now)
    let day = String(instant.prefix(8))
    let hash = SHA256.hash(data: body).storageHex
    let signed = "host;x-amz-content-sha256;x-amz-date"
    let scope = "\(day)/\(region)/s3/aws4_request"
    let canonical = "\(method)\n\(parts.percentEncodedPath)\n\(parts.percentEncodedQuery ?? "")\nhost:\(host)\n" +
      "x-amz-content-sha256:\(hash)\nx-amz-date:\(instant)\n\n\(signed)\n\(hash)"
    let toSign = "AWS4-HMAC-SHA256\n\(instant)\n\(scope)\n\(SHA256.hash(data: Data(canonical.utf8)).storageHex)"
    var signing = SymmetricKey(data: Data(("AWS4" + password).utf8))
    for part in [day, region, "s3", "aws4_request"] {
      signing = SymmetricKey(data: Data(HMAC<SHA256>.authenticationCode(for: Data(part.utf8), using: signing)))
    }
    let signature = HMAC<SHA256>.authenticationCode(for: Data(toSign.utf8), using: signing).storageHex
    return [
      "x-amz-content-sha256": hash, "x-amz-date": instant,
      "Authorization": "AWS4-HMAC-SHA256 Credential=\(user)/\(scope), SignedHeaders=\(signed), Signature=\(signature)"
    ]
  }
}

extension String {
  func storageMatches(_ pattern: String) -> Bool {
    range(of: "\\A(?:\(pattern))\\z", options: .regularExpression) != nil
  }

  var storageStrongTag: Bool { storageMatches("\"[!#-~]{1,192}\"") }
}

struct StorageRemoteObject: Equatable, Sendable {
  let data: Data
  let tag: String?
  let size: Int64
  let version: String?
}

protocol StorageRemote: Sendable {
  func get(_ name: String, limit: Int) async throws -> StorageRemoteObject?
  func head(_ name: String) async throws -> StorageRemoteObject?
  func put(_ name: String, _ data: Data, match: String?, create: Bool, beforeWrite: @Sendable () throws -> Void) async throws
  func remove(_ name: String, prior: StorageRemoteObject) async throws
  func removable(_ object: StorageRemoteObject) -> Bool
}

private final class StorageNoRedirects: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

final class StorageHTTP: StorageRemote, Sendable {
  private let account: StorageAccount
  private let session: URLSession
  private let b2: Bool

  init(_ account: StorageAccount) throws {
    let address = try account.base()
    self.account = account
    b2 = account.preset.provider == .s3 && address.host?.hasSuffix(".backblazeb2.com") == true
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 45
    config.timeoutIntervalForResource = 60
    session = URLSession(configuration: config, delegate: StorageNoRedirects(), delegateQueue: nil)
  }

  deinit { session.invalidateAndCancel() }

  func get(_ name: String, limit: Int) async throws -> StorageRemoteObject? {
    try await send("GET", name, limit: limit)
  }

  func head(_ name: String) async throws -> StorageRemoteObject? {
    try await send("HEAD", name)
  }

  func put(_ name: String, _ data: Data, match: String?, create: Bool, beforeWrite: @Sendable () throws -> Void) async throws {
    do { _ = try await send("PUT", name, body: data, match: match, create: create, beforeWrite: beforeWrite) }
    catch StorageError.unsupported {
      // B2 can explicitly reject conditional PUT. The catalog has one writer.
      // Retry only after rechecking the prior object, never after an HTTP conflict.
      guard b2, create || (name.hasSuffix("-index") && match != nil) else { throw StorageError.unsupported }
      let old = try await head(name)
      guard create ? old == nil : old?.tag == match else { throw StorageError.changed }
      _ = try await send("PUT", name, body: data, beforeWrite: beforeWrite)
    }
  }

  func removable(_ object: StorageRemoteObject) -> Bool { object.tag != nil && (!b2 || object.version != nil) }

  func remove(_ name: String, prior: StorageRemoteObject) async throws {
    guard name.storageMatches("tacit-ios-v1-[a-f0-9]{32}-(block|point)-[a-f0-9]{64}"),
          removable(prior), let tag = prior.tag else { throw StorageError.unsupported }
    if b2 {
      guard let head = try await self.head(name), head.tag == tag, head.version == prior.version else { throw StorageError.changed }
    }
    _ = try await send("DELETE", name, match: b2 ? nil : tag, version: b2 ? prior.version : nil)
  }

  private func send(_ method: String, _ name: String, limit: Int = 0, body: Data? = nil, match: String? = nil,
                    create: Bool = false, version: String? = nil,
                    beforeWrite: @Sendable () throws -> Void = {}) async throws -> StorageRemoteObject? {
    let request = try account.request(method, object: name, body: body, match: match, create: create, version: version)
    try beforeWrite()
    let (stream, reply) = try await session.bytes(for: request)
    guard let response = reply as? HTTPURLResponse else { throw StorageError.unavailable }
    let status = response.statusCode
    switch status {
    case 404 where method == "GET" || method == "HEAD": return nil
    case 401, 403: throw StorageError.access
    case 409, 412: throw StorageError.changed
    case 413, 507: throw StorageError.tooLarge
    case 501: throw StorageError.unsupported
    case 300...399, 400, 404, 405: throw StorageError.address
    default: break
    }
    let success = method == "PUT" ? [200, 201, 204] : method == "DELETE" ? [200, 204] : [200]
    guard success.contains(status) else { throw StorageError.unavailable }
    let tag = response.value(forHTTPHeaderField: "ETag").flatMap { $0.storageStrongTag ? $0 : nil }
    let versionID = response.value(forHTTPHeaderField: "x-amz-version-id")
      .flatMap { $0.storageMatches("[A-Za-z0-9_-]{1,256}") ? $0 : nil }
    var data = Data()
    if method == "GET" {
      guard response.expectedContentLength <= Int64(limit) else { throw StorageError.tooLarge }
      for try await byte in stream {
        guard data.count < limit else { throw StorageError.tooLarge }
        data.append(byte)
      }
    }
    let size = method == "GET" ? Int64(data.count) : response.expectedContentLength
    return StorageRemoteObject(data: data, tag: tag, size: size, version: versionID)
  }
}
