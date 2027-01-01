import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

// The picker grants access only to the selected assets. Keep its providers
// until confirmation and seal their files before the callback returns.
struct MediaPhotosPicker: UIViewControllerRepresentable {
  let picked: ([NSItemProvider]) -> Void

  final class Coordinator: NSObject, PHPickerViewControllerDelegate {
    let picked: ([NSItemProvider]) -> Void
    init(picked: @escaping ([NSItemProvider]) -> Void) { self.picked = picked }
    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
      picked(results.map(\.itemProvider))
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(picked: picked) }

  func makeUIViewController(context: Context) -> PHPickerViewController {
    var config = PHPickerConfiguration()
    config.filter = .any(of: [.images, .videos])
    config.preferredAssetRepresentationMode = .current
    config.selectionLimit = 0
    config.selection = .ordered
    let picker = PHPickerViewController(configuration: config)
    picker.delegate = context.coordinator
    return picker
  }

  func updateUIViewController(_ controller: PHPickerViewController, context: Context) {}
}

struct MediaSelection: Identifiable {
  enum Source { case file(URL), photo(NSItemProvider), saved(MediaItem) }
  let id = UUID()
  let source: Source

  var savedID: UUID? {
    if case .saved(let item) = source { return item.id }
    return nil
  }

  var kind: MediaKind? {
    switch source {
    case .saved(let item): return item.original.kind
    case .file(let url): return MediaKind.matching(url.pathExtension)
    case .photo(let provider): return MediaInbox.kind(provider)
    }
  }

  func displayName(_ index: Int) -> String {
    switch source {
    case .saved(let item): return item.original.name
    case .file(let url): return url.lastPathComponent
    case .photo(let provider):
      if let name = provider.suggestedName, !name.isEmpty { return name }
      return (kind ?? .image).label + " \(index + 1)"
    }
  }

  @MainActor
  func save(in library: Library, batch: MediaBatch, position: Int,
            to target: MediaTarget? = nil) async -> Result<MediaSave, MediaFailure> {
    let vault = library.vault
    do {
      let draft: MediaDraft
      switch source {
      case .saved(let item):
        guard target != nil else { throw MediaFailure.unavailable }
        draft = .duplicate(item.id)
      case .file(let url):
        draft = try await Task.detached(priority: .userInitiated) {
          try MediaOriginal.prepare(url, isPrivate: batch.isPrivate, in: vault)
        }.value
      case .photo(let provider):
        guard let type = MediaInbox.representation(provider) else { throw MediaFailure.unsupported }
        let name = displayName(position)
        draft = try await withCheckedThrowingContinuation { continuation in
          provider.loadInPlaceFileRepresentation(forTypeIdentifier: type.identifier) { file, _, _ in
            continuation.resume(with: Result {
              guard let file else { throw MediaFailure.unreadable }
              return try MediaOriginal.prepare(file, name: MediaInbox.fileName(name, url: file, type: type),
                                               isPrivate: batch.isPrivate, in: vault)
            })
          }
        }
      }
      return .success(try await library.saveMedia(draft, batch: batch, position: position, to: target))
    } catch let problem as MediaFailure { return .failure(problem) }
    catch LocalError.storage { return .failure(.storage) }
    catch { return .failure(.unreadable) }
  }
}
