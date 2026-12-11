import AudioStore
import CollectorCore
import CryptoKit
import Foundation

@MainActor final class WeChatImportArchiveReader {
  private let queue = DispatchQueue(label: "tacit.wechat-import", qos: .userInitiated)
  private let parse: @Sendable (WeChatForwardArchive.Input) -> [WeChatForwardMessage]?

  init(parse: @escaping @Sendable (WeChatForwardArchive.Input) -> [WeChatForwardMessage]? = { $0.read() }) {
    self.parse = parse
  }

  func read(_ urls: [URL], receive: @escaping @MainActor ([WeChatForwardMessage]?) -> Void) {
    for url in urls {
      // Retain the open file before the caller can unlink its temporary copy.
      let input = WeChatForwardArchive.Input(url)
      queue.async { [parse] in
        let messages = input.flatMap(parse)
        DispatchQueue.main.async { receive(messages) }
      }
    }
  }
}

struct WeChatImportOpenURLs {
  let timelineDay: Date?
  let archives: [URL]

  init(_ urls: [URL], now: Date = .now) {
    let day = urls.lazy.compactMap { WidgetSnapshot.timelineDate(from: $0) }.first
    timelineDay = day.flatMap { $0 <= now ? $0 : nil }
    archives = urls.filter { $0.isFileURL && $0.pathExtension.lowercased() == "zip" }
  }
}

struct WeChatImportMemory: Codable {
  struct Chat: Codable, Equatable {
    let speakerKeys: Set<String>
    let name: String
    let usedAt: Date
  }

  enum Choice: Hashable { case owner(String), neither }

  private(set) var owners: Set<String> = []
  private(set) var others: Set<String> = []
  private(set) var chats: [Chat] = []
  private(set) var sourceRefs: [String] = []
  private var batches: [String] = []
  static let historyLimit = 20_000

  func asksWho(_ speakers: [String]) -> Bool {
    let keys = Set(speakers.map(WeChatForward.speakerKey))
    return keys.isDisjoint(with: owners) && !keys.isSubset(of: others)
  }

  func choosing(_ choice: Choice?, among speakers: [String]) -> Self {
    guard let choice else { return self }
    let speakerKeys = Set(speakers.map(WeChatForward.speakerKey))
    let chosen: Set<String>
    switch choice {
    case .owner(let key):
      guard speakerKeys.contains(key) else { return self }
      chosen = [key]
    case .neither:
      chosen = []
    }
    let notMe = speakerKeys.subtracting(chosen)
    var memory = self
    memory.owners = owners.subtracting(notMe).union(chosen)
    memory.others = others.union(notMe).subtracting(chosen)
    return memory
  }

  func matchingChat(_ speakers: [String]) -> Chat? {
    let keys = Set(speakers.map(WeChatForward.speakerKey))
    if keys.isEmpty { return nil }
    if keys.count == 1 {
      return chats.filter { $0.speakerKeys == keys }.max { $0.usedAt < $1.usedAt }
    }
    let candidates: [(chat: Chat, common: Int)] = chats.compactMap { chat in
      let common = chat.speakerKeys.intersection(keys).count
      guard common >= 2, common * 2 >= keys.count else { return nil }
      return (chat, common)
    }
    return candidates.max { a, b in
      a.common == b.common ? a.chat.usedAt < b.chat.usedAt : a.common < b.common
    }?.chat
  }

  mutating func rememberChat(_ matched: Chat?, speakers: [String], name: String, now: Date) {
    let keys = (matched?.speakerKeys ?? []).union(speakers.map(WeChatForward.speakerKey))
    chats.removeAll { $0 == matched }
    chats.append(Chat(speakerKeys: keys, name: RecordRedaction.string(name).text, usedAt: now))
  }

  func alreadySaved(batchID: String) -> Bool { batches.contains(batchID) }

  mutating func remember(refs: [String], batchID: String?) {
    var seen = Set(sourceRefs)
    sourceRefs.append(contentsOf: refs.filter { seen.insert($0).inserted })
    sourceRefs = Array(sourceRefs.suffix(Self.historyLimit))
    if let batchID, !batches.contains(batchID) {
      batches.append(batchID)
      if batches.count > Self.historyLimit { batches.removeFirst() }
    }
  }
}

struct WeChatImportMemoryFile {
  private let url: URL
  private let key: () throws -> SymmetricKey

  init(directory: URL, key: @escaping () throws -> SymmetricKey = AudioStore.loadKey) {
    url = directory.appendingPathComponent("wechat-import.enc")
    self.key = key
  }

  func load() -> WeChatImportMemory {
    guard let data = try? Data(contentsOf: url),
          let box = try? AES.GCM.SealedBox(combined: data),
          let key = try? key(),
          let plain = try? AES.GCM.open(box, using: key, authenticating: Data(url.lastPathComponent.utf8)),
          let memory = try? JSONDecoder().decode(WeChatImportMemory.self, from: plain) else { return .init() }
    return memory
  }

  func save(_ memory: WeChatImportMemory) throws {
    let plain = try JSONEncoder().encode(memory)
    let box = try AES.GCM.seal(plain, using: key(), authenticating: Data(url.lastPathComponent.utf8))
    guard let data = box.combined else { throw CocoaError(.fileWriteUnknown) }
    try data.write(to: url, options: .atomic)
  }
}

struct WeChatImportCounts: Equatable {
  let saved: Int
  let skipped: Int
  let previous: Int
}

struct WeChatImportForm {
  let batch: WeChatForwardBatch
  let memory: WeChatImportMemory
  var choice: WeChatImportMemory.Choice?
  var enteredName: String?
  /// Read from the WeChat window just before the forward; only pre-fills what the form asks.
  var hint = WeChatForwardHint()

  var asksWho: Bool { memory.asksWho(batch.speakers) }
  var canSave: Bool { !asksWho || choice != nil }
  var selectedMemory: WeChatImportMemory { memory.choosing(choice, among: batch.speakers) }
  var others: [String] { batch.otherSpeakers(ownerKeys: selectedMemory.owners) }
  var matched: WeChatImportMemory.Chat? { canSave ? memory.matchingChat(others) : nil }
  var asksName: Bool { canSave && matched == nil }
  var nameSpeakers: [String] { others.isEmpty ? batch.speakers : others }

  func chatName(suggested: String) -> String {
    let entered = enteredName.map(WeChatForward.trimChatName) ?? ""
    return matched?.name ?? (entered.isEmpty ? suggested : entered)
  }
}

enum WeChatImportDecision {
  case notChat, onlyMedia, form(WeChatImportForm), autoSave(WeChatImportForm), saved(WeChatImportCounts)

  init(messages: [WeChatForwardMessage]?, memory: WeChatImportMemory, reads: [WeChatRecentReads.Entry] = []) {
    guard let messages, !messages.isEmpty else { self = .notChat; return }
    let batch = WeChatForwardBatch(messages)
    if batch.skipped == messages.count { self = .onlyMedia; return }
    if memory.alreadySaved(batchID: batch.identity) {
      self = .saved(.init(saved: 0, skipped: batch.skipped, previous: messages.count - batch.skipped))
      return
    }
    var form = WeChatImportForm(batch: batch, memory: memory)
    form.hint = WeChatForwardHint(batch: batch, reads: reads)
    if form.asksWho, let owner = form.hint.owner { form.choice = .owner(WeChatForward.speakerKey(owner)) }
    // A pre-selected owner still shows the form, so the user sees the guess before anything is saved.
    self = form.asksWho || form.matched == nil ? .form(form) : .autoSave(form)
  }
}

struct WeChatImportSave {
  let records: [Record]
  private let previous: Int
  private let form: WeChatImportForm
  private let name: String

  init(form: WeChatImportForm, name: String, device: String) {
    self.form = form
    self.name = name
    var seen = Set(form.memory.sourceRefs)
    let draft = form.batch.records(chat: name, ownerKeys: form.selectedMemory.owners, device: device,
                                   app: WeChatCollector.bundleID)
    records = draft.filter { record in
      guard let ref = record.source_ref else { return false }
      return seen.insert(ref).inserted
    }
    previous = draft.count - records.count
  }

  func memory(persistedIDs: Set<String>, now: Date = .now) -> WeChatImportMemory {
    var memory = form.selectedMemory
    let persisted = records.filter { persistedIDs.contains($0.id) }
    memory.rememberChat(form.matched, speakers: form.others, name: name, now: now)
    memory.remember(refs: persisted.compactMap(\.source_ref),
                    batchID: persisted.count == records.count ? form.batch.identity : nil)
    return memory
  }

  func receipt(persistedIDs: Set<String>) -> WeChatImportCounts {
    .init(saved: records.count - remainingRecords(persistedIDs: persistedIDs).count,
          skipped: form.batch.skipped, previous: previous)
  }

  func remainingRecords(persistedIDs: Set<String>) -> [Record] {
    records.filter { !persistedIDs.contains($0.id) }
  }
}
