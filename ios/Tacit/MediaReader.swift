import AVFoundation
import ImageIO
import UniformTypeIdentifiers

// ImageIO, the player and the offline analyzers all read the same sealed
// blocks. Neither opening an item nor seeking creates a plaintext working file.
final class MediaReader: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
  private let original: MediaOriginal
  private let vault: Vault
  let asset: AVURLAsset

  init(_ original: MediaOriginal, vault: Vault) {
    self.original = original
    self.vault = vault
    // Only the generated identifier and a known extension reach AVFoundation.
    let url = URL(string: "tacit-media://local/\(original.id.uuidString).\(original.ext)")!
    asset = AVURLAsset(url: url, options: [
      AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
      AVURLAssetAllowsCellularAccessKey: false
    ])
    super.init()
    asset.resourceLoader.setDelegate(self, queue: DispatchQueue(label: "Tacit.media.read"))
  }

  func resourceLoader(_ loader: AVAssetResourceLoader,
                      shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
    guard request.request.url == asset.url else { return false }
    do {
      if let info = request.contentInformationRequest {
        guard let type = original.type?.identifier,
              info.allowedContentTypes?.isEmpty != false || info.allowedContentTypes?.contains(type) == true else {
          throw MediaFailure.unsupported
        }
        info.contentType = type
        info.contentLength = Int64(original.size)
        info.isByteRangeAccessSupported = true
      }
      if let data = request.dataRequest {
        var cursor = Int(data.currentOffset)
        let offset = Int(data.requestedOffset)
        guard offset >= 0, offset <= cursor, cursor <= original.size, data.requestedLength >= 0 else {
          throw MediaFailure.unreadable
        }
        let end = data.requestsAllDataToEndOfResource ? original.size :
          offset + min(original.size - offset, data.requestedLength)
        while cursor < end && !request.isCancelled {
          let next = cursor + min(end - cursor, MediaOriginal.blockSize - cursor % MediaOriginal.blockSize)
          try autoreleasepool { data.respond(with: try original.bytes(cursor..<next, in: vault)) }
          cursor = next
        }
      }
      if !request.isCancelled { request.finishLoading() }
    } catch { request.finishLoading(with: error) }
    return true
  }

  func image(maxPixels: Int = 3072) throws -> CGImage {
    var callbacks = CGDataProviderDirectCallbacks(version: 0, getBytePointer: nil, releaseBytePointer: nil,
      getBytesAtPosition: { context, output, position, count in
        guard let context else { return 0 }
        let reader = Unmanaged<MediaReader>.fromOpaque(context).takeUnretainedValue()
        let start = Int(position)
        guard start >= 0, start < reader.original.size else { return 0 }
        let length = min(reader.original.size - start, count)
        guard let data = try? reader.original.bytes(start..<(start + length), in: reader.vault) else { return 0 }
        data.copyBytes(to: output.assumingMemoryBound(to: UInt8.self), count: length)
        return length
      }, releaseInfo: { context in
        if let context { Unmanaged<MediaReader>.fromOpaque(context).release() }
      })
    let context = Unmanaged.passRetained(self)
    guard let provider = CGDataProvider(directInfo: context.toOpaque(), size: off_t(original.size), callbacks: &callbacks) else {
      context.release()
      throw MediaFailure.unreadable
    }
    let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                   kCGImageSourceCreateThumbnailWithTransform: true,
                   kCGImageSourceShouldCacheImmediately: true,
                   kCGImageSourceThumbnailMaxPixelSize: maxPixels] as CFDictionary
    guard let source = CGImageSourceCreateWithDataProvider(provider, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { throw MediaFailure.unreadable }
    return image
  }
}
