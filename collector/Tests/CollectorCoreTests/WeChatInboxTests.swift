import Foundation
import Testing
@testable import CollectorCore

@Suite struct WeChatInboxTests {
  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("wechat-inbox-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  @Test func onlyFinishedCopiesArePickedUpAndAnAbandonedCopyIsCleared() throws {
    let source = try folder(), inbox = try folder()
    defer { [source, inbox].forEach { try? FileManager.default.removeItem(at: $0) } }
    let export = source.appendingPathComponent("聊天记录_20261201_1021.zip")
    try Data("PK".utf8).write(to: export)
    let stored = try WeChatInbox.store(export, in: inbox)
    // One copy the extension is still writing and one it abandoned two hours ago.
    let writing = inbox.appendingPathComponent("writing.partial")
    let abandoned = inbox.appendingPathComponent("abandoned.partial")
    for file in [writing, abandoned] { try Data().write(to: file) }
    try FileManager.default.setAttributes([.creationDate: Date(timeIntervalSinceNow: -7200)], ofItemAtPath: abandoned.path)

    #expect(WeChatInbox.pending(in: inbox).map(\.lastPathComponent) == [stored.lastPathComponent])
    #expect(FileManager.default.fileExists(atPath: writing.path))
    #expect(!FileManager.default.fileExists(atPath: abandoned.path))
    #expect(FileManager.default.fileExists(atPath: export.path))
  }

  @Test func pluginkitElectionNeverReadsAUserChoiceAsUndecided() {
    let id = WeChatInbox.extensionBundleID
    #expect(ExtensionElection(pluginkitOutput: "+    \(id)(0.15.0)\n", bundleID: id) == .enabled)
    #expect(ExtensionElection(pluginkitOutput: "-    \(id)(0.15.0)\n", bundleID: id) == .disabled)
    #expect(ExtensionElection(pluginkitOutput: "     \(id)(0.15.0)\n", bundleID: id) == .undecided)
    #expect(ExtensionElection(pluginkitOutput: "+    \(id).other(1.0)\n", bundleID: id) == .missing)
    #expect(ExtensionElection(pluginkitOutput: "(no matches)\n", bundleID: id) == .missing)
  }

  @Test func shareActivationRuleAcceptsExactlyOneZIPAttachment() throws {
    let buildScript = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../build.sh").standardizedFileURL
    let script = try String(contentsOf: buildScript, encoding: .utf8)
    let rule = try #require(script.split(separator: "\n").first { $0.contains("SUBQUERY(extensionItems") })
      .trimmingCharacters(in: .whitespaces)
      .replacingOccurrences(of: "<string>", with: "")
      .replacingOccurrences(of: "</string>", with: "")
      .replacingOccurrences(of: "\\$", with: "$")
    let predicate = NSPredicate(format: rule)
    let zip = ["registeredTypeIdentifiers": ["public.file-url", "public.zip-archive"]]
    let pdf = ["registeredTypeIdentifiers": ["com.adobe.pdf"]]
    let oneZIP = ["attachments": [zip]]
    let onePDF = ["attachments": [pdf]]

    #expect(predicate.evaluate(with: ["extensionItems": [oneZIP]]))
    #expect(predicate.evaluate(with: ["extensionItems": [[:], oneZIP, ["attachments": []]]]))
    #expect(!predicate.evaluate(with: ["extensionItems": [onePDF]]))
    #expect(!predicate.evaluate(with: ["extensionItems": []]))
    #expect(!predicate.evaluate(with: ["extensionItems": [["attachments": [zip, zip]]]]))
    #expect(!predicate.evaluate(with: ["extensionItems": [["attachments": [zip, pdf]]]]))
    #expect(!predicate.evaluate(with: ["extensionItems": [oneZIP, onePDF]]))
    #expect(!predicate.evaluate(with: ["extensionItems": [oneZIP, oneZIP]]))
  }
}
