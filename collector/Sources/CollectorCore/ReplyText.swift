import Foundation

/// AI 的回复多半是 Markdown：粗体、代码和网址按样式显示，标题去掉井号加粗，列表和表格照原样。只用来看，复制和引用仍用原文。
/// 系统自带的解析认不出“**结论：**可以”这种中文写法。手机用同一套规则，样例在 schema/fixtures/reply-text.json。
public enum ReplyText {
  public struct Run: Equatable, Sendable {
    public var text: String
    public var style: InlinePresentationIntent = []
    public var link: String?
  }

  public static func attributed(_ text: String) -> AttributedString {
    runs(text).reduce(into: AttributedString()) { result, run in
      var part = AttributedString(run.text)
      if !run.style.isEmpty { part.inlinePresentationIntent = run.style }
      part.link = run.link.flatMap(URL.init)
      result += part
    }
  }

  public static func runs(_ text: String) -> [Run] {
    var runs: [Run] = [], code = false, first = true
    for line in text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
      if line.drop(while: \.isWhitespace).hasPrefix("```") { code.toggle(); continue }
      if !first { add("\n", Run(text: ""), to: &runs) }
      first = false
      if code { add(String(line), Run(text: "", style: .code), to: &runs) }
      else if let heading = line.firstMatch(of: #/^#{1,6}\s+(.+)/#) { inline(String(heading.1), Run(text: "", style: .stronglyEmphasized), to: &runs) }
      else { inline(String(line), Run(text: ""), to: &runs) }
    }
    return runs
  }

  /// 依次是代码、链接、粗体、删除线、斜体、网址。
  private static let mark = try! NSRegularExpression(pattern: #"`([^`]+)`|!?\[([^\[\]]+)\]\(((?:[^()]|\([^()]*\))+)\)|\*\*([^\s/](?:.*?\S)?)\*\*(?!\*)|~~(\S(?:.*?\S)?)~~|(?<![*A-Za-z0-9])\*([\p{L}\p{N}](?:[^*]*[^\s*])?)\*(?![*A-Za-z0-9])|https?://[^\s<>"'`*|，。；：！？、（）【】《》「」“”‘’]*[^\s<>"'`*|，。；：！？、（）【】《》「」“”‘’.,;:!?)\]}]"#)

  private static func inline(_ text: String, _ base: Run, to runs: inout [Run]) {
    let line = text as NSString
    var at = 0
    for match in mark.matches(in: text, range: NSRange(location: 0, length: line.length)) {
      func group(_ n: Int) -> String? { match.range(at: n).location == NSNotFound ? nil : line.substring(with: match.range(at: n)) }
      func nested(_ text: String, _ style: InlinePresentationIntent) { inline(text, Run(text: "", style: base.style.union(style), link: base.link), to: &runs) }
      add(line.substring(with: NSRange(location: at, length: match.range.location - at)), base, to: &runs)
      if let code = group(1) { add(code, Run(text: "", style: base.style.union(.code), link: base.link), to: &runs) }
      else if let label = group(2) { inline(label, Run(text: "", style: base.style, link: base.link ?? group(3).flatMap(web)), to: &runs) }
      else if let bold = group(4) { nested(bold, .stronglyEmphasized) }
      else if let strike = group(5) { nested(strike, .strikethrough) }
      else if let italic = group(6) { nested(italic, .emphasized) }
      else { let url = line.substring(with: match.range); add(url, Run(text: "", style: base.style, link: base.link ?? url), to: &runs) }
      at = NSMaxRange(match.range)
    }
    add(line.substring(from: at), base, to: &runs)
  }

  /// 只有网址能点开，指向文件的链接只留文字。
  private static func web(_ target: String) -> String? {
    target.hasPrefix("http://") || target.hasPrefix("https://") ? String(target.prefix { !$0.isWhitespace }) : nil
  }

  private static func add(_ text: String, _ like: Run, to runs: inout [Run]) {
    guard !text.isEmpty else { return }
    if let last = runs.last, last.style == like.style, last.link == like.link { runs[runs.count - 1].text += text }
    else { runs.append(Run(text: text, style: like.style, link: like.link)) }
  }
}
