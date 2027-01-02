package top.jinso.tacit.ui

import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.i18n.UiStrings
import top.jinso.tacit.i18n.speechUnits
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.core.SPEAKER_ME
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.data.MAX_AUDIO_RETENTION_DAYS
import java.text.NumberFormat
import java.time.Instant
import java.time.LocalTime
import java.time.YearMonth
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.regex.Pattern
import top.jinso.tacit.sync.TimelineItem

internal fun countLabel(n: Int): String = NumberFormat.getIntegerInstance(Locale.US).format(n)

internal class UiFormat(
    private val strings: UiStrings, val lang: AppLang, private val use24Hour: Boolean,
    private val zone: ZoneId = ZoneId.systemDefault(), private val fontScale: Float = 1f, val screenWidthDp: Int = 360,
) {
    private val locale = if (lang == AppLang.ZH) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    private val clockWidth = if (lang == AppLang.EN && !use24Hour) 76 else 56
    val timeColumnWidth = kotlin.math.ceil(clockWidth * fontScale.coerceIn(1f, 2f) / 4).toInt() * 4
    // A chat line has a compact time column when the message and actions still fit.
    val stackTimes = screenWidthDp - timeColumnWidth - 64 < 8 * 18 * fontScale

    private fun date(time: Long, pattern: String): String = Instant.ofEpochMilli(time)
        .atZone(zone).format(DateTimeFormatter.ofPattern(pattern, locale))

    fun clock(time: Long, seconds: Boolean = false): String = date(time, when {
        lang == AppLang.ZH || use24Hour -> if (seconds) "HH:mm:ss" else "HH:mm"
        else -> if (seconds) "h:mm:ss a" else "h:mm a"
    })

    // Stored transcript clocks are wall times, with no date or time zone to convert.
    private val transcriptTime = DateTimeFormatter.ofPattern("h:mm:ss a", locale)
    fun transcriptClock(value: String): String = if (lang == AppLang.ZH || use24Hour) value
        else LocalTime.parse(value).format(transcriptTime)

    fun transcriptTimes(text: String): String {
        if (lang == AppLang.ZH || use24Hour) return text
        return text.split('\n').joinToString("\n") { line ->
            val clock = transcriptClockLabel(line) ?: return@joinToString line
            line.replaceFirst("[$clock]", "[${transcriptClock(clock)}]")
        }
    }

    fun calendarDate(time: Long, year: Boolean): String =
        date(time, strings.text(if (year) R.string.date_with_year else R.string.date_without_year))

    fun calendarMonth(time: Long): YearMonth = YearMonth.from(Instant.ofEpochMilli(time).atZone(zone))

    /** A date carries its year only when that is not this year, as on the timeline. */
    fun inAnotherYear(time: Long, now: Long = System.currentTimeMillis()): Boolean = date(time, "yyyy") != date(now, "yyyy")

    fun dateAndClock(time: Long, year: Boolean = false): String =
        strings.text(R.string.date_and_time, calendarDate(time, year), clock(time))

    /** Every hit carries its date, even after the group heading scrolls away. */
    fun searchTime(start: Long, year: Boolean, end: Long? = null): String {
        val span = detailTimeRange(start, end, includeYear = year)
        return if (lang == AppLang.ZH) span.replace(" 年 ", "年").replace(" 月 ", "月").replace(" 日", "日")
            .replace("–", " – ") else span
    }

    fun detailTimeLabel(start: Long, end: Long?, includeYear: Boolean): String =
        detailTimeRange(start, end, includeYear) + if (end != null) " · " + durationLabel(end - start) else ""

    fun detailTimeRange(start: Long, end: Long?, includeYear: Boolean): String {
        val startLabel = dateAndClock(start, includeYear)
        if (end == null) return startLabel
        val endLabel = when {
            date(start, "yyyy-MM-dd HH:mm") == date(end, "yyyy-MM-dd HH:mm") -> ""
            date(start, "yyyy-MM-dd") != date(end, "yyyy-MM-dd") ->
                "–" + dateAndClock(end, includeYear || date(start, "yyyy") != date(end, "yyyy"))
            else -> "–" + clock(end)
        }
        return startLabel + endLabel
    }

    /** The hold ends at the first unaffected instant, even on a minute or date boundary. */
    fun backupWindow(range: LongRange, now: Long = System.currentTimeMillis()): String {
        val from = range.first
        val until = Math.addExact(range.last, 1L)
        val year = inAnotherYear(from, now) || inAnotherYear(until, now)
        val sameDay = date(from, "yyyy-MM-dd") == date(until, "yyyy-MM-dd")
        // A few seconds across a minute boundary must not read as a full minute.
        val precise = from % 60_000L != 0L || until % 60_000L != 0L
        fun stamp(at: Long) = clock(at, precise).replace(' ', '\u00a0')
        fun dated(at: Long, time: String) = strings.text(R.string.date_and_time,
            calendarDate(at, year).replace(' ', '\u00a0'), time)
        val end = stamp(until)
        val start = stamp(from)
        if (!sameDay) return dated(from, start) + " – " + dated(until, end)
        val halfDay = end.substringAfter('\u00a0', "")
        val first = if (halfDay.isEmpty()) start else start.removeSuffix("\u00a0$halfDay")
        return dated(from, if (start == end) start else "$first–$end")
    }

    fun timeRangeLabel(start: Long, end: Long): String {
        val safeEnd = end.coerceAtLeast(start)
        return when {
            date(start, "yyyy-MM-dd HH:mm") == date(safeEnd, "yyyy-MM-dd HH:mm") -> clock(start)
            date(start, "yyyy-MM-dd") != date(safeEnd, "yyyy-MM-dd") -> {
                val includeYear = date(start, "yyyy") != date(safeEnd, "yyyy")
                "${dateAndClock(start, includeYear)}–${dateAndClock(safeEnd, includeYear)}"
            }
            else -> "${clock(start)}–${clock(safeEnd)}"
        }
    }

    /** When a segment started and, if it took time, when it ended. Shared examples: schema/fixtures/segment-times.json. */
    fun segmentTimes(start: Instant, end: Instant?, activeSeconds: Double): Pair<String, String?> {
        val from = clock(start.toEpochMilli())
        if (end == null || activeSeconds <= 0 || end <= start) return from to null
        val dayEnd = start.atZone(zone).toLocalDate().plusDays(1).atStartOfDay(zone).toInstant()
        val to = if (lang == AppLang.ZH && end == dayEnd) "24:00" else clock(end.toEpochMilli())
        return from to to.takeIf { it != from }
    }

    fun recentTime(start: Instant, last: Instant): Pair<String, String?> {
        val (from, to) = readingTimes(start, last)
        return (to ?: from) to null
    }

    fun readingTimes(start: Instant, last: Instant): Pair<String, String?> {
        val (from, to) = segmentTimes(start, last, 1.0)
        val next = start.atZone(zone).toLocalDate().plusDays(1).atStartOfDay(zone).toInstant()
        if (last <= next) return from to to
        return from to (strings.text(R.string.timeline_next_day) + " " + clock(last.toEpochMilli()))
    }

    internal fun sourceName(source: String): String = strings.text(agentSessionTools[source]?.label ?: when (source) {
        top.jinso.tacit.media.MEDIA_SOURCE -> R.string.media_files
        "mac.audio", "windows.audio" -> R.string.source_conversation
        "mac.screen", "windows.screen" -> R.string.source_screen
        "mac.app" -> R.string.source_app
        "mac.clipboard" -> R.string.source_clipboard
        "mac.file" -> R.string.source_file
        "mac.calendar" -> R.string.source_calendar
        "mac.wechat", "windows.wechat", Sources.WECHAT -> R.string.source_wechat
        "mac.shell" -> R.string.source_terminal
        "mac.git" -> R.string.source_git
        "mac.browser", "windows.browser" -> R.string.source_browser
        Sources.AUDIO -> R.string.source_phone_recording
        "watch.audio" -> R.string.source_watch_recording
        Sources.NOTIFICATION -> R.string.source_phone_chat
        Sources.USAGE -> R.string.source_phone_app
        Sources.NOTE -> R.string.source_note
        Sources.CORRECTION -> R.string.source_correction
        "manual.agent" -> R.string.source_ai_note
        else -> R.string.source_other
    })

    fun deviceName(kind: String): String = when (kind) {
        "mac" -> "Mac"
        "watch" -> "Apple Watch"
        "win" -> strings.text(R.string.device_windows)
        "android" -> strings.text(R.string.device_phone)
        else -> strings.text(R.string.device_other)
    }

    fun lastHeardLabel(time: Long, now: Long = System.currentTimeMillis()): String {
        val day = Instant.ofEpochMilli(time).atZone(zone).toLocalDate()
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        return when (day) {
            today -> strings.text(R.string.today_at, clock(time))
            today.minusDays(1) -> strings.text(R.string.yesterday_at, clock(time))
            else -> calendarDate(time, day.year != today.year)
        }
    }

    fun speakerStatus(speaker: top.jinso.tacit.audio.AudioSpeaker, now: Long = System.currentTimeMillis()): String =
        listOfNotNull(speaker.lastSeen?.let { lastHeardLabel(it, now) }, totalSpeechLabel(speaker.seconds))
            .joinToString(if (lang == AppLang.ZH) " · " else ", ")

    fun totalSpeechLabel(seconds: Double): String =
        if (seconds < 60) strings.text(R.string.duration_short)
        else strings.text(R.string.duration_total, durationLabel((seconds * 1000).toLong()))

    fun missingRecording(gaps: List<top.jinso.tacit.audio.AudioSaveGap>): String {
        val from = gaps.first().start
        val to = gaps.last().end
        fun stamp(at: Long) = strings.text(R.string.date_and_time, calendarDate(at, false), clock(at, seconds = true))
        val last = if (date(from, "yyyyMMdd") == date(to, "yyyyMMdd")) clock(to, seconds = true) else stamp(to)
        val seconds = ((gaps.sumOf { it.end - it.start } + 500) / 1000).coerceAtLeast(1)
        return strings.text(R.string.recording_save_gap, stamp(from), last, seconds)
    }

    /** Show the length of a short recording even if it spans two clock minutes. */
    fun recordingDuration(millis: Long): String? {
        if (millis < 1_000L) return null
        if (millis >= 59_500L) return durationLabel(millis.coerceAtLeast(60_000L))
        val seconds = ((millis + 500) / 1_000).toInt()
        return strings.quantity(R.plurals.sample_seconds, seconds, countLabel(seconds))
    }

    fun durationLabel(millis: Long): String {
        val minutes = millis / 60_000
        fun count(value: Long) = NumberFormat.getIntegerInstance(Locale.US).format(value)
        return when {
            minutes < 1 -> strings.text(R.string.duration_short)
            minutes < 60 -> strings.text(R.string.duration_minutes, count(minutes))
            minutes % 60 == 0L -> strings.text(R.string.duration_hours, count(minutes / 60))
            else -> strings.text(R.string.duration_hours_minutes, count(minutes / 60), count(minutes % 60))
        }
    }

    fun conversationTitle(private: Boolean) =
        strings.text(if (private) R.string.conversation_private else R.string.conversation_untitled)

    fun segmentTitle(item: TimelineItem) = if (item.untitled) conversationTitle(private = false) else item.title

    fun retentionLabel(days: Int): String = if (days == 0) strings.text(R.string.keep_forever)
        else strings.quantity(R.plurals.duration_days, days, countLabel(days))
}

internal fun isComputerRecording(source: String): Boolean = source == "mac.audio" || source == "windows.audio"

internal fun isConversation(source: String): Boolean = isComputerRecording(source) || source == Sources.AUDIO || source == "watch.audio"

internal fun hasSpeakerMarkers(source: String): Boolean = isConversation(source) || source in agentSessionTools

// Same lanes the Mac folds when a segment opens: screen, browser and app usage are only the time skeleton.
private val screenSources = setOf("mac.screen", "windows.screen", "mac.browser", "windows.browser")
private val backdropSources = screenSources + setOf("mac.app", Sources.USAGE)

/** Conversations come first and the skeleton folds into one line; a segment of only skeleton lists it plainly. */
internal fun <T> splitBackdrop(items: List<T>, hasOtherMain: Boolean, source: (T) -> String): Pair<List<T>, List<T>> {
    val (backdrop, main) = items.partition { source(it) in backdropSources }
    return if (main.isEmpty() && !hasOtherMain) backdrop to emptyList() else main to backdrop
}

/** Screen-read fragments (12 characters or fewer) join with " · " for display; stored text is unchanged. */
internal fun readingText(text: String, source: String): String {
    if (source !in screenSources) return text
    val result = mutableListOf<String>()
    val fragments = mutableListOf<String>()
    fun flush() {
        if (fragments.isEmpty()) return
        result += fragments.joinToString(" · ")
        fragments.clear()
    }
    for (line in text.split(Regex("\\r?\\n"))) {
        val fragment = line.trim()
        if (fragment.isNotEmpty() && fragment.codePointCount(0, fragment.length) <= 12) fragments += fragment
        else { flush(); result += line }
    }
    flush()
    return result.joinToString("\n")
}

/**
 * 设置页只管理“我”的声音：已确认的按最近出现排，方便核对新近认错的；已同步 Mac 声纹但本机还没匹配到时
 * 仅展示同步状态；尚未确认时，优先给出最长的可试听候选声音。
 */
internal data class MyVoiceOverview(
    val confirmed: List<top.jinso.tacit.audio.AudioSpeaker>,
    val hasVoiceprint: Boolean,
    val candidate: top.jinso.tacit.audio.AudioSpeaker?,
    val skippedCandidateCount: Int = 0,
)

internal fun myVoiceOverview(
    speakers: List<top.jinso.tacit.audio.AudioSpeaker>,
    hasLocalVoice: Boolean,
): MyVoiceOverview {
    val visible = speakers.filterNot { it.ignored }
    val confirmed = visible.filter { it.isMe }.sortedWith(
        compareByDescending<top.jinso.tacit.audio.AudioSpeaker> { it.lastSeen ?: Long.MIN_VALUE }
            .thenByDescending { it.seconds },
    )
    // Prefer unnamed voices first, but still allow pre-upgrade named playable voices as fallback so the user is never locked out.
    val candidate = if (hasLocalVoice || confirmed.isNotEmpty()) null
    else visible.filter { it.name == null && it.sampleAvailable }.maxByOrNull { it.seconds }
        ?: visible.filter { it.sampleAvailable }.maxByOrNull { it.seconds }
    val skippedCandidateCount = if (hasLocalVoice || confirmed.isNotEmpty() || candidate != null) 0
    else speakers.count { it.ignored && it.sampleAvailable }
    return MyVoiceOverview(
        confirmed = confirmed,
        hasVoiceprint = hasLocalVoice && confirmed.isEmpty(),
        candidate = candidate,
        skippedCandidateCount = skippedCandidateCount,
    )
}

// A period ends a sentence only at whitespace or end of line, so decimals and URLs stay intact.
private val sentences = Pattern.compile("""[。！？!?…]+|\.(?=\s|$)""")

private fun sentenceParts(line: String): Sequence<String> = sequence {
    val ends = sentences.matcher(line)
    var start = 0
    while (ends.find()) {
        yield(line.substring(start, ends.end()).trim())
        start = ends.end()
    }
    if (start < line.length) yield(line.substring(start).trim())
}

/** The first line that says something; punctuation-only recognition noise is skipped. */
internal fun firstSentence(raw: String): String = readableTranscriptTurns(raw).asSequence()
    .flatMap { sentenceParts(it.line.text) }.firstOrNull { speechUnits(it) > 0 }.orEmpty()

/** Prefer the user's most informative sentence, with the earlier sentence winning ties. */
internal fun telltaleSentence(records: List<HistoryRecord>): String =
    telltaleFromTurns(records.sortedBy { it.start }.asSequence().flatMap { readableTranscriptTurns(it.body) }
        .map { it.line })

/** Shorter sentences ("嗯。", "Okay.") say nothing on their own. */
internal const val TELLING_UNITS = 5

internal fun telltaleFromTurns(turns: Sequence<TranscriptLine>): String {
    var first: String? = null
    var best: String? = null
    var bestMine = false
    var bestUnits = 0
    for (turn in turns) {
        val mine = turn.speaker == SPEAKER_ME
        // Once my speech qualifies, only a longer sentence of mine can replace it.
        if (bestMine && !mine) continue
        for (sentence in sentenceParts(turn.text)) {
            val units = speechUnits(sentence)
            if (first == null && units > 0) first = sentence
            if (units < TELLING_UNITS) continue
            if ((mine && !bestMine) || units > bestUnits) {
                best = sentence
                bestMine = mine
                bestUnits = units
            }
        }
    }
    return best ?: first.orEmpty()
}

internal fun localRetentionDays(entered: String, keepForever: Boolean): Int? =
    if (keepForever) 0 else entered.toIntOrNull()?.takeIf { it in 1..MAX_AUDIO_RETENTION_DAYS }
