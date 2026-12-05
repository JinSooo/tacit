package top.jinso.tacit.core

internal data class ReplyRun(
    val text: String, val bold: Boolean = false, val italic: Boolean = false, val strike: Boolean = false,
    val code: Boolean = false, val link: String? = null,
)

// In order: code, link, bold, strikethrough, italic, web address.
private val replyMark = Regex("""`([^`]+)`|!?\[([^\[\]]+)\]\(((?:[^()]|\([^()]*\))+)\)|\*\*([^\s/](?:.*?\S)?)\*\*(?!\*)|~~(\S(?:.*?\S)?)~~|(?<![*A-Za-z0-9])\*([\p{L}\p{N}](?:[^*]*[^\s*])?)\*(?![*A-Za-z0-9])|https?://[^\s<>"'`*|，。；：！？、（）【】《》「」“”‘’]*[^\s<>"'`*|，。；：！？、（）【】《》「」“”‘’.,;:!?)\]}]""")
private val replyHeading = Regex("""^#{1,6}\s+(.+)""")

/**
 * AI replies are mostly Markdown. Bold, code and links are styled, headings lose their marks, lists and tables stay as written.
 * Display only: copying keeps the original text. The Mac follows the same rules, see schema/fixtures/reply-text.json.
 */
internal fun replyRuns(text: String): List<ReplyRun> {
    val runs = mutableListOf<ReplyRun>()
    fun add(text: String, like: ReplyRun) {
        if (text.isEmpty()) return
        val last = runs.lastOrNull()
        if (last != null && last.copy(text = "") == like) runs[runs.lastIndex] = last.copy(text = last.text + text)
        else runs += like.copy(text = text)
    }
    fun inline(text: String, base: ReplyRun) {
        var at = 0
        for (match in replyMark.findAll(text)) {
            val (code, label, target, bold, strike, italic) = match.destructured
            add(text.substring(at, match.range.first), base)
            when {
                code.isNotEmpty() -> add(code, base.copy(code = true))
                // Only web addresses open. A link to a file keeps its label.
                label.isNotEmpty() -> inline(label, base.copy(link = base.link ?: target.takeIf { it.startsWith("http://") || it.startsWith("https://") }?.takeWhile { !it.isWhitespace() }))
                bold.isNotEmpty() -> inline(bold, base.copy(bold = true))
                strike.isNotEmpty() -> inline(strike, base.copy(strike = true))
                italic.isNotEmpty() -> inline(italic, base.copy(italic = true))
                else -> add(match.value, base.copy(link = base.link ?: match.value))
            }
            at = match.range.last + 1
        }
        add(text.substring(at), base)
    }
    var code = false
    var first = true
    for (line in text.lineSequence()) {
        if (line.trimStart().startsWith("```")) { code = !code; continue }
        if (!first) add("\n", ReplyRun(""))
        first = false
        val heading = replyHeading.find(line)
        if (code) add(line, ReplyRun("", code = true))
        else if (heading != null) inline(heading.groupValues[1], ReplyRun("", bold = true))
        else inline(line, ReplyRun(""))
    }
    return runs
}
