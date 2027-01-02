package top.jinso.tacit.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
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
    val major = if (seconds >= 8 * 3600) 3600 else when (unit) {
        1, 2, 60, 120 -> unit * 5
        5, 10, 300, 600 -> unit * 3
        15, 30 -> 60
        else -> 3600
    }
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
    spans: List<TimelineDayRange>, first: Instant, last: Instant, width: Int, markPitch: Float = 0f,
): FloatArray {
    val coverage = FloatArray(width)
    val elapsed = Duration.between(first, last).toNanos().toDouble()
    fun x(time: Instant) = (Duration.between(first, time).toNanos() / elapsed * width).coerceIn(0.0, width.toDouble())
    fun cover(left: Double, right: Double) {
        for (column in left.toInt() until ceil(right).toInt()) {
            coverage[column] += (minOf(right, column + 1.0) - maxOf(left, column.toDouble())).toFloat()
        }
    }
    for (span in spans) {
        val left = x(span.start)
        val right = x(span.end)
        // Match TimelineActivity.cuts on iPhone. Each mark stays inside
        // its real interval, even when a clip is narrower than a pixel.
        if (markPitch <= 0 || right - left <= markPitch / 2) {
            cover(left, right)
            continue
        }
        val count = ((right - left) / markPitch).roundToInt().coerceAtLeast(1)
        val pitch = (right - left) / count
        val half = minOf(pitch, markPitch / 2.0) / 2
        for (k in 0 until count) {
            val center = left + (k + .5) * pitch
            cover(maxOf(left, center - half), minOf(right, center + half))
        }
    }
    return coverage
}

@Composable
internal fun DayActivityStrip(
    activity: DayActivity, day: LocalDate, zone: ZoneId, modifier: Modifier = Modifier,
    anchors: List<TimelineAnchor> = emptyList(), onJump: ((String) -> Unit)? = null,
) {
    val bounds = remember(day, zone) { day.timelineRange(zone) }
    val scale = remember(activity, bounds, anchors) {
        var start = activity.all.firstOrNull()?.start ?: bounds.end
        var end = activity.all.lastOrNull()?.end ?: bounds.start
        for (point in anchors) {
            if (point.at < bounds.start || point.at >= bounds.end) continue
            start = minOf(start, point.at)
            end = maxOf(end, point.at)
        }
        // An end label can be midnight; the following day's first record
        // still belongs to tomorrow's ruler.
        if (start < end) TimelineScale(start, end,
            if (end == bounds.end) anchors.filter { it.at < end } else anchors)
        else null
    } ?: return
    val first = scale.first
    val last = scale.last
    val format = uiFormat()
    val colors = tacitColors
    val strings = uiStrings()
    val label = strings.text(R.string.timeline_presence)
    val midnight = bounds.end
    val duration = Duration.between(first, last)
    val seconds = duration.seconds < 60
    val startLabel = format.clock(first.toEpochMilli(), seconds)
    val endLabel = if (last == midnight && format.lang == AppLang.ZH) "24:00" else format.clock(last.toEpochMilli(), seconds)
    val ticks = remember(first, last, zone) { dayTicks(first, last, zone) }
    val interactive = onJump != null && scale.points.size > 1
    val jump by rememberUpdatedState(onJump)
    var preview by remember(scale) { mutableStateOf<TimelineAnchor?>(null) }
    var selection by remember(scale) { mutableStateOf<Int?>(null) }
    val track = remember { RulerTrack() }
    val gestures = if (!interactive) Modifier else Modifier.pointerInput(scale) {
        val margin = 56.dp.toPx()
        awaitEachGesture {
            val down = awaitFirstDown()
            var dragging = false
            try {
                while (true) {
                    val event = awaitPointerEvent()
                    val change = event.changes.singleOrNull() ?: break
                    if (change.id != down.id || change.isConsumed) break
                    val delta = change.position - down.position
                    if (!dragging && delta.getDistance() > viewConfiguration.touchSlop) {
                        if (abs(delta.x) <= 1.4f * abs(delta.y)) break
                        dragging = true
                    }
                    if (dragging || !change.pressed) {
                        change.consume()
                        val index = if (change.position.y in -margin..(size.height + margin))
                            scale.nearestIndex(track.fraction(change.position.x)) else null
                        if (!change.pressed) {
                            if (index != null) {
                                selection = index
                                jump?.invoke(scale.points[index].key)
                            }
                            break
                        }
                        preview = index?.let(scale.points::get)
                    }
                }
            } finally {
                preview = null
            }
        }
    }
    val stamp = clockStyle.copy(fontSize = 12.sp, fontWeight = FontWeight.Normal)
    // Keep the accessible summary short even if the day contains hundreds of clips.
    val times = if (activity.all.size <= 1) "$startLabel–$endLabel" else
        strings.text(R.string.timeline_presence_periods, startLabel, endLabel, countLabel(activity.all.size))
    val selectionLabel = strings.text(R.string.timeline_jump)
    val selected = selection?.let { format.clock(scale.points[it].at.toEpochMilli(), seconds) }
    Layout(modifier = modifier.fillMaxWidth().then(gestures).clearAndSetSemantics {
        contentDescription = label
        stateDescription = selected?.let { "$it · $times" } ?: times
        if (interactive) {
            // Accessible increments go to actual records, never to an empty interval.
            val lastIndex = scale.points.lastIndex
            val index = selection ?: 0
            progressBarRangeInfo = ProgressBarRangeInfo((lastIndex - index).toFloat(), 0f..lastIndex.toFloat(), lastIndex - 1)
            setProgress(selectionLabel) { value ->
                if (!value.isFinite()) return@setProgress false
                val target = lastIndex - value.roundToInt().coerceIn(0, lastIndex)
                if (target == selection) false else {
                    selection = target
                    jump?.invoke(scale.points[target].key)
                    true
                }
            }
        } else role = Role.Image
    }, content = {
        Text(startLabel, style = stamp, color = colors.muted)
        Text(endLabel, style = stamp, color = colors.muted, textAlign = TextAlign.End)
        Spacer(Modifier.fillMaxWidth().height(24.dp).drawWithCache {
            val guide = Path()
            val hair = .75.dp.toPx().coerceAtLeast(1f) / 2
            val middle = size.height / 2
            guide.addRect(Rect(0f, middle - hair, size.width, middle + hair))
            for (tick in ticks) {
                if (!tick.major) continue
                val cx = (size.width * scale.fraction(tick.at)).toFloat()
                val half = 3.dp.toPx()
                if (cx < half || cx > size.width - half) continue
                guide.addRect(Rect(cx - hair, middle - half, cx + hair, middle + half))
            }
            // Even a sub-pixel gap contributes no ink. Count shared time only once, at primary strength.
            val width = size.width.roundToInt()
            val ink = dayCoverage(activity.all, first, last, width, markPitch = 3.dp.toPx())
            if (activity.all !== activity.primary) {
                // Pattern the union once so overlapping loud and quiet spans never interleave.
                val all = dayCoverage(activity.all, first, last, width)
                val primary = dayCoverage(activity.primary, first, last, width)
                for (i in ink.indices) if (all[i] > 0f) ink[i] *= .4f + .6f * primary[i] / all[i]
            }
            // Visible entry starts have their own lane. A two-second recording
            // remains findable without exaggerating its orange duration.
            val pins = Path()
            scale.forEachPin(size.width.toDouble() / density) { position ->
                val x = position.toFloat() * density
                pins.moveTo(x, middle - 7.dp.toPx())
                pins.lineTo(x, middle - 3.dp.toPx())
            }
            val thickness = 4.dp.toPx()
            val top = middle - thickness / 2
            onDrawBehind {
                drawPath(guide, colors.muted, alpha = .3f)
                drawPath(pins, colors.ink, alpha = .68f,
                    style = androidx.compose.ui.graphics.drawscope.Stroke(2.dp.toPx(), cap = StrokeCap.Round))
                // Coalesce runs of solid ink and runs of paper.
                var left = 0
                while (left < width) {
                    var right = left + 1
                    while (right < width && ink[right] == ink[left]) right++
                    if (ink[left] > 0f) drawRect(colors.accent, Offset(left.toFloat(), top),
                        Size((right - left).toFloat(), thickness), alpha = ink[left].coerceIn(0f, 1f))
                    left = right
                }
            }
        })
        preview?.let { point ->
            Text(format.clock(point.at.toEpochMilli(), seconds),
                Modifier.background(colors.ink, CircleShape).padding(horizontal = 10.dp, vertical = 4.dp),
                color = colors.paper, style = clockStyle.copy(fontSize = 15.sp, fontWeight = FontWeight.SemiBold))
            Spacer(Modifier.size(3.dp, 16.dp).background(colors.accent, CircleShape))
        }
    }) { children, constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val left = children[0].measure(loose)
        val right = children[1].measure(loose)
        val gap = 8.dp.roundToPx()
        val defaultInset = if (maxOf(startLabel.length, endLabel.length) > 5) MobileLayout.longRulerInset else MobileLayout.rulerInset
        val inset = maxOf(defaultInset.dp.roundToPx(), maxOf(left.width, right.width) + gap)
        val minimum = 72.dp.roundToPx()
        val width = constraints.constrainWidth(2 * inset + minimum)
        val inline = width >= 2 * inset + minimum
        val stacked = width < left.width + right.width + gap
        track.start = if (inline) inset else 0
        track.width = width - 2 * track.start
        val rail = children[2].measure(loose.copy(minWidth = track.width, maxWidth = track.width))
        val bubble = children.getOrNull(3)?.measure(loose)
        val cursor = children.getOrNull(4)?.measure(loose)
        val labelsHeight = if (stacked) left.height + right.height else maxOf(left.height, right.height)
        val contentHeight = if (inline) maxOf(labelsHeight, rail.height) else rail.height + labelsHeight
        val height = constraints.constrainHeight(maxOf(contentHeight, MobileLayout.rulerHeight.dp.roundToPx()))
        val offset = (height - contentHeight) / 2
        val center = if (inline) height / 2 else offset + rail.height / 2
        layout(width, height) {
            rail.place(track.start, center - rail.height / 2)
            left.place(0, if (inline) (height - left.height) / 2 else offset + rail.height)
            right.place(width - right.width, if (inline) (height - right.height) / 2 else height - offset - right.height)
            val point = preview
            if (bubble != null && cursor != null && point != null) {
                val x = track.start + (scale.fraction(point.at) * track.width).roundToInt()
                cursor.place(x - cursor.width / 2, center - cursor.height / 2)
                bubble.place((x - bubble.width / 2).coerceIn(0, width - bubble.width), center - bubble.height - gap)
            }
        }
    }
}

// The draw path and gesture coordinates share the measured insets, including
// when large text pushes the two labels below the strip.
private class RulerTrack {
    var start = 0
    var width = 0
    fun fraction(x: Float) = (x - start).toDouble() / width.coerceAtLeast(1)
}
