package top.jinso.tacit.ui

import java.time.Instant

/** 手机时间线上实际铺的一行：一段（普通、淡显或专注块），或几段零碎内容折成的一行。 */
internal sealed interface TimelineLine {
    val key: String

    data class Row(val entry: PhoneTimelineEntry, val dim: Boolean = false, val focus: Boolean = false) : TimelineLine {
        override val key get() = entry.key
    }

    /** [entries] 新的在前，和列表方向一致；[open] 时它们淡显地接在这一行下面。 */
    data class Fold(override val key: String, val entries: List<PhoneTimelineEntry.Shared>, val open: Boolean) : TimelineLine {
        val start: Instant get() = entries.minOf { it.segment.item.start }
        val end: Instant get() = entries.maxOf { it.segment.item.end ?: it.segment.item.start }
    }
}

private val PhoneTimelineEntry.quiet get() = (this as? PhoneTimelineEntry.Shared)?.segment?.item?.quiet == true
private val PhoneTimelineEntry.focus get() = (this as? PhoneTimelineEntry.Shared)?.segment?.item?.focus == true

/**
 * 新的在上面：折叠只看相邻，所以从早到晚折完再整个倒过来（规则见 [foldTimeline]）。
 * [scope] 是这一天的标记，折叠行的键带着它，换天时只留当天展开的。
 */
internal fun timelineLines(entries: List<PhoneTimelineEntry>, openFolds: Set<String>, scope: String): List<TimelineLine> =
    foldTimeline(entries.asReversed(), PhoneTimelineEntry::start, { it.quiet }, { it.focus }).asReversed().flatMap { row ->
        when (row) {
            is TimelineDisplayRow.Segment -> listOf(TimelineLine.Row(row.value, dim = row.dim))
            is TimelineDisplayRow.Focus -> listOf(TimelineLine.Row(row.value, focus = true))
            is TimelineDisplayRow.Folded -> {
                val shared = row.values.filterIsInstance<PhoneTimelineEntry.Shared>().asReversed()
                val key = "$scope|fold-${shared.last().key}"
                val open = key in openFolds
                listOf<TimelineLine>(TimelineLine.Fold(key, shared, open)) +
                    if (open) shared.map { TimelineLine.Row(it, dim = true) } else emptyList()
            }
        }
    }
