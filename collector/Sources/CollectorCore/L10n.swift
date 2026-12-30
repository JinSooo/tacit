import Foundation
import os

public enum L10n {
  public static func text(zh: @autoclosure () -> String, en: @autoclosure () -> String, lang: AppLanguage = .current) -> String {
    lang == .zh ? zh() : en()
  }

  public static func number(_ n: Int) -> String {
    n.formatted(.number.locale(Locale(identifier: "en_US")))
  }

  /// Use `%@` for the grouped count in each template.
  public static func count(_ n: Int, one: String, other: String, zh: String, lang: AppLanguage = .current) -> String {
    text(zh: zh, en: n == 1 ? one : other, lang: lang).replacingOccurrences(of: "%@", with: number(n))
  }

  public static func speaker(_ label: String, lang: AppLanguage = .current) -> String {
    guard lang == .en else { return label }
    switch label {
    case "我": return "Me"
    case "对方": return "Speaker"
    case "其他人": return "Others"
    case "说话人未确认": return "Unidentified speaker"
    default:
      guard label.hasPrefix("对方 "), let n = Int(label.dropFirst(3)), n > 0 else { return label }
      return "Speaker \(n)"
    }
  }

  public static func englishDuration(minutes: Int) -> String {
    if minutes < 60 { return "\(number(minutes)) min" }
    return "\(number(minutes / 60)) hr" + (minutes % 60 == 0 ? "" : " \(minutes % 60) min")
  }

  // Resolving the localized template for every visible row dominates long
  // English timelines. Keep only the last minute and second configurations.
  private typealias ClockKey = (Locale, Calendar, TimeZone)
  private static let clocks = OSAllocatedUnfairLock(initialState: [Bool: (ClockKey, DateFormatter)]())

  public static func clock(_ date: Date, lang: AppLanguage = .current, calendar: Calendar = .current,
                           region: String? = Locale.current.region?.identifier, seconds: Bool = false) -> String {
    if lang == .zh {
      let c = calendar.dateComponents([.hour, .minute, .second], from: date)
      if seconds { return String(format: "%02d:%02d:%02d", c.hour ?? 0, c.minute ?? 0, c.second ?? 0) }
      return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    }
    let locale = lang.locale(region: region)
    let key: ClockKey = (locale, calendar, calendar.timeZone)
    let formatter = clocks.withLock { cache in
      if let (previous, formatter) = cache[seconds], previous == key { return formatter }
      let formatter = DateFormatter()
      formatter.locale = locale
      formatter.calendar = calendar
      formatter.timeZone = calendar.timeZone
      formatter.setLocalizedDateFormatFromTemplate(seconds ? "jms" : "jm")
      cache[seconds] = (key, formatter)
      return formatter
    }
    return formatter.string(from: date)
  }

  public static func dayHeader(_ date: Date, lang: AppLanguage = .current) -> String {
    if lang == .zh {
      return date.formatted(.dateTime.month(.wide).day().weekday(.wide).locale(Locale(identifier: "zh_CN")))
    }
    let formatter = DateFormatter()
    formatter.locale = lang.locale()
    formatter.dateFormat = "EEEE, MMMM d"
    return formatter.string(from: date)
  }
}
