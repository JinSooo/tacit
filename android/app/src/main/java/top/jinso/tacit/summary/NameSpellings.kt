package top.jinso.tacit.summary

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import top.jinso.tacit.data.ConversationPointSource

internal class MandarinReadings(private val rows: List<String>) {
    fun matches(original: String, term: String): Boolean {
        if (original == term || original.length != term.length || term.length !in 1..SummaryRules.MAX_NAME_LENGTH) return false
        return term.indices.all { i ->
            val reading = rows.getOrNull(original[i] - FIRST_HAN).orEmpty()
            reading.isNotEmpty() && reading == rows.getOrNull(term[i] - FIRST_HAN)
        }
    }

    fun safeMatch(original: String, term: String) = term.length >= 2 && matches(original, term) &&
        preservesMeaning(original, term)

    companion object {
        private const val PROTECTED = "不没未无别否非勿莫零〇一二三四五六七八九十百千万亿两"
        fun preservesMeaning(original: String, term: String) = original.length == term.length && term.indices.all {
            term[it] == original[it] || (term[it] !in PROTECTED && original[it] !in PROTECTED)
        }

        private const val FIRST_HAN = '\u4e00'
        const val FILE = "mandarin-readings.tsv"

        fun load(context: Context): MandarinReadings? = runCatching {
            context.assets.open(FILE).bufferedReader().use { MandarinReadings(it.readLines()) }
        }.getOrNull()
    }
}

internal data class NameSpellingProposal(val line: Int, val original: String, val term: String)
internal data class NameSpelling(val source: ConversationPointSource, val start: Int, val end: Int, val term: String)
internal data class SpellingLine(val source: ConversationPointSource, val text: String, val promptText: String = text)
internal data class ReadingSpelling(val start: Int, val end: Int, val original: String)

private fun JSONObject.exactInt(key: String): Int? {
    val value = (opt(key) as? Number)?.toDouble() ?: return null
    return value.toInt().takeIf { it.toDouble() == value }
}

internal fun nameSpellingProposals(value: JSONArray?, allowed: Set<Int>): List<NameSpellingProposal> {
    if (value == null) return emptyList()
    return (0 until minOf(value.length(), SummaryRules.MAX_NAME_SPELLINGS)).mapNotNull { i ->
        val item = value.optJSONObject(i)?.takeIf { it.length() == 3 } ?: return@mapNotNull null
        val line = item.exactInt("line")?.takeIf { it in allowed } ?: return@mapNotNull null
        val original = (item.opt("original") as? String)?.takeIf { it.length in 1..SummaryRules.MAX_NAME_LENGTH } ?: return@mapNotNull null
        val term = (item.opt("term") as? String)?.takeIf { it.length in 1..SummaryRules.MAX_NAME_LENGTH } ?: return@mapNotNull null
        NameSpellingProposal(line, original, term)
    }
}

/** Only a unique, one-character homophone of a known name spoken verbatim in
 * another line is safe to propose without a model suggestion. */
private fun corroboratedNames(terms: List<String>, lines: Map<Int, SpellingLine>, table: MandarinReadings) = sequence {
    val names = terms.filter { term ->
        term.length in 4..SummaryRules.MAX_NAME_LENGTH && term.all { it in '\u4e00'..'\u9fff' } &&
            terms.none { table.matches(term, it) } && lines.values.any { term in it.promptText }
    }
    for ((line, row) in lines) {
        if (row.source.recordId != row.source.revisionId) continue
        val text = row.promptText
        for (term in names) {
            if (term in row.text) continue
            val seen = mutableSetOf<String>()
            for (i in 0..text.length - term.length) {
                if (text[i] != term[0] && text[i + 1] != term[1]) continue
                val original = text.substring(i, i + term.length)
                if (original in seen || !table.matches(original, term)) continue
                if (term.indices.count { term[it] != original[it] } != 1) continue
                seen += original
                yield(NameSpellingProposal(line, original, term))
            }
        }
    }
}

internal fun resolveNameSpellings(proposals: List<NameSpellingProposal>, terms: List<String>, lines: Map<Int, SpellingLine>,
    eligible: Boolean = true, readings: () -> MandarinReadings?,
): List<NameSpelling> {
    if (!eligible || terms.isEmpty()) return emptyList()
    val table = readings() ?: return emptyList()
    val result = mutableListOf<NameSpelling>()
    val candidates = proposals.asSequence() + corroboratedNames(terms, lines, table)
    for ((line, original, term) in candidates.take(SummaryRules.MAX_NAME_SPELLINGS)) {
        val row = lines[line] ?: continue
        if (row.source.recordId != row.source.revisionId || term in row.text || term !in terms ||
            original !in row.promptText || !table.safeMatch(original, term) || terms.any { table.matches(term, it) }) continue
        val matches = buildList {
            var start = row.text.indexOf(original)
            while (start >= 0) {
                add(NameSpelling(row.source, start, start + original.length, term))
                start = row.text.indexOf(original, start + original.length)
            }
        }
        fun NameSpelling.overlaps(other: NameSpelling) = source == other.source && start < other.end && other.start < end
        if (matches.any { match -> result.any { it != match && it.overlaps(match) } }) continue
        result.addAll(matches.filterNot { it in result })
    }
    return result
}

/** Each accepted range proves its original text is a misheard listed name; keyed by that original text. */
internal fun acceptedSpellingPairs(spellings: List<NameSpelling>, lines: Map<Int, SpellingLine>): Map<String, String> = buildMap {
    for (spelling in spellings) {
        val row = lines.values.firstOrNull { it.source == spelling.source } ?: continue
        if (spelling.end <= row.text.length) put(row.text.substring(spelling.start, spelling.end), spelling.term)
    }
}

/** Use the accepted pairs in the summary's own wording too, so the title never disagrees with the readable text. */
internal fun spellSummaryText(text: String, pairs: Map<String, String>): String {
    if (pairs.isEmpty()) return text
    // One pass, longest first: a replacement is never rescanned and a shorter original never splits a longer one.
    val pattern = Regex(pairs.keys.sortedByDescending { it.length }.joinToString("|") { Regex.escape(it) })
    return pattern.replace(text) { pairs[it.value] ?: it.value }
}

internal fun List<NameSpelling>.toSpellingJson() = JSONArray(map { spelling ->
    JSONObject().put("record_id", spelling.source.recordId).put("revision_id", spelling.source.revisionId)
        .put("line_index", spelling.source.lineIndex).put("start", spelling.start).put("end", spelling.end).put("term", spelling.term)
})

internal fun decodeNameSpellings(json: JSONArray?): List<NameSpelling> {
    if (json == null) return emptyList()
    return (0 until json.length()).mapNotNull { i ->
        val entry = json.optJSONObject(i) ?: return@mapNotNull null
        val root = entry.opt("record_id") as? String ?: return@mapNotNull null
        val revision = entry.opt("revision_id") as? String ?: return@mapNotNull null
        val line = entry.exactInt("line_index")?.takeIf { it >= 0 } ?: return@mapNotNull null
        val start = entry.exactInt("start")?.takeIf { it >= 0 } ?: return@mapNotNull null
        val end = entry.exactInt("end")?.takeIf { it > start } ?: return@mapNotNull null
        val term = entry.opt("term") as? String ?: return@mapNotNull null
        if (term.length != end - start || term.length !in 1..SummaryRules.MAX_NAME_LENGTH || term.any { it !in '\u4e00'..'\u9fff' }) return@mapNotNull null
        NameSpelling(ConversationPointSource(root, revision, line), start, end, term)
    }
}

internal fun spellReadableLine(text: String, spellings: List<NameSpelling>): Pair<String, List<ReadingSpelling>> {
    if (spellings.isEmpty()) return text to emptyList()
    val result = StringBuilder(text)
    val marks = mutableListOf<ReadingSpelling>()
    for ((source, start, end, term) in spellings.sortedBy(NameSpelling::start)) {
        if (source.recordId != source.revisionId || term.length < 2 || term in text) continue
        if (start < (marks.lastOrNull()?.end ?: 0) || end > text.length || end <= start || term.length != end - start) continue
        val original = text.substring(start, end)
        if (!MandarinReadings.preservesMeaning(original, term) || original.any { it !in '\u4e00'..'\u9fff' }) continue
        result.replace(start, end, term)
        marks += ReadingSpelling(start, end, original)
    }
    return result.toString() to marks
}
