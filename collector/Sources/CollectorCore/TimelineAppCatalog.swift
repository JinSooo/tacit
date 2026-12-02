public struct TimelineKnownApp: Sendable {
  public let label: String
  public let kind: String
  public let mac: [String]
  public let windows: [String]
}

public enum TimelineAppCatalog {
  private static let byIdentifier = Dictionary(uniqueKeysWithValues: entries.flatMap { entry in
    (entry.mac + entry.windows).map { ($0.lowercased(), entry) }
  })

  public static func entry(for identifier: String?) -> TimelineKnownApp? {
    identifier.flatMap { byIdentifier[$0.lowercased()] }
  }
}
