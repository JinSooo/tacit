import Foundation

/// Messages the WeChat window reader recorded recently, kept only in memory. A chat forwarded to Tacit on this
/// Mac was usually just on screen, so these tell the import which chat it came from and which name is the user's.
public final class WeChatRecentReads: @unchecked Sendable {
  public struct Entry: Equatable, Sendable {
    public let chat: String
    public let key: String
    public let fromMe: Bool
  }

  private let lock = NSLock()
  private var entries: [Entry] = []
  private let limit: Int

  public init(limit: Int = 2000) { self.limit = limit }

  public func add(chat: String, text: String, fromMe: Bool) {
    let key = WeChatForwardHint.key(text)
    guard !key.isEmpty else { return }
    lock.withLock {
      entries.append(Entry(chat: chat, key: key, fromMe: fromMe))
      if entries.count > limit { entries.removeFirst(entries.count - limit) }
    }
  }

  public func snapshot() -> [Entry] { lock.withLock { entries } }
}

/// What an import pre-fills from window reads (2026-12-11). The user still confirms it in the form.
package struct WeChatForwardHint: Equatable {
  package var chat: String?
  package var owner: String?

  /// Short replies such as “好的” turn up in every chat, so only longer messages count as evidence.
  static let minimumKeyLength = 4

  package init(chat: String? = nil, owner: String? = nil) {
    self.chat = chat
    self.owner = owner
  }

  /// Letters and digits only, like the Hub's comparison of message text.
  package static func key(_ text: String) -> String {
    var scalars = String.UnicodeScalarView()
    scalars.append(contentsOf: text.unicodeScalars.filter { $0.properties.isAlphabetic || $0.properties.numericType != nil })
    return String(scalars)
  }

  /// The chat is the one most matched messages were read in, when no other chat ties it. The owner is the only
  /// sender whose messages match the user's own reads and never someone else's.
  package init(batch: WeChatForwardBatch, reads: [WeChatRecentReads.Entry]) {
    guard !reads.isEmpty else { self.init(); return }
    var byKey: [String: [WeChatRecentReads.Entry]] = [:]
    for entry in reads where entry.key.count >= Self.minimumKeyLength { byKey[entry.key, default: []].append(entry) }
    var votes: [String: Int] = [:]
    var mine = Set<String>(), theirs = Set<String>()
    for message in batch.messages where !WeChatForward.skipsMedia(message.body) {
      guard let matches = byKey[Self.key(message.body)] else { continue }
      for chat in Set(matches.map(\.chat)) { votes[chat, default: 0] += 1 }
      if matches.contains(where: \.fromMe) { mine.insert(message.sender) }
      if matches.contains(where: { !$0.fromMe }) { theirs.insert(message.sender) }
    }
    let top = votes.values.max()
    let leaders = votes.filter { $0.value == top }.map(\.key)
    let owners = mine.subtracting(theirs)
    self.init(chat: leaders.count == 1 ? leaders[0] : nil,
              owner: owners.count == 1 && mine.count == 1 ? owners.first : nil)
  }
}
