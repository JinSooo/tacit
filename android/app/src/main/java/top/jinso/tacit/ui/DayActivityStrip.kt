package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.constrainWidth
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.sync.TimelineDayRange
import top.jinso.tacit.sync.TimelineItem
import top.jinso.tacit.sync.timelineRange
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt

/** The day's visible rows before folding. Never bridge a conversation pause or a delayed reply. */
internal data class DayActivity(val all: List<TimelineDayRange>, val primary: List<TimelineDayRange>)

internal fun dayActivity(entries: List<PhoneTimelineEntry>, day: LocalDate, zone: ZoneId): DayActivity {
    val bounds = day.timelineRange(zone)
    val primary = mutableListOf<TimelineDayRange>()
    val quiet = mutableListOf<TimelineDayRange>()
    fun add(from: Instant, to: Instant, muted: Boolean = false) {
        val start = maxOf(from, bounds.start)
        val end = minOf(to, bounds.end)
        if (start < end) (if (muted) quiet else primary).add(TimelineDayRange(start, end))
    }
    fun local(row: AudioConversationRow) {
        for (record in row.records) record.end?.let { add(Instant.ofEpochMilli(record.start), Instant.ofEpochMilli(it)) }
        if (row.records.isEmpty()) row.untranscribedInfo?.ownWords?.forEach {
            add(Instant.ofEpochMilli(it.start), Instant.ofEpochMilli(it.end))
        }
    }
    for (entry in entries) when (entry) {
        is PhoneTimelineEntry.Imported -> Unit // Saving a file is an instant, not evidence of time spent watching it.
        is PhoneTimelineEntry.Local -> local(entry.row)
        is PhoneTimelineEntry.Shared -> {
            val item = entry.segment.item
            item.confirmedIntervals().forEach { add(it.start, it.end, item.quiet || item.focus) }
            entry.localRows.forEach(::local)
        }
    }
    val ink = primary.union()
    return DayActivity(if (quiet.isEmpty()) ink else (ink + quiet).union(), ink)
}

private fun TimelineItem.confirmedIntervals(): List<TimelineDayRange> {
    if (!(activeSeconds > 0)) return emptyList()
    activeIntervals?.let { return it }
    // An older snapshot can prove continuous coverage only if the total fills the entire span.
    val until = end?.takeIf { it > start } ?: return emptyList()
    val elapsed = Duration.between(start, until)
    if (abs(elapsed.seconds + elapsed.nano / 1e9 - activeSeconds) >= .001) return emptyList()
    return listOf(TimelineDayRange(start, until))
}

private fun List<TimelineDayRange>.union(): List<TimelineDayRange> {
    val merged = mutableListOf<TimelineDayRange>()
    for (span in sortedBy { it.start }) {
        val last = merged.lastOrNull()
        if (last == null || span.start > last.end) merged.add(span)
        else if (span.end > last.end) merged[merged.lastIndex] = TimelineDayRange(last.start, span.end)
    }
    return merged
}

/** The marks are divisions of the local clock. Always advance on the instant axis, including on 23/25-hour days. */
internal data class DayTick(val at: Instant, val major: Boolean, val labelled: Boolean)

internal fun dayTicks(first: Instant, last: Instant, zone: ZoneId): List<DayTick> {
    val seconds = Duration.between(first, last).seconds
    // At most four intermediate labels. Subdivide their intervals into readable clock units.
    val divisions = listOf(1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 43200)
    val label = divisions.first { it * 4 >= seconds && (seconds < 60 || it >= 60) }
    // Use whole minutes between five-minute (or wider) labels. Short clips can still show seconds.
    val minimum = if (label >= 300) 60 else 1
    val unit = divisions.first { it >= minimum && it * 72 >= seconds && label % it == 0 }
    val major = divisions.first { it >= minOf(unit * 5, label) && label % it == 0 && it % unit == 0 }
    val start = first.atZone(zone).withNano(0)
    var time = start.plusSeconds((unit - start.toLocalTime().toSecondOfDay() % unit).toLong())
    return buildList {
        while (time.toInstant() < last) {
            val clock = time.toLocalTime().toSecondOfDay()
            add(DayTick(time.toInstant(), clock % major == 0, clock % label == 0))
            time = time.plusSeconds(unit.toLong())
        }
    }
}

/** A pixel receives only its fraction of the union. A thousand short clips must not become a solid bar. */
internal fun dayCoverage(
    spans: List<TimelineDayRange>, first: Instant, last: Instant, width: Int,
): FloatArray {
    val coverage = FloatArray(width)
    val elapsed = Duration.between(first, last).toNanos().toDouble()
    fun x(time: Instant) = (Duration.between(first, time).toNanos() / elapsed * width).coerceIn(0.0, width.toDouble())
    for (span in spans) {
        val left = x(span.start)
        val right = x(span.end)
        for (column in left.toInt() until ceil(right).toInt()) {
            coverage[column] += (minOf(right, column + 1.0) - maxOf(left, column.toDouble())).toFloat()
        }
    }
    return coverage
}

@Composable
internal fun DayActivityStrip(
    activity: DayActivity, day: LocalDate, zone: ZoneId, modifier: Modifier = Modifier,
    starts: List<Instant> = emptyList(),
) {
    val first = activity.all.firstOrNull()?.start ?: return
    val last = activity.all.last().end
    val format = uiFormat()
    val colors = tacitColors
    val strings = uiStrings()
    val label = strings.text(R.string.timeline_presence)
    val midnight = day.timelineRange(zone).end
    val duration = Duration.between(first, last)
    val seconds = duration.seconds < 60
    val startLabel = format.clock(first.toEpochMilli(), seconds)
    val endLabel = if (last == midnight && format.lang == AppLang.ZH) "24:00" else format.clock(last.toEpochMilli(), seconds)
    val ticks = remember(first, last, zone) { dayTicks(first, last, zone) }
    fun position(at: Instant) = Duration.between(first, at).toNanos().toDouble() / duration.toNanos()
    // Keep the accessible summary short even if the day contains hundreds of clips.
    val times = if (activity.all.size == 1) "$startLabel–$endLabel" else
        strings.text(R.string.timeline_presence_periods, startLabel, endLabel, countLabel(activity.all.size))
    Layout(modifier = modifier.fillMaxWidth().clearAndSetSemantics {
        role = Role.Image
        contentDescription = label
        stateDescription = times
    }, content = {
        Text(startLabel, style = clockStyle, color = colors.muted)
        Text(endLabel, style = clockStyle, color = colors.muted, textAlign = TextAlign.End)
        Spacer(Modifier.fillMaxWidth().height(24.dp).drawWithCache {
            val guide = Path()
            val hair = .5.dp.toPx().coerceAtLeast(1f) / 2
            val middle = size.height / 2
            guide.addRect(Rect(0f, middle - hair, size.width, middle + hair))
            for (tick in ticks) {
                if (!tick.major) continue
                val cx = (size.width * position(tick.at)).toFloat()
                val half = if (tick.labelled) 4.dp.toPx() else 2.dp.toPx()
                guide.addRect(Rect(cx - hair, middle - half, cx + hair, middle + half))
            }
            // Even a sub-pixel gap contributes no ink. Count shared time only once, at primary strength.
            val width = size.width.roundToInt()
            val ink = dayCoverage(activity.primary, first, last, width)
            if (activity.all !== activity.primary) {
                val all = dayCoverage(activity.all, first, last, width)
                for (i in ink.indices) ink[i] += (all[i] - ink[i]) * .4f
            }
            // Visible entry starts have their own lane. A two-second recording
            // remains findable without exaggerating its orange duration.
            val pins = Path()
            val inset = 1.25.dp.toPx().coerceAtMost(size.width / 2)
            var previous = -Float.MAX_VALUE
            for (start in starts.sorted()) {
                if (start < first || start > last) continue
                val x = (size.width * position(start)).toFloat().coerceIn(inset, size.width - inset)
                if (x - previous < 4.dp.toPx()) continue
                pins.moveTo(x, middle - 7.dp.toPx())
                pins.lineTo(x, middle - 3.dp.toPx())
                previous = x
            }
            val thickness = 3.dp.toPx()
            val top = middle - thickness / 2
            onDrawBehind {
                drawPath(guide, colors.faint, alpha = .55f)
                drawPath(pins, colors.ink, alpha = .74f,
                    style = androidx.compose.ui.graphics.drawscope.Stroke(2.dp.toPx(), cap = StrokeCap.Round))
                // Coalesce runs of solid ink and runs of paper.
                var left = 0
                while (left < width) {
                    var right = left + 1
                    while (right < width && ink[right] == ink[left]) right++
                    if (ink[left] > 0f) drawRect(colors.accent, Offset(left.toFloat(), top),
                        Size((right - left).toFloat(), thickness), alpha = .82f * ink[left])
                    left = right
                }
            }
        })
    }) { children, constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val left = children[0].measure(loose)
        val right = children[1].measure(loose)
        val gap = 8.dp.roundToPx()
        val clocks = left.width + right.width
        val width = constraints.constrainWidth(clocks + 2 * gap + 72.dp.roundToPx())
        val inline = width >= clocks + 2 * gap + 72.dp.roundToPx()
        val stacked = width < clocks + gap
        val trackWidth = if (inline) width - clocks - 2 * gap else width
        val track = children[2].measure(loose.copy(minWidth = trackWidth, maxWidth = trackWidth))
        val labelsHeight = if (stacked) left.height + right.height else maxOf(left.height, right.height)
        val height = constraints.constrainHeight(if (inline) maxOf(labelsHeight, track.height) else track.height + labelsHeight)
        layout(width, height) {
            if (inline) {
                left.place(0, (height - left.height) / 2)
                track.place(left.width + gap, (height - track.height) / 2)
                right.place(width - right.width, (height - right.height) / 2)
            } else {
                track.place(0, 0)
                left.place(0, track.height)
                right.place(width - right.width, height - right.height)
            }
        }
    }
}
