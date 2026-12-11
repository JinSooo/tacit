package top.jinso.tacit.summary

import java.util.Locale
import top.jinso.tacit.i18n.AppLang

private val sentenceEnd = Regex(SummaryRules.SENTENCE_END_PATTERN)
private val abbreviations = SummaryRules.SENTENCE_ABBREVIATIONS.map { it.lowercase(Locale.ROOT) }.toSet()
private val continuationAbbreviations = SummaryRules.CONTINUATION_ABBREVIATIONS.map { it.lowercase(Locale.ROOT) }.toSet()
private val abbreviationContinuation = Regex(SummaryRules.ABBREVIATION_CONTINUATION_PATTERN)
private val dottedWord = Regex("(?<![\\p{L}\\p{N}_])[A-Za-z]+(?:\\.[A-Za-z]+)*\\.$")
private val word = Regex(SummaryRules.WORD_PATTERN)
private val letterOrNumber = Regex("[\\p{L}\\p{N}]")

private data class SummarySentence(val text: String, val end: Int)

private fun conversationSentences(text: String): List<SummarySentence> = buildList {
    var start = 0
    fun addSentence(end: Int) {
        val part = text.substring(start, end).trim()
        if (letterOrNumber.containsMatchIn(part)) add(SummarySentence(part, end))
        start = end
    }
    for (boundary in sentenceEnd.findAll(text)) {
        val end = boundary.range.last + 1
        if (boundary.value.startsWith(".") && !boundary.value.startsWith("..")) {
            val abbreviation = dottedWord.find(text.substring(start, boundary.range.first + 1))?.value?.lowercase(Locale.ROOT)
            if (abbreviation in abbreviations ||
                (abbreviation in continuationAbbreviations &&
                    abbreviationContinuation.containsMatchIn(text.substring(end)))) continue
        }
        addSentence(end)
    }
    addSentence(text.length)
}

internal fun checkSummaryOutput(value: WrittenSummary, lang: AppLang): Pair<WrittenSummary?, String?> {
    val title = value.title.trim()
    val original = value.summary.trim()
    val sentences = conversationSentences(original)
    if (title.isEmpty() || sentences.isEmpty()) return null to when (lang) {
        AppLang.ZH -> "标题不能为空，摘要至少要有 1 句"
        AppLang.EN -> "Use a nonempty title and at least one summary sentence"
    }
    val maxSentences = SummaryRules.MAX_SENTENCES
    val kept = sentences.take(maxSentences).map { it.text }
    val overflow = sentences.size > maxSentences
    val summary = if (overflow) original.substring(0, sentences[maxSentences - 1].end) else original
    if (lang == AppLang.EN) {
        val titleLimit = SummaryRules.ENGLISH_TITLE_WORDS
        val summaryLimit = SummaryRules.ENGLISH_SUMMARY_WORDS
        if (word.findAll(title).count() > titleLimit) return null to "title must have at most $titleLimit words"
        if (word.findAll(summary).count() > summaryLimit) return null to "summary must have at most $summaryLimit words"
    }
    val linesByText = linkedMapOf<String, List<Int>>()
    for (point in value.points) {
        val text = point.text.trim()
        if (text.isEmpty() || text in kept) continue
        linesByText[text] = (linesByText[text].orEmpty() + point.lines).distinct().take(SummaryRules.MAX_POINT_SOURCES)
    }
    val points = linesByText.map { (text, lines) -> SummaryPoint(text, lines) }
    val problem = if (!overflow) null else when (lang) {
        AppLang.ZH -> "摘要有 ${sentences.size} 句，最多 $maxSentences 句"
        AppLang.EN -> "summary has ${sentences.size} sentences, at most $maxSentences allowed"
    }
    return value.copy(title = title, summary = summary, points = points) to problem
}
