import AVFoundation
import CollectorCore
import UniformTypeIdentifiers

/// AVFoundation only sees this opaque in-memory asset. A seek never gives the player a
/// service URL, credentials or a filesystem path. The same loader also supplies video frames.
@MainActor final class MediaAssetLoader: NSObject, @preconcurrency AVAssetResourceLoaderDelegate {
  let asset: AVURLAsset
  private let client: LocalMediaClient
  private let item: ImportedMedia
  private let type: UTType
  private var reads: [ObjectIdentifier: Task<Void, Never>] = [:]

  init(_ item: ImportedMedia, client: LocalMediaClient) {
    self.item = item
    self.client = client
    type = UTType(mimeType: item.mime) ?? (item.kind == .audio ? .audio : .movie)
    let url = URL(string: "tacit-media://local/\(UUID().uuidString)")!
      .appendingPathExtension(type.preferredFilenameExtension ?? "bin")
    asset = MediaPreview.asset(url)
    super.init()
    asset.resourceLoader.setDelegate(self, queue: .main)
  }

  func stop() {
    asset.resourceLoader.setDelegate(nil, queue: nil)
    for read in reads.values { read.cancel() }
    reads.removeAll()
    asset.cancelLoading()
  }

  func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                      shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
    guard request.request.url == asset.url, item.hasOriginal, client.isCurrent else { return false }
    if let info = request.contentInformationRequest {
      info.contentType = type.identifier
      info.contentLength = Int64(item.size)
      info.isByteRangeAccessSupported = true
    }
    guard let data = request.dataRequest else {
      request.finishLoading()
      return true
    }
    guard let start = Int(exactly: data.requestedOffset), (0...item.size).contains(start),
          data.requestedLength >= 0 else { return false }
    let end = data.requestsAllDataToEndOfResource ? item.size : start + min(item.size - start, data.requestedLength)
    let key = ObjectIdentifier(request)
    reads[key] = Task { [weak self, client, item] in
      defer { self?.reads[key] = nil }
      do {
        var offset = max(start, Int(data.currentOffset))
        while offset < end {
          try Task.checkCancellation()
          let next = min(offset + 1_048_576, end)
          let bytes = try await client.original(item, range: offset..<next)
          guard !request.isCancelled, !Task.isCancelled, client.isCurrent else { throw CancellationError() }
          data.respond(with: bytes)
          offset = next
        }
        if !request.isCancelled { request.finishLoading() }
      } catch {
        // Avoid passing request details from a URL error back through AVFoundation's diagnostics.
        if !request.isCancelled { request.finishLoading(with: URLError(.cannotLoadFromNetwork)) }
      }
    }
    return true
  }

  func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) {
    reads.removeValue(forKey: ObjectIdentifier(request))?.cancel()
  }
}
