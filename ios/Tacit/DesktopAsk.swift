import Foundation

enum DesktopAskFailure: Error {
  case invalidQuestion, accessChanged
}

struct DesktopAskAccess: Hashable {
  let vault: ObjectIdentifier
  let connection: Int
  let hub: String
  let device: String
  let revision: Int64?
  let projection: UUID?
  let zone: TimeZone

  @MainActor static func current(_ phone: Phone) -> Self? {
    guard phone.connection.canView, let vault = phone.library?.vault else { return nil }
    guard let binding = try? PhoneBinding.load(vault), binding.role == "view",
          binding.device == phone.connection.lastDevice else { return nil }
    do {
      return Self(vault: ObjectIdentifier(vault), connection: phone.connection.changed, hub: binding.hub,
                  device: binding.device, revision: binding.sharedRevision,
                  projection: try ComputerTimeline.access(vault), zone: .current)
    } catch { return nil }
  }

  func guardRequest(_ send: @escaping HubRequest, current: @escaping @MainActor @Sendable () -> Self?) -> HubRequest {
    { op, data in
      try Task.checkCancellation()
      guard await current() == self else { throw DesktopAskFailure.accessChanged }
      let reply = try await send(op, data)
      try Task.checkCancellation()
      guard await current() == self else { throw DesktopAskFailure.accessChanged }
      return reply
    }
  }
}

enum DesktopAsk {
  struct Turn: Encodable, Equatable {
    let question: String
    let answer: String
  }

  struct Evidence: Decodable, Identifiable {
    let n: Int
    let record: String
    let version: String
    let title: String
    let source: String
    let start: ComputerTime
    let quote: String

    var id: Int { n }

    enum CodingKeys: String, CodingKey {
      case n, title, source, quote
      case record = "record_id", version = "version_id", start = "t_start"
    }
  }

  struct Reply: Decodable {
    private enum Status: String, Decodable { case answered, notFound = "not_found", error }
    private enum CodingKeys: String, CodingKey { case status, queries, sentences, evidence, error, until }

    struct Sentence: Decodable, Identifiable {
      let id = UUID()
      let text: String
      let cites: [Int]
      enum CodingKeys: String, CodingKey { case text, cites }
    }

    let sentences: [Sentence]
    let evidence: [Int: Evidence]
    let queries: [IntelligenceQuery]
    let error: String?
    let until: Date?

    init(from decoder: Decoder) throws {
      let fields = try decoder.container(keyedBy: CodingKeys.self)
      let status = try fields.decode(Status.self, forKey: .status)
      queries = try fields.decode([IntelligenceQuery].self, forKey: .queries)
      error = status == .error ? try fields.decode(String.self, forKey: .error) : nil
      until = status == .error ? try fields.decodeIfPresent(ComputerTime.self, forKey: .until)?.date : nil
      guard status == .answered else {
        sentences = []
        evidence = [:]
        return
      }

      let all = try fields.decode([Evidence].self, forKey: .evidence)
      let numbers = Dictionary(grouping: all, by: \.n).compactMapValues { rows in
        rows.count == 1 && rows[0].n > 0 ? rows[0] : nil
      }
      sentences = try fields.decode([Sentence].self, forKey: .sentences).compactMap { sentence in
        let text = oneLine(sentence.text)
        var seen = Set<Int>()
        let cites = sentence.cites.filter { numbers[$0] != nil && seen.insert($0).inserted }.prefix(maxCites)
        return text.isEmpty || cites.isEmpty ? nil : Sentence(text: text, cites: Array(cites))
      }
      let cited = Set(sentences.flatMap(\.cites))
      evidence = numbers.filter { cited.contains($0.key) }
    }
  }

  struct History {
    private(set) var turns: [Turn] = []

    mutating func append(question: String, reply: Reply) {
      guard reply.error == nil else { return }
      let text = reply.sentences.map(\.text).joined(separator: "\n")
      let answer = String(text.unicodeScalars.prefix(IntelligenceAskContract.shared?.maxAnswer ?? 4000))
      turns = Array((turns + [Turn(question: question, answer: answer)]).suffix(maxHistory))
    }
  }

  private struct Request: Encodable {
    struct Scope: Encodable {
      let timeZone: String
      enum CodingKeys: String, CodingKey { case timeZone = "time_zone" }
    }

    let question: String
    let history: [Turn]
    let language: String
    var scope: Scope?
  }

  static var maxQuestion: Int { IntelligenceAskContract.shared?.maxQuestion ?? 1000 }
  private static var maxCites: Int { IntelligenceAskContract.shared?.maxCites ?? 3 }
  private static var maxHistory: Int { IntelligenceAskContract.shared?.maxHistory ?? 3 }
  static let whitespace = IntelligenceAskContract.shared?.rules["lineWhitespace"] as? String ?? #"\s+"#

  static func oneLine(_ text: String) -> String {
    text.replacingOccurrences(of: whitespace, with: " ", options: .regularExpression)
      .trimmingCharacters(in: CharacterSet(charactersIn: " "))
  }

  static func question(_ input: String) -> String? {
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, text.unicodeScalars.count <= maxQuestion,
          text.range(of: #"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]"#, options: .regularExpression) == nil else { return nil }
    return text
  }

  static func send(_ input: String, history: History, language: IntelligenceLanguage,
                   zone: TimeZone, using send: HubRequest) async throws -> Reply {
    guard let question = question(input) else { throw DesktopAskFailure.invalidQuestion }
    let zoneID = TimeZone(secondsFromGMT: 0) == zone ? "UTC" : zone.identifier
    var body = Request(question: question, history: history.turns, language: language.rawValue,
                       scope: .init(timeZone: zoneID))
    func request() async throws -> Reply {
      try Task.checkCancellation()
      let bytes = try await send("ask", JSONEncoder().encode(body))
      try Task.checkCancellation()
      return try JSONDecoder().decode(Reply.self, from: bytes)
    }

    do {
      return try await request()
    } catch DeviceClientError.operationError(_, 400, _) {
      // Older computers reject the timezone-only scope before processing the question.
      body.scope = nil
      return try await request()
    }
  }

  static func accessDenied(_ error: Error) -> Bool {
    switch error {
    case PhoneLinkError.noAccess, DeviceClientError.deviceRemoved,
         DeviceClientError.operationError(_, 403, _), DesktopAskFailure.accessChanged: return true
    default: return false
    }
  }
}
