import CollectorCore
import Foundation
import ImageIO
import os

/// ImageIO asks synchronously for arbitrary byte ranges. Decode on a dedicated queue,
/// outside the cooperative pool. Keep at most one 1 MiB page between reads, even for
/// a large photograph; never stage a decrypted file for Quick Look.
private final class MediaImageReader: @unchecked Sendable {
  private static let queue = DispatchQueue(label: "Tacit.media.thumbnails", qos: .userInitiated)
  private let item: ImportedMedia
  private let client: LocalMediaClient
  private let cancelled = OSAllocatedUnfairLock(initialState: false)
  private let page = OSAllocatedUnfairLock(initialState: (start: -1, bytes: Data()))

  init(item: ImportedMedia, client: LocalMediaClient) {
    self.item = item
    self.client = client
  }

  func thumbnail(pixels: Int) async -> CGImage? {
    await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        Self.queue.async { [self] in
          continuation.resume(returning: autoreleasepool { decode(pixels: pixels) })
        }
      }
    } onCancel: {
      self.cancelled.withLock { $0 = true }
    }
  }

  private func decode(pixels: Int) -> CGImage? {
    guard !cancelled.withLock({ $0 }), client.isCurrent else { return nil }
    var callbacks = CGDataProviderDirectCallbacks(version: 0, getBytePointer: nil, releaseBytePointer: nil,
      getBytesAtPosition: { context, buffer, offset, count in
        guard let context else { return 0 }
        return Unmanaged<MediaImageReader>.fromOpaque(context).takeUnretainedValue()
          .read(into: buffer, offset: Int(offset), count: count)
      }, releaseInfo: { context in
        if let context { Unmanaged<MediaImageReader>.fromOpaque(context).release() }
      })
    let reference = Unmanaged.passRetained(self)
    guard let provider = CGDataProvider(directInfo: reference.toOpaque(), size: off_t(item.size), callbacks: &callbacks) else {
      reference.release()
      return nil
    }
    guard let source = CGImageSourceCreateWithDataProvider(provider, [kCGImageSourceShouldCache: false] as CFDictionary)
    else { return nil }
    return MediaPreview.thumbnail(source, pixels: pixels)
  }

  private func read(into buffer: UnsafeMutableRawPointer, offset: Int, count: Int) -> Int {
    guard offset >= 0, offset < item.size else { return 0 }
    let length = min(count, item.size - offset)
    var copied = 0
    while copied < length && !cancelled.withLock({ $0 }) {
      let position = offset + copied
      let start = position / 1_048_576 * 1_048_576
      let bytes = page.withLock { $0.start == start ? $0.bytes : nil } ?? fetch(start)
      let index = position - start
      guard index < bytes.count else { break }
      let size = min(length - copied, bytes.count - index)
      bytes.copyBytes(to: buffer.advanced(by: copied).assumingMemoryBound(to: UInt8.self), from: index..<(index + size))
      copied += size
    }
    return copied
  }

  private func fetch(_ start: Int) -> Data {
    let ready = DispatchSemaphore(value: 0)
    let result = OSAllocatedUnfairLock(initialState: Data())
    Task.detached(priority: .userInitiated) { [item, client] in
      defer { ready.signal() }
      let end = min(start + 1_048_576, item.size)
      if let bytes = try? await client.original(item, range: start..<end) { result.withLock { $0 = bytes } }
    }
    ready.wait()
    let bytes = result.withLock { $0 }
    page.withLock { $0 = (start, bytes) }
    return bytes
  }
}

extension MediaPreview {
  @MainActor static func thumbnail(_ item: ImportedMedia, client: LocalMediaClient, pixels: Int) async -> CGImage? {
    guard item.hasOriginal, client.isCurrent, !Task.isCancelled else { return nil }
    let image: CGImage?
    switch item.kind {
    case .audio: return nil
    case .image:
      image = await MediaImageReader(item: item, client: client).thumbnail(pixels: pixels)
    case .video:
      let loader = MediaAssetLoader(item, client: client)
      defer { loader.stop() }
      image = await frame(loader.asset, pixels: pixels)
    }
    return !Task.isCancelled && client.isCurrent ? image : nil
  }
}
