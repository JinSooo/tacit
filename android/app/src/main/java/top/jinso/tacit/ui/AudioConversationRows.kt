package top.jinso.tacit.ui

import top.jinso.tacit.audio.AudioConversation
import top.jinso.tacit.core.HistoryRecord
import top.jinso.tacit.data.ConversationSummary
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

internal fun localConversationDays(rows: List<AudioConversationRow>, zone: ZoneId) =
    rows.filter { it.records.isNotEmpty() }.groupBy { Instant.ofEpochMilli(it.start).atZone(zone).toLocalDate() }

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
    data class Shared(
        val segment: LocalTimelineItem, val localRows: List<AudioConversationRow>, val remoteRoots: Set<String>,
    ) : PhoneTimelineEntry

    val key: String get() = when (this) {
        is Local -> "conversation-${row.key}"
        is Shared -> "projected-${segment.key}"
    }
    val start: Instant get() = when (this) {
        is Local -> Instant.ofEpochMilli(row.start)
        is Shared -> segment.item.start
    }
}

internal fun phoneTimelineEntries(
    rows: List<AudioConversationRow>, day: LocalTimelineDay?, localRootIds: Set<String>,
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
        PhoneTimelineEntry.Shared(segment, local, remote)
    }
    val standalone = rows.filter { it.key !in embedded }.map(PhoneTimelineEntry::Local)
    return (shared + standalone).sortedByDescending(PhoneTimelineEntry::start)
}

internal fun phoneTimelineDevices(rows: List<AudioConversationRow>, day: LocalTimelineDay?, phone: String): List<String> =
    buildSet {
        day?.entries?.forEach { it.item.devices.mapTo(this, ::deviceKind) }
        if (rows.any { it.records.isNotEmpty() }) add(phone)
    }.sorted()

internal fun visiblePhoneTimelineEntries(
    rows: List<AudioConversationRow>, day: LocalTimelineDay?, localRootIds: Set<String>,
    visibleDevice: String?, phone: String,
): List<PhoneTimelineEntry> = phoneTimelineEntries(
    rows.takeIf { visibleDevice == null || visibleDevice == phone }.orEmpty(),
    day?.let { it.copy(entries = it.entries.filter { segment -> segment.item.matchesDevice(visibleDevice) }) },
    localRootIds,
)
