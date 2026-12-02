import SwiftUI
import CollectorCore

struct SettingsHelp: View {
  let topic: String
  let text: String
  @State private var hovering = false
  @State private var presented = false
  @State private var pinned = false
  @FocusState private var focused: Bool

  var body: some View {
    Button {
      if pinned { close() }
      else { pinned = true; presented = true }
    } label: {
      PhIcon("info", size: 15)
        .foregroundStyle(Palette.muted)
        .frame(width: 22, height: 22)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .focused($focused)
    .accessibilityLabel(L10n.Settings.aboutSetting(topic))
    .accessibilityHint(text)
    .onHover { hovering = $0 }
    .task(id: hovering) {
      if hovering {
        do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
        presented = true
      } else if !focused && !pinned {
        presented = false
      }
    }
    .onChange(of: focused) {
      if focused { presented = true }
      else if !hovering && !pinned { presented = false }
    }
    .popover(isPresented: $presented, arrowEdge: .bottom) {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        Text(text).fixedSize(horizontal: false, vertical: true)
        Button(action: close) {
          Image(systemName: "xmark").font(.system(size: 10, weight: .semibold))
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.cancelAction)
        .accessibilityLabel(L10n.Settings.close)
      }
      .font(.system(size: TextSize.body))
      .padding(12)
      .frame(width: 265, alignment: .leading)
    }
    .onChange(of: presented) { if !presented { pinned = false } }
  }

  private func close() {
    presented = false
    pinned = false
  }
}
