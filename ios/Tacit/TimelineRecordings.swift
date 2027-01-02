import Foundation

/// The book normally arrives in clock order. Resolve a local day's actual
/// bounds once per run, and classify a recording without copying its transcript.
struct TimelineRecordingDay {
  private(set) var days = Set<Date>()
  private(set) var visible = [Conversation]()
  private(set) var pending = [Conversation]()

  init(_ talks: [Conversation], on date: Date, calendar: Calendar = .current) {
    var range: Range<Date>?
    var selected = false
    for talk in talks {
      let start = talk.start
      if range?.contains(start) != true {
        range = calendar.dateInterval(of: .day, for: start).map { $0.start..<$0.end }
        let day = range?.lowerBound ?? calendar.startOfDay(for: start)
        days.insert(day)
        selected = day == date
      }
      guard selected else { continue }
      if talk.lines.contains(where: { $0.hasPublishedText(admitted: talk.admitted) }) || talk.preview != nil {
        visible.append(talk)
      } else {
        pending.append(talk)
      }
    }
  }
}

/// A read-only link between two devices. Each source keeps its own
/// conversation ID, audio, text and permissions.
struct TimelineRecordingPair {
  let primary: Conversation
  let parts: [Conversation]
  let excerpt: String
  private var common = [UUID: IndexSet]()

  init(phone: Conversation, watch: Conversation, excerpt: String) {
    self.init(primary: phone, parts: [watch], excerpt: excerpt)
  }

  private init(primary: Conversation, parts: [Conversation], excerpt: String) {
    self.primary = primary
    self.parts = parts
    self.excerpt = excerpt
  }

  var originals: [Conversation] { [primary] + parts }
  var phone: Conversation { primary.watchRecording == nil ? primary : parts[0] }
  var watch: Conversation { primary.watchRecording != nil ? primary : parts[0] }
  var start: Date { min(primary.start, parts[0].start) }
  var end: Date { max(primary.end, parts.last!.end) }

  // A description may refer to speech captured by just one device.
  var sharedTitle: String? {
    guard let text = primary.activityDescription, !text.isEmpty,
          parts.allSatisfy({ $0.activityDescription == text }) else { return nil }
    return text
  }

  /// Prefer words only this original contains. For a later file with
  /// no such text, show its own passage rather than another device name.
  func additionalExcerpt(for talk: Conversation) -> String? {
    guard let common = common[talk.id] else { return nil }
    let later = talk.id != primary.id && talk.id != parts.first?.id
    var additional: String?, fallback: String?
    for (i, line) in talk.transcript.enumerated() {
      guard let text = line.effectiveText, text != excerpt else { continue }
      if !common.contains(i) {
        if text.utf8.count > (additional?.utf8.count ?? 0) { additional = text }
      } else if later && text.utf8.count > (fallback?.utf8.count ?? 0) {
        fallback = text
      }
    }
    return additional ?? fallback
  }

  /// This label refers only to an exact repeat of the displayed line.
  /// Never promise playback for text-only, expired or restricted copies.
  func repeatsPlayableLine(_ talk: Conversation, days: Int, now: Date) -> Bool {
    guard sharedTitle == nil, common[talk.id]?.contains(0) == true, talk.intelligencePublic,
          !talk.hasUnpublishedAudio else { return false }
    let lines = talk.transcript
    guard lines.count == 1, let line = lines.first, line.effectiveText == excerpt, line.canPlay else { return false }
    return now <= line.audioDeadline(days: days)
  }

  private struct Match {
    let peer: Int
    let lines: IndexSet
    let excerpt: String
  }

  static func rows(_ input: [Conversation]) -> [TimelineEntry] {
    // Daybook normally supplies this order. A phone-only day cannot form a
    // phone/watch pair, even when the start times overlap.
    var talks = input
    if input.indices.dropFirst().contains(where: { input[$0 - 1].start < input[$0].start }) {
      talks.sort { $0.start > $1.start }
    }
    guard talks.contains(where: { $0.watchRecording != nil }) else { return talks.map(TimelineEntry.recording) }
    var matches = [Int: [Match]]()
    let minimum = TimelineRecordingSpeech.minimumOverlap
    // Look only inside ranges with overlapping recordings. A normal day
    // of sequential clips never needs to read text or resolve a source.
    var high = talks.count
    while high > 0 {
      var low = high - 1
      var end = talks[low].end
      while low > 0 && end.timeIntervalSince(talks[low - 1].start) >= minimum {
        low -= 1
        end = max(end, talks[low].end)
      }
      if high - low > 1 { compare(talks, in: low..<high, into: &matches) }
      high = low
    }
    guard !matches.isEmpty else { return talks.map(TimelineEntry.recording) }
    var result = talks.map { Optional(TimelineEntry.recording($0)) }
    for (index, peers) in matches {
      // Accept only a star with one unambiguous centre. A competing
      // pairing on any spoke rules out the entire chain, in either order.
      guard peers.allSatisfy({ matches[$0.peer]?.count == 1 }) else { continue }
      let primary = talks[index]
      let ordered = peers.sorted { talks[$0.peer].start < talks[$1.peer].start }
      var pair: Self
      if ordered.count == 1 {
        guard primary.watchRecording == nil else { continue }
        pair = Self(phone: primary, watch: talks[ordered[0].peer], excerpt: ordered[0].excerpt)
      } else {
        // Two files on the same device cannot both claim a span or
        // reuse a single utterance from the long recording as proof.
        let duration = primary.end.timeIntervalSince(primary.start)
        guard ordered.allSatisfy({ talks[$0.peer].end.timeIntervalSince(talks[$0.peer].start) < duration }),
              zip(ordered, ordered.dropFirst()).allSatisfy({
                guard let end = $0.lines.last, let start = $1.lines.first else { return false }
                return end < start && talks[$1.peer].start.timeIntervalSince(talks[$0.peer].end) >= -0.5 / Double(PCM.rate)
              }) else { continue }
        pair = Self(primary: primary, parts: ordered.map { talks[$0.peer] }, excerpt: ordered[0].excerpt)
      }
      for match in ordered {
        pair.common[primary.id, default: IndexSet()].formUnion(match.lines)
        pair.common[talks[match.peer].id] = matches[match.peer]?.first?.lines
      }
      let first = ordered[0].peer
      let position = primary.start == talks[first].start ? min(index, first) : max(index, first)
      result[index] = nil
      for match in peers { result[match.peer] = nil }
      result[position] = .recording(.pair(pair))
    }
    return result.compactMap { $0 }
  }

  private static func compare(_ talks: [Conversation], in group: Range<Int>, into matches: inout [Int: [Match]]) {
    // Limit simultaneous contenders, not successive half-hour files.
    // Preflight the range before trusting any edge of a crowded run.
    var active: [Int] = []
    var candidates: [(Int, Int)] = []
    let minimum = TimelineRecordingSpeech.minimumOverlap
    for i in group.reversed() {
      let start = talks[i].start
      guard talks[i].end.timeIntervalSince(start) >= minimum else { continue }
      active.removeAll { talks[$0].end.timeIntervalSince(start) < minimum }
      guard active.count < 8 else { return }
      for j in active {
        let overlap = min(talks[i].end, talks[j].end).timeIntervalSince(start)
        let shorter = min(talks[i].end.timeIntervalSince(start), talks[j].end.timeIntervalSince(talks[j].start))
        if overlap >= 0.6 * shorter { candidates.append((i, j)) }
      }
      active.append(i)
    }
    guard !candidates.isEmpty else { return }
    let calendar = Calendar.current
    let sameDay = calendar.isDate(talks[group.lowerBound].start, inSameDayAs: talks[group.upperBound - 1].start)
    let watches = Set(group.filter { talks[$0].watchRecording != nil })
    guard !watches.isEmpty, watches.count < group.count else { return }
    var speech = [Int: TimelineRecordingSpeech]()
    func transcript(_ i: Int) -> TimelineRecordingSpeech {
      if let cached = speech[i] { return cached }
      let value = TimelineRecordingSpeech(talks[i])
      speech[i] = value
      return value
    }
    // The sweep visits candidates in clock order. The longer file can
    // check sentences split between neighbours before recording both
    // directions of each match. Resolve equal lengths to the phone.
    var parts = [Int: [Int]]()
    for (i, j) in candidates where watches.contains(i) != watches.contains(j) {
      guard talks[i].id != talks[j].id, sameDay || calendar.isDate(talks[i].start, inSameDayAs: talks[j].start) else { continue }
      let left = talks[i].end.timeIntervalSince(talks[i].start)
      let right = talks[j].end.timeIntervalSince(talks[j].start)
      if left > right || (left == right && !watches.contains(i)) {
        parts[i, default: []].append(j)
      } else {
        parts[j, default: []].append(i)
      }
    }
    for (i, others) in parts {
      let evidence = transcript(i).shared(with: others.map(transcript))
      for (j, match) in zip(others, evidence) {
        guard let match else { continue }
        matches[i, default: []].append(Match(peer: j, lines: match.left, excerpt: match.excerpt))
        matches[j, default: []].append(Match(peer: i, lines: match.right, excerpt: match.excerpt))
      }
    }
  }
}
