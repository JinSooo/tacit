import Foundation

extension RecordRedaction {
  static func phone(_ text: String) -> String {
    let filtered = string(text).text
    return filtered.replacingOccurrences(of: #"TACIT_(?:IOS_BACKUP_V1|PHONE_V1_SECRET)=[A-Za-z0-9_-]{43}"#,
                                         with: "[已脱敏:备份密钥]", options: .regularExpression)
  }
}
