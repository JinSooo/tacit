package top.jinso.tacit.audio

import top.jinso.tacit.summary.MandarinReadings

/** Keep unrelated project names out of the decoder, including names from the previous utterance. */
internal class TranscriptionVocabulary(terms: List<String>, private val readings: MandarinReadings?) {
    private val entries = LocalTranscription.names(terms).associateWith { word ->
        val literal = if (word.matches(Regex("[A-Za-z0-9]{2,12}"))) word.toList().joinToString("""[ \t]*""")
            else Regex.escape(word)
        Regex("(?<![A-Za-z0-9])$literal(?![A-Za-z0-9])", RegexOption.IGNORE_CASE)
    }
    val isEmpty get() = entries.isEmpty()

    fun supported(source: String): List<String> {
        if (source.isEmpty()) return emptyList()
        return entries.mapNotNull { (term, literal) ->
            term.takeIf { literal.containsMatchIn(source) || nearMatch(source, term) }
        }
    }

    private fun nearMatch(source: String, term: String): Boolean {
        val table = readings ?: return false
        if (term.length < 3 || term.any { it !in '\u4e00'..'\u9fff' }) return false
        window@ for (start in 0..source.length - term.length) {
            var changed = -1
            for (i in term.indices) {
                if (term[i] == source[start + i]) continue
                if (changed != -1) continue@window
                changed = i
            }
            if (changed == -1) continue
            val original = source.substring(start, start + term.length)
            if (table.safeMatch(original, term)) return entries.keys.none { table.matches(term, it) }
        }
        return false
    }
}
