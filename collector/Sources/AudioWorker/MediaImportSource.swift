import AudioAnalysis
import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The only network access for an import. Neither framework receives the endpoint or bearer.
final class MediaImportSource: NSObject, AVAssetResourceLoaderDelegate {
  private let request: MediaImport.Request
  private let session: URLSession
  private let queue = DispatchQueue(label: "tacit.media-import.read", autoreleaseFrequency: .workItem)
  private let assetURL = URL(string: "tacit-media://local/original")!
  // Match the hub vault so a seek never decrypts two chunks for one read.
  private static let blockSize = 1024 * 1024
  private let lock = NSLock()
  private var cache = [(offset: Int, bytes: Data)]()

  init(_ request: MediaImport.Request) {
    self.request = request
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.connectionProxyDictionary = [:]
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForResource = 30
    session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
  }

  func close() { session.invalidateAndCancel() }

  // AVFoundation may request the whole remainder of a movie. Give it one block at
  // a time so it can cancel a speculative read when seeking or switching tracks.
  private func read(at position: Int, count: Int) throws -> Data {
    try lock.withLock {
      guard position >= 0, position < request.size, count > 0 else { throw WorkerError.http }
      // Demuxers jump between the header, the tail index and nearby keyframes.
      let base = position / Self.blockSize * Self.blockSize
      let block: Data
      if let index = cache.firstIndex(where: { $0.offset == base }) {
        block = cache.remove(at: index).bytes
      } else {
        let end = min(request.size, base + Self.blockSize)
        var get = URLRequest(url: request.url)
        get.setValue("Bearer \(request.token)", forHTTPHeaderField: "Authorization")
        get.setValue("bytes=\(base)-\(end - 1)", forHTTPHeaderField: "Range")
        get.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let transfer = BlockTransfer(range: base..<end, size: request.size)
        let task = session.dataTask(with: get)
        task.delegate = transfer
        task.resume()
        block = try transfer.result()
        if cache.count == 4 { cache.removeFirst() }
      }
      cache.append((base, block))
      let start = position - base
      return block.subdata(in: start..<(start + min(count, block.count - start)))
    }
  }

  func asset() -> AVURLAsset {
    let asset = AVURLAsset(url: assetURL, options: [
      AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
      AVURLAssetOverrideMIMETypeKey: request.mime,
      AVURLAssetPreferPreciseDurationAndTimingKey: request.kind == .audio,
    ])
    asset.resourceLoader.setDelegate(self, queue: queue)
    return asset
  }

  func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                      shouldWaitForLoadingOfRequestedResource loading: AVAssetResourceLoadingRequest) -> Bool {
    guard loading.request.url == assetURL else { return false }
    if let info = loading.contentInformationRequest {
      let type = UTType(mimeType: request.mime)?.identifier
      if let allowed = info.allowedContentTypes, !allowed.isEmpty,
         !allowed.contains(type ?? "") { return false }
      info.contentType = type
      info.contentLength = Int64(request.size)
      info.isByteRangeAccessSupported = true
      info.isEntireLengthAvailableOnDemand = true
    }
    guard let data = loading.dataRequest else { loading.finishLoading(); return true }
    guard data.requestedOffset >= 0, data.requestedOffset <= request.size, data.requestedLength >= 0
    else { return false }
    let start = Int(data.requestedOffset)
    let end = data.requestsAllDataToEndOfResource
      ? request.size : start + min(data.requestedLength, request.size - start)
    respond(to: loading, data: data, end: end)
    return true
  }

  private func respond(to loading: AVAssetResourceLoadingRequest, data: AVAssetResourceLoadingDataRequest, end: Int) {
    guard !loading.isCancelled else { return }
    do {
      let position = Int(data.currentOffset)
      if position < end {
        let part = try read(at: position, count: end - position)
        guard !loading.isCancelled else { return }
        data.respond(with: part)
      }
      if data.currentOffset >= end { loading.finishLoading() }
      else { queue.async { self.respond(to: loading, data: data, end: end) } }
    } catch { loading.finishLoading(with: WorkerError.http) }
  }

  func image() throws -> CGImage {
    var callbacks = CGDataProviderDirectCallbacks(version: 0, getBytePointer: nil, releaseBytePointer: nil,
      getBytesAtPosition: { info, buffer, position, count in
        guard let info else { return 0 }
        let source = Unmanaged<MediaImportSource>.fromOpaque(info).takeUnretainedValue()
        guard position >= 0, position < source.request.size else { return 0 }
        let length = min(count, source.request.size - Int(position))
        var copied = 0
        while copied < length {
          guard let bytes = try? source.read(at: Int(position) + copied, count: length - copied) else { return 0 }
          bytes.copyBytes(to: (buffer + copied).assumingMemoryBound(to: UInt8.self), count: bytes.count)
          copied += bytes.count
        }
        return copied
      }, releaseInfo: { info in
        if let info { Unmanaged<MediaImportSource>.fromOpaque(info).release() }
      })
    let owner = Unmanaged.passRetained(self)
    guard let provider = CGDataProvider(directInfo: owner.toOpaque(), size: Int64(request.size), callbacks: &callbacks)
    else { owner.release(); throw WorkerError.response }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 4096,
      kCGImageSourceShouldCacheImmediately: true,
    ]
    guard let source = CGImageSourceCreateWithDataProvider(provider, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { throw WorkerError.response }
    return image
  }
}

/// URLSession's delegate queue owns the buffer until completion. Cap it even if the
/// server ignores Range or streams a body without a Content-Length header.
private final class BlockTransfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  let range: Range<Int>
  let size: Int
  private let done = DispatchSemaphore(value: 0)
  private var bytes = Data()
  private var valid = false

  init(range: Range<Int>, size: Int) { self.range = range; self.size = size }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                  completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let http = response as? HTTPURLResponse, http.statusCode == 206,
          http.value(forHTTPHeaderField: "Content-Range") == "bytes \(range.lowerBound)-\(range.upperBound - 1)/\(size)",
          http.expectedContentLength == -1 || http.expectedContentLength == range.count,
          (http.value(forHTTPHeaderField: "Content-Encoding") ?? "identity") == "identity"
    else { completionHandler(.cancel); return }
    valid = true
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard valid, data.count <= range.count - bytes.count else {
      valid = false
      dataTask.cancel()
      return
    }
    bytes.append(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    valid = valid && error == nil && bytes.count == range.count
    done.signal()
  }

  func result() throws -> Data {
    guard done.wait(timeout: .now() + 31) == .success, valid else { throw WorkerError.http }
    return bytes
  }
}
