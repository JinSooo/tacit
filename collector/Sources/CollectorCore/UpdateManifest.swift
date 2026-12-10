import Foundation

/// 官网 `latest.json` 里 Mac 版的最新版本。不带任何本机信息。
public struct UpdateManifest: Equatable, Sendable {
  public static let url = URL(string: "https://tacit.jinso.top/latest.json")!
  public let version: String
  public let page: URL
  public let mirrors: [URL]

  /// 只接受比当前更新的 Mac 版本。下载副本为可选项。
  public static func newer(than current: String?, in data: Data) -> UpdateManifest? {
    guard let current, let parts = components(current),
          let file = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let mac = file["mac"] as? [String: Any], let version = mac["version"] as? String,
          let latest = components(version), let pageValue = mac["url"] as? String, let page = httpsURL(pageValue),
          latest.lexicographicallyPrecedes(parts) == false, latest != parts else { return nil }
    var seen = Set<URL>()
    let mirrors = (mac["mirrors"] as? [Any] ?? []).compactMap { value -> URL? in
      guard let value = value as? String, let url = httpsURL(value), seen.insert(url).inserted else { return nil }
      return url
    }
    return UpdateManifest(version: version, page: page, mirrors: mirrors)
  }

  public static func httpsURL(_ value: String) -> URL? {
    guard let url = URL(string: value, encodingInvalidCharacters: false), url.scheme == "https",
          let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { return nil }
    return url
  }

  /// `0.6.4` → [0, 6, 4]；少于三段补 0，非数字（开发版等）返回 nil。
  static func components(_ version: String) -> [Int]? {
    let pieces = version.split(separator: ".", omittingEmptySubsequences: false)
    guard (1...4).contains(pieces.count) else { return nil }
    var numbers: [Int] = []
    for piece in pieces {
      guard !piece.isEmpty, piece.allSatisfy(\.isASCII), let n = Int(piece), n >= 0 else { return nil }
      numbers.append(n)
    }
    return numbers + Array(repeating: 0, count: 4 - numbers.count)
  }
}
