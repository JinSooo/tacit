package top.jinso.tacit.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.AudioPolicy
import java.time.LocalDate

internal data class ExpiringRecording(val start: Long, val deadline: Long, val day: LocalDate?)

internal data class AudioExpirations(
    val first: ExpiringRecording?,
    val deadlines: Map<String, Long>,
    val nextChange: Long?,
)

/** Warn about the first retained file, even when leading silence puts its first words on the next day. */
internal fun audioExpirations(
    byDay: Map<LocalDate, List<AudioConversationRow>>,
    unprocessed: Long?, days: Int, now: Long,
): AudioExpirations {
    if (days <= 0) return AudioExpirations(null, emptyMap(), null)
    val deadlines = mutableMapOf<String, Long>()
    var first: ExpiringRecording? = null
    var next = Long.MAX_VALUE
    // A one-day retention setting should not make every new recording urgent immediately.
    val warningWindow = if (days == 1) 6 * 3_600_000L else 86_400_000L
    fun consider(captured: Long, display: Long, day: LocalDate?, id: String?, important: Boolean) {
        val deadline = AudioPolicy.expiresAt(captured, days) ?: return
        if (deadline <= now) return
        val warnAt = deadline - warningWindow
        next = minOf(next, if (now < warnAt) warnAt else deadline)
        if (now < warnAt) return
        if (id != null) deadlines[id] = deadline
        if (important && deadline < (first?.deadline ?: Long.MAX_VALUE)) first = ExpiringRecording(display, deadline, day)
    }
    for ((day, rows) in byDay) for (row in rows) {
        val info = row.untranscribedInfo ?: continue
        if (info.kept) continue
        consider(info.firstCapture, row.untranscribedStart ?: row.start, day, row.conversationId, info.important)
    }
    if (unprocessed != null) consider(unprocessed, unprocessed, null, null, true)
    return AudioExpirations(first, deadlines, next.takeUnless { it == Long.MAX_VALUE })
}

/** No polling or background alarm. Reschedule on clock changes, resume, and a changed retention setting. */
@Composable
internal fun rememberAudioExpirations(
    audio: AudioController, byDay: Map<LocalDate, List<AudioConversationRow>>, unprocessed: Long?,
    days: Int, clock: TimelineClock, resumed: Int,
): AudioExpirations {
    var refresh by remember(clock, resumed) { mutableLongStateOf(0L) }
    val schedule = remember(byDay, unprocessed, days, clock, resumed, refresh) {
        audioExpirations(byDay, unprocessed, days, System.currentTimeMillis())
    }
    LaunchedEffect(schedule.nextChange, clock, resumed) {
        val at = schedule.nextChange ?: return@LaunchedEffect
        delay((at - System.currentTimeMillis()).coerceAtLeast(1))
        refresh++
        if (at in schedule.deadlines.values || schedule.first?.deadline == at) audio.refreshRetainedAudio()
    }
    return schedule
}
