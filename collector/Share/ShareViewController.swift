import AppKit
import UniformTypeIdentifiers

/// Leaves a chat forwarded from WeChat's share menu in Tacit's inbox and reports back at once.
/// Opening Tacit from here makes the sharing app report a failure, so the running app picks the file up instead.
@objc(ShareViewController)
final class ShareViewController: NSViewController {
  override func loadView() { view = NSView(frame: .zero) }

  override func viewDidLoad() {
    super.viewDidLoad()
    let zip = UTType.zip.identifier
    let attachments = (extensionContext?.inputItems as? [NSExtensionItem] ?? [])
      .flatMap { $0.attachments ?? [] }
    guard attachments.count == 1, let attachment = attachments.first,
          attachment.hasItemConformingToTypeIdentifier(zip), let inbox = WeChatInbox.directory else { return fail() }
    attachment.loadFileRepresentation(forTypeIdentifier: zip) { url, _ in
      // The provider deletes its copy when this handler returns.
      let stored = url.flatMap { try? WeChatInbox.store($0, in: inbox) }
      DispatchQueue.main.async {
        if stored == nil { self.fail() } else { self.extensionContext?.completeRequest(returningItems: nil) }
      }
    }
  }

  private func fail() {
    extensionContext?.cancelRequest(withError: NSError(domain: NSCocoaErrorDomain, code: NSFileWriteUnknownError))
  }
}
