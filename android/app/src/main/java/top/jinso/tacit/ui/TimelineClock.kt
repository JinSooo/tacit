package top.jinso.tacit.ui

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import kotlinx.coroutines.delay
import top.jinso.tacit.sync.TimelineDay
import top.jinso.tacit.sync.timelineRange
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

internal data class TimelineClock(val now: Instant = Instant.now(), val zone: ZoneId = ZoneId.systemDefault()) {
    val today: LocalDate = now.atZone(zone).toLocalDate()

    fun selectedDay(selected: LocalDate?): LocalDate = selected?.coerceAtMost(today) ?: today

    fun nextChange(days: Collection<TimelineDay>): Instant {
        val midnight = today.timelineRange(zone).end
        return days.asSequence().filter { it.drafts.isNotEmpty() }.mapNotNull { it.draftRange }
            .flatMap { sequenceOf(it.start, it.end) }.filter { it > now }.minOrNull()?.coerceAtMost(midnight) ?: midnight
    }
}

@Composable
internal fun rememberTimelineClock(resumed: Int, days: Map<LocalDate, TimelineDay>): TimelineClock {
    val context = LocalContext.current
    var clockChanged by remember { mutableIntStateOf(0) }
    DisposableEffect(context) {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) { clockChanged++ }
        }
        val changes = IntentFilter().apply {
            addAction(Intent.ACTION_TIMEZONE_CHANGED)
            addAction(Intent.ACTION_TIME_CHANGED)
            addAction(Intent.ACTION_DATE_CHANGED)
        }
        ContextCompat.registerReceiver(context, receiver, changes, ContextCompat.RECEIVER_NOT_EXPORTED)
        onDispose { context.unregisterReceiver(receiver) }
    }
    val clock = remember(resumed, days, clockChanged) { TimelineClock() }
    LaunchedEffect(clock) {
        delay((clock.nextChange(days.values).toEpochMilli() - System.currentTimeMillis()).coerceAtLeast(1))
        clockChanged++
    }
    return clock
}
