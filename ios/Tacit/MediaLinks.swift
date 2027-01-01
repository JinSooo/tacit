import Foundation

// The owner holds only local identifiers. Deleting the owner cannot delete
// another conversation's copy of a link or the independently imported file.
struct MediaTarget: Sendable {
  enum Owner: Equatable, Sendable { case talk(UUID), record(UUID) }
  let owner: Owner
  let isPrivate: Bool

  init(_ talk: Conversation) {
    owner = .talk(talk.id)
    isPrivate = talk.isPrivate == true
  }

  init(_ item: MediaItem) {
    owner = .record(item.id)
    isPrivate = item.batch.isPrivate
  }

  func items(in book: Daybook, linked: Bool) -> [MediaItem] {
    let ids: Set<UUID>
    switch owner {
    case .talk(let id):
      guard let talk = book.talks.first(where: { $0.id == id }), (talk.isPrivate == true) == isPrivate else { return [] }
      ids = talk.linkedMedia ?? []
    case .record(let id):
      guard let item = book.media.first(where: { $0.id == id }), item.batch.isPrivate == isPrivate else { return [] }
      ids = item.linkedMedia ?? []
    }
    return book.media.filter {
      $0.batch.isPrivate == isPrivate && owner != .record($0.id) && ids.contains($0.id) == linked
    }
  }
}

extension Library {
  enum MediaLinkChange {
    case talk(Int, Conversation)
    case record(Int, MediaItem)
  }

  // Re-read the current owner under actor isolation. The picker may have
  // been open through a deletion, a transcript edit or a privacy change.
  func editLink(_ id: UUID, on target: MediaTarget, adding: Bool) throws -> MediaLinkChange? {
    func change(_ links: inout Set<UUID>?) -> Bool {
      var ids = links ?? []
      let changed = adding ? ids.insert(id).inserted : ids.remove(id) != nil
      if changed { links = ids.isEmpty ? nil : ids }
      return changed
    }
    switch target.owner {
    case .talk(let owner):
      guard let index = talks.firstIndex(where: { $0.id == owner }),
            (talks[index].isPrivate == true) == target.isPrivate else { throw MediaFailure.unavailable }
      var talk = talks[index]
      try SegmentLedger.requireUnlocked(Set(talk.lines.map(\.id)), vault: vault)
      guard change(&talk.linkedMedia) else { return nil }
      try vault.put(talk, talk.key)
      return .talk(index, talk)
    case .record(let owner):
      guard id != owner else { throw MediaFailure.selfLink }
      guard let index = media.firstIndex(where: { $0.id == owner }),
            media[index].batch.isPrivate == target.isPrivate else { throw MediaFailure.unavailable }
      var item = media[index]
      guard change(&item.linkedMedia) else { return nil }
      try vault.put(item, item.key)
      return .record(index, item)
    }
  }

  func applyLink(_ change: MediaLinkChange) {
    switch change {
    case .talk(let i, let talk): talks[i] = talk
    case .record(let i, let item): media[i] = item
    }
  }

  func unlinkMedia(_ id: UUID, from target: MediaTarget) throws {
    if let change = try editLink(id, on: target, adding: false) { applyLink(change) }
  }
}
