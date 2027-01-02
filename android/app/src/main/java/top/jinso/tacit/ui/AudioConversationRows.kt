package top.jinso.tacit.ui

import top.jinso.tacit.media.MediaItem

import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.audio.UntranscribedInfo
import top.jinso.tacit.audio.CallAudioWarning
import top.jinso.tacit.audio.OwnWords
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.core.SPEAKER_ME
import top.jinso.tacit.core.TranscriptLine
import top.jinso.tacit.data.ConversationSummary
import top.jinso.tacit.i18n.speechUnits
import top.jinso.tacit.sync.LocalTimelineDay
import top.jinso.tacit.sync.LocalTimelineItem
import top.jinso.tacit.sync.deviceKind
import top.jinso.tacit.sync.matchesDevice
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** Keep the same privacy boundary as history when one conversation contains mixed records. */
internal data class AudioConversationRow(
    val key: String,
    val start: Long,
    val records: List<HistoryRecord>,
    val private: Boolean,
    val end: Long = start,
    val conversationId: String = key,
    val audioAvailable: Boolean = false,
    val userConfirmed: Boolean = false,
    val transcribePending: Boolean = false,
    val hasUntranscribedClips: Boolean = false,
    val untranscribedAudioAvailable: Boolean = false,
    val untranscribedStart: Long? = null,
    val untranscribedEnd: Long? = null,
    val untranscribedClipIds: List<String> = emptyList(),
    val callWarning: CallAudioWarning? = null,
    val callWithoutText: Boolean = false,
    val untranscribedInfo: UntranscribedInfo? = null,
)

internal fun audioConversationRows(
    scenes: List<AudioConversation>,
    records: Map<String, HistoryRecord>,
): List<AudioConversationRow> = scenes.sortedByDescending { it.start }.flatMap { scene ->
    val text = scene.recordIds.mapNotNull { records[it] }.sortedBy { it.start }
    if (text.isEmpty()) listOf(
        AudioConversationRow(
            key = scene.id,
            start = scene.start,
            records = emptyList(),
            private = false,
            end = scene.end,
            conversationId = scene.id,
            audioAvailable = scene.audioAvailable,
            userConfirmed = scene.userConfirmed,
            transcribePending = scene.transcribePending,
            hasUntranscribedClips = scene.hasUntranscribedClips,
            untranscribedAudioAvailable = scene.untranscribedAudioAvailable,
            untranscribedStart = scene.untranscribedStart,
            untranscribedEnd = scene.untranscribedEnd,
            untranscribedClipIds = scene.untranscribedClipIds,
            callWarning = scene.callWarning,
            callWithoutText = scene.callWithoutText,
            untranscribedInfo = scene.untranscribedInfo,
        ),
    )
    else text.groupBy { it.sensitivity }.map { (sensitivity, group) ->
        AudioConversationRow(
            key = "${scene.id}:$sensitivity",
            start = group.first().start,
            records = group,
            private = sensitivity == "private",
            end = group.maxOf { it.end ?: it.start },
            conversationId = scene.id,
            audioAvailable = scene.audioAvailable,
            userConfirmed = scene.userConfirmed,
            transcribePending = scene.transcribePending,
            hasUntranscribedClips = scene.hasUntranscribedClips,
            untranscribedAudioAvailable = scene.untranscribedAudioAvailable,
            untranscribedStart = scene.untranscribedStart,
            untranscribedEnd = scene.untranscribedEnd,
            untranscribedClipIds = scene.untranscribedClipIds,
            callWarning = scene.callWarning,
            callWithoutText = scene.callWithoutText,
            untranscribedInfo = scene.untranscribedInfo,
        )
    }
}

/** Private when the original or its latest correction is, as in summaries and the detail page; home and search split rows by this. */
internal fun HistoryRecord.withCorrectionPrivacy(latest: HistoryRecord?): HistoryRecord =
    if (sensitivity != "private" && latest?.sensitivity == "private") copy(sensitivity = "private") else this

/** Keep transcripts readable even after their audio index has expired. */
internal fun phoneConversationRows(
    scenes: List<AudioConversation>, records: Map<String, HistoryRecord>,
): List<AudioConversationRow> {
    val indexed = scenes.flatMap { it.recordIds }.toSet()
    val textOnly = (records.keys - indexed).map { id ->
        val record = records.getValue(id)
        AudioConversation(id, record.start, record.end ?: record.start, emptyList(), listOf(id))
    }
    return audioConversationRows(scenes + textOnly, records)
}

/**
 * The user's own words from a conversation that has no text yet, shown as a row where they were said. Null when
 * they are too short to tell anything, or a computer heard them too; they can still be read with the untranscribed
 * recording.
 */
internal fun AudioConversationRow.ownWordsRow(heardElsewhere: List<LongRange> = emptyList()): AudioConversationRow? {
    val info = untranscribedInfo?.takeIf { records.isEmpty() } ?: return null
    val words = info.ownWords.filter { word -> heardElsewhere.none { word.start <= it.last && word.end >= it.first } }
    if (speechUnits(words.excerpt()) < TELLING_UNITS) return null
    return copy(start = words.first().start, end = words.last().end, untranscribedInfo = info.copy(ownWords = words))
}

/** When this day's computers recorded a conversation. Their rows tell it in full, next to the phone's few words. */
private fun LocalTimelineDay?.heardByComputer(): List<LongRange> = this?.entries.orEmpty().map { it.item }
    .filter { item -> item.sources.any(::isComputerRecording) }
    .map { it.start.toEpochMilli()..(it.end ?: it.start).toEpochMilli() }

internal fun List<OwnWords>.excerpt(): String =
    telltaleFromTurns(asSequence().map { TranscriptLine(SPEAKER_ME, it.text) })

/** The standalone row belongs to its first day. A later day can link back via its own records. */
internal class LocalConversationDays(
    rows: List<AudioConversationRow>, private val zone: ZoneId, media: List<MediaItem> = emptyList(),
    private val window: RecordingWindow? = null,
) {
    fun ready(date: LocalDate) = window?.shows(date, zone) != false

    val imports = media.groupBy { it.batch.groupId }.values.map { PhoneTimelineEntry.Imported(it.sortedBy(MediaItem::order)) }
        .groupBy { it.start.atZone(zone).toLocalDate() }
    private fun dateOf(time: Long) = Instant.ofEpochMilli(time).atZone(zone).toLocalDate()

    val byStart = rows.mapNotNull { row -> row.takeIf { it.records.isNotEmpty() } ?: row.ownWordsRow() }
        .groupBy { dateOf(it.start) }
    private fun rowsOn(date: LocalDate, day: LocalTimelineDay?): List<AudioConversationRow> {
        val heard = day.heardByComputer()
        return byStart[date].orEmpty().mapNotNull { row -> row.takeIf { it.records.isNotEmpty() } ?: row.ownWordsRow(heard) }
    }
    private fun LocalTimelineDay.on(visibleDevice: String?) =
        copy(entries = entries.filter { it.item.matchesDevice(visibleDevice) })

    /** Untranscribed conversations that already have a row of their own in a day's list. */
    fun withOwnWords(timeline: Map<LocalDate, LocalTimelineDay>, visibleDevice: String?): Set<String> =
        byStart.filterValues { rows -> rows.any { it.records.isEmpty() } }.keys
            .flatMap { rowsOn(it, timeline[it]?.on(visibleDevice)) }
            .filter { it.records.isEmpty() }.mapTo(hashSetOf()) { it.conversationId }
    private val continuations = buildMap<LocalDate, MutableMap<String, AudioConversationRow>> {
        for ((date, starting) in byStart) {
            val nextDay = date.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
            for (row in starting) {
                if (row.private || row.end < nextDay) continue
                for (record in row.records) {
                    if (record.start < nextDay) continue
                    getOrPut(dateOf(record.start)) { mutableMapOf() }[record.id] = row
                }
            }
        }
    }

    fun entries(
        date: LocalDate, day: LocalTimelineDay?, localRootIds: Set<String>,
        visibleDevice: String?, phone: String,
    ): List<PhoneTimelineEntry> {
        if (window?.includes(date, zone) == false) return emptyList()
        val showPhone = visibleDevice == null || visibleDevice == phone
        val shown = day?.on(visibleDevice)
        val entries = phoneTimelineEntries(
            if (showPhone) rowsOn(date, shown) else emptyList(),
            shown,
            localRootIds,
            if (showPhone) continuations[date].orEmpty() else emptyMap(),
        )
        if (!showPhone || date !in imports) return entries
        return (entries + imports.getValue(date)).sortedByDescending(PhoneTimelineEntry::start)
    }
}

/** Keep the same preference as detail's first matching summary without scanning all summaries per row. */
internal fun List<ConversationSummary>.indexByConversationRoot(): Map<String, IndexedValue<ConversationSummary>> =
    buildMap {
        forEachIndexed { index, summary ->
            val ranked = IndexedValue(index, summary)
            for (root in summary.recordIds) putIfAbsent(root, ranked)
        }
    }

internal fun AudioConversationRow.phoneSummary(
    summaries: Map<String, IndexedValue<ConversationSummary>>, excluded: Set<String>,
): ConversationSummary? {
    if (private || records.any { it.id in excluded }) return null
    return records.mapNotNull { summaries[it.id] }.minByOrNull { it.index }?.value
}

internal sealed interface PhoneTimelineEntry {
    data class Local(val row: AudioConversationRow) : PhoneTimelineEntry
    data class Imported(val files: List<MediaItem>) : PhoneTimelineEntry
    data class Shared(
        val segment: LocalTimelineItem, val localRows: List<AudioConversationRow>, val remoteRoots: Set<String>,
    ) : PhoneTimelineEntry

    val key: String get() = when (this) {
        is Local -> "conversation-${row.key}"
        is Imported -> "media-${files.first().batch.groupId}"
        is Shared -> "projected-${segment.key}"
    }
    val start: Instant get() = when (this) {
        is Local -> Instant.ofEpochMilli(row.start)
        is Imported -> Instant.ofEpochMilli(files.first().batch.savedAt)
        is Shared -> segment.item.start
    }
}

internal fun phoneTimelineEntries(
    rows: List<AudioConversationRow>, day: LocalTimelineDay?, localRootIds: Set<String>,
    continuations: Map<String, AudioConversationRow> = emptyMap(),
): List<PhoneTimelineEntry> {
    val publicRowsByRoot = rows.filterNot { it.private }.flatMap { row ->
        row.records.filter { it.id in localRootIds }.map { it.id to row.key }
    }.groupBy({ it.first }, { it.second })
    val embedded = mutableSetOf<String>()
    val shared = day?.entries.orEmpty().sortedByDescending { it.item.start }.mapNotNull { segment ->
        val roots = segment.item.recordIds
        val remote = roots - localRootIds
        // An older segment without IDs is still readable as its own description.
        if (roots.isNotEmpty() && remote.isEmpty()) return@mapNotNull null
        val matched = roots.flatMap { publicRowsByRoot[it].orEmpty() }.toSet()
        val local = rows.filter { it.key in matched && embedded.add(it.key) }
        val continued = roots.mapNotNull { id -> continuations[id]?.takeIf { id in localRootIds } }
            .filter { embedded.add(it.key) }
        PhoneTimelineEntry.Shared(segment, local + continued, remote)
    }
    val standalone = rows.filter { it.key !in embedded }.map(PhoneTimelineEntry::Local)
    return (shared + standalone).sortedByDescending(PhoneTimelineEntry::start)
}

internal fun phoneTimelineDevices(rows: List<AudioConversationRow>, day: LocalTimelineDay?, phone: String): List<String> =
    buildSet {
        day?.entries?.forEach { it.item.devices.mapTo(this, ::deviceKind) }
        if (rows.isNotEmpty()) add(phone)
    }.sorted()
