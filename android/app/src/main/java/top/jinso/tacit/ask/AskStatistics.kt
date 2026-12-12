package top.jinso.tacit.ask

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.sources.Sources
import java.time.LocalDate
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

private val rules by lazy { AskContract.statistics }
private fun pattern(name: String) = Regex(rules.getString(name), RegexOption.IGNORE_CASE)
private val dates by lazy {
    val values = rules.getJSONObject("dates")
    values.keys().asSequence().associateWith { values.getString(it) }
}
private val datePattern by lazy {
    val days = dates.values.joinToString("|")
    Regex("^(?:on )?($days)(?:的)?| (?:on )?($days)$", RegexOption.IGNORE_CASE)
}
private val keywordPattern by lazy {
    Regex(rules.getString("phrase") + "|" + rules.getString("term"), RegexOption.IGNORE_CASE)
}

internal data class StatisticQuery(val kind: String, val query: AskQuery)

internal fun statisticQuery(question: String, today: LocalDate, followUp: Boolean): StatisticQuery? {
    var text = AskContract.oneLine(question).trimEnd('？', '?', '。', '!', '！', '.').trim()
    val match = datePattern.find(text)
    var from: LocalDate? = null
    var to: LocalDate? = null
    if (match != null) {
        val date = match.groups[1]?.value ?: match.groupValues[2]
        val key = dates.entries.firstOrNull { Regex(it.value, RegexOption.IGNORE_CASE).matches(date) }?.key
        val monday = today.minusDays(today.dayOfWeek.value.toLong() - 1)
        from = when (key) {
            "today" -> today
            "yesterday" -> today.minusDays(1)
            "before" -> today.minusDays(2)
            "seven" -> today.minusDays(6)
            "thisWeek" -> monday
            "lastWeek" -> monday.minusDays(7)
            else -> runCatching { LocalDate.parse(date) }.getOrNull() ?: return null
        }
        to = when (key) {
            "lastWeek" -> monday.minusDays(1)
            "seven", "thisWeek" -> today
            else -> from
        }
        text = text.removeRange(match.range).trim()
    }
    val term = keywordPattern.find(text)
    val keywords = (term?.groups?.get(1)?.value ?: term?.groups?.get(2)?.value).orEmpty().trim()
    if (term != null) {
        if (keywords.isEmpty()) return null
        text = text.removeRange(term.range).trim()
    }
    // An inferred audio source does not make an ambiguous follow-up an independent question.
    if (followUp && (from == null || keywords.isEmpty())) return null
    val query = AskQuery(keywords, from?.toString(), to?.toString(), Sources.AUDIO)
    if (pattern("recordedFor").matches(text)) return StatisticQuery("duration", query)
    val audio = pattern("audio").find(text)
    if (audio != null) {
        val label = audio.value.lowercase()
        text = text.replaceRange(audio.range, if (label.startsWith("recording")) label.replace("recording", "record") else "记录")
    }
    val kind = listOf("count", "duration", "first", "last").firstOrNull { pattern(it).matches(text) } ?: return null
    return StatisticQuery(kind, query)
}

/** Caller supplies all current matches, never the capped evidence used for a model prompt. */
internal suspend fun phoneStatistics(
    request: StatisticQuery, language: AppLang, now: ZonedDateTime, matches: Iterable<AskEvidence>,
    stillReadable: (List<AskInputVersion>) -> Boolean,
): AskReply {
    val (kind, query) = request
    val queries = listOf(query)
    val rows = matches.distinctBy { it.recordId }.sortedWith(compareBy<AskEvidence> { it.start }.thenBy { it.recordId })
    if (rows.isEmpty()) return AskReply(queries = queries)
    val end = query.to?.let { LocalDate.parse(it).plusDays(1).atStartOfDay(now.zone).toInstant().toEpochMilli() } ?: Long.MAX_VALUE
    var until = query.from?.let { LocalDate.parse(it).atStartOfDay(now.zone).toInstant().toEpochMilli() } ?: Long.MIN_VALUE
    var duration = 0L
    var missing = 0
    if (kind == "duration") for (row in rows) {
        val start = row.start.toEpochMilli()
        val stop = row.endMillis?.coerceAtMost(end)
        if (stop == null || stop <= start) missing++
        else {
            duration += (stop - maxOf(until, start)).coerceAtLeast(0)
            until = maxOf(until, stop)
        }
    }
    // Keep versions, never text, for uncited inputs too. Renaming a speaker in the middle
    // can change the total even when both visible citations are still current.
    val inputs = rows.map(AskEvidence::inputVersion)
    val evidence = when {
        kind == "first" || rows.size == 1 -> listOf(rows.first())
        kind == "last" -> listOf(rows.last())
        else -> listOf(rows.first(), rows.last())
    }.mapIndexed { index, item -> item.copy(n = index + 1, statisticInputs = inputs) }
    val key = if (missing > 0) "unknown" else kind
    val template = if (language == AppLang.EN && rows.size == 1) when (key) {
        "count" -> "single"
        "duration", "unknown" -> "${key}One"
        else -> key
    } else key
    val time = evidence.first().start.atZone(now.zone).format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss"))
    val text = rules.getJSONObject(language.code).getString(template)
        .replace("{n}", rows.size.toString()).replace("{missing}", missing.toString())
        .replace("{seconds}", (duration / 1000.0).toString().removeSuffix(".0")).replace("{time}", time)
    val cites = evidence.map { it.n }
    currentCoroutineContext().ensureActive()
    if (!stillReadable(inputs)) throw AskEvidenceChanged()
    return AskReply(CheckedAskAnswer(listOf(AskSentence(text, cites)), cites), evidence, queries)
}
