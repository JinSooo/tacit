package top.jinso.tacit.ui

import kotlinx.coroutines.ensureActive
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.core.readableTranscriptTurns
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.data.Vault
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlin.coroutines.coroutineContext

internal data class ConversationSearchTarget(val recordId: String, val query: String)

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
    var before = text.offsetByCodePoints(range.first, -minOf(12, text.codePointCount(0, range.first)))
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
)

internal data class ConversationSearchDay(val date: LocalDate, val hits: List<ConversationSearchHit>)

internal data class PhoneConversationSearch(
    val rows: List<AudioConversationRow>,
    val turns: Map<String, List<TranscriptLine>>,
    val summaries: List<ConversationSummary>,
    val excluded: Set<String>,
) {
    fun find(query: String, zone: ZoneId, checkActive: () -> Unit = {}): List<ConversationSearchDay> {
        val phrase = query.trim()
        if (phrase.isEmpty()) return emptyList()
        val summaryOrderByRecord = buildMap {
            summaries.forEachIndexed { index, summary -> for (id in summary.recordIds) putIfAbsent(id, index) }
        }
        val found = rows.groupBy { it.conversationId }.values.mapNotNull { groups ->
            checkActive()
            val ordered = groups.flatMap { row -> row.records.map { row to it } }
                .sortedWith(compareBy({ it.second.start }, { it.second.id }))
            var firstHit: ConversationSearchHit? = null
            var count = 0
            for ((row, record) in ordered) {
                checkActive()
                val paragraphs = turns[record.id].orEmpty()
                for (match in transcriptMatches(paragraphs, phrase)) {
                    count++
                    if (firstHit != null) continue
                    val summary = if (row.private || row.records.any { it.id in excluded }) null
                        else row.records.mapNotNull { summaryOrderByRecord[it.id] }.minOrNull()?.let(summaries::get)
                    val title = summary?.title?.takeIf(String::isNotBlank)
                        ?: telltaleFromTurns(row.records.asSequence().flatMap { turns[it.id].orEmpty() })
                    firstHit = ConversationSearchHit(
                        row, title, conversationSnippet(paragraphs[match.paragraph].text, match.range),
                        1, ConversationSearchTarget(record.id, phrase),
                    )
                }
            }
            firstHit?.copy(count = count)
        }.sortedWith(compareByDescending<ConversationSearchHit> { it.conversation.start }.thenBy { it.conversation.key })
        return found.groupBy { Instant.ofEpochMilli(it.conversation.start).atZone(zone).toLocalDate() }
            .map { (date, hits) -> ConversationSearchDay(date, hits) }
    }
}

/** Keep transcripts whose audio metadata is gone searchable, using the transcript itself as the conversation. */
internal fun phoneConversationSearchRows(
    scenes: List<AudioConversation>, records: Map<String, HistoryRecord>,
): List<AudioConversationRow> {
    val indexed = scenes.flatMap { it.recordIds }.toSet()
    val standalone = (records.keys - indexed).map { id ->
        val record = records.getValue(id)
        AudioConversation(id, record.start, record.end ?: record.start, emptyList(), listOf(id))
    }
    return audioConversationRows(scenes + standalone, records).filter { it.records.isNotEmpty() }
}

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
        record.id to if (correction != null) transcriptParagraphs(correction.body)
            else readableTranscriptTurns(rendered[record.id]?.body ?: record.body).map { it.line }
    }
    val records = locals.associate { (record, correction) ->
        record.id to if (correction?.sensitivity == "private") record.copy(sensitivity = "private") else record
    }
    return PhoneConversationSearch(phoneConversationSearchRows(scenes, records), turns, vault.summaries(), vault.summaryExclusions(records.keys))
}

/** Letters and digits of scripts that put spaces between words, so CJK text can still be cut anywhere. */
private fun Char.isSpacedLetter() = isLetterOrDigit() && code < 0x2E80
