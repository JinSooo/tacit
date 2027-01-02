import AppKit
import CoreText
import ImageIO
import SwiftUI
import Testing
import UniformTypeIdentifiers
@testable import Collector
@testable import CollectorCore

/// Hosts native reading views with fictional inputs. Never shows an application window.
@Suite(.serialized) struct MediaRenderingTests {
  private static let fonts: Void = {
    let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../Resources/Phosphor").standardizedFileURL
    for name in ["Phosphor.ttf", "Phosphor-Fill.ttf"] {
      CTFontManagerRegisterFontsForURL(folder.appendingPathComponent(name) as CFURL, .process, nil)
    }
  }()

  /// Exercise the actual original-record destination against a synthetic Hub, without playing sound.
  @MainActor static func inspectAudio(id: String, api: HubAPI, originalRead: URL) async throws {
    _ = fonts
    let suite = "MediaRecordTests.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let store = ViewerStore(api: api, device: "mac", controls: nil, preferences: defaults)
    let reading = RecordReading()
    let inspector = RecordInspector(id: id, reading: reading) { _ in Issue.record("Unexpected removal") }
    let host = NSHostingView(rootView: inspector.environment(store).environment(\.colorScheme, .light))
    let bounds = NSRect(x: 0, y: 0, width: 700, height: 490)
    let window = NSWindow(contentRect: bounds, styleMask: .borderless, backing: .buffered, defer: false)
    window.contentView = host
    host.frame = bounds
    defer { window.contentView = nil }
    for _ in 0..<200 {
      host.layoutSubtreeIfNeeded()
      if FileManager.default.fileExists(atPath: originalRead.path) { break }
      try await Task.sleep(for: .milliseconds(15))
    }
    #expect(reading.detail?.record.id == id && !window.isVisible)
    #expect(FileManager.default.fileExists(atPath: originalRead.path))
    guard let output = ProcessInfo.processInfo.environment["TACIT_MEDIA_FRAMES"] else { return }
    try await Task.sleep(for: .milliseconds(200))
    host.layoutSubtreeIfNeeded()
    let folder = URL(fileURLWithPath: output)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    host.cacheDisplay(in: host.bounds, to: bitmap)
    let data = try #require(bitmap.representation(using: .png, properties: [:]))
    try data.write(to: folder.appendingPathComponent("media-record.png"))
    window.setContentSize(NSSize(width: 318, height: 490))
    host.rootView = RecordInspector(id: id, reading: reading, docked: true) { _ in Issue.record("Unexpected removal") }
      .environment(store).environment(\.colorScheme, .light)
    try await Task.sleep(for: .milliseconds(180))
    host.layoutSubtreeIfNeeded()
    let narrow = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    host.cacheDisplay(in: host.bounds, to: narrow)
    let narrowData = try #require(narrow.representation(using: .png, properties: [:]))
    try narrowData.write(to: folder.appendingPathComponent("media-record-docked.png"))
  }

  @Test @MainActor func importSheetFitsTheReadingWindowInBothLanguages() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let image = dir.appendingPathComponent("展厅入口.png")
    let context = try #require(CGContext(data: nil, width: 96, height: 80, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    context.setFillColor(red: 0.71, green: 0.85, blue: 0.89, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: 96, height: 80))
    context.setFillColor(red: 0.2, green: 0.44, blue: 0.39, alpha: 1)
    context.fill(CGRect(x: 18, y: 0, width: 60, height: 53))
    let file = try #require(CGImageDestinationCreateWithURL(image as CFURL, UTType.png.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(file, try #require(context.makeImage()), nil)
    try #require(CGImageDestinationFinalize(file))
    let audio = dir.appendingPathComponent("Guide to the west entrance — final recording.m4a")
    try Data(repeating: 0, count: 1024).write(to: audio)
    let suite = "MediaRenderingTests.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let api = HubAPI(base: { URL(string: "http://127.0.0.1:47112")! }, token: { "fixture" })
    let store = ViewerStore(api: api, device: "fixture", controls: nil, preferences: defaults)
    _ = Self.fonts
    let client = try #require(api.localMedia(on: .local))
    let record = try HubJSON.decoder().decode(HistoryRecord.self, from: Data(#"""
      {"id":"01K6400000000000000000000A","title":"Review the new exhibition entrance and arrange the next visit","source":"mac.audio",
       "t_start":"2026-01-03T09:45:00+08:00","sensitivity":"private"}
      """#.utf8))
    for language: AppLanguage in [.zh, .en] {
      try await AppLanguage.$scopedLanguage.withValue(language) { @MainActor in
        let files = [image, audio, dir.appendingPathComponent("草案.pdf"), dir.appendingPathComponent("second.ogg")]
        let batch = MediaImportBatch(binding: .local, client: client,
          urls: language == .zh ? files : [image, audio], attachment: language == .zh ? nil : record)
        batch.times = NoteTimes(start: try #require(ViewerTime.parse("2026-01-03T09:45:00+08:00")))
        if language == .en {
          batch.options.title = "West entrance"
          batch.options.body = "Preview before the exhibition opens."
        }
        await batch.prepare()
        let appearance = try #require(NSAppearance(named: language == .zh ? .aqua : .darkAqua))
        store.mediaImport = batch
        let reader = MacReader(store: store)
        var mounted = Set<String>()
        var ready = false
        let ui = NSHSurface(params: ["mac": true, "preferences": reader.preferences,
          "appearance": language == .zh ? "light" : "dark"], control: { props in
            if let id = props["id"] as? String { mounted.insert(id) }
            return reader.control(props)
          }, handler: { name, _ in
            switch name {
            case "get_status": return reader.status()
            case "settings_local": return ["language": language.rawValue]
            case "reader_state": ready = true
            default: break
            }
            return nil
          })
        let host = try #require(ui.view)
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: ViewerWindow.minimumContentSize),
          styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = appearance
        window.contentView = host
        defer { ui.stop(); window.contentView = nil; store.mediaImport = nil }
        for _ in 0..<100 where !ready { try await Task.sleep(for: .milliseconds(15)) }
        let state = batch.presentation
        #expect(ready && (state["required"] as? Bool) == (language == .en))
        let bytes = try JSONSerialization.data(withJSONObject: state)
        #expect(!String(decoding: bytes, as: UTF8.self).contains(dir.lastPathComponent))
        ui.send("mac-media", state)
        for _ in 0..<120 where mounted.count < batch.entries.count {
          host.layoutSubtreeIfNeeded()
          try await Task.sleep(for: .milliseconds(15))
        }
        #expect(!window.isVisible && batch.canSubmit)
        #expect(mounted == Set(batch.entries.map { $0.id.uuidString }))
        guard let output = ProcessInfo.processInfo.environment["TACIT_MEDIA_FRAMES"] else { return }
        try await Task.sleep(for: .milliseconds(250))
        host.layoutSubtreeIfNeeded()
        let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        appearance.performAsCurrentDrawingAppearance { host.cacheDisplay(in: host.bounds, to: bitmap) }
        let url = URL(fileURLWithPath: output)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let data = try #require(bitmap.representation(using: .png, properties: [:]))
        try data.write(to: url.appendingPathComponent("\(language.rawValue)-media-sheet.png"))
      }
    }
  }
}
