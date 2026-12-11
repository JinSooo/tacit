import Foundation

public struct ConversationParticipantAlias: Decodable, Hashable, Sendable {
  public let participant: String
  public let name: String?
  public let aliasRevision: String

  private static let prefix = try! NSRegularExpression(
    pattern: #"^([ \t　]*(?:\[\d\d:\d\d:\d\d\][ \t　]*)?)对方[ \t　]*([0-9]+)([：:])"#
  )
  private static let invalid = try! NSRegularExpression(pattern: #"[\p{Cc}\p{Cs}\u2028\u2029：:\[\]]"#)
  private static let edges = try! NSRegularExpression(pattern: #"^\p{White_Space}+|\p{White_Space}+$"#)
  private static let reserved = try! NSRegularExpression(
    pattern: #"^(?:我|对方(?:\p{White_Space}*[0-9]+)?|me|speaker\p{White_Space}*[0-9]+)$"#,
    options: .caseInsensitive
  )

  public static func number(in line: String) -> String? {
    let raw = line as NSString
    guard let match = prefix.firstMatch(in: line, range: NSRange(location: 0, length: raw.length)) else { return nil }
    let number = raw.substring(with: match.range(at: 2)).drop(while: { $0 == "0" })
    return number.isEmpty ? nil : String(number)
  }

  public static func normalized(_ input: String) -> String? {
    let range = NSRange(location: 0, length: input.utf16.count)
    guard invalid.firstMatch(in: input, range: range) == nil else { return nil }
    let name = edges.stringByReplacingMatches(in: input, range: range, withTemplate: "")
    guard name.unicodeScalars.count <= 32,
          reserved.firstMatch(in: name, range: NSRange(location: 0, length: name.utf16.count)) == nil,
          RecordRedaction.string(name).count == 0 else { return nil }
    return name
  }

  public static func display(_ line: String, name: String) -> String {
    let raw = line as NSString
    guard let match = prefix.firstMatch(in: line, range: NSRange(location: 0, length: raw.length)) else { return line }
    let range = NSRange(location: NSMaxRange(match.range(at: 1)), length: match.range(at: 3).location - NSMaxRange(match.range(at: 1)))
    return raw.replacingCharacters(in: range, with: name)
  }
}

public struct ParticipantSearchMatch: Decodable, Hashable, Sendable {
  public let revisionId: String
  public let lineIndex: Int
  public let text: String
}
