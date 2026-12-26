// Shared device transport uses the same key-store diagnostic on Apple platforms.
enum L10n {
  enum Settings {
    static var keychainUnavailable: String { words("无法访问钥匙串。", "Keychain is unavailable.") }
  }
}

import Foundation

enum ViewerTime {
  static func parse(_ text: String) -> Date? { DeviceProtocol.parseRFC3339(text) }
}

enum UserFacingError {
  static func networkMessage(_ code: URLError.Code) -> String {
    URLError(code).localizedDescription
  }
}

enum OperationRecorder {
  static func isDiagnosticTransportOp(_ operation: String) -> Bool {
    operation == "operations.publish" || operation == "operations.capabilities"
  }
}
