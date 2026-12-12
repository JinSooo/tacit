import Foundation

/// The stored speaker label of one transcript line. Changing it is a correction of display and attribution only;
/// voices, the self speaker and transcription decisions never read it.
public struct ConversationSpeaker: Equatable, Sendable {
  public struct Choice: Equatable, Sendable {
    public let speaker: String
    public let name: String?
    public init(speaker: String, name: String?) {
      self.speaker = speaker
      self.name = name
    }
  }

  public let head: String
  public let label: String
  public let tail: String

  public static let metadataKey = "conversation_speaker_correction"
  private static let clock = try! NSRegularExpression(pattern: #"^[ \t　]*\[[0-9]{2}:[0-9]{2}:[0-9]{2}\][ \t　]*"#)
  private static let speaker = try! NSRegularExpression(pattern: #"^([ \t　]*)(我|对方(?:[ \t　]*[0-9]+)?)(?=[：:])"#)
  private static let canonicalLabel = try! NSRegularExpression(pattern: #"^(?:我|对方|对方 [1-9][0-9]*)$"#)

  public init?(_ raw: String) {
    let line = raw as NSString
    let clockLength = Self.clock.firstMatch(in: raw, range: NSRange(location: 0, length: line.length))?.range.length ?? 0
    let rest = line.substring(from: clockLength) as NSString
    guard let match = Self.speaker.firstMatch(in: rest as String, range: NSRange(location: 0, length: rest.length)) else { return nil }
    head = line.substring(to: clockLength) + rest.substring(with: match.range(at: 1))
    label = rest.substring(with: match.range(at: 2))
    tail = rest.substring(from: NSMaxRange(match.range))
  }

  /// "对方2" and "对方 02" are the same participant as "对方 2".
  public static func canonical(_ label: String) -> String {
    guard label.hasPrefix("对方") else { return label }
    let digits = label.dropFirst(2).drop(while: { $0 == " " || $0 == "\t" || $0 == "\u{3000}" })
    guard !digits.isEmpty, digits.allSatisfy({ $0.isASCII && $0.isNumber }) else { return label }
    let number = digits.drop(while: { $0 == "0" })
    return "对方 " + (number.isEmpty ? "0" : String(number))
  }

  public static func isCanonical(_ label: String) -> Bool {
    canonicalLabel.firstMatch(in: label, range: NSRange(location: 0, length: (label as NSString).length)) != nil
  }

  public static func replace(in body: String, revision: String, expected: String, index: Int, originalText: String,
                             originalSpeaker: String, speaker: String) -> Result<String, LineCorrectionFailure> {
    var lines = (body as NSString).components(separatedBy: "\n")
    let line = lines.indices.contains(index) ? lines[index] : nil
    let text = line.map { ConversationLine($0).text }
    let conflict = LineCorrectionFailure.conflict(ConversationLineConflict(currentRevisionId: revision, currentText: text))
    guard revision == expected, let line, let text, ConversationLine.exactly(text, originalText) else { return .failure(conflict) }
    guard let parts = Self(line) else { return .failure(.invalid) }
    guard ConversationLine.exactly(parts.label, originalSpeaker) else { return .failure(conflict) }
    guard isCanonical(speaker), canonical(parts.label) != speaker else { return .failure(.invalid) }
    lines[index] = parts.head + speaker + parts.tail
    return .success(lines.joined(separator: "\n"))
  }

  /// This recording's speakers plus "我", named where the conversation gave a name. The current speaker is left out.
  public static func choices(body: String, index: Int, names: [String: String], original: String?)
    -> (candidates: [Choice], restore: Choice?) {
    let lines = (body as NSString).components(separatedBy: "\n")
    guard lines.indices.contains(index) else { return ([], nil) }
    return choices(labels: labels(in: body), line: lines[index], names: names, original: original)
  }

  /// The speakers of one version, plus "我". Scan a version once, not once per line.
  public static func labels(in body: String) -> Set<String> {
    var seen: Set<String> = ["我"]
    for line in (body as NSString).components(separatedBy: "\n") {
      if let label = Self(line)?.label { seen.insert(canonical(label)) }
    }
    return seen
  }

  public static func choices(labels seen: Set<String>, line: String, names: [String: String], original: String?)
    -> (candidates: [Choice], restore: Choice?) {
    guard let parts = Self(line) else { return ([], nil) }
    let current = canonical(parts.label)
    func rank(_ label: String) -> Int {
      label == "我" ? -1 : label == "对方" ? Int.max : Int(label.dropFirst(3)) ?? Int.max
    }
    func choice(_ speaker: String) -> Choice { Choice(speaker: speaker, name: names[String(speaker.dropFirst(3))]) }
    let candidates = seen.filter { $0 != current && isCanonical($0) }.sorted { rank($0) < rank($1) }.map(choice)
    let restore = original.map(canonical).flatMap { $0 != current && isCanonical($0) ? choice($0) : nil }
    return (candidates, restore)
  }

  /// Menu titles. A name shared by two different people also shows who is who; the same person offered both as a
  /// choice and as the way back is one person.
  public static func titles(_ choices: [Choice], display: (String) -> String) -> [String] {
    let people = Dictionary(grouping: choices.filter { $0.name != nil }, by: { $0.name! }).mapValues { Set($0.map(\.speaker)) }
    let shared = people.filter { $0.value.count > 1 }
    return choices.map { choice in
      guard let name = choice.name else { return display(choice.speaker) }
      return shared[name] == nil ? name : "\(name) · \(display(choice.speaker))"
    }
  }
}
