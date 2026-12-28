package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Path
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
import java.time.temporal.ChronoUnit
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sin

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

@Composable
internal fun DayActivityStrip(activity: DayActivity, day: LocalDate, zone: ZoneId, modifier: Modifier = Modifier) {
    val first = activity.all.firstOrNull()?.start ?: return
    val last = activity.all.last().end
    val format = uiFormat()
    val colors = tacitColors
    val strings = uiStrings()
    val label = strings.text(R.string.timeline_presence)
    val midnight = day.timelineRange(zone).end
    // A short recording can start and end within one clock minute.
    val seconds = first.truncatedTo(ChronoUnit.MINUTES) == last.truncatedTo(ChronoUnit.MINUTES)
    val startLabel = format.clock(first.toEpochMilli(), seconds)
    val endLabel = if (last == midnight && format.lang == AppLang.ZH) "24:00" else format.clock(last.toEpochMilli(), seconds)
    // A busy day can contain hundreds of clips. Announce their extent and count once, before the rows.
    val times = if (activity.all.size == 1) "$startLabel–$endLabel" else
        strings.text(R.string.timeline_presence_periods, startLabel, endLabel, countLabel(activity.all.size))
    Column(modifier.fillMaxWidth().clearAndSetSemantics {
        role = Role.Image
        contentDescription = label
        stateDescription = times
    }) {
        Spacer(Modifier.fillMaxWidth().height(32.dp).drawWithCache {
            val duration = Duration.between(first, last).toNanos().toDouble()
            fun x(at: Instant) = (size.width * (Duration.between(first, at).toNanos() / duration)).toFloat()
            val baseline = size.height - 3.dp.toPx()
            val ticks = Path()
            var hour = first.atZone(zone).truncatedTo(ChronoUnit.HOURS).plusHours(1)
            while (hour.toInstant() < last) {
                val at = x(hour.toInstant())
                ticks.addRect(Rect(at, baseline - 3.dp.toPx(), at + 1f, baseline + 3.dp.toPx()))
                hour = hour.plusHours(1)
            }
            val wash = Path()
            val ink = Path()
            // Each cut sits inside a confirmed span. The contour is a fixed print texture, never sound level.
            fun carve(spans: List<TimelineDayRange>, path: Path, height: Float) {
                for (span in spans) {
                    val left = x(span.start)
                    val width = x(span.end) - left
                    val count = (width / 3.dp.toPx()).roundToInt().coerceAtLeast(1)
                    val step = width / count
                    // Sub-pixel spans still have bounds. Rounding out to a pixel can fill an idle gap.
                    val half = minOf(1.25.dp.toPx(), step) / 2
                    val phase = (span.start.epochSecond / 60 % 17).toFloat()
                    repeat(count) { cut ->
                        val center = left + (cut + .5f) * step
                        val u = phase + cut
                        val edge = minOf(1f, (cut + 1) / 5f, (count - cut) / 5f)
                        val ridge = .64f + .17f * sin(u * .42f) + .1f * sin(u * .85f) + .07f * sin(u * 2.6f)
                        val rise = height * (.25f + edge * ridge * .75f)
                        path.addRect(Rect(center - half, baseline - rise, center + half, baseline))
                    }
                }
            }
            carve(activity.all, wash, baseline)
            carve(activity.primary, ink, baseline * .78f)
            onDrawBehind {
                drawLine(colors.line, Offset(0f, baseline), Offset(size.width, baseline), strokeWidth = 1f)
                drawPath(ticks, colors.faint, alpha = .6f)
                drawPath(wash, colors.accent, alpha = .32f)
                drawPath(ink, colors.accent)
            }
        })
        // Measure both clocks before placing either. At large sizes a time with
        // seconds can otherwise push the other clock apart at a colon.
        Layout(modifier = Modifier.fillMaxWidth(), content = {
            Text(startLabel, style = clockStyle, color = colors.muted)
            Text(endLabel, style = clockStyle, color = colors.muted, textAlign = TextAlign.End)
        }) { labels, constraints ->
            val loose = constraints.copy(minWidth = 0, minHeight = 0)
            val left = labels.first().measure(loose)
            val right = labels.last().measure(loose)
            val needed = left.width + 8.dp.roundToPx() + right.width
            val width = constraints.constrainWidth(needed)
            val height = constraints.constrainHeight(if (needed <= width) maxOf(left.height, right.height) else left.height + right.height)
            layout(width, height) {
                left.placeRelative(0, 0)
                right.placeRelative(width - right.width, height - right.height)
            }
        }
    }
}
