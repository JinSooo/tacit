import Foundation

public struct VoiceWindow: Codable, Equatable {
  public var segment: Int
  public var offset: Int
  public var count: Int
  public var local: String
  public init(segment: Int, offset: Int, count: Int, local: String = "") {
    self.segment = segment; self.offset = offset; self.count = count; self.local = local
  }
}
public struct LocalSpeaker: Codable {
  public var local: String
  public var track: AudioTrack
  public var seconds: Double
  public var centroid: [Float]
  public var weightedSum: [Double]
}
public struct TranscriptLine {
  public var segment: AudioSegment
  public var local: String
  public var text: String
  public var confidence: Double?
  public var language: String?
  public var clipSeconds: Double?
  package var clipFrames: Range<Int>?
  public init(segment: AudioSegment, local: String, text: String, confidence: Double? = nil, language: String? = nil, clipSeconds: Double? = nil) {
    self.segment = segment; self.local = local; self.text = text; self.confidence = confidence
    self.language = language; self.clipSeconds = clipSeconds
  }
}
/// Search one track of a recording without parsing timestamps for every pair.
/// Keep the original indices: the order of text used for echo matching matters.
package struct AudioOverlapIndex {
  private struct Span {
    let index: Int
    let start: Date
    let end: Date
    var latestEnd: Date
  }
  private let spans: [Span]

  package init<T>(_ values: [T], track: AudioTrack, segment: (T) -> AudioSegment) {
    var spans = [Span]()
    for (index, value) in values.enumerated() {
      let clip = segment(value)
      guard clip.track == track else { continue }
      let end = clip.coverageEnd!
      spans.append(Span(index: index, start: AudioPolicy.date(clip.t_start)!, end: end, latestEnd: end))
    }
    spans.sort { $0.start < $1.start }
    // A short clip can be nested in a longer one. Stop only when the entire prefix has ended.
    for i in spans.indices.dropFirst() { spans[i].latestEnd = max(spans[i - 1].latestEnd, spans[i].end) }
    self.spans = spans
  }

  package func overlapping(_ clip: AudioSegment, margin: TimeInterval = 0) -> [Int] {
    guard !spans.isEmpty else { return [] }
    let start = AudioPolicy.date(clip.t_start)!.addingTimeInterval(-margin)
    let end = clip.coverageEnd!.addingTimeInterval(margin)
    var low = 0, high = spans.count
    while low < high {
      let mid = (low + high) / 2
      if spans[mid].start < end { low = mid + 1 } else { high = mid }
    }
    var matches = [Int]()
    while low > 0 && spans[low - 1].latestEnd > start {
      low -= 1
      if spans[low].end > start { matches.append(spans[low].index) }
    }
    return matches.sorted()
  }
}

public enum WorkerLogic {
  public static func windows(count: Int, segment: Int) -> [VoiceWindow] {
    guard count >= 24000 else { return [] }
    return stride(from: 0, to: count, by: 48000).compactMap {
      let n = min(48000, count - $0)
      return n >= 24000 ? VoiceWindow(segment: segment, offset: $0, count: n) : nil
    }
  }
  /// 系统 AAC 编码器固定在开头加 2112 个采样的空白（实测），末尾只补到 1024 的整数倍。
  /// 不按段的时间戳推算：时间戳只精确到秒，推算会截掉段首最多约 1 秒人声，短段会被截空。
  public static let aacPriming = 2112
  public static func trimPadding(_ samples: [Float]) -> [Float] {
    Array(samples.dropFirst(aacPriming))
  }
  public static func unit(_ vector: [Float]) -> [Float] {
    let norm = sqrt(vector.reduce(0.0) { $0 + Double($1) * Double($1) })
    guard norm.isFinite, norm > 0 else { return [] }
    return vector.map { Float(Double($0) / norm) }
  }
  public static func cosine(_ a: [Float], _ b: [Float]) -> Double {
    guard a.count == b.count, !a.isEmpty else { return -1 }
    return zip(unit(a), unit(b)).reduce(0) { $0 + Double($1.0) * Double($1.1) }
  }
  // 不跨路合并，确保 mic 判定只使用 mic 的中心；输入始终按时间、track、file、窗口偏移排序。
  public static func assign(vector: [Float], track: AudioTrack, seconds: Double, speakers: inout [LocalSpeaker]) -> String {
    let v = unit(vector)
    let best = speakers.indices.filter { speakers[$0].track == track }.max {
      let a = cosine(speakers[$0].centroid, v), b = cosine(speakers[$1].centroid, v)
      return a == b ? $0 > $1 : a < b
    }
    if let i = best, cosine(speakers[i].centroid, v) >= 0.6 {
      let old = speakers[i]
      speakers[i].weightedSum = zip(old.weightedSum, v).map { $0 + Double($1) * seconds }
      speakers[i].centroid = unit(speakers[i].weightedSum.map(Float.init))
      speakers[i].seconds += seconds
      return old.local
    }
    // 归并后编号会有空缺，按人数编号会和留下来的人重名。
    let taken = speakers.compactMap { $0.local.hasPrefix("S") ? Int($0.local.dropFirst()) : nil }.max() ?? 0
    let local = "S\(taken + 1)"
    speakers.append(LocalSpeaker(local: local, track: track, seconds: seconds, centroid: v, weightedSum: v.map { Double($0) * seconds }))
    return local
  }
  /// 一段对话里的说话人重新归并。本地聚类按 3 秒窗口逐个比，短窗口的声纹不稳，一个人常被拆成几十个
  /// （2026-11-11 实测：31 分钟两人对话拆出 70 个"说话人"）。同一路里先把累计不少于 bigSeconds 的说话人按中心相似度
  /// 不低于 join 两两合并，再把短的并进最像的长说话人（相似度不低于 attach）；没有长说话人时不动。返回 旧 local → 新 local。
  public static func consolidate(_ speakers: [LocalSpeaker], bigSeconds: Double = 6, join: Double = 0.5, attach: Double = 0.3) -> [String: String] {
    var map: [String: String] = [:]
    for track in Set(speakers.map(\.track)) {
      let own = speakers.filter { $0.track == track }
      struct Group { var head: String; var seconds: Double; var sum: [Double] }
      var groups = own.filter { $0.seconds >= bigSeconds }.sorted { $0.seconds > $1.seconds }
        .map { s in Group(head: s.local, seconds: s.seconds, sum: unit(s.centroid).map { Double($0) * s.seconds }) }
      var members: [String: [String]] = Dictionary(uniqueKeysWithValues: groups.map { ($0.head, [$0.head]) })
      func center(_ g: Group) -> [Float] { unit(g.sum.map(Float.init)) }
      while true {
        var best: (Int, Int, Double)?
        for i in groups.indices { for j in groups.indices where j > i {
          let c = cosine(center(groups[i]), center(groups[j]))
          if c >= join, c > (best?.2 ?? -2) { best = (i, j, c) }
        } }
        guard let (i, j, _) = best else { break }
        members[groups[i].head, default: []] += members[groups[j].head] ?? []
        members[groups[j].head] = nil
        groups[i].seconds += groups[j].seconds
        groups[i].sum = zip(groups[i].sum, groups[j].sum).map(+)
        groups.remove(at: j)
      }
      for g in groups { for m in members[g.head] ?? [] { map[m] = g.head } }
      for s in own where s.seconds < bigSeconds {
        let scored = groups.map { (cosine(center($0), s.centroid), $0.head) }.max { $0.0 < $1.0 }
        map[s.local] = scored.map { $0.0 >= attach ? $0.1 : s.local } ?? s.local
      }
    }
    return map
  }

  /// 一段对话里，某个 mic 说话人的段多半是扬声器声音时，它就是扬声器那个声音（放的歌、视频），其余段也一并去掉。
  /// 有些段当时没有对应的系统声音、或短得比不出来，单段判断会漏（2026-11-11 实测：放歌 78 句只去掉 47 句，
  /// 漏掉的几乎都归在同一个说话人名下，它 65% 的段是扬声器声音；正常对话和开会里没有说话人超过 15%）。
  public static func expandBleed(_ bleed: Set<Int>, windows: [VoiceWindow], segments: [AudioSegment], share: Double = 0.5,
                                 minimum: Int = 3, including: (AudioSegment) -> Bool = { _ in true }) -> Set<Int> {
    guard bleed.count >= minimum else { return bleed }
    let bySegment = Dictionary(grouping: windows, by: \.segment)
    var bySpeaker: [String: [Int]] = [:]
    for i in segments.indices where segments[i].track == .mic && including(segments[i]) {
      let local = majority(bySegment[i] ?? [])
      if !local.isEmpty { bySpeaker[local, default: []].append(i) }
    }
    var out = bleed
    for (_, segs) in bySpeaker {
      let hit = segs.filter(bleed.contains).count
      if hit >= minimum, Double(hit) / Double(segs.count) >= share { out.formUnion(segs) }
    }
    return out
  }

  /// 旧对话按当前规则都重认完以后，转写进程在录音目录里留这个文件；采集端看不到它就再启动一次转写进程接着做。
  /// 规则升级时改文件名里的版本号。
  public static let relabelMarker = "relabel-v4"

  /// 0.5 秒以下的段多是咳嗽、碰撞，不认人。
  public static let shortSegmentSamples = 8000
  /// 短段认人：同一路里最像的说话人，相似度不到 0.3 时不认（显示成"其他人"）。
  public static func nearest(_ vector: [Float], track: AudioTrack, speakers: [LocalSpeaker], minimum: Double = 0.3) -> String? {
    speakers.filter { $0.track == track }.map { ($0.local, cosine($0.centroid, vector)) }.filter { $0.1 >= minimum }.max { $0.1 < $1.1 }?.0
  }

  /// 按 consolidate 的结果改写窗口和说话人：并进来的说话人秒数和加权中心累加到留下的那个上。
  public static func apply(_ map: [String: String], windows: inout [VoiceWindow], speakers: inout [LocalSpeaker]) {
    for i in windows.indices { windows[i].local = map[windows[i].local] ?? windows[i].local }
    var merged: [String: LocalSpeaker] = [:], order: [String] = []
    for s in speakers {
      let head = map[s.local] ?? s.local
      if var m = merged[head] {
        m.seconds += s.seconds
        m.weightedSum = zip(m.weightedSum, s.weightedSum).map(+)
        m.centroid = unit(m.weightedSum.map(Float.init))
        merged[head] = m
      } else {
        var m = s; m.local = head
        merged[head] = m; order.append(head)
      }
    }
    speakers = order.map { merged[$0]! }
  }

  /// 麦克风录到的扬声器声音（放歌、对方从扬声器传出的声音）：这段 mic 的声纹和同时播放的系统声音是同一个声音。
  /// 2026-11-11 本机实测：放歌时歌词段和同时段系统声音的相似度大多在 0.6 以上，开会时自己说话的段都在 0.5 以下。
  public static let bleedThreshold = 0.55
  public static func isBleed(mic: [Float], sys: [[Float]]) -> Bool {
    sys.contains { cosine(mic, $0) >= bleedThreshold }
  }

  /// 会议里声纹相似仍可能混有本人发言，必须由邻近系统转写覆盖才隐藏。
  /// 非会议没有系统转写进记录，沿用声纹判定（包括同一说话人的扩展）。
  public static func confirmedBleed(_ candidates: Set<Int>, segments: [AudioSegment], lines: [TranscriptLine],
                                    meeting: (AudioSegment) -> Bool,
                                    sameMeeting: (AudioSegment, AudioSegment) -> Bool = { _, _ in true }) -> Set<Int> {
    guard !candidates.isEmpty else { return [] }
    let system = lines.filter { $0.segment.track == .sys && meeting($0.segment) }.sorted { $0.segment.t_start < $1.segment.t_start }
    let index = AudioOverlapIndex(system, track: .sys, segment: \.segment)
    var first = [AudioSegment: Int]()
    for i in lines.indices where first[lines[i].segment] == nil { first[lines[i].segment] = i }
    return Set(candidates.filter { i in
      guard meeting(segments[i]) else { return true }
      guard let j = first[segments[i]] else { return false }
      let mic = lines[j]
      let nearby = index.overlapping(mic.segment, margin: 3).filter { sameMeeting(mic.segment, system[$0].segment) }
      return coverage(mic.text, in: nearby.map { system[$0].text }.joined()) >= 0.6
    })
  }

  /// 同一段里首尾相接的窗口合成一个整段，供试听片段挑选。
  public static func runs(_ windows: [VoiceWindow]) -> [Range<Int>] {
    var ranges: [Range<Int>] = []
    for w in windows.sorted(by: { $0.offset < $1.offset }) {
      if let last = ranges.last, last.upperBound == w.offset { ranges[ranges.count - 1] = last.lowerBound..<(w.offset + w.count) }
      else { ranges.append(w.offset..<(w.offset + w.count)) }
    }
    return ranges
  }

  /// 均方根响度（dBFS）。用户报告：远处、隔墙的细微声音反而被选成试听片段。
  public static func dbfs(_ samples: ArraySlice<Float>) -> Double {
    guard !samples.isEmpty else { return -.infinity }
    let power = samples.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(samples.count)
    return power > 0 ? 10 * log10(power) : -.infinity
  }

  /// 在连续片段里挑最响的一段，每段最多 `limit` 个采样。很长的一段先滑窗找最响的位置，
  /// 避免整段前一半是静音时把静音当成片段开头。响度相近（差不到 1 dB）时留更长的。
  public static func loudest(_ ranges: [Range<Int>], in samples: [Float], limit: Int) -> (range: Range<Int>, dbfs: Double)? {
    var best: (range: Range<Int>, dbfs: Double)?
    for r in ranges.sorted(by: { $0.count > $1.count }) {
      let lo = max(0, r.lowerBound), hi = min(samples.count, r.upperBound)
      guard hi > lo else { continue }
      let width = min(limit, hi - lo), hop = max(1, width / 2)
      var start = lo
      while start < hi {
        let end = min(hi, start + width)
        let level = dbfs(samples[start..<end])
        if best == nil || level > best!.dbfs + 1 { best = (start..<end, level) }
        if end == hi { break }
        start += hop
      }
    }
    return best
  }

  /// 试听片段把峰值提到能听清的音量：最多放大 16 倍（约 24 dB），已经够响的不动，避免爆音。
  public static func normalize(_ samples: [Float], target: Float = 0.7, maxGain: Float = 16) -> [Float] {
    let peak = samples.reduce(0 as Float) { Swift.max($0, abs($1)) }
    guard peak.isFinite, peak > 0 else { return samples }
    let gain = Swift.min(maxGain, target / peak)
    guard gain > 1 else { return samples }
    return samples.map { Swift.max(-1, Swift.min(1, $0 * gain)) }
  }

  public static func majority(_ windows: [VoiceWindow]) -> String {
    guard let first = windows.first else { return "" }
    if windows.allSatisfy({ $0.local == first.local }) { return first.local }
    let counts = Dictionary(grouping: windows, by: \.local).mapValues(\.count)
    return counts.keys.sorted().max { counts[$0]! == counts[$1]! ? $0 > $1 : counts[$0]! < counts[$1]! } ?? ""
  }
  public static func decision(speakers: [LocalSpeaker], voiceprint: [Float]?, threshold: Double, meeting: Bool) -> AudioStatus {
    decision(speakers: speakers, meeting: meeting, isSelf: voiceprint.map { vector in
      { isSelf($0, voiceprint: vector, threshold: threshold) }
    })
  }
  package static func decision(speakers: [LocalSpeaker], meeting: Bool, isSelf: ((LocalSpeaker) -> Bool)?) -> AudioStatus {
    if meeting { return .done }
    guard let isSelf else { return .waiting_me }
    return speakers.contains(where: isSelf) ? .done : .skipped
  }
  public static func isSelf(_ speaker: LocalSpeaker, voiceprint: [Float], threshold: Double) -> Bool {
    speaker.track == .mic && cosine(speaker.centroid, voiceprint) >= threshold
  }
  /// 一段对话里的叫法：像声纹的是“我”，别人按第一次开口的先后叫“对方 1”“对方 2”，认不出是谁的短句叫“对方”。
  /// 别人的声音不跨对话保存（2026-12-06 用户决定），编号只在这段对话里有意义；和手机的叫法一致。
  public static func speakerLabels(_ speakers: [LocalSpeaker], lines: [TranscriptLine], voiceprint: [Float]?, threshold: Double) -> [String: String] {
    var labels = ["": "对方"]
    if let voiceprint {
      for speaker in speakers where isSelf(speaker, voiceprint: voiceprint, threshold: threshold) { labels[speaker.local] = "我" }
    }
    let ordered = lines.sorted {
      let a = AudioPolicy.date($0.segment.t_start)!, b = AudioPolicy.date($1.segment.t_start)!
      return a == b ? $0.segment.file < $1.segment.file : a < b
    }
    // 归并后仍不到 6 秒、又没归到谁的声音，多半是某人开头几句或杂音，各编一个号会让一场对话排到“对方 22”（2026-12-06）。
    for speaker in speakers where labels[speaker.local] == nil && speaker.seconds < 6 { labels[speaker.local] = "对方" }
    var next = 1
    for line in ordered where labels[line.local] == nil { labels[line.local] = "对方 \(next)"; next += 1 }
    return labels
  }
  public static func cleanTranscript(_ lines: [TranscriptLine]) -> [TranscriptLine] {
    let (speech, fragments) = transcriptFragments(lines)
    return speech.enumerated().compactMap { fragments.contains($0.offset) ? nil : $0.element }
  }
  package static func transcriptFragments(_ lines: [TranscriptLine]) -> (lines: [TranscriptLine], fragments: Set<Int>) {
    let speech = lines.compactMap { line -> (line: TranscriptLine, words: String, language: String?)? in
      let words = line.text.filter { $0.isLetter || $0.isNumber }
      guard !words.isEmpty else { return nil }
      // 普通话和粤语都有汉字片段，不把方言识别当成外语噪声。
      return (line, words, line.language == "yue" ? "zh" : line.language)
    }
    var seconds: [String: Double] = [:]
    for entry in speech {
      if let language = entry.language, let duration = entry.line.clipSeconds {
        seconds[language, default: 0] += duration
      }
    }
    guard let main = seconds.max(by: { $0.value < $1.value }),
          main.value >= max(5, seconds.values.reduce(0, +) * 0.75) else { return (speech.map(\.line), []) }
    let fragments = speech.enumerated().compactMap { index, entry -> Int? in
      guard let language = entry.language, language != main.key,
            let duration = entry.line.clipSeconds, duration < 2 else { return nil }
      // 只收掉极短的异语言碎片，保留主语言里的短回应和可用的外语句子。
      let shortWord = entry.words.range(of: "^[A-Za-z]{1,5}$", options: .regularExpression) != nil
      return entry.words.count <= 2 || shortWord ? index : nil
    }
    return (speech.map(\.line), Set(fragments))
  }
  public static func similarity(_ lhs: String, _ rhs: String) -> Double {
    let a = Array(lhs), b = Array(rhs)
    guard !a.isEmpty, !b.isEmpty else { return 0 }
    var row = Array(0...b.count)
    for (i, x) in a.enumerated() {
      var next = [i + 1] + Array(repeating: 0, count: b.count)
      for (j, y) in b.enumerated() { next[j+1] = min(next[j] + 1, row[j+1] + 1, row[j] + (x == y ? 0 : 1)) }
      row = next
    }
    return 1 - Double(row[b.count]) / Double(max(a.count, b.count))
  }
  /// mic 文字有多少按顺序出现在 sys 文字里（不计标点和空格），0–1。
  public static func coverage(_ mic: String, in sys: String) -> Double {
    let a = Array(mic.filter { $0.isLetter || $0.isNumber }), b = Array(sys.filter { $0.isLetter || $0.isNumber })
    guard !a.isEmpty, !b.isEmpty else { return 0 }
    var row = [Int](repeating: 0, count: b.count + 1)
    for x in a {
      var prev = 0
      for j in 0..<b.count {
        let keep = row[j + 1]
        row[j + 1] = x == b[j] ? prev + 1 : max(row[j + 1], row[j])
        prev = keep
      }
    }
    return Double(row[b.count]) / Double(a.count)
  }
  /// 麦克风录到的扬声器声音（视频、音乐、对方的声音）：和它同时播放的系统声音说的是同一段话。
  /// 两路切段不一样，所以把同时段的系统声音拼起来比，mic 一句的大部分字出现在里面就算回声
  /// （2026-11-11 实测：放歌时歌词以麦克风那路进了记录，整句相似度够不到 0.6）。短于 4 个字的只按整句相似度算，免得"是""对"被误删。
  public static func removeEcho(_ lines: [TranscriptLine], meeting: (AudioSegment) -> Bool = { _ in false }) -> [TranscriptLine] {
    let index = AudioOverlapIndex(lines, track: .sys, segment: \.segment)
    return lines.filter { mic in
      guard mic.segment.track == .mic, !meeting(mic.segment) else { return true }
      let overlapping = index.overlapping(mic.segment)
      guard !overlapping.isEmpty else { return true }
      if overlapping.contains(where: { similarity(mic.text, lines[$0].text) >= 0.6 }) { return false }
      let letters = mic.text.filter { $0.isLetter || $0.isNumber }.count
      return letters < 4 || coverage(mic.text, in: overlapping.map { lines[$0].text }.joined()) < 0.6
    }.sorted { AudioPolicy.date($0.segment.t_start)! < AudioPolicy.date($1.segment.t_start)! }
  }
  public static func clock(_ text: String, seconds: Bool) -> String {
    let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = seconds ? "HH:mm:ss" : "HH:mm"
    return f.string(from: AudioPolicy.date(text)!)
  }
  public static func orderedTranscript(_ lines: [TranscriptLine]) -> [TranscriptLine] {
    lines.sorted {
      let a = AudioPolicy.date($0.segment.t_start)!, b = AudioPolicy.date($1.segment.t_start)!
      return a == b ? $0.segment.file < $1.segment.file : a < b
    }
  }
  public static func record(meta: AudioMetadata, device: String, lines: [TranscriptLine], labels: [String: String], ids: [String: String],
                            retention: Int, displayLabels: [AudioSegment: String] = [:]) -> [String: Any] {
    let lines = orderedTranscript(lines)
    let used = Array(Set(lines.map(\.local))).sorted()
    // 同一人在对话内可能被拆成多个本地标签，标题按名字去重。
    var seen = Set<String>()
    let names = used.map { labels[$0] ?? ($0.isEmpty ? "未知说话人" : $0) }.filter { seen.insert($0).inserted }.joined(separator: "、")
    let title = "对话 · \(clock(meta.t_start, seconds: false))–\(clock(meta.t_end!, seconds: false)) · \(names)"
    let body = lines.map {
      let label = displayLabels[$0.segment] ?? labels[$0.local] ?? "未知说话人"
      return "[\(clock($0.segment.t_start, seconds: true))] \(label)：\($0.text)"
    }.joined(separator: "\n")
    func dbfs(_ track: AudioTrack) -> Any {
      let segments = meta.segments.filter { $0.track == track }
      return segments.isEmpty ? NSNull() : segments.reduce(0.0) { $0 + $1.dbfs } / Double(segments.count) as Any
    }
    var capture: [String: Any] = ["method": "asr"]
    // C API 有概率时按段平均；模型未返回概率时省略可选字段，不伪造置信度。
    let confidences = lines.compactMap(\.confidence)
    if confidences.count == lines.count && !confidences.isEmpty {
      capture["confidence"] = confidences.reduce(0, +) / Double(confidences.count)
    }
    return ["id": ULID.make(), "schema": 1, "device": device, "source": "mac.audio", "source_ref": meta.id,
      "kind": "span", "t_start": meta.t_start, "t_end": meta.t_end!, "title": String(Text.clamp(title, 200).unicodeScalars.prefix(200)),
      "body": body, "people": Array(Set(used.compactMap { ids[$0] })).sorted(), "sensitivity": "normal",
      "capture": capture,
      "context": ["app": (meta.hasMeetingContext ? meta.meeting_apps.first : nil) as Any? ?? NSNull(), "extra": [
        "speech_seconds": meta.segments.reduce(0.0) { $0 + AudioPolicy.date($1.t_end)!.timeIntervalSince(AudioPolicy.date($1.t_start)!) },
        "mic_dbfs": dbfs(.mic), "sys_dbfs": dbfs(.sys), "tracks": Array(Set(meta.segments.map { $0.track.rawValue })).sorted()]],
      "media": [["path": "audio/\(meta.t_start.prefix(10))/\(meta.id)", "kind": "audio", "expires": retention == 0 ? NSNull() : LocalTime.iso(AudioPolicy.date(meta.t_end)!.addingTimeInterval(Double(retention) * 86400)) as Any]]]
  }
  public static func wav(_ samples: [Float]) -> Data {
    wav(pcm16: samples.lazy.map { Int16((max(-1, min(1, $0)) * 32767).rounded()) })
  }
  package static func wav(pcm16 samples: some Collection<Int16>) -> Data {
    var data = Data()
    func text(_ s: String) { data.append(contentsOf: s.utf8) }
    func u32(_ n: UInt32) { var n = n.littleEndian; withUnsafeBytes(of: &n) { data.append(contentsOf: $0) } }
    func u16(_ n: UInt16) { var n = n.littleEndian; withUnsafeBytes(of: &n) { data.append(contentsOf: $0) } }
    text("RIFF"); u32(UInt32(36 + samples.count * 2)); text("WAVEfmt "); u32(16); u16(1); u16(1); u32(16000); u32(32000); u16(2); u16(16)
    text("data"); u32(UInt32(samples.count * 2))
    for sample in samples { u16(UInt16(bitPattern: sample)) }
    return data
  }
}
