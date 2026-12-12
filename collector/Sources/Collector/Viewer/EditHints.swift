import SwiftUI
import enum CollectorCore.L10n

/// Lives with the viewer store, whose lifetime spans all window and day changes.
@MainActor @Observable final class EditHints {
  enum Kind: String, CaseIterable {
    case timeline, conversation

    var key: String { "hint.\(rawValue)_edit" }
  }

  private static let viewLimit = 3
  private static let completed = -1

  private let preferences: UserDefaults
  private let priorViews: [Kind: Int]
  @ObservationIgnored private var seenThisRun: Set<Kind> = []
  private var completedThisRun: Set<Kind> = []

  init(preferences: UserDefaults) {
    self.preferences = preferences
    priorViews = Dictionary(uniqueKeysWithValues: Kind.allCases.map { ($0, preferences.integer(forKey: $0.key)) })
  }

  func shouldShow(_ kind: Kind, hasContent: Bool) -> Bool {
    hasContent && !completedThisRun.contains(kind) && (0..<Self.viewLimit).contains(priorViews[kind, default: 0])
  }

  func recordAppearance(_ kind: Kind, visible: Bool) {
    guard visible, shouldShow(kind, hasContent: true), seenThisRun.insert(kind).inserted else { return }
    // Keep the third showing visible for this run, then retire it on the next launch.
    preferences.set(priorViews[kind, default: 0] + 1, forKey: kind.key)
  }

  func recordCompletion(_ kind: Kind) {
    guard completedThisRun.insert(kind).inserted else { return }
    preferences.set(Self.completed, forKey: kind.key)
  }
}

struct EditHintLabel: View {
  let kind: EditHints.Kind
  var canName = false
  @Environment(ViewerStore.self) private var store
  @Environment(\.readingScale) private var readingScale
  @State private var inViewport = false

  var body: some View {
    Text(kind == .timeline ? L10n.timelineEditHint : L10n.conversationEditHint(canName: canName))
      .font(.system(size: TextSize.scaled(TextSize.meta, readingScale)))
      .foregroundStyle(Palette.muted)
      .onInkVisibilityChange { inViewport = $0 }
      .onChange(of: inViewport && store.momentWindowVisible, initial: true) { _, visible in
        store.editHints.recordAppearance(kind, visible: visible)
      }
      .transition(.identity)
  }
}
