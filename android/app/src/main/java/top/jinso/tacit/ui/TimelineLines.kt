package top.jinso.tacit.ui

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import top.jinso.tacit.sync.timelineRange
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.LocalTimelineDay

/** A reading group owns no records. Edits and detail navigation always use a member. */
internal data class ReadingGroup(
    val members: List<PhoneTimelineEntry>,
    val latest: PhoneTimelineEntry,
    val lastActivity: Instant,
    val lastPresence: Instant,
) {
    val start get() = members.first().start
}

private val PhoneTimelineEntry.lastPresence: Instant get() = when (this) {
    is PhoneTimelineEntry.Local -> Instant.ofEpochMilli(row.end).coerceAtLeast(start)
    is PhoneTimelineEntry.Shared -> segment.item.lastPresence
}

private val TimelineItem.lastPresence: Instant get() =
    maxOf(start, activeUntil ?: end?.takeIf { activeSeconds > 0 } ?: start)

internal val TimelineItem.lastActivity: Instant get() = maxOf(lastPresence, citedAnswer ?: start)

private val PhoneTimelineEntry.item get() = (this as? PhoneTimelineEntry.Shared)?.segment?.item

private fun PhoneTimelineEntry.continues(previous: PhoneTimelineEntry, crossesDay: Boolean): Boolean {
    val current = item ?: return false
    val other = previous.item ?: return false
    if (current.quiet || current.focus || other.quiet || other.focus) return false
    val sameThread = current.threadId != null && current.threadId == other.threadId
    if (sameThread && current.sources.any { it in agentSessionTools } && other.sources.any { it in agentSessionTools }) return true
    if (!crossesDay || (!sameThread && current.threadId != null && other.threadId != null)) return false
    if (sameThread && current.sources.any { (it.endsWith(".audio") || it.endsWith(".wechat")) && it in other.sources }) return true
    return current.recordIds.any { it in other.recordIds }
}

internal fun LocalConversationDays.groupsFor(
    date: LocalDate, timeline: Map<LocalDate, LocalTimelineDay>, localRoots: Set<String>,
    device: String?, phone: String, zone: ZoneId,
): List<ReadingGroup> {
    fun on(source: LocalDate) = entries(source, timeline[source], localRoots, device, phone)
    val current = on(date)
    // A mixed row can already open yesterday's complete phone conversation.
    val embedded = current.filterIsInstance<PhoneTimelineEntry.Shared>()
        .flatMap { it.localRows }.mapTo(hashSetOf()) { it.key }
    val previous = on(date.minusDays(1)).filter {
        it !is PhoneTimelineEntry.Local || (it.row.records.isNotEmpty() && it.row.key !in embedded)
    }
    val next = on(date.plusDays(1)).filterIsInstance<PhoneTimelineEntry.Shared>()
    return readingGroups(previous + current + next, date, zone)
}

internal fun readingGroups(entries: List<PhoneTimelineEntry>, date: LocalDate, zone: ZoneId): List<ReadingGroup> {
    val day = date.timelineRange(zone)
    val groups = mutableListOf<ReadingGroup>()
    // A delayed answer changes the order, but it must not bridge hours of inactivity.
    for (entry in entries.sortedBy { it.start }) {
        val index = if (entry is PhoneTimelineEntry.Local) -1 else groups.indexOfLast { group ->
            val previous = group.members.last()
            val crosses = (previous.start < day.start && entry.start >= day.start) ||
                (previous.start < day.end && entry.start >= day.end)
            val run = entry.item?.readingGroup
            (!crosses && run != null && run == previous.item?.readingGroup) ||
                (entry.start <= group.lastPresence.plusSeconds(30 * 60) && entry.continues(previous, crosses))
        }
        val presence = entry.lastPresence
        val last = entry.item?.lastActivity ?: presence
        if (index < 0) groups += ReadingGroup(listOf(entry), entry, last, presence)
        else {
            val old = groups[index]
            groups[index] = ReadingGroup(old.members + entry, if (last >= old.lastActivity) entry else old.latest,
                maxOf(last, old.lastActivity), maxOf(presence, old.lastPresence))
        }
    }
    return groups.filter { group ->
        group.start < day.end && (group.start >= day.start || group.lastActivity > day.start ||
            group.members.any { it.start == day.start })
    }.sortedWith(compareByDescending<ReadingGroup> { it.lastActivity }.thenByDescending { it.start })
}

internal sealed interface TimelineLine {
    val key: String

    data class Row(val entry: PhoneTimelineEntry, val dim: Boolean = false, val focus: Boolean = false, val member: Boolean = false) : TimelineLine {
        override val key get() = entry.key
    }

    data class Activity(override val key: String, val group: ReadingGroup, val continued: Boolean, val open: Boolean) : TimelineLine
    data class Fold(override val key: String, val entries: List<PhoneTimelineEntry.Shared>, val open: Boolean) : TimelineLine
}

internal fun timelineLines(groups: List<ReadingGroup>, openFolds: Set<String>, day: LocalDate, zone: ZoneId): List<TimelineLine> =
    foldTimeline(groups.asReversed(), ReadingGroup::lastActivity, { it.latest.item?.quiet == true },
        { it.latest.item?.focus == true }).asReversed().flatMap { row ->
        when (row) {
            is TimelineDisplayRow.Segment -> {
                val group = row.value
                val continued = group.start.atZone(zone).toLocalDate() < day
                if (!continued && group.members.size == 1) listOf(TimelineLine.Row(group.latest, dim = row.dim))
                else {
                    val key = "$day|activity-${group.members.first().key}"
                    val open = key in openFolds
                    listOf<TimelineLine>(TimelineLine.Activity(key, group, continued, open)) +
                        if (open) group.members.map { TimelineLine.Row(it, member = true) } else emptyList()
                }
            }
            is TimelineDisplayRow.Focus -> listOf(TimelineLine.Row(row.value.latest, focus = true))
            is TimelineDisplayRow.Folded -> {
                val shared = row.values.map { it.latest as PhoneTimelineEntry.Shared }.asReversed()
                val key = "$day|fold-${shared.last().key}"
                val open = key in openFolds
                listOf<TimelineLine>(TimelineLine.Fold(key, shared, open)) +
                    if (open) shared.map { TimelineLine.Row(it, dim = true, member = true) } else emptyList()
            }
        }
    }
