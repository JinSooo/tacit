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
    let count = L10n.number(todayTokens)
    let chinese = todayTokens < 10_000 ? count : "\(units(Double(todayTokens))) 万"
    return L10n.text(zh: "今天已用 \(chinese) token", en: "\(count) tokens today")
  }

  // 十万以上取整数，以下最多一位小数，只用来感受量级。
  private func units(_ tokens: Double) -> String {
    let units = tokens / 10_000
    return units.formatted(.number.precision(.fractionLength(units >= 10 ? 0...0 : 0...1)))
  }

  public var line: String? {
    guard daysWithUsage > 0, let averageDailyTokens, let averageDailyTimelineTokens else { return nil }
    return "最近 7 天平均每天约 \(units(averageDailyTokens)) 万 token，其中时间线约 \(units(averageDailyTimelineTokens)) 万；今天已用 \(units(Double(todayTokens))) 万"
  }
}
