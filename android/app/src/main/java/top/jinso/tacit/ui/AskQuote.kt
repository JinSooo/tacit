package top.jinso.tacit.ui

import top.jinso.tacit.core.QUIET_REPLY_LABEL

/**
 * An answer quotes a stored passage as one line, speaker marks and clock times included. This splits it back into who
 * said what. Both apps follow schema/fixtures/ask-quote-lines.json.
 */
internal object AskQuote {
    /** The words before the first mark have no speaker. */
    data class Turn(val speaker: String?, val text: String)

    private val session = Regex("""(?:^|\s)\[(我|AI)] """)
    private val recording =
        Regex("""(?:^|\s)(?:\[\d\d:\d\d(?::\d\d)?] *)?(对方(?: *\d+)?|其他人|$QUIET_REPLY_LABEL|我|Speaker(?: *\d+)?|Me) *[：:] *""")
    // A passage cut out of a long record can begin or end inside a mark.
    private val cutStart = Regex("""^…[^\[\]\s]{0,8}](?=\s)""")
    private val cutEnd = Regex("""\[[^\[\]\s]{0,8}…$""")
    private val opening = Regex("""[“"「\s]+$""")

    /** Empty when this source keeps no speakers, or the passage names none. */
    fun turns(quote: String, source: String): List<Turn> {
        val marker = when {
            source in agentSessionTools -> session
            isConversation(source) -> recording
            else -> return emptyList()
        }
        val text = cutEnd.replace(cutStart.replace(quote, "…"), "…")
        val marks = marker.findAll(text).toList()
        if (marks.isEmpty()) return emptyList()
        val turns = mutableListOf<Turn>()
        fun add(speaker: String?, range: String) {
            val words = range.trim()
            if (words.isEmpty() || words == "…") return
            val last = turns.lastOrNull()
            if (last != null && last.speaker == speaker) turns[turns.lastIndex] = Turn(speaker, "${last.text} $words")
            else turns += Turn(speaker, words)
        }
        add(null, text.substring(0, marks.first().range.first))
        marks.forEachIndexed { index, mark ->
            add(mark.groupValues[1], text.substring(mark.range.last + 1, marks.getOrNull(index + 1)?.range?.first ?: text.length))
        }
        return turns
    }

    /** What the sentence says before it quotes the passage, or null when it is not such a quotation. */
    fun lead(sentence: String, quote: String): String? {
        val start = sentence.indexOf(quote).takeIf { quote.isNotEmpty() && it >= 0 } ?: return null
        if (sentence.substring(start + quote.length).any { it !in "”\"」。. " }) return null
        return opening.replace(sentence.substring(0, start), "")
    }
}
