import SwiftUI
import CollectorCore

struct MediaImportPresentation: ViewModifier {
  @Bindable var store: ViewerStore

  func body(content: Content) -> some View {
    content
      .modifier(MediaDrop(enabled: store.canBeginMediaImport || store.mediaImport?.phase == .editing) { urls in
        if let batch = store.mediaImport { batch.add(urls) }
        else { store.beginMediaImport(urls) }
      })
      .task(id: store.mediaImport?.entries.map(\.id)) {
        await store.mediaImport?.prepare()
      }
      .task(id: store.mediaImport?.id) {
        guard let batch = store.mediaImport else { return }
        while !Task.isCancelled, store.mediaImport === batch {
          if !batch.client.isCurrent { store.mediaImport = nil; return }
          do { try await Task.sleep(for: .seconds(2)) } catch { return }
        }
      }
      .onChange(of: store.mediaBinding) { _, binding in
        if store.mediaImport?.binding != binding { store.mediaImport = nil }
      }
  }
}

private struct MediaDrop: ViewModifier {
  let enabled: Bool
  let add: ([URL]) -> Void
  @State private var targeted = false
  @Environment(\.viewerAccent) private var accent

  func body(content: Content) -> some View {
    content
      .dropDestination(for: URL.self) { urls, _ in
        let files = urls.filter(\.isFileURL)
        guard enabled, !files.isEmpty else { return false }
        add(files)
        return true
      } isTargeted: { targeted = $0 }
      .overlay {
        if targeted && enabled {
          RoundedRectangle(cornerRadius: Radius.group).strokeBorder(accent, lineWidth: 2)
            .padding(8).allowsHitTesting(false).accessibilityHidden(true)
        }
      }
  }
}
