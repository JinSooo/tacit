import Foundation

/// 会议例外只采用正在使用麦克风的会议软件，保留近期采样供延迟到达的音频段查询。
public struct MeetingMicrophoneHistory {
  /// Allow for scheduling and the time at which an app begins or stops using the input.
  public static let boundaryTolerance: TimeInterval = 2
  private static let idleProbeInterval: TimeInterval = 10
  public static let meetingBundles: Set<String> = [
    "com.tencent.meeting", "com.tencent.wemeet", "com.ss.desktop.lark", "com.electron.lark",
    "us.zoom.xos", "com.microsoft.teams", "com.microsoft.teams2", "com.apple.FaceTime",
    "com.tencent.xinWeChat", "com.tencent.xinwechat",
    // 2026-11-12 补：钉钉、QQ、Telegram 的 id 在开发机上核对过；企业微信、Slack、Discord、Webex 没装，按官方 id 填。
    // 浏览器不放进来：网页会议和网页里的语音输入分不开。
    "com.alibaba.DingTalkMac", "com.tencent.qq", "ru.keepcoder.Telegram",
    "com.tencent.WeWorkMac", "com.tinyspeck.slackmacgap", "com.hnc.Discord", "Cisco-Systems.Spark"
  ]
  private struct Sample {
    let time: Date
    let apps: Set<String>
    let periodStart: Date
  }
  private var samples: [Sample] = []
  private var lastProbe: Date?
  public init() {}

  /// 对读取闭包限频；关闭录音时不查询系统麦克风使用情况。
  @discardableResult
  public mutating func sample(enabled: Bool, speaking: Bool, at now: Date, read: () -> Set<String>) -> Bool {
    guard enabled else {
      samples.removeAll(); lastProbe = nil
      return false
    }
    if speaking || lastProbe.map({ now.timeIntervalSince($0) >= Self.idleProbeInterval }) ?? true {
      lastProbe = now
      observe(inputBundles: read(), at: now)
      return true
    }
    return false
  }

  /// 没人说话且没有进行中的对话时跳过空闲轮询，避免空闲时段每 10 秒枚举全部系统音频进程；
  /// 说话开始或新对话落盘时按需采样，会议判定窗口不缺样本。
  @discardableResult
  public mutating func sample(enabled: Bool, active: Bool, speaking: Bool, at now: Date, read: () -> Set<String>) -> Bool {
    guard enabled else {
      samples.removeAll(); lastProbe = nil
      return false
    }
    guard active || speaking else {
      samples.removeAll { now.timeIntervalSince($0.time) > 90 }
      return false
    }
    return sample(enabled: true, speaking: speaking, at: now, read: read)
  }

  public mutating func observe(inputBundles: Set<String>, at now: Date, covering delayedEnd: Date? = nil) {
    let normalStart = now.addingTimeInterval(-Self.boundaryTolerance)
    // A delayed segment end is also an observation boundary. Keep the same allowance
    // there so an exact end timestamp does not leave the segment outside the meeting.
    let delayedStart = delayedEnd?.addingTimeInterval(-Self.boundaryTolerance)
    samples.append(Sample(time: now, apps: inputBundles.intersection(Self.meetingBundles),
                          periodStart: min(normalStart, delayedStart ?? normalStart)))
    samples.removeAll { now.timeIntervalSince($0.time) > 90 }
  }

  public func periods(since start: Date, through end: Date, including saved: [MeetingMicrophonePeriod] = []) -> [MeetingMicrophonePeriod] {
    let tolerance = Self.boundaryTolerance
    let maxGap = Self.idleProbeInterval + tolerance
    let observed = samples.indices.flatMap { index in
      let sample = samples[index]
      let previous = index > 0 ? samples[index - 1] : nil
      return sample.apps.map { app in
        var periodStart = sample.periodStart
        // Use only the immediately preceding sample so an intervening miss breaks the chain.
        if let previous, previous.apps.contains(app),
           (0...maxGap).contains(sample.time.timeIntervalSince(previous.time)) {
          periodStart = min(periodStart, previous.time.addingTimeInterval(-tolerance))
        }
        return MeetingMicrophonePeriod(app: app, start: periodStart, end: sample.time.addingTimeInterval(tolerance))
      }
    }.filter { $0.overlaps(start: start, end: end) }
    let ordered = (saved + observed).sorted { ($0.app, $0.start) < ($1.app, $1.start) }
    var merged: [MeetingMicrophonePeriod] = []
    for period in ordered {
      if let last = merged.last, last.app == period.app, period.start <= last.end {
        merged[merged.count - 1] = .init(app: last.app, start: last.start, end: max(last.end, period.end))
      } else { merged.append(period) }
    }
    return merged
  }
}
