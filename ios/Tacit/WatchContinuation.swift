import Foundation

/// The watch may not deliver a memo for hours. Remember the first durable
/// phone sample locally, using only the one-shot interruption revision to
/// attach it later. Bound this journal just like the phone's recording gaps.
struct WatchContinuation: Codable, Equatable, Sendable {
  static let key = "watch/continuations"
  let event: UUID
  let session: UUID
  let start: Date

  static func saved(in vault: Vault) throws -> [Self] {
    try vault.load([Self].self, key) ?? []
  }

  /// There is only one live phone takeover. Its approval cannot survive a
  /// relaunch, so no tentative handoff or cancellation goes in the vault.
  struct Pending {
    let event: UUID
    let session: UUID
    private(set) var start: Date?

    // Capture order comes from the queue, not the wall clock. Analysis
    // may consume the first sample as silence before the watch answers.
    mutating func observe(_ take: Take) {
      if start == nil, take.session == session { start = take.start }
    }
  }

  /// The recorder deletes an overlapping raw take in full, including any
  /// samples before the requested cutoff. Track only the affected handoffs,
  /// never another copy of the audio or an unbounded list of take intervals.
  struct Removal {
    var events = Set<UUID>()
    var sessions = Set<UUID>()
    var lostHeads = Set<UUID>()
    private var onsets: [UUID: [WatchContinuation]]?

    mutating func include(_ take: Take, in vault: Vault, pending: Pending?) throws {
      if let pending, take.session == pending.session, take.start == pending.start { events.insert(pending.event) }
      if onsets == nil { onsets = Dictionary(grouping: try WatchContinuation.saved(in: vault), by: \.session) }
      for item in onsets?[take.session] ?? [] where take.start <= item.start && item.start < take.end {
        events.insert(item.event)
      }
    }

    /// Published text can survive audio cleanup. Revoke a boundary only
    /// when its line disappears, or when a hidden session loses its cover.
    mutating func includeLoss(of event: UUID?, first: UUID?, in talk: Conversation) {
      if first != talk.lines.first?.id { lostHeads.insert(talk.id) }
      if let event, talk.lines.isEmpty || talk.watchInterruption == nil { events.insert(event) }
      if talk.lines.isEmpty, talk.isPrivate == true { sessions.insert(talk.session) }
    }

    /// A session can span several conversations and a cut can split one
    /// again. Only the first group's leading sentence owns the phone onset.
    mutating func resolveHeads(in original: [Conversation]) {
      guard !lostHeads.isEmpty else { return }
      var seen = Set<UUID>()
      for talk in original where seen.insert(talk.session).inserted && lostHeads.contains(talk.id) {
        sessions.insert(talk.session)
      }
    }

    mutating func includeDeletion(in talk: Conversation, removing lines: Set<UUID>) {
      if let first = talk.lines.first, lines.contains(first.id) { lostHeads.insert(talk.id) }
      if talk.isPrivate == true { sessions.insert(talk.session) }
      if let event = talk.watchInterruption { events.insert(event) }
    }

    func matches(event: UUID, session: UUID, start: Date?, during interval: Range<Date>?) -> Bool {
      if events.contains(event) || sessions.contains(session) { return true }
      guard let start, let interval else { return false }
      return interval.contains(start)
    }

    func apply(in vault: Vault, during interval: Range<Date>?) throws {
      guard !events.isEmpty || !sessions.isEmpty || interval != nil else { return }
      try WatchContinuation.erase(in: vault) { item in
        matches(event: item.event, session: item.session, start: item.start, during: interval)
      }
    }
  }

  private static func erase(in vault: Vault, matching removed: (Self) -> Bool) throws {
    let records = try saved(in: vault)
    let keep = records.filter { !removed($0) }
    guard keep.count != records.count else { return }
    if keep.isEmpty { try vault.remove(key) }
    else { try vault.put(keep, key) }
  }
}

extension Library {
  func beginSwitch(event: UUID, session: UUID) {
    pendingSwitch = .init(event: event, session: session)
  }

  func cancelSwitch(event: UUID, session: UUID? = nil) {
    guard let pending = pendingSwitch, pending.event == event, session == nil || session == pending.session else { return }
    pendingSwitch = nil
  }

  func confirmSwitch(_ item: WatchContinuation) throws {
    guard pendingSwitch?.event == item.event, pendingSwitch?.session == item.session else { return }
    pendingSwitch = nil
    guard !talks.contains(where: {
      $0.isPrivate == true && ($0.session == item.session || $0.watchInterruption == item.event)
    }) else { return }
    try recordSwitch(item)
  }

  /// A late confirmation and a deletion are serialized by this actor. The
  /// journal is erased in the audio transaction, but pending consent can only
  /// be revoked after COMMIT, before any fallible checkpoint or actor hop.
  func withSwitchRemoval(_ removal: WatchContinuation.Removal = .init(), during interval: Range<Date>? = nil,
                         _ body: (inout WatchContinuation.Removal) throws -> Void) throws {
    var handoffs = removal
    try vault.transaction {
      try body(&handoffs)
      handoffs.resolveHeads(in: talks)
      try handoffs.apply(in: vault, during: interval)
    }
    if let pending = pendingSwitch,
       handoffs.matches(event: pending.event, session: pending.session, start: pending.start, during: interval) {
      pendingSwitch = nil
    }
  }

  func recordSwitch(_ item: WatchContinuation) throws {
    var items = try WatchContinuation.saved(in: vault)
    guard !items.contains(where: { $0.event == item.event }) else { return }
    items.append(item)
    try vault.put(Array(items.suffix(100)), WatchContinuation.key)
    touch()
  }
}
