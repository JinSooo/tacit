import Foundation
import notify

/// One 64-bit value shared with the background service and the tacit command. Paired with hub/src/mac-notify.ts.
@MainActor final class LocalNotification {
  private let topic: String
  private var token = NOTIFY_TOKEN_INVALID

  init(_ topic: String) { self.topic = topic }

  /// True when this call started observing. It stays on the same directory until `stop`.
  func observe(_ directory: URL, posted: @escaping @MainActor () -> Void) -> Bool {
    guard token == NOTIFY_TOKEN_INVALID else { return false }
    var info = stat()
    guard stat(directory.path, &info) == 0 else { return false }
    let name = "user.uid.\(getuid()).top.jinso.tacit.\(topic).\(info.st_dev).\(info.st_ino)"
    var registered = NOTIFY_TOKEN_INVALID
    guard notify_register_dispatch(name, &registered, .main, { [weak self] token in
      MainActor.assumeIsolated {
        guard let self, self.token == token else { return }
        posted()
      }
    }) == NOTIFY_STATUS_OK else { return false }
    token = registered
    return true
  }

  var value: UInt64? {
    var value: UInt64 = 0
    guard token != NOTIFY_TOKEN_INVALID, notify_get_state(token, &value) == NOTIFY_STATUS_OK else { return nil }
    return value
  }

  func stop() {
    if token != NOTIFY_TOKEN_INVALID { notify_cancel(token); token = NOTIFY_TOKEN_INVALID }
  }
}

/// What the tacit command asks the running app to do. Paired with hub/src/agent-cli/app-command.ts, which waits for
/// the answer in collector-status.json.
struct TacitCommand {
  enum Action: UInt8 { case report = 1, pauseHour, pauseTomorrow, resume, recentDeletion }
  enum Answer: String { case done, refused, notReady = "not_ready", unavailable }

  let id: UInt64
  let action: Action

  init?(_ value: UInt64) {
    guard value >> 8 > 0, let action = Action(rawValue: UInt8(truncatingIfNeeded: value)) else { return nil }
    id = value >> 8
    self.action = action
  }

  /// What the command reads back. It tells the user which ranges the sheet offers, so those come from the sheet.
  @MainActor func receipt(_ answer: Answer) -> [String: Any] {
    var receipt: [String: Any] = ["id": id, "result": answer.rawValue]
    if action == .recentDeletion { receipt["minutes"] = RecentDeletionSheet.ranges }
    return receipt
  }
}
