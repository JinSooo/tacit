package top.jinso.tacit.summary

import top.jinso.tacit.i18n.AppLang

private val sentenceEnd = Regex(SummaryRules.SENTENCE_END_PATTERN)
private val word = Regex(SummaryRules.WORD_PATTERN)
private val letterOrNumber = Regex("[\\p{L}\\p{N}]")

internal fun conversationSentences(text: String): List<String> = buildList {
    var start = 0
    for (boundary in sentenceEnd.findAll(text)) {
        val end = boundary.range.last + 1
        val part = text.substring(start, end).trim()
        if (letterOrNumber.containsMatchIn(part)) add(part)
        start = end
    }
    val tail = text.substring(start).trim()
    if (letterOrNumber.containsMatchIn(tail)) add(tail)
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
    val kept = sentences.take(maxSentences)
    val overflow = sentences.size > maxSentences
    val summary = if (overflow) kept.joinToString(if (lang == AppLang.EN) " " else "") else original
    if (lang == AppLang.EN) {
        val titleLimit = SummaryRules.ENGLISH_TITLE_WORDS
        val summaryLimit = SummaryRules.ENGLISH_SUMMARY_WORDS
        if (word.findAll(title).count() > titleLimit) return null to "title must have at most $titleLimit words"
        if (word.findAll(summary).count() > summaryLimit) return null to "summary must have at most $summaryLimit words"
    }
    val points = value.points.map(String::trim).filter { it.isNotEmpty() && it !in kept }.distinct()
    val problem = if (!overflow) null else when (lang) {
        AppLang.ZH -> "摘要有 ${sentences.size} 句，最多 $maxSentences 句"
        AppLang.EN -> "summary has ${sentences.size} sentences, at most $maxSentences allowed"
    }
    return WrittenSummary(title, summary, points) to problem
}
