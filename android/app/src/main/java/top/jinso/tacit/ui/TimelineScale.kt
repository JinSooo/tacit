package top.jinso.tacit.ui

import java.time.Duration
import java.time.Instant

/** Only a visible row can be a destination. Collapsed entries land on their
 * disclosure, not an invisible child. Order repeated start times like the list. */
internal sealed interface TimelineAnchor {
    val key: String
    val at: Instant
}

internal data class TimelineMark(override val key: String, override val at: Instant) : TimelineAnchor

internal fun timelineAnchors(lines: List<TimelineLine>): List<TimelineAnchor> = buildList(lines.size) {
    for (line in lines) when (line) {
        is TimelineLine.Row -> add(line)
        is TimelineLine.Activity -> if (!line.open) {
            line.group.members.forEach { add(TimelineMark(line.key, it.start)) }
        }
        is TimelineLine.Fold -> if (!line.open) {
            line.entries.forEach { add(TimelineMark(line.key, it.start)) }
        }
    }
}

/** Newest-first, just like the iPhone ruler. Prefer the first visible row in
 * a tie. Drag updates take logarithmic time. */
internal class TimelineScale(
    val first: Instant, val last: Instant, anchors: List<TimelineAnchor>,
) {
    private val duration = Duration.between(first, last).toNanos()
    // Preserve same-time rows for accessibility. Reuse the normal
    // newest-first list and copy only for clipping or reordered folds.
    val points: List<TimelineAnchor> = ordered(anchors)

    private fun ordered(anchors: List<TimelineAnchor>): List<TimelineAnchor> {
        var clipped = false
        var unordered = false
        var previous = last
        for (anchor in anchors) {
            val at = anchor.at
            if (at < first || at > last) clipped = true
            else {
                if (at > previous) unordered = true
                previous = at
            }
        }
        if (!clipped && !unordered) return anchors
        val result = anchors.filterTo(ArrayList(anchors.size)) { it.at >= first && it.at <= last }
        if (unordered) result.sortByDescending { it.at }
        return result
    }

    fun fraction(time: Instant): Double = if (duration <= 0) 0.0 else
        (Duration.between(first, time).toNanos().toDouble() / duration).coerceIn(0.0, 1.0)

    // Only the ink is spaced out. Gesture and accessibility targets retain
    // every entry, including repeated timestamps. Work in logical points.
    fun forEachPin(width: Double, draw: (Double) -> Unit) {
        if (!width.isFinite() || width <= 0) return
        val inset = minOf(1.25, width / 2)
        fun x(index: Int) = (fraction(points[index].at) * width).coerceIn(inset, width - inset)
        var index = points.lastIndex
        while (index >= 0) {
            val at = x(index)
            draw(at)
            val next = at + MobileLayout.pinGap
            if (next > width - inset) break
            index--
            if (index < 0 || x(index) >= next) continue
            // Newest first. Skip the whole cluster behind the previous mark.
            var low = 0
            var high = index
            while (low < high) {
                val middle = (low + high) ushr 1
                if (x(middle) >= next) low = middle + 1 else high = middle
            }
            index = low - 1
        }
    }

    private fun firstAtOrBefore(time: Instant): Int {
        var low = 0
        var high = points.size
        while (low < high) {
            val middle = (low + high) ushr 1
            if (points[middle].at > time) low = middle + 1 else high = middle
        }
        return low
    }

    fun nearestIndex(fraction: Double): Int? {
        if (points.isEmpty() || !fraction.isFinite()) return null
        val time = first.plusNanos(Math.round(duration * fraction.coerceIn(0.0, 1.0)))
        val index = firstAtOrBefore(time)
        if (index == 0) return 0
        val newer = points[index - 1].at
        if (index < points.size && Duration.between(points[index].at, time) < Duration.between(time, newer)) {
            return index
        }
        // A tap on either side of a cluster chooses its first visible row.
        return firstAtOrBefore(newer)
    }
}
