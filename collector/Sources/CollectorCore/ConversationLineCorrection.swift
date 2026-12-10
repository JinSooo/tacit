import Foundation

public struct ConversationLine: Equatable, Sendable {
  public let prefix: String
  public let text: String
  public let ending: String

  private static let header = try! NSRegularExpression(
    pattern: #"^([ \t\u3000]*\[[0-9]{2}:[0-9]{2}:[0-9]{2}\][ \t\u3000]*)?([ \t\u3000]*(?:(?:我|对方(?:[ \t\u3000]*[0-9]+)?)[：:]|[^：\r\n]+：))?[ \t\u3000]*"#
  )
  private static let edgeSpace = try! NSRegularExpression(pattern: #"^\p{White_Space}+|\p{White_Space}+$"#)

  public init(_ raw: String) {
    let bytes = raw as NSString
    ending = bytes.length > 0 && bytes.character(at: bytes.length - 1) == 13 ? "\r" : ""
    let body = bytes.substring(to: bytes.length - ending.utf16.count) as NSString
    let length = Self.header.firstMatch(in: body as String, range: NSRange(location: 0, length: body.length))?.range.length ?? 0
    prefix = body.substring(to: length)
    text = body.substring(from: length)
  }

  public static func trimmed(_ text: String) -> String {
    edgeSpace.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: text.utf16.count), withTemplate: "")
  }

  public static func validText(_ text: String) -> String? {
    guard !text.unicodeScalars.contains(where: {
      $0.properties.generalCategory == .control || $0.value == 0x2028 || $0.value == 0x2029
    }) else { return nil }
    let value = trimmed(text)
    return !value.isEmpty && value.unicodeScalars.count <= 1_000 ? value : nil
  }

  public static func exactly(_ left: String, _ right: String) -> Bool { left.utf8.elementsEqual(right.utf8) }

  public func replacingText(with input: String) -> String? {
    guard let replacement = Self.validText(input), !Self.exactly(replacement, Self.trimmed(text)) else { return nil }
    let updated = prefix + replacement + ending
    return Self.exactly(Self(updated).prefix, prefix) ? updated : nil
  }

  public static func replace(in body: String, revision: String, expected: String, index: Int,
                             original: String, input: String) -> Result<String, LineCorrectionFailure> {
    var lines = (body as NSString).components(separatedBy: "\n")
    let line = lines.indices.contains(index) ? Self(lines[index]) : nil
    guard revision == expected, let line, exactly(line.text, original) else {
      return .failure(.conflict(ConversationLineConflict(currentRevisionId: revision, currentText: line?.text)))
    }
    guard let replacement = line.replacingText(with: input) else { return .failure(.invalid) }
    lines[index] = replacement
    return .success(lines.joined(separator: "\n"))
  }
}

public struct ConversationLineConflict: Error, Decodable, Equatable, Sendable {
  public let currentRevisionId: String?
  public let currentText: String?

  public init(currentRevisionId: String?, currentText: String?) {
    self.currentRevisionId = currentRevisionId
    self.currentText = currentText
  }
}

public enum LineCorrectionFailure: Error, Equatable {
  case invalid
  case conflict(ConversationLineConflict)
}
