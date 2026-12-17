package top.jinso.tacit.ui

import androidx.compose.ui.text.AnnotatedString
import java.time.Duration
import java.time.Instant
import kotlin.math.roundToInt
import top.jinso.tacit.audio.TranscriptDetail
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.chatOf
import top.jinso.tacit.core.transcriptLine
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.TimelineOriginal

/** What one part of a segment's originals reads as: a chat, a conversation, or a single record. */
internal data class OriginalBlock(val records: List<TimelineOriginal>, val chat: String? = null) {
    val first get() = records.first()
    val conversation get() = chat == null && isConversation(first.source) && !first.bodyExpired
}

// Same rule as the computer: a pause this long or shorter does not end a conversation (hub/src/conversations.ts).
private val CONVERSATION_GAP: Duration = Duration.ofMinutes(10)

/**
 * A chat keeps one record per message and a conversation is cut into records at its silences. Each reads as one block,
 * placed where it first appears. [whole] is false for records that carry their own actions, which need a block each.
 */
internal fun originalBlocks(records: List<TimelineOriginal>, whole: (TimelineOriginal) -> Boolean = { true }): List<OriginalBlock> {
    val blocks = mutableListOf<OriginalBlock>()
    for (record in records) {
        val chat = chatOf(record.source, record.title)?.first?.takeIf { record.body.isNotBlank() }
        val joined = when {
            chat != null -> blocks.indexOfFirst { it.chat == chat }
            isConversation(record.source) && !record.bodyExpired && whole(record) -> blocks.indexOfLast { block ->
                val last = block.records.last()
                block.conversation && last.source == record.source && last.app == record.app && whole(last) &&
                    Duration.between(last.end ?: last.start, record.start) <= CONVERSATION_GAP
            }
            else -> -1
        }
        if (joined < 0) blocks += OriginalBlock(listOf(record), chat)
        else blocks[joined] = blocks[joined].copy(records = blocks[joined].records + record)
    }
    return blocks
}

/** The block the page heading already introduces, so it needs no source line of its own. */
internal fun headingBlock(item: TimelineItem, blocks: List<OriginalBlock>, hasPhoneConversation: Boolean): OriginalBlock? =
    blocks.singleOrNull()?.takeIf { block ->
        !hasPhoneConversation && when {
            block.chat != null || block.conversation -> true
            // A long session can start before this segment. Its own line then says when.
            block.first.source in agentSessionTools -> Duration.between(block.first.start, item.start).abs() <= Duration.ofMinutes(1)
            else -> block.first.title == item.title
        }
    }

/** A draft quotes one line of its originals, and a short note is its own description: said once, below. */
internal fun repeatsOriginals(item: TimelineItem, blocks: List<OriginalBlock>): Boolean = when {
    blocks.none { block -> block.records.any { it.body.isNotBlank() } } -> false
    item.draft -> true
    else -> blocks.singleOrNull()?.records?.singleOrNull()?.body?.trim() == item.description.trim()
}

private val recordedClock = Regex("""^对话 · (\d{2}):(\d{2})–""")

/**
 * When each line was said. A synced transcript carries wall clocks of the computer that recorded it, and its title
 * repeats the start on that same clock, which tells the computer's zone apart from the phone's.
 */
internal fun spokenTimes(title: String, start: Instant, body: String): Map<Int, Long> {
    val (hour, minute) = recordedClock.find(title)?.destructured ?: return emptyMap()
    val day = 86_400
    val utc = Math.floorMod(start.epochSecond, day.toLong()).toInt()
    // Zones sit on quarter hours; the title drops the seconds.
    val offset = ((hour.toInt() * 3600 + minute.toInt() * 60 - utc) / 900.0).roundToInt() * 900
    val wall = Math.floorMod(utc + offset, day)
    return body.split('\n').withIndex().mapNotNull { (index, line) ->
        val clock = transcriptClockLabel(line) ?: return@mapNotNull null
        val (h, m, s) = clock.split(':').map(String::toInt)
        val ahead = Math.floorMod(h * 3600 + m * 60 + s - wall, day)
        val seconds = if (ahead > day / 2) ahead - day else ahead
        index to (start.epochSecond + seconds) * 1000
    }.toMap()
}

/** The same reading paragraphs as a conversation recorded on this phone. */
internal fun TranscriptDetail.paragraphs(): List<ConversationParagraph> {
    val record = HistoryRecord("", "", "", body, 0, null, null, "normal", null, 0)
    return readableConversation(listOf(ConversationTranscript(record, record)), mapOf(record.id to this))
}

/** What the reading version shows, with false starts tidied. */
internal fun List<ConversationParagraph>.readingTexts(): List<String> =
    map { it.readingText(AnnotatedString(it.line.text)).text }

internal fun TranscriptDetail.readingTexts(): List<String> = paragraphs().readingTexts()

internal fun syncedParagraphs(records: List<TimelineOriginal>): List<ConversationParagraph> {
    val transcripts = records.map { record ->
        val stored = HistoryRecord(record.id, record.source, record.title, record.body, record.start.toEpochMilli(),
            record.end?.toEpochMilli(), record.app, "normal", null, 0)
        ConversationTranscript(stored, stored)
    }
    val edited = records.associate { it.id to it.previousLines.keys }
    return readableConversation(transcripts, records.associate {
        it.id to TranscriptDetail(it.body, spokenAt = spokenTimes(it.title, it.start, it.body), relisten = it.relisten)
    }).map { paragraph ->
        // Words the user typed are shown exactly as typed, so they lose the link that allows tidying.
        paragraph.copy(sentences = paragraph.sentences.map { sentence ->
            val source = sentence.source
            if (source != null && source.lineIndex in edited[source.recordId].orEmpty()) sentence.copy(source = null) else sentence
        })
    }
}

/** Whether the transcript says anything the reading version [shown] leaves out or changed. */
internal fun readingDropsWords(bodies: List<String>, shown: List<String>): Boolean {
    fun words(text: String) = text.filter(Char::isLetterOrDigit)
    return words(bodies.joinToString("") { body -> body.split('\n').joinToString("") { transcriptLine(it).text } }) !=
        words(shown.joinToString(""))
}
