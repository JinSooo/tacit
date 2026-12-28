package top.jinso.tacit.ui

import kotlinx.coroutines.ensureActive
import top.jinso.tacit.ask.AskContract
import top.jinso.tacit.ask.AskEvidence
import top.jinso.tacit.ask.AskQuery
import top.jinso.tacit.ask.clipAskText
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.core.spokenWords
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.TimelineOriginal
import top.jinso.tacit.sync.metadataOnlySources
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlin.coroutines.coroutineContext

internal data class ConversationSearchTarget(
    val recordId: String, val query: String, val lineIndex: Int? = null, val pinnedVersion: String? = null,
)

private fun List<TranscriptLine>.askText() = AskContract.oneLine(joinToString(" ") { line ->
    if (line.speaker.isBlank()) line.text else "${line.speaker}：${line.text}"
})

/** Recover the raw line from the same flattened turn text as the evidence.
 * Empty filler and joined consecutive statements make a paragraph index unsafe. */
internal fun AskEvidence.phoneTarget(version: HistoryRecord): ConversationSearchTarget? {
    if (version.id != versionId || version.sensitivity == "private") return null
    val target = ConversationSearchTarget(recordId, "", pinnedVersion = versionId)
    if (quote.isBlank()) return target
    if (participantLine != null) return target.copy(lineIndex = participantLine)
    val offset = localOffset ?: return target
    val turns = readableTranscriptTurns(version.body)
    val text = turns.map { it.line }.askText()
    val excerpt = quote.removePrefix("…").removeSuffix("…")
    val start = text.indexOf(excerpt)
    if (excerpt.isBlank() || start < 0 || text.lastIndexOf(excerpt) != start ||
        offset !in start until (start + excerpt.length)) return target
    val raw = version.body.split('\n')
    var cursor = 0
    for (turn in turns) {
        if (turn.line.speaker.isNotBlank()) cursor += AskContract.oneLine(turn.line.speaker).length + 1
        for (index in turn.sourceLines) {
            val line = AskContract.oneLine(transcriptLine(raw[index]).text)
            val at = text.indexOf(line, cursor)
            if (at < 0) return target
            cursor = at + line.length
            if (offset < cursor) return target.copy(lineIndex = index)
        }
        cursor++ // Space between turns.
    }
    return target
}

internal data class TranscriptMatch(val paragraph: Int, val range: IntRange)

internal fun transcriptMatches(turns: List<TranscriptLine>, query: String): Sequence<TranscriptMatch> = sequence {
    if (query.isEmpty()) return@sequence
    turns.forEachIndexed { index, (_, text) ->
        // Use literal, case-insensitive matching so punctuation has no special meaning and offsets stay in the original.
        var start = text.indexOf(query, ignoreCase = true)
        while (start >= 0) {
            val end = start + query.length
            yield(TranscriptMatch(index, start until end))
            start = text.indexOf(query, end, ignoreCase = true)
        }
    }
}

internal fun transcriptHighlights(turns: List<TranscriptLine>, query: String): Map<Int, List<IntRange>> =
    transcriptMatches(turns, query).groupBy(TranscriptMatch::paragraph, TranscriptMatch::range)

internal data class ConversationSnippet(val text: String, val highlight: IntRange)

internal fun conversationSnippet(text: String, range: IntRange): ConversationSnippet {
    val matchEnd = range.last + 1
    // Spaced scripts start and end on a whole word; the row clips anything past its two lines.
    fun insideWord(at: Int) = at in 1 until text.length && text[at - 1].isSpacedLetter() && text[at].isSpacedLetter()
    // The hit stays within the two lines a row shows. A beginning that still fits is worth more than the "…" replacing it.
    val lead = text.codePointCount(0, range.first)
    var before = if (lead <= 24) 0 else text.offsetByCodePoints(range.first, -12)
    if (insideWord(before)) text.indexOf(' ', before).takeIf { it in before until range.first }?.let { before = it }
    while (before < range.first && text[before].isWhitespace()) before++
    var after = text.offsetByCodePoints(matchEnd, minOf(80, text.codePointCount(matchEnd, text.length)))
    if (insideWord(after)) text.lastIndexOf(' ', after).takeIf { it > matchEnd }?.let { after = it }
    while (after > matchEnd && text[after - 1].isWhitespace()) after--
    val prefix = if (before > 0) "…" else ""
    val suffix = if (after < text.length) "…" else ""
    val excerpt = text.substring(before, after).replace('\n', ' ').replace('\r', ' ')
    return ConversationSnippet(prefix + excerpt + suffix, (range.first - before + prefix.length) until (matchEnd - before + prefix.length))
}

internal data class ConversationSearchHit(
    val conversation: AudioConversationRow,
    val title: String,
    val snippet: ConversationSnippet,
    val count: Int,
    val target: ConversationSearchTarget,
    val titleSources: List<String> = emptyList(),
)

internal data class ConversationSearchDay(val date: LocalDate, val hits: List<ConversationSearchHit>)
internal data class ParticipantNameHit(val line: Int, val name: String, val display: String, val publicRevision: String?)

internal data class PhoneConversationSearch(
    val rows: List<AudioConversationRow>,
    val turns: Map<String, List<TranscriptLine>>,
    val summaries: List<ConversationSummary>,
    val excluded: Set<String>,
    val names: Map<String, List<ParticipantNameHit>> = emptyMap(),
    val versions: Map<String, String> = emptyMap(),
) {
    fun find(query: String, zone: ZoneId, checkActive: () -> Unit = {}): List<ConversationSearchDay> {
        val phrase = query.trim()
        if (phrase.isEmpty()) return emptyList()
        val written = summaries.indexByConversationRoot()
        val found = rows.mapNotNull { row ->
            checkActive()
            val ordered = row.records.sortedWith(correctionOrder)
            var firstHit: ConversationSearchHit? = null
            var count = 0
            for (record in ordered) {
                checkActive()
                val paragraphs = turns[record.id].orEmpty()
                fun hit(text: String, range: IntRange, line: Int? = null) {
                    count++
                    if (firstHit != null) return
                    val snippet = conversationSnippet(text, range)
                    val summary = row.phoneSummary(written, excluded)
                    val title = summary?.title?.takeIf(String::isNotBlank)
                        ?: telltaleFromTurns(row.records.asSequence().flatMap { turns[it.id].orEmpty() })
                    firstHit = ConversationSearchHit(row, title, snippet, 1, ConversationSearchTarget(record.id, phrase, line),
                        summary?.recordIds.orEmpty())
                }
                for (named in names[record.id].orEmpty()) {
                    if (!named.name.contains(phrase, ignoreCase = true)) continue
                    val nameStart = named.display.indexOf(named.name)
                    val start = nameStart + named.name.indexOf(phrase, ignoreCase = true)
                    if (nameStart >= 0) hit(named.display, start until start + phrase.length, named.line)
                }
                for (match in transcriptMatches(paragraphs, phrase)) {
                    hit(paragraphs[match.paragraph].text, match.range)
                }
            }
            firstHit?.copy(count = count)
        }.sortedWith(compareByDescending<ConversationSearchHit> { it.conversation.start }.thenBy { it.conversation.key })
        return found.groupBy { Instant.ofEpochMilli(it.conversation.start).atZone(zone).toLocalDate() }
            .map { (date, hits) -> ConversationSearchDay(date, hits) }
    }

    /** Use the same phone-only transcript index as search, excluding private and withdrawn rows before matching. */
    fun askEvidence(
        query: AskQuery, zone: ZoneId, statisticKind: String? = null, readable: (AskEvidence) -> Boolean = { true }, checkActive: () -> Unit = {},
    ): Iterable<AskEvidence> {
        if (query.source != null && query.source != Sources.AUDIO) return emptyList()
        val words = query.keywords.split(' ').filter(String::isNotEmpty)
        val fromMillis = query.from?.let { LocalDate.parse(it).atStartOfDay(zone).toInstant().toEpochMilli() }
        val until = query.to?.let { LocalDate.parse(it).plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli() }
        return rows.asSequence().filterNot(AudioConversationRow::private)
            .flatMap { row -> row.records.asSequence() }
            .filter { it.source == Sources.AUDIO && it.sensitivity != "private" && it.id !in excluded }
            .sortedWith(compareByDescending<HistoryRecord> { it.start }.thenBy { it.id })
            .mapNotNull { record ->
                checkActive()
                val start = Instant.ofEpochMilli(record.start)
                if (until != null && record.start >= until) return@mapNotNull null
                val crossing = fromMillis != null && record.start < fromMillis
                if (crossing && (statisticKind != "duration" || (record.end ?: record.start) <= fromMillis)) return@mapNotNull null
                val paragraphs = turns[record.id].orEmpty()
                val quote = paragraphs.askText()
                if (quote.isEmpty()) return@mapNotNull null
                val missing = words.filterNot { quote.contains(it, ignoreCase = true) }
                if (missing.isNotEmpty()) {
                    // Like hub search, all missing words must belong to one public participant.
                    // Never expand the model's search with a locally assigned name.
                    if (statisticKind == null) return@mapNotNull null
                    val named = names[record.id].orEmpty().firstOrNull { alias ->
                        alias.publicRevision != null && missing.all { alias.name.contains(it, ignoreCase = true) }
                    } ?: return@mapNotNull null
                    return@mapNotNull AskEvidence(0, record.id, versions.getValue(record.id), record.source, start,
                        if (crossing) "" else clipAskText(AskContract.oneLine(record.title), 120),
                        if (crossing) "" else clipAskText(AskContract.oneLine(named.display), AskContract.quoteChars),
                        record.end, participantRevision = named.publicRevision, participantLine = named.line)
                }
                // A crossing contributes time locally, never pre-window text to a citation or model.
                if (crossing) return@mapNotNull AskEvidence(0, record.id, versions.getValue(record.id),
                    record.source, start, "", "", record.end)
                val first = quote.indexOf(query.keywords, ignoreCase = true).takeIf { it >= 0 }
                    ?: words.minOf { quote.indexOf(it, ignoreCase = true) }
                val firstPoint = quote.codePointCount(0, first)
                val lastStart = (quote.codePointCount(0, quote.length) - AskContract.quoteChars).coerceAtLeast(0)
                val from = quote.offsetByCodePoints(0, (firstPoint - 80).coerceIn(0, lastStart))
                val excerpt = clipAskText(quote.substring(from), AskContract.quoteChars)
                val lead = if (from > 0) "…" else ""
                val tail = if (from + excerpt.length < quote.length) "…" else ""
                AskEvidence(0, record.id, versions.getValue(record.id), record.source, start,
                    clipAskText(AskContract.oneLine(record.title), 120), "$lead$excerpt$tail", record.end, localOffset = first)
            }.filter(readable)
            // Bound work for duplicate matches and retain a look-ahead for partial answers.
            .take(if (statisticKind != null) Int.MAX_VALUE else AskContract.perQuery * AskContract.maxLookupPages + 1).asIterable()
    }

}

internal data class OriginalMatch(
    val id: String, val snippet: ConversationSnippet, val bodyRange: IntRange?,
    val start: Instant, val title: String, val source: String,
)

internal fun TimelineOriginal.matchingQuote(phrase: String): OriginalMatch? {
    if (!cacheable || phrase.isBlank()) return null
    fun find(text: String, inBody: Boolean): OriginalMatch? {
        val pos = text.indexOf(phrase, ignoreCase = true)
        if (pos < 0) return null
        val range = pos until pos + phrase.length
        val words = if (inBody && hasSpeakerMarkers(source)) spokenWords(text, range, session = !isConversation(source)) else null
        val snippet = if (words == null) conversationSnippet(text, range)
            else conversationSnippet(text.substring(words), range.first - words.first..range.last - words.first)
        return OriginalMatch(id, snippet, range.takeIf { inBody }, start, title, source)
    }
    if (!bodyExpired && source !in metadataOnlySources) find(body, true)?.let { return it }
    return find(title, false)
}

internal data class TimelineSearchHit(
    val date: LocalDate, val segment: LocalTimelineItem?, val titleMatch: IntRange?, val snippet: ConversationSnippet?,
    val original: OriginalMatch? = null,
) {
    val start get() = original?.start ?: requireNotNull(segment).item.start
    val title get() = segment?.item?.let { it.quotedTitle ?: it.title } ?: requireNotNull(original).title
    val description get() = segment?.item?.takeIf { it.quotedTitle == null }?.description.orEmpty()
    val source get() = original?.source ?: segment?.item?.sources?.firstOrNull()
    val entryKey get() = "projected-${requireNotNull(segment).key}"
    val resultKey get() = original?.let { "original-${it.id}" } ?: entryKey
}

/** Prefer the words behind a segment. The phone's own recordings already have a result and a detail page. */
internal fun findTimelineSegments(
    days: Map<LocalDate, LocalTimelineDay>, localRootIds: Set<String>, query: String,
    originals: Map<String, OriginalMatch> = emptyMap(), zone: ZoneId = ZoneId.systemDefault(),
): List<TimelineSearchHit> {
    val phrase = query.trim()
    if (phrase.isEmpty()) return emptyList()
    val seen = mutableSetOf<String>()
    val hits = mutableListOf<TimelineSearchHit>()
    for ((date, day) in days) for (segment in day.entries) {
        val item = segment.item
        if (item.recordIds.isNotEmpty() && item.recordIds.all { it in localRootIds }) continue
        val title = (item.quotedTitle ?: item.title).indexOf(phrase, ignoreCase = true).takeIf { it >= 0 }?.let { it until it + phrase.length }
        val matches = item.recordIds.filterNot(localRootIds::contains).mapNotNull(originals::get)
        if (matches.isNotEmpty()) {
            for (match in matches) if (seen.add(match.id)) {
                hits += TimelineSearchHit(match.start.atZone(zone).toLocalDate(), segment, title, match.snippet, match)
            }
            continue
        }
        val description = item.description.indexOf(phrase, ignoreCase = true).takeIf { it >= 0 }
        if (title != null || description != null) hits += TimelineSearchHit(date, segment, title,
            description?.let { conversationSnippet(item.description, it until it + phrase.length) })
    }
    for (match in originals.values) if (match.id !in localRootIds && match.id !in seen) {
        hits += TimelineSearchHit(match.start.atZone(zone).toLocalDate(), null, null, match.snippet, match)
    }
    return hits.sortedWith(compareByDescending<TimelineSearchHit> { it.start }.thenBy { it.resultKey })
}

/** The detail page reads every version line by line; a line correction keeps the clock and speaker on each line. */
internal fun phoneSearchTurns(original: String, correction: String?): List<TranscriptLine> =
    readableTranscriptTurns(correction ?: original).map { it.line }

/** Load only local conversation text. The rendered words use the same turns as the detail page. */
internal suspend fun loadPhoneConversationSearch(vault: Vault, audio: AudioController): PhoneConversationSearch {
    val locals = vault.localConversationRecords()
    coroutineContext.ensureActive()
    val scenes = audio.listConversations().get()
    coroutineContext.ensureActive()
    val originals = locals.filter { it.second == null }.associate { it.first.id to it.first.body }
    val rendered = if (originals.isEmpty()) emptyMap()
        else audio.transcriptDetails(originals, includeAudio = false).get()
    val turns = locals.associate { (record, correction) ->
        coroutineContext.ensureActive()
        record.id to phoneSearchTurns(rendered[record.id]?.body ?: record.body, correction?.body)
    }
    val records = locals.associate { (record, correction) ->
        record.id to record.withCorrectionPrivacy(correction)
    }
    val names = locals.associate { (record, correction) ->
        val version = correction ?: record
        val private = record.sensitivity == "private" || version.sensitivity == "private"
        val transcript = ConversationTranscript(record, version, vault.participantAliases(record.id, version.body, allowPrivate = private))
        record.id to transcript.lines.indices.mapNotNull { line ->
            val alias = transcript.alias(line) ?: return@mapNotNull null
            alias.name?.let { ParticipantNameHit(line, it, transcript.displayLine(line),
                alias.revision.takeUnless { private || alias.private }) }
        }
    }
    return PhoneConversationSearch(phoneConversationRows(scenes, records).filter { it.records.isNotEmpty() },
        turns, vault.summaries(), vault.summaryExclusions(records.keys), names,
        locals.associate { (root, correction) -> root.id to (correction?.id ?: root.id) })
}

/** Letters and digits of scripts that put spaces between words, so CJK text can still be cut anywhere. */
private fun Char.isSpacedLetter() = isLetterOrDigit() && code < 0x2E80
