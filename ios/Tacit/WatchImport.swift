import CryptoKit
import Foundation

/// Read one 30-second window at a time. The inbox outlives this object and
/// the process. Neither the key nor voice samples belong in the checkpoint.
struct WatchImport {
  static let pendingKey = "watch/importing" // Also used by the original uncheckpointed importer.
  static let progressKey = "watch/checkpoint"
  // The cursor cannot identify the rows it owns. Keep an immutable
  // reservation so that losing either journal is recoverable.
  private static let reservationKey = "watch/reservation"
  private static let limit = PCM.rate * 30

  struct Progress: Codable {
    let folder: UUID?
    let proof: Data
    var rows = 0
    var cursor = WristManifest.Cursor()

    // A local cursor is a hint, never evidence against the sealed delivery.
    // Packet sizes can vary. Verify the next boundary before trusting the
    // byte offset, even if the frame and packet counts look plausible.
    func canResume(_ manifest: WristManifest, ranges: [Range<Int>], stream: FileHandle) throws -> Bool {
      guard (0...ranges.count).contains(rows),
            (0...manifest.frames).contains(cursor.frames),
            (0...manifest.blocks).contains(cursor.blocks) else { return false }
      let completed = rows == 0 ? 0 : ranges[rows - 1].upperBound
      guard (0..<WristTransfer.rate).contains(completed - cursor.frames) else { return false }
      if cursor.frames == manifest.frames { return cursor.blocks == manifest.blocks }
      guard cursor.blocks < manifest.blocks else { return false }
      try stream.seek(toOffset: cursor.offset)
      var probe = cursor
      do {
        return try manifest.readBlock(stream, cursor: &probe) != nil && probe.frames > completed
      } catch WristTransfer.Failure.damaged { return false }
      catch is CryptoKitError { return false }
    }
  }

  private let manifest: WristManifest
  private let intact: Bool
  private let stream: FileHandle
  private let ranges: [Range<Int>]
  let ids: [UUID]
  private var progress: Progress
  private(set) var talk: Conversation

  static func clear(_ vault: Vault) throws {
    try vault.remove(progressKey)
    try vault.remove(pendingKey)
    try vault.remove(reservationKey)
  }

  static func checkpoint(_ vault: Vault) throws -> Progress? {
    // A missing cursor can be rebuilt from the sealed inbox file.
    try vault.recording(Progress.self, progressKey)
  }

  static func recover(_ vault: Vault, protecting talks: [Conversation]) throws {
    let original = try vault.recording([UUID].self, reservationKey)
    let pending = try vault.recording([UUID].self, pendingKey)
    guard let ids = original ?? pending else {
      for key in [pendingKey, reservationKey, progressKey] {
        if try !vault.keys(key, limit: 1).isEmpty { throw LocalError.damaged }
      }
      return
    }
    if let pending, pending != ids { throw LocalError.damaged }
    let provisional = Set(ids)
    guard !talks.contains(where: { talk in talk.lines.contains { provisional.contains($0.id) } })
    else { throw LocalError.damaged }
    for id in ids { try vault.remove("audio/\(id)") }
    try clear(vault)
  }

  static func reopen(_ vault: Vault, talks: [Conversation], inbox: WatchInbox?) -> [Conversation] {
    // Retain a resumable import only while its sealed source is still here.
    // Old unjournalled, abandoned rows are not visible and may be reclaimed.
    do {
      for key in try vault.keys(WatchCut.prefix) {
        try WatchCut.discard(key, in: vault, protecting: talks)
      }
      let folder = try checkpoint(vault)?.folder
      let resumable = try folder.map { id in
        try inbox?.files("ready").contains { $0.deletingPathExtension().lastPathComponent == id.uuidString } ?? false
      }
      if resumable != true { try recover(vault, protecting: talks) }
    } catch { /* A journal error must not prevent access to earlier conversations. */ }
    guard talks.contains(where: { $0.watchRecording != nil }) else { return talks }
    return talks.filter { $0.watchRecording != nil } + talks.filter { $0.watchRecording == nil }
  }

  /// Only the received, unmodified file may resume. A time cut runs in the
  /// erasure transaction instead, with a new set of rows and no checkpoint.
  init(_ manifest: WristManifest, file: URL, in vault: Vault, protecting talks: [Conversation],
       keeping intervals: [Range<Int>]? = nil) throws {
    try manifest.checkFile(file)
    self.manifest = manifest
    intact = intervals == nil
    let origin = WatchRecording(interrupted: manifest.interrupted)
    talk = Conversation(id: manifest.id, session: origin.session(for: manifest.id))
    guard try vault.load(Conversation.self, talk.key) == nil else { throw LocalError.changed }
    ranges = (intervals ?? [0..<manifest.frames]).flatMap { range in
      stride(from: range.lowerBound, to: range.upperBound, by: Self.limit).map {
        $0..<min($0 + Self.limit, range.upperBound)
      }
    }
    guard !ranges.isEmpty else { throw LocalError.damaged }
    let directory = file.deletingLastPathComponent()
    let folder = directory.pathExtension == "ready" ? UUID(uuidString: directory.deletingPathExtension().lastPathComponent) : nil
    let fresh = Progress(folder: folder, proof: manifest.receipt(.saved).proof)
    stream = try FileHandle(forReadingFrom: file)
    if intervals == nil, let folder, let saved = try Self.checkpoint(vault),
       saved.folder == folder, saved.proof == fresh.proof,
       let pending = try vault.recording([UUID].self, Self.pendingKey),
       pending == (try vault.recording([UUID].self, Self.reservationKey)),
       pending.count == ranges.count, Set(pending).count == pending.count,
       try saved.canResume(manifest, ranges: ranges, stream: stream) {
      let provisional = Set(pending)
      guard !talks.contains(where: { talk in talk.lines.contains { provisional.contains($0.id) } })
      else { throw LocalError.damaged }
      ids = pending
      progress = saved
      try stream.seek(toOffset: saved.cursor.offset)
    } else {
      try stream.seek(toOffset: 0)
      ids = ranges.map { _ in UUID() }
      progress = fresh
      if intervals == nil {
        try Self.recover(vault, protecting: talks)
        let reserved = ids
        try vault.transaction {
          try vault.put(reserved, Self.reservationKey)
          try vault.put(reserved, Self.pendingKey)
        }
      }
    }
  }

  func close() { try? stream.close() }

  /// The caller may release the library actor after every window. Revalidate
  /// previously sealed rows on restart without rewriting them. A partial
  /// incoming packet is re-read at the next boundary, never rounded away.
  mutating func appendNext(in vault: Vault, checkpoint: Bool = true) throws -> Bool {
    let index = talk.lines.count
    // If the cut skips hours, bound the work between yields just like a
    // retained interval. Still verify every skipped packet before commit.
    let boundary = index < ranges.count ? ranges[index].lowerBound : manifest.frames
    if index >= progress.rows, boundary - progress.cursor.frames >= Self.limit + WristTransfer.rate {
      let limit = progress.cursor.frames + Self.limit
      while progress.cursor.frames < limit {
        guard try manifest.readBlock(stream, cursor: &progress.cursor) != nil else { throw LocalError.damaged }
      }
      return true
    }
    guard index < ranges.count else {
      while try manifest.readBlock(stream, cursor: &progress.cursor) != nil {}
      if intact {
        talk.resumedFromWatch = manifest.resumedFrom
        if manifest.interrupted, let event = manifest.interruption {
          talk.bindWatchInterruption(event, at: manifest.start.addingTimeInterval(manifest.duration))
        }
      }
      return false
    }
    let range = ranges[index]
    let line = SpokenLine(id: ids[index],
                          start: manifest.start.addingTimeInterval(Double(range.lowerBound) / Double(PCM.rate)),
                          duration: Double(range.count) / Double(PCM.rate), cluster: WatchRecording.pending)
    if index < progress.rows {
      guard let stored = try vault.recording(PCM.self, line.audioKey), stored.hasFrames, stored.count == range.count
      else {
        // Rebuild from the still sealed file instead of publishing incomplete audio.
        progress = Progress(folder: progress.folder, proof: progress.proof)
        try stream.seek(toOffset: 0)
        talk.lines.removeAll(keepingCapacity: true)
        try vault.put(progress, Self.progressKey)
        return true
      }
    } else {
      var samples = Data(capacity: range.count * 2)
      while progress.cursor.frames < range.upperBound {
        let before = progress.cursor
        guard let packet = try manifest.readBlock(stream, cursor: &progress.cursor) else { throw LocalError.damaged }
        let from = max(before.frames, range.lowerBound)
        let to = min(progress.cursor.frames, range.upperBound)
        if from < to { samples.append(packet[((from - before.frames) * 2)..<((to - before.frames) * 2)]) }
        if progress.cursor.frames > range.upperBound {
          progress.cursor = before
          try stream.seek(toOffset: before.offset)
          break
        }
      }
      guard samples.count == range.count * 2 else { throw LocalError.damaged }
      try vault.put(PCM(bytes: samples), line.audioKey)
      progress.rows += 1
      // A crash before this write leaves a reserved row. Rewriting its
      // identical ID on resume cannot duplicate the recording.
      if checkpoint { try vault.put(progress, Self.progressKey) }
    }
    talk.lines.append(line)
    return true
  }

}

/// Only the authenticated samples outside the requested cut are prepared.
/// Their anonymous row IDs are durably reserved before the first write.
/// No conversation or reply is visible until the final erasure commits.
struct WatchCut {
  struct Part {
    let proof: Data
    let ranges: [Range<Int>]
    let conversation: Conversation
    let key: String
  }

  let through: Date
  // A cleanup requested by another device may have been issued days ago.
  // That cutoff is not the local clock for freshness or clock-skew checks.
  let checkedAt: Date
  var parts: [UUID: Part] = [:]
  var keys: [String] = []
  static let prefix = "watch/cutting/"

  init(through: Date, checkedAt: Date? = nil) {
    self.through = through
    self.checkedAt = checkedAt ?? through
  }

  static func discard(_ key: String, in vault: Vault, protecting talks: [Conversation]) throws {
    guard let ids = try vault.load([UUID].self, key) else { return }
    let reserved = Set(ids)
    guard !talks.contains(where: { talk in talk.lines.contains { reserved.contains($0.id) } })
    else { throw LocalError.damaged }
    // The list survives an interruption. Group commits, but release the
    // writer regularly so the phone can save newly recorded audio.
    for index in stride(from: 0, to: ids.count, by: 16) {
      try vault.transaction {
        for id in ids[index...].prefix(16) { try vault.remove("audio/\(id)") }
      }
    }
    try vault.remove(key)
  }

  func discardUnused(in vault: Vault, protecting talks: [Conversation]) throws {
    for key in keys { try Self.discard(key, in: vault, protecting: talks) }
  }
}
