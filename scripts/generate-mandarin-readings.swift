#!/usr/bin/env swift

import Foundation

// One reading per scalar, in order from U+4E00 through U+9FFF.
// An empty line means macOS supplied no supported Mandarin reading.
let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
let outputs = [
  "hub/src/data/mandarin-readings.tsv",
  "android/app/src/main/assets/mandarin-readings.tsv",
]
let arguments = Array(CommandLine.arguments.dropFirst())
guard arguments.isEmpty || arguments == ["--check"] else {
  FileHandle.standardError.write(Data("Usage: swift scripts/generate-mandarin-readings.swift [--check]\n".utf8))
  exit(2)
}

let rows = (0x4E00...0x9FFF).map { codePoint in
  let character = String(UnicodeScalar(codePoint)!)
  guard let pinyin = character.applyingTransform(.mandarinToLatin, reverse: false) else { return "" }
  // Mandarin ü and ê are vowels, not tone marks.
  let toneMarks: Set<UnicodeScalar> = ["\u{0304}", "\u{0301}", "\u{030C}", "\u{0300}"]
  let untoned = pinyin.decomposedStringWithCanonicalMapping.unicodeScalars.filter { !toneMarks.contains($0) }
  let reading = String(String.UnicodeScalarView(untoned)).precomposedStringWithCanonicalMapping
  return reading.unicodeScalars.allSatisfy { (97...122).contains($0.value) || $0 == "ü" || $0 == "ê" } ? reading : ""
}
let data = Data((rows.joined(separator: "\n") + "\n").utf8)
for path in outputs {
  let url = root.appendingPathComponent(path)
  if arguments == ["--check"] {
    guard (try? Data(contentsOf: url)) == data else {
      FileHandle.standardError.write(Data("\(path) differs. Run swift scripts/generate-mandarin-readings.swift.\n".utf8))
      exit(1)
    }
  } else {
    try data.write(to: url, options: .atomic)
  }
  print("\(path): \(rows.count) entries, \(data.count) bytes")
}
