import Foundation

struct MediaGroup {
  let first: MediaItem
  let items: [MediaItem]

  var title: String {
    if items.count == 1 || !first.batch.title.isEmpty { return first.title }
    return words("导入 \(items.count) 项", "\(items.count) imported items")
  }

  static func grouped(_ items: [MediaItem]) -> [Self] {
    var batches = Dictionary(grouping: items, by: { $0.batch.id })
    // Preserve the first occurrence, including separate batches at equal times.
    return items.compactMap { item in
      guard let batch = batches.removeValue(forKey: item.batch.id) else { return nil }
      let ordered = batch.sorted { $0.position < $1.position }
      return Self(first: ordered[0], items: ordered)
    }
  }
}

/// The time in the margin is also the sort key. A shared group uses the
/// latest visible activity, a local clip or a message its own start time.
/// Keep same-minute messages in import order. Never compare unrelated IDs.
enum TimelineEntry: Identifiable {
  case recording(Recording)
  case message(WeChatEntry)
  case media(MediaGroup)
  case shared(ComputerReadingLine)

  enum Recording {
    case original(Conversation)
    indirect case pair(TimelineRecordingPair)
  }

  static func recording(_ talk: Conversation) -> Self { .recording(.original(talk)) }

  enum ID: Hashable {
    case recording(UUID), message(UUID), media(UUID), shared(String)
    case pair(phone: UUID, watch: UUID)
    case series(UUID)
  }

  var id: ID {
    switch self {
    case .recording(.original(let item)): .recording(item.id)
    case .recording(.pair(let pair)):
      // Late or out-of-order parts do not replace an expanded series.
      pair.parts.count > 1 ? .series(pair.primary.id) : .pair(phone: pair.phone.id, watch: pair.watch.id)
    case .message(let item): .message(item.id)
    case .media(let group): .media(group.first.batch.id)
    case .shared(let line): .shared(line.id)
    }
  }

  var time: Date {
    switch self {
    case .recording(.original(let item)): item.start
    case .recording(.pair(let pair)): pair.start
    case .message(let item): item.start
    case .media(let group): group.first.start
    case .shared(let line): line.groups[0].lastActivity
    }
  }

  static func ordered(talks: [Conversation], messages: [WeChatEntry],
                      groups: [ComputerReadingGroup], media: [MediaItem] = []) -> [Self] {
    // Only fold adjacent quiet groups. A phone call between them must
    // not wind up on the wrong side of an expanded disclosure.
    let recordings = TimelineRecordingPair.rows(talks)
    let imports = MediaGroup.grouped(media)
    let local = messages.isEmpty && imports.isEmpty ? recordings :
      (recordings + messages.map(Self.message) + imports.map(Self.media)).sorted { $0.time > $1.time }
    guard !groups.isEmpty else { return local }
    var result = [Self]()
    var shared = groups.sorted { $0.lastActivity > $1.lastActivity }[...]
    func appendShared(until cutoff: Date) {
      guard let next = shared.first, next.lastActivity > cutoff else { return }
      let batch = shared.prefix { $0.lastActivity > cutoff }
      result += ComputerReadingLine.arrange(Array(batch)).map(Self.shared)
      shared = shared.dropFirst(batch.count)
    }
    for entry in local {
      appendShared(until: entry.time)
      result.append(entry)
    }
    result += ComputerReadingLine.arrange(Array(shared)).map(Self.shared)
    return result
  }

  /// A synced description is display text, never evidence of shared speech.
  /// Keep both rows, clocks, destinations and menus. Mark just the two labels
  /// so the phone shows the full sentence and the computer keeps its title.
  static func repeatedWatchLabels(in entries: [Self], hasSummary: (Conversation) -> Bool) -> Set<ID> {
    var labels = Set<ID>()
    for i in entries.indices.dropLast() {
      // A single active computer item sorts at its end, then the phone at
      // its start. Allow a minute on either side for competing candidates,
      // including a near-identical timestamp across a minute boundary.
      guard case .shared(let line) = entries[i], !line.folded, !line.focus, !line.dim,
            let group = line.groups.first, group.members.count == 1, !group.latest.draft,
            case .recording(.original(let talk)) = entries[i + 1],
            group.lastActivity == talk.end, group.start == talk.start,
            Calendar.current.isDate(talk.start, equalTo: talk.end, toGranularity: .minute),
            i == 0 || entries[i - 1].time.timeIntervalSince(talk.end) >= 60,
            i + 2 == entries.count || talk.start.timeIntervalSince(entries[i + 2].time) >= 60,
            group.latest.segment.repeatsPhoneExcerpt(talk), !hasSummary(talk) else { continue }
      labels.insert(entries[i].id)
      labels.insert(entries[i + 1].id)
    }
    return labels
  }
}

private extension ComputerSegment {
  func repeatsPhoneExcerpt(_ talk: Conversation) -> Bool {
    guard sources == ["watch.audio"], let devices, devices.count == 1, TimelineDevice.watch.matches(devices),
          let recordIds, recordIds.count == 1, SharedRecordTarget.validID(recordIds[0]),
          readingGroup == nil, threadID == nil, kind == nil, excerpt == nil, let description,
          (evidence ?? []).allSatisfy({ $0.source == "watch.audio" }), (evidence?.count ?? 0) <= 1,
          tEnd?.date == talk.end, activeSeconds == talk.end.timeIntervalSince(talk.start),
          activeIntervals == nil || (activeIntervals?.count == 1 && activeIntervals?.first?.start?.date == talk.start &&
                                     activeIntervals?.first?.end?.date == talk.end) else { return false }
    let trim = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)
    let heading = title.trimmingCharacters(in: trim).lowercased()
    guard heading.contains(where: \.isLetter), heading != description.trimmingCharacters(in: trim).lowercased(),
          !["一场对话", "录音", "conversation", "recording", "apple watch"].contains(heading) else { return false }
    // Mirror TalkLink's visible excerpt. A preview, edited line or summary
    // cannot stand in for the computer's description.
    guard talk.watchRecording == nil, talk.intelligencePublic, talk.admitted, talk.activityDescription == nil,
          talk.lines.count == 1, let line = talk.lines.first, !line.failed, !line.manual, line.canPlay,
          line.importedID == nil, line.textCorrection == nil, line.speakerCorrection == nil,
          line.previouslyPublished != true, !talk.hasUnpublishedAudio, line.duration >= TimelineRecordingSpeech.minimumOverlap,
          let text = talk.excerpt, text.utf8.elementsEqual(description.utf8),
          !text.contains(where: \.isNewline), !text.dropLast().contains(where: { "。！？.!?：:".contains($0) }),
          TimelineRecordingSpeech.enoughSpeech([text]) else { return false }
    return recordIds[0] != line.recordID
  }
}
