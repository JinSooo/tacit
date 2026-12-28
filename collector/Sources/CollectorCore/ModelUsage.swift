import Foundation

public enum DailyTokenLimit {
  private static let tokensPerUnit = 10_000

  public static func inputText(tokens: Int) -> String {
    NSDecimalNumber(decimal: Decimal(tokens) / Decimal(tokensPerUnit)).stringValue
  }

  public static func tokens(from text: String, range: ClosedRange<Int>) -> Int? {
    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let locale = Locale(identifier: "en_US_POSIX")
    guard text.range(of: #"\A[0-9]+(?:\.[0-9]{1,4})?\z"#, options: .regularExpression) != nil,
          let units = Decimal(string: text, locale: locale) else { return nil }
    let tokens = units * Decimal(tokensPerUnit)
    guard tokens >= Decimal(range.lowerBound), tokens <= Decimal(range.upperBound) else { return nil }
    return NSDecimalNumber(decimal: tokens).intValue
  }
}

public struct ModelUsageSummary: Decodable, Equatable {
  public let daysWithUsage: Int
  public let averageDailyTokens: Double?
  public let averageDailyTimelineTokens: Double?
  public let todayTokens: Int

  public var todayDescription: String? {
    guard todayTokens > 0 else { return nil }
    let count = quantity(Double(todayTokens))
    return L10n.text(zh: "今天已用 \(count) token", en: "\(count) tokens today")
  }

  // 十万以上取整数，以下最多一位小数，只用来感受量级。
  private func units(_ tokens: Double) -> String {
    let units = tokens / 10_000
    return units.formatted(.number.precision(.fractionLength(units >= 10 ? 0...0 : 0...1)))
  }

  public func quantity(_ tokens: Double, lang: AppLanguage = .current) -> String {
    if lang == .zh, tokens >= 10_000 { return "\(units(tokens)) 万" }
    return tokens.formatted(.number.precision(.fractionLength(0)).locale(lang.locale()))
  }

  public var line: String? {
    guard daysWithUsage > 0, let averageDailyTokens, let averageDailyTimelineTokens else { return nil }
    let daily = quantity(averageDailyTokens, lang: .zh)
    let timeline = quantity(averageDailyTimelineTokens, lang: .zh)
    let today = quantity(Double(todayTokens), lang: .zh)
    return "近 7 天日均 \(daily) token，其中时间线日均 \(timeline) token。今天已用 \(today) token。"
  }
}
