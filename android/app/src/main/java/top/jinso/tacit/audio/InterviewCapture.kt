package top.jinso.tacit.audio

import android.os.SystemClock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.UUID

internal const val INTERVIEW_LIMIT_MINUTES = 60

/** One explicit, bounded take on an already authorized daily microphone. Never persisted as
 * a mode to resume. Only the immutable decision for each checked block goes to its journal. */
internal data class Interview(
    val id: String, val generation: Long, val until: Long, val keep: Boolean,
)

internal class InterviewCapture(private val elapsed: () -> Long = SystemClock::elapsedRealtime) {
    private val requested = MutableStateFlow<Interview?>(null)
    val state = requested.asStateFlow()
    private var daily: Long? = null

    enum class Boundary { CONTINUE, REOPEN, INTERRUPT }

    /** Called before any samples from a read are appended. A take can never start by
     * relabelling the current buffer. A blocked input cancels even a pending request. */
    @Synchronized fun afterRead(generation: Long, input: Interview?, blocked: Boolean): Boundary {
        if (blocked) {
            interrupt(generation)
            return if (input == null) Boundary.CONTINUE else Boundary.INTERRUPT
        }
        if (input != current(generation)) return Boundary.REOPEN
        if (input == null) daily = generation
        return Boundary.CONTINUE
    }

    /** Capture was interrupted, including while switching to a new input. A retry is always daily. */
    @Synchronized fun interrupt(generation: Long) {
        if (daily == generation) daily = null
        if (requested.value?.generation == generation) requested.value = null
    }

    @Synchronized fun start(generation: Long, keep: Boolean): Boolean {
        if (daily != generation || requested.value != null) return false
        requested.value = Interview(UUID.randomUUID().toString(), generation,
            elapsed() + INTERVIEW_LIMIT_MINUTES * 60_000L, keep)
        daily = null
        return true
    }

    @Synchronized fun end(id: String) {
        if (requested.value?.id == id) requested.value = null
    }

    fun current(generation: Long): Interview? {
        val take = requested.value?.takeIf { it.generation == generation } ?: return null
        if (elapsed() < take.until) return take
        end(take.id)
        return null
    }
}
