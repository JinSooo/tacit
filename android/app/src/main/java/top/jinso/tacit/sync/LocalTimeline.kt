package top.jinso.tacit.sync

import java.text.BreakIterator
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.Locale

internal data class TimelineDayRange(val start: Instant, val end: Instant) {
    operator fun contains(time: Instant) = time >= start && time < end
    fun overlaps(other: TimelineDayRange) = start < other.end && end > other.start
}

internal fun LocalDate.timelineRange(zone: ZoneId) = TimelineDayRange(
    atStartOfDay(zone).toInstant(), plusDays(1).atStartOfDay(zone).toInstant(),
)

internal data class LocalTimelineItem(val canonicalDate: LocalDate, val item: TimelineItem) {
    val key get() = "$canonicalDate/${item.id}"
}

internal data class LocalTimelineDay(val overview: String?, val entries: List<LocalTimelineItem>)

internal fun TimelineSnapshot.localDays(now: Instant, zone: ZoneId): Map<LocalDate, LocalTimelineDay> {
    // A spanning record can anchor different segments on adjacent days. Only copies of the
    // same segment at the same instant are duplicates across canonical entities.
    val entries = days.flatMap { (date, cached) ->
        val live = cached.draftRange?.contains(now) == true
        val drafts = cached.drafts.filter { live || it.late }
        // The hub preserves the segment ID when it polishes a draft in the same entity.
        (cached.items + drafts).distinctBy { it.id }.map { LocalTimelineItem(date, it) }
    }.sortedWith(compareBy<LocalTimelineItem>(
        { it.item.draft },
        { it.canonicalDate },
    )).distinctBy { it.item.id to it.item.start }
        .groupBy { it.item.start.atZone(zone).toLocalDate() }

    val overviews = days.entries.mapNotNull { owner ->
        val cached = owner.value
        val range = cached.range ?: return@mapNotNull null
        val date = range.start.atZone(zone).toLocalDate()
        date.takeIf { range == date.timelineRange(zone) && !cached.overview.isNullOrBlank() }?.let { it to owner }
    }.groupBy({ it.first }, { it.second })

    return (entries.keys + overviews.keys).mapNotNull { date ->
        val dayEntries = entries[date].orEmpty().sortedWith(compareBy({ it.item.start }, { it.key }))
        val owner = overviews[date]?.singleOrNull()
        // The day's overview is written once, at night (docs/rules/timeline.md): until this local day is over, show
        // only an overview the hub marked as written at its own day close, and never stitch one from the segments.
        val dayOver = now >= date.timelineRange(zone).end
        val written = owner?.value?.overview?.takeIf {
            val range = date.timelineRange(zone)
            (dayOver || owner.value.overviewClosed) &&
                dayEntries.all { it.canonicalDate == owner.key } && owner.value.items.all { it.start in range }
        }
        val overview = written ?: if (dayOver) timelineOverview(dayEntries.map { it.item }) else null
        if (dayEntries.isEmpty() && overview == null) null else date to LocalTimelineDay(overview, dayEntries)
    }.toMap()
}

private val terminal = Regex("[。！？.!?…]+[”’\"'）)」』】]*$")
private val whitespace = Regex("\\s+")
private val abbreviation = Regex("\\b(?:(?i:mr|mrs|ms|dr|prof|rev)|(?:[A-Z]\\.)*[A-Z])\\.$")
private val chineseSummaryUnits = Regex("""[A-Za-z0-9]+(?:[._/+:\-][A-Za-z0-9]+)*|[^\s]""")
private val englishSummaryWords = Regex("""[\p{L}\p{N}]+(?:[._/+:\-][\p{L}\p{N}]+)*""")

private fun usesCjk(text: String) = text.any { it in '\u2e80'..'\u9fff' || it in '\uac00'..'\ud7af' }

private fun overviewSentence(text: String): String {
    val line = text.trim().lineSequence().firstOrNull { it.isNotBlank() }?.replace(whitespace, " ") ?: return ""
    val cjk = usesCjk(line)
    val locale = if (cjk) Locale.CHINESE else Locale.ENGLISH
    val iterator = BreakIterator.getSentenceInstance(locale).apply { setText(line) }
    var end = iterator.next()
    while (end in 1 until line.length && abbreviation.containsMatchIn(line.substring(0, end).trimEnd())) {
        end = iterator.next()
    }
    val sentence = line.substring(0, if (end == BreakIterator.DONE) line.length else end).trim()
    val limit = if (cjk) 48 else 112
    if (sentence.length > limit) {
        val clause = sentence.take(limit).indexOfLast { it in ",，;；" }
        val boundary = if (clause > limit / 2) clause else
            BreakIterator.getLineInstance(locale).apply { setText(sentence) }.preceding(limit + 1)
        return sentence.take(if (boundary > limit / 2) boundary else limit)
            .trimEnd { it in " ,，;；:：" || Character.isHighSurrogate(it) } + "…"
    }
    return if (terminal.containsMatchIn(sentence)) sentence else sentence + if (cjk) "。" else "."
}

private fun timelineOverview(items: List<TimelineItem>): String? {
    val sentences = items.asSequence().filterNot { it.draft }
        .map { overviewSentence(it.description.ifBlank { it.title }) }
        .filter { it.any(Char::isLetterOrDigit) }
        .distinctBy { it.replace(terminal, "").lowercase(Locale.ROOT) }
        .take(4).toList()
    val cjk = sentences.any(::usesCjk)
    val units = if (cjk) chineseSummaryUnits else englishSummaryWords
    var remaining = if (cjk) 160 else 70
    val fitting = sentences.takeWhile { sentence ->
        val cost = units.findAll(sentence).count()
        if (cost > remaining) false else {
            remaining -= cost
            true
        }
    }
    return fitting.takeIf { it.isNotEmpty() }?.joinToString(if (fitting.all(::usesCjk)) "" else " ")
}
