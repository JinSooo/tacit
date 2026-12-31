import Foundation
import UserNotifications

/// Notification delivery, an ordinary tap, and an explicit foreground action
/// are distinct. A response can arrive before the window is active. Keep the
/// request only in memory, with a monotonic deadline and single consumption.
struct RecordingAlert {
  static let category = "tacit.recording.paused"
  static let action = "tacit.recording.continue"
  let identifier = category + "." + UUID().uuidString
  let event: UUID
  let offersResume: Bool
  private let until: ContinuousClock.Instant
  private var pending = false
  private var consumed = false

  init(_ event: UUID, offersResume: Bool, now: ContinuousClock.Instant = .now) {
    self.event = event
    self.offersResume = offersResume
    until = now + .seconds(90)
  }

  func valid(_ id: String, now: ContinuousClock.Instant = .now) -> Bool {
    id == identifier && !consumed && now < until
  }

  mutating func receive(id: String, action: String, now: ContinuousClock.Instant = .now) {
    guard offersResume, action == Self.action, valid(id, now: now) else { return }
    pending = true
  }

  mutating func consume(active: Bool, now: ContinuousClock.Instant = .now) -> UUID? {
    guard pending, active, valid(identifier, now: now) else { return nil }
    pending = false
    consumed = true
    return event
  }
}

/// The owner checks the live recording and microphone state again after
/// unlocking. Neither clip identifiers nor transcripts are in the notification.
@MainActor
final class RecordingReminder: NSObject, UNUserNotificationCenterDelegate {
  private let center = UNUserNotificationCenter.current()
  private var current: RecordingAlert?
  private var installation: Task<Void, Never>?
  private var asked = false
  var foreground = false {
    didSet { if foreground { deliverAction() } }
  }
  var resume: ((UUID) -> Void)?
  var foregroundAlert: (() -> Void)?

  func install(button: String) {
    center.delegate = self
    let item = UNNotificationAction(identifier: RecordingAlert.action, title: button,
                                    options: [.foreground, .authenticationRequired])
    let category = UNNotificationCategory(identifier: RecordingAlert.category, actions: [item],
                                          intentIdentifiers: [], options: [])
    center.setNotificationCategories([category])
    // No recording can be resumed by a notification from a previous process.
    Task { [weak self, center] in
      let old = await center.pendingNotificationRequests().map(\.identifier)
      let seen = await center.deliveredNotifications().map(\.request.identifier)
      let stale = (old + seen).filter { $0.hasPrefix(RecordingAlert.category + ".") && $0 != self?.current?.identifier }
      if !stale.isEmpty {
        center.removePendingNotificationRequests(withIdentifiers: stale)
        center.removeDeliveredNotifications(withIdentifiers: stale)
      }
    }
  }

  func askOnce() {
    guard !asked, foreground else { return }
    asked = true
    Task { [weak self, center] in
      guard await center.notificationSettings().authorizationStatus == .notDetermined,
            self?.foreground == true else { return }
      _ = try? await center.requestAuthorization(options: [.alert, .sound])
    }
  }

  func schedule(_ event: UUID, title: String, body: String, after delay: TimeInterval, offersResume: Bool = true) {
    guard current?.event != event else { return }
    clear()
    let alert = RecordingAlert(event, offersResume: offersResume)
    let identifier = alert.identifier
    current = alert
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    content.sound = .default
    if offersResume { content.categoryIdentifier = RecordingAlert.category }
    let trigger = UNTimeIntervalNotificationTrigger(timeInterval: delay, repeats: false)
    let request = UNNotificationRequest(identifier: identifier, content: content, trigger: trigger)
    installation = Task { [weak self, center] in
      guard !Task.isCancelled else { return }
      do { try await center.add(request) }
      catch {
        // In-app feedback remains available while the watch is awake.
        do { try await Task.sleep(for: .seconds(delay)) } catch { return }
        if self?.foreground == true, self?.current?.valid(identifier) == true { self?.foregroundAlert?() }
        return
      }
      if self?.current?.identifier != identifier {
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
      }
    }
  }

  func clear() {
    installation?.cancel()
    installation = nil
    guard let current else { return }
    self.current = nil
    center.removePendingNotificationRequests(withIdentifiers: [current.identifier])
    center.removeDeliveredNotifications(withIdentifiers: [current.identifier])
  }

  private func deliverAction() {
    if let event = current?.consume(active: foreground) { resume?(event) }
  }

  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                        didReceive response: UNNotificationResponse) async {
    let id = response.notification.request.identifier
    let button = response.actionIdentifier
    await MainActor.run {
      current?.receive(id: id, action: button)
      deliverAction()
    }
  }

  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                        willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
    let id = notification.request.identifier
    return await MainActor.run {
      guard current?.valid(id) == true else { return [] }
      if foreground, let foregroundAlert { foregroundAlert(); return [] }
      return [.banner, .sound]
    }
  }
}
