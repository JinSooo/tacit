import Foundation

package enum TranscriptionQuality: String, CaseIterable, Sendable {
  case fast, precise, high

  package struct Model: Decodable, Sendable {
    package struct File: Decodable, Sendable {
      struct Compact: Decodable, Sendable { let bytes: Int64; let sha256: String }
      package let file: String
      package let bytes: Int64
      let sha256: String
      let compact: Compact?
      package func accepts(_ size: Int64) -> Bool { digest(for: size) != nil }
      func digest(for size: Int64) -> String? {
        if size == bytes { return sha256 }
        return size == compact?.bytes ? compact?.sha256 : nil
      }
    }
    package let quality, directory, name: String
    package let files: [File]
  }

  private static let models = (try? JSONDecoder().decode([Model].self, from: Data(TranscriptionPresetCatalog.local.utf8))) ?? []
  package var model: Model? { Self.models.first { $0.quality == rawValue } }

  package func installed(in models: URL) -> URL? {
    guard let model else { return nil }
    let directory = models.appendingPathComponent(model.directory)
    guard model.files.allSatisfy({ file in
      let url = directory.appendingPathComponent(file.file)
      guard let size = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
            size.isRegularFile == true, let bytes = size.fileSize else { return false }
      return file.accepts(Int64(bytes))
    }) else { return nil }
    return directory
  }

  // Pass only bounded, literal spellings. Never interpolate full notes or transcripts.
  package static func names(_ terms: [String]) -> [String] {
    var seen = Set<String>(), words: [String] = []
    for item in terms {
      let term = item.trimmingCharacters(in: .whitespacesAndNewlines)
      guard term.range(of: #"\A[\p{L}\p{N}][\p{L}\p{N} ._+-]{1,31}\z"#, options: .regularExpression) != nil,
            RecordRedaction.string(term).count == 0, seen.insert(term.lowercased()).inserted else { continue }
      words.append(term)
      if words.count == 24 { break }
    }
    return words
  }

  package static func prompt(_ terms: [String]) -> String {
    let words = names(terms)
    return words.isEmpty ? "" : "Preserve spelling: " + words.joined(separator: ", ")
  }

  package static func line(_ value: String) -> String? {
    let text = value.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces)
    guard text.rangeOfCharacter(from: .alphanumerics) != nil, !text.contains("\0") else { return nil }
    return text
  }
}

package func qwenLibraryURL(for executable: URL?) -> URL {
  let name = "libtacit_qwen.dylib"
  if let contents = executable?.deletingLastPathComponent().deletingLastPathComponent(),
     contents.lastPathComponent == "Contents", contents.deletingLastPathComponent().pathExtension == "app" {
    return contents.appendingPathComponent("Frameworks/" + name)
  }
  return URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("vendor/qwen/" + name)
}
