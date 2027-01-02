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
    is PhoneTimelineEntry.Imported -> start
    is PhoneTimelineEntry.Local -> Instant.ofEpochMilli(row.end).coerceAtLeast(start)
    is PhoneTimelineEntry.Shared -> segment.item.lastPresence
}

private val TimelineItem.lastPresence: Instant get() =
    maxOf(start, activeUntil ?: end?.takeIf { activeSeconds > 0 } ?: start)

internal val TimelineItem.lastActivity: Instant get() = maxOf(lastPresence, citedAnswer ?: start)

private val PhoneTimelineEntry.item get() = (this as? PhoneTimelineEntry.Shared)?.segment?.item

private val TimelineItem.sessionThread: String?
    get() = threadId?.takeIf { !quiet && !focus && sources.any { it in agentSessionTools } }

private fun PhoneTimelineEntry.continuesOvernight(previous: PhoneTimelineEntry): Boolean {
    val current = item ?: return false
    val other = previous.item ?: return false
    if (current.quiet || current.focus || other.quiet || other.focus) return false
    val sameThread = current.threadId != null && current.threadId == other.threadId
    if (sameThread && current.sessionThread != null && other.sessionThread != null) return true
    if (!sameThread && current.threadId != null && other.threadId != null) return false
    if (sameThread && current.sources.any { (it.endsWith(".audio") || it.endsWith(".wechat")) && it in other.sources }) return true
    return current.recordIds.any { it in other.recordIds }
}

// Grow long conversations in place. Only expose the completed list to the reader.
private class ReadingRun(val index: Int, val first: PhoneTimelineEntry) {
    private var joined: ArrayList<PhoneTimelineEntry>? = null
    val tail get() = joined?.last() ?: first
    var latest = first
    var presence = first.lastPresence
    var activity = first.item?.lastActivity ?: presence
    fun append(entry: PhoneTimelineEntry) {
        val members = joined ?: arrayListOf(first).also { joined = it }
        members.add(entry)
        val last = entry.item?.lastActivity ?: entry.lastPresence
        if (last >= activity) {
            latest = entry
            activity = last
        }
        presence = maxOf(presence, entry.lastPresence)
    }
    fun finish() = ReadingGroup(joined ?: listOf(first), latest, activity, presence)
}

internal fun LocalConversationDays.groupsFor(
    date: LocalDate, timeline: Map<LocalDate, LocalTimelineDay>, localRoots: Set<String>,
    device: String?, phone: String, zone: ZoneId,
): List<ReadingGroup> {
    if (!ready(date)) return emptyList()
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
    val groups = mutableListOf<ReadingRun>()
    // Index tails, not previews. If both keys match, retain the last-created group.
    val runs = hashMapOf<String, MutableList<ReadingRun>>()
    val sessions = hashMapOf<String, MutableList<ReadingRun>>()
    val overnight = mutableListOf<ReadingRun>()
    var section = -1
    for (entry in entries.sortedBy { it.start }) {
        if (entry !is PhoneTimelineEntry.Shared) {
            groups.add(ReadingRun(groups.size, entry))
            continue
        }
        val part = if (entry.start < day.start) -1 else if (entry.start < day.end) 0 else 1
        val thread = entry.item?.sessionThread
        if (part != section) {
            section = part
            runs.clear()
            sessions.clear()
            overnight.clear()
            groups.filterTo(overnight) { it.tail is PhoneTimelineEntry.Shared }
        }
        val run = entry.item?.readingGroup
        var index = runs[run]?.maxOfOrNull { it.index } ?: -1
        val candidates = sessions[thread]
        if (candidates != null || overnight.isNotEmpty()) {
            val earliest = entry.start.minusSeconds(30 * 60)
            for (group in candidates.orEmpty()) {
                if (group.index > index && group.presence >= earliest) index = group.index
            }
            for (i in overnight.indices.reversed()) {
                val group = overnight[i]
                if (group.presence < earliest) overnight.removeAt(i)
                else if (group.index > index && entry.continuesOvernight(group.tail)) index = group.index
            }
        }
        val group = groups.getOrNull(index)
        val previous = group?.tail?.item
        val carried = group != null && overnight.remove(group)
        val target = if (group == null) ReadingRun(groups.size, entry).also(groups::add)
            else group.apply { append(entry) }
        if (carried || previous?.readingGroup != run) {
            runs[previous?.readingGroup]?.remove(target)
            if (run != null) runs.getOrPut(run) { ArrayList(1) }.add(target)
        }
        if (carried || previous?.sessionThread != thread) {
            sessions[previous?.threadId]?.remove(target)
            if (thread != null) sessions.getOrPut(thread) { ArrayList(1) }.add(target)
        }
    }
    return groups.mapNotNull { group ->
        val start = group.first.start
        if (start >= day.end || (start < day.start && group.activity <= day.start && group.tail.start != day.start)) null
        else group.finish()
    }.sortedWith(compareByDescending<ReadingGroup> { it.lastActivity }.thenByDescending { it.start })
}

internal sealed interface TimelineLine {
    val key: String

    data class Row(
        val entry: PhoneTimelineEntry, val dim: Boolean = false, val focus: Boolean = false,
        val member: Boolean = false, val groupHeadingKey: String? = null,
    ) : TimelineLine, TimelineAnchor {
        // The ruler needs every time, but a string key only for the rows
        // Compose displays or the user actually selects.
        override val at = entry.start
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
                    val title = group.latest.item?.takeUnless { it.untitled }?.title
                    listOf<TimelineLine>(TimelineLine.Activity(key, group, continued, open)) + if (open) group.members.map { entry ->
                        // A quote or a title without a body is the row's only visible text.
                        val item = entry.item
                        val repeated = item != null && !item.untitled && item.title == title && item.description.isNotBlank()
                        TimelineLine.Row(entry, member = true, groupHeadingKey = key.takeIf { repeated })
                    } else emptyList()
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
