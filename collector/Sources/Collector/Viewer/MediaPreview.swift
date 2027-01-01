import AVFoundation
import CollectorCore
import ImageIO
import SwiftUI

enum MediaPreview {
  static func asset(_ url: URL) -> AVURLAsset {
    AVURLAsset(url: url, options: [AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue])
  }

  static func thumbnail(_ source: CGImageSource, pixels: Int) -> CGImage? {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: pixels, kCGImageSourceShouldCacheImmediately: true,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
  }

  static func frame(_ asset: AVURLAsset, pixels: Int) async -> CGImage? {
    let generator = AVAssetImageGenerator(asset: asset)
    generator.maximumSize = CGSize(width: pixels, height: pixels)
    generator.appliesPreferredTrackTransform = true
    return await withTaskCancellationHandler {
      try? await generator.image(at: .zero).image
    } onCancel: {
      generator.cancelAllCGImageGeneration()
    }
  }

  static func local(_ file: MediaImportFile) async -> CGImage? {
    guard file.kind != .audio, !Task.isCancelled else { return nil }
    let scoped = file.url.startAccessingSecurityScopedResource()
    defer { if scoped { file.url.stopAccessingSecurityScopedResource() } }
    if file.kind == .video { return await frame(asset(file.url), pixels: 128) }
    guard let source = CGImageSourceCreateWithURL(file.url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
    return thumbnail(source, pixels: 128)
  }
}

struct MediaImportPreview: View {
  let file: MediaImportFile?
  @State private var image: CGImage?

  var body: some View {
    MediaThumbnail(image: image, kind: file?.kind)
      .task(id: file?.url) {
        guard let file else { return }
        let result = await MediaPreview.local(file)
        if !Task.isCancelled { image = result }
      }
  }
}

struct MediaThumbnail: View {
  let image: CGImage?
  let kind: MediaKind?

  var body: some View {
    Group {
      if let image {
        Image(decorative: image, scale: 2).resizable().scaledToFill()
      } else {
        PhIcon(kind == .audio ? "waveform" : kind == .video ? "play" : "file", size: 20)
          .foregroundStyle(Palette.muted)
      }
    }
    .frame(width: 44, height: 44)
    .background(Palette.ink.opacity(0.05))
    .clipShape(RoundedRectangle(cornerRadius: Radius.control))
    .accessibilityHidden(true)
  }
}
