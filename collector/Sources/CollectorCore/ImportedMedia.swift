import Foundation

package enum MediaKind: String, CaseIterable, Decodable, Sendable {
  case image, audio, video

  package var extensions: [String] {
    switch self {
    case .image: ["jpg", "jpeg", "png", "webp", "heic", "heif"]
    case .audio: ["wav", "m4a", "mp3", "aac", "flac", "ogg", "opus"]
    case .video: ["mp4", "mov", "m4v", "webm"]
    }
  }

  package init?(file: URL) {
    let suffix = file.pathExtension.lowercased()
    guard let kind = Self.allCases.first(where: { $0.extensions.contains(suffix) }) else { return nil }
    self = kind
  }
}

package enum MediaState: String, Decodable, Sendable {
  case saving, processing, ready, failed, rejected
  package var saved: Bool { self == .processing || self == .ready || self == .failed }
  package var canRetry: Bool { self == .failed }
}

package struct ImportedMedia: Identifiable, Decodable, Equatable, Sendable {
  package struct Cue: Decodable, Equatable, Sendable {
    package let kind: String
    package let atMs: Int
    package let endMs: Int?
    package let text: String
  }

  package struct Match: Decodable, Equatable, Sendable {
    package let phrase: String
    package let frameAtMs: Int
    package let recordId: String
    package let speechAtMs: Int?
    package let spokenAt: String?
    package let versionId: String?
    package let lineIndex: Int?
  }

  package let id: String
  package let kind: MediaKind
  package let mime: String
  package let size: Int
  package let title: String
  package let state: MediaState
  package let durationMs: Int?
  package let cues: [Cue]?
  package let attachTo: String?
  package let attachments: [String]?
  package let projects: [String]?
  package let tags: [String]?
  package let versions: [String]?
  package let matches: [Match]?
  package let available: Bool?

  package static let source = "manual.media"
  package static let sizes = 1...8_589_934_592
  package var hasOriginal: Bool { available != false && state.saved && Self.sizes.contains(size) }

  /// A fresh (even empty) relation list supersedes the hint carried by the original event.
  package func linkedRecords(for record: HistoryRecord) -> [String] {
    let ids = attachments ?? [attachTo ?? record.mediaAttachment].compactMap { $0 }
    var seen: Set = [id]
    return ids.filter { Self.validID($0) && seen.insert($0).inserted }
  }

  package static func validID(_ id: String) -> Bool {
    id.wholeMatch(of: #/[0-9A-HJKMNP-TV-Z]{26}/#) != nil
  }
}

package extension DayDiary.Item {
  var isMediaGroup: Bool { sources == [ImportedMedia.source] }
}

package extension HistoryRecord {
  var isImportedMedia: Bool { source == ImportedMedia.source }

  private func mediaField(_ key: String) -> String? {
    guard isImportedMedia, case .object(let extra)? = context?["extra"],
          case .string(let value)? = extra[key], !value.isEmpty else { return nil }
    return value
  }

  var mediaGroup: String? { mediaField("media_group") }
  var mediaKind: MediaKind? { mediaField("media_kind").flatMap(MediaKind.init(rawValue:)) }
  var mediaState: MediaState? { mediaField("media_state").flatMap(MediaState.init(rawValue:)) }
  var mediaAttachment: String? { mediaField("media_attach_to") }
  var mediaName: String? { mediaField("media_name") }
  var mediaChannel: String? { mediaField("media_channel") }
  var mediaOperator: String? { mediaField("media_operator") }
  var mediaProject: String? { mediaField("project") }
}
