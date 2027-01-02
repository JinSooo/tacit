import AppKit
import SwiftUI
import Testing
@testable import Collector
@testable import CollectorCore

@MainActor @Test func backupRecordingPickerUsesOnlyDatesAndTimesFromThisIndex() throws {
  typealias Row = IncrementalBackup.Recording
  let rows = [
    Row(token: "one", day: "2026-11-02", time: "08:15:00", bytes: 410_000),
    Row(token: "two", day: "2026-11-01", time: nil, bytes: 107_000),
    Row(token: "three", day: "2026-11-02", time: "08:10:00", bytes: 990_000),
  ]
  let choices = try IncrementalBackup.RecordingList(rows)
  #expect(choices.days == ["2026-11-02", "2026-11-01"])
  #expect(choices.items["2026-11-02"]?.map(\.token) == ["one", "three"])
  #expect(throws: IncrementalBackup.Failure.self) { try IncrementalBackup.RecordingList([]) }
  for lang: AppLanguage in [.zh, .en] {
    AppLanguage.$scopedLanguage.withValue(lang) {
      #expect(rows[0].label(1).contains("08:15:00"))
      #expect(rows[1].label(1).contains(lang == .zh ? "录音 1" : "Recording 1"))
      let view = BackupRecordingPicker(choices: choices, cancel: {}, save: { _ in })
      let host = NSHostingView(rootView: view.frame(width: 412))
      #expect(host.fittingSize.width == 412 && host.fittingSize.height < 180)
    }
  }
}

@MainActor @Test func driveBackupSheetFitsBothLanguages() throws {
  let output = ProcessInfo.processInfo.environment["TACIT_DRIVE_FRAMES"].map { URL(fileURLWithPath: $0) }
  for lang: AppLanguage in [.zh, .en] {
    try AppLanguage.$scopedLanguage.withValue(lang) {
      for scheme: ColorScheme in [.light, .dark] {
        let appearance = try #require(NSAppearance(named: scheme == .light ? .aqua : .darkAqua))
        let host = NSHostingView(rootView: DriveBackupSheet { _, _ in nil }
          .background(Palette.paperRaised).environment(\.colorScheme, scheme))
        host.appearance = appearance
        let size = host.fittingSize
        #expect(size.width <= 496 && size.height > 180 && size.height < 490)
        host.frame = CGRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = appearance
        window.contentView = host
        defer { window.contentView = nil }
        host.layoutSubtreeIfNeeded()
        if let output {
          let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
          appearance.performAsCurrentDrawingAppearance { host.cacheDisplay(in: host.bounds, to: bitmap) }
          let data = try #require(bitmap.representation(using: .png, properties: [:]))
          let name = "drive-" + lang.rawValue + (scheme == .light ? "-light.png" : "-dark.png")
          try data.write(to: output.appendingPathComponent(name))
        }
      }
    }
  }
}
