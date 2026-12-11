import CryptoKit
import Foundation

package struct WeChatForwardMessage: Equatable {
  package let sender: String
  package let time: Date
  package let localMinute: String
  package let body: String
}

package enum WeChatForward {
  // Kotlin Char.isWhitespace (including space separators and U+001C–U+001F),
  // plus NEL (U+0085), which the export parser also treats as whitespace.
  private static let kotlinSpace = CharacterSet(charactersIn:
    "\u{0009}\u{000A}\u{000B}\u{000C}\u{000D}\u{001C}\u{001D}\u{001E}\u{001F}\u{0020}\u{00A0}\u{1680}" +
    "\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}" +
    "\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}")
  private static let exportSpace = kotlinSpace.union(CharacterSet(charactersIn: "\u{0085}"))
  // ECMAScript whitespace is used by Android and the Hub for the chat identity.
  private static let chatSpace = kotlinSpace
    .subtracting(CharacterSet(charactersIn: "\u{001C}\u{001D}\u{001E}\u{001F}"))
    .union(CharacterSet(charactersIn: "\u{FEFF}"))

  // "2026年2月3日 01:02", "2026-12-1 10:21", or "2026/12/11 10:21" from Android WeChat 8.0.80 in English.
  private static let header = try! NSRegularExpression(
    pattern: #"^·([^\n]+)\n[ \t]*(?:([0-9]{4})年([0-9]{1,2})月([0-9]{1,2})日|([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2}))[ \t]+([0-9]{1,2}):([0-9]{2})[ \t]*\n"#,
    options: .anchorsMatchLines)
  private static let media = try! NSRegularExpression(
    pattern: #"\A\[(?:图片|视频|Image|Photo|Video)\] +[^ \t\n\r\f\x0B][^\n\r\x{85}\x{2028}\x{2029}]*\z"#)

  package static func parse(_ raw: String, zone: TimeZone = .current) -> [WeChatForwardMessage]? {
    let withoutBOM = raw.unicodeScalars.first == "\u{FEFF}" ? String(raw.unicodeScalars.dropFirst()) : raw
    let text = withoutBOM.replacingOccurrences(of: "\r\n", with: "\n")
    let utf16 = text as NSString
    let headers = header.matches(in: text, range: NSRange(location: 0, length: utf16.length))
    guard let first = headers.first,
          utf16.substring(to: first.range.location).trimmingCharacters(in: exportSpace).isEmpty else { return nil }

    var utc = Calendar(identifier: .iso8601)
    utc.timeZone = TimeZone(secondsFromGMT: 0)!
    var calendar = utc
    calendar.timeZone = zone
    var messages: [WeChatForwardMessage] = []
    for (index, match) in headers.enumerated() {
      let sender = utf16.substring(with: match.range(at: 1)).trimmingCharacters(in: exportSpace)
      guard !sender.isEmpty else { return nil }
      let yearIndex = match.range(at: 2).location == NSNotFound ? 5 : 2
      let fields = [yearIndex, yearIndex + 1, yearIndex + 2, 8, 9].map {
        Int(utf16.substring(with: match.range(at: $0)))!
      }
      let local = DateComponents(year: fields[0], month: fields[1], day: fields[2],
                                 hour: fields[3], minute: fields[4])
      // Validate wall time in UTC first. Resolving it in the local zone can move
      // a time forward through a daylight-saving gap, just like Android atZone.
      guard local.isValidDate(in: utc), let time = calendar.date(from: local) else { return nil }
      let minute = String(format: "%04d-%02d-%02d %02d:%02d", fields[0], fields[1], fields[2], fields[3], fields[4])
      let start = NSMaxRange(match.range)
      let end = index + 1 < headers.count ? headers[index + 1].range.location : utf16.length
      let body = utf16.substring(with: NSRange(location: start, length: end - start))
        .trimmingCharacters(in: exportSpace)
      messages.append(.init(sender: sender, time: time, localMinute: minute, body: body))
    }
    return messages
  }

  package static func skipsMedia(_ body: String) -> Bool {
    let lines = body.components(separatedBy: CharacterSet(charactersIn: "\r\n"))
      .map { $0.trimmingCharacters(in: kotlinSpace) }.filter { !$0.isEmpty }
    return !lines.isEmpty && lines.allSatisfy {
      media.firstMatch(in: $0, range: NSRange($0.startIndex..., in: $0)) != nil
    }
  }

  package static func sourceRef(chat: String, sender: String, fromMe: Bool, minute: String,
                               body: String, occurrence: Int) -> String {
    let fields = [ChatNames.key(chat, whitespace: chatSpace), fromMe ? "\u{1}me" : sender, minute, body, String(occurrence)]
    return "wxf:" + hex(SHA256.hash(data: Data(fields.joined(separator: "\u{0}").utf8)).prefix(12))
  }

  package static func speakerKey(_ sender: String) -> String {
    hex(SHA256.hash(data: Data(sender.utf8)))
  }

  package static func trimChatName(_ name: String) -> String {
    name.trimmingCharacters(in: kotlinSpace)
  }

  fileprivate static func hex(_ bytes: some Sequence<UInt8>) -> String {
    bytes.map { String(format: "%02x", $0) }.joined()
  }
}

package struct WeChatForwardBatch {
  package let messages: [WeChatForwardMessage]
  package let speakers: [String]
  package let skipped: Int
  private let textMessages: [WeChatForwardMessage]

  package init(_ messages: [WeChatForwardMessage]) {
    self.messages = messages
    var counts: [Data: (sender: String, count: Int, first: Int)] = [:]
    for (index, message) in messages.enumerated() {
      let key = Data(message.sender.utf8)
      counts[key, default: (message.sender, 0, index)].count += 1
    }
    speakers = counts.values.sorted { a, b in
      a.count == b.count ? a.first < b.first : a.count > b.count
    }.map(\.sender)
    textMessages = messages.filter { !WeChatForward.skipsMedia($0.body) }
    skipped = messages.count - textMessages.count
  }

  // The archive has no chat ID. A whole-batch retry still matches after a name or owner changes.
  package var identity: String {
    var digest = SHA256()
    for message in messages {
      for field in [message.sender, message.localMinute, message.body] {
        let bytes = Data(field.utf8)
        var count = UInt32(bytes.count).bigEndian
        withUnsafeBytes(of: &count) { digest.update(bufferPointer: $0) }
        digest.update(data: bytes)
      }
    }
    return WeChatForward.hex(digest.finalize())
  }

  package func otherSpeakers(ownerKeys: Set<String>) -> [String] {
    speakers.filter { !ownerKeys.contains(WeChatForward.speakerKey($0)) }
  }

  package func records(chat: String, ownerKeys: Set<String>, device: String, app: String) -> [Record] {
    struct OccurrenceKey: Hashable {
      let sender: Data
      let minute: String
      let body: Data
    }
    var occurrences: [OccurrenceKey: Int] = [:]
    let others = otherSpeakers(ownerKeys: ownerKeys)
    let group = others.count > 1 || (others.count == 1 && !chat.utf8.elementsEqual(others[0].utf8))
    return textMessages.map { message in
      let key = OccurrenceKey(sender: Data(message.sender.utf8), minute: message.localMinute, body: Data(message.body.utf8))
      let occurrence = occurrences[key, default: 0]
      occurrences[key] = occurrence + 1
      let fromMe = ownerKeys.contains(WeChatForward.speakerKey(message.sender))
      let who = fromMe ? "我" : message.sender
      let ref = WeChatForward.sourceRef(chat: chat, sender: message.sender, fromMe: fromMe,
                                       minute: message.localMinute, body: message.body, occurrence: occurrence)
      return Record(device: device, source: "mac.wechat", kind: "event", start: message.time,
                    context: RecordContext(app: app, chat: chat, extra: [
                      "sender": .string(who), "from_me": .integer(fromMe ? 1 : 0),
                      "group": .integer(group ? 1 : 0), "import": .string("forward"),
                    ]),
                    title: "微信 · \(chat) · \(who)", body: message.body,
                    capture: Capture(method: "file"), sourceRef: ref)
    }
  }
}
