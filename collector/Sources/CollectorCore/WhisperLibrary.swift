import Foundation

/// The collector checks the same library that the audio worker will load.
public func whisperLibraryURL(for executable: URL?) -> URL {
  let name = "libtacit_whisper.dylib"
  if let contents = executable?.deletingLastPathComponent().deletingLastPathComponent(),
     contents.lastPathComponent == "Contents", contents.deletingLastPathComponent().pathExtension == "app" {
    return contents.appendingPathComponent("Frameworks/\(name)")
  }
  // SwiftPM workers run directly from this checkout.
  return URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("vendor/whisper/\(name)")
}
