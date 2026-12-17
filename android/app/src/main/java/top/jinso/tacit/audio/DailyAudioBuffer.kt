package top.jinso.tacit.audio

import java.util.UUID

/**
 * A read is tentative until the next output and microphone check. Even a full 30-second
 * block must pass that check before being queued. An interruption keeps only the verified
 * prefix. The writer takes its own copy synchronously, so these arrays can be wiped.
 */
internal class DailyAudioBuffer(
    private val begin: (String) -> Unit,
    private val save: (ShortArray, Long, String, Long, Boolean) -> Unit,
    private val finished: (String) -> Unit,
    private val protect: (ShortArray, Int, Long, String, Long) -> Unit = { _, _, _, _, _ -> },
    private val cancel: () -> Unit = {},
) {
    private val pcm = ShortArray(SAMPLE_RATE * AUDIO_CLIP_SECONDS)
    private var run: String? = null
    private var firstFrame = 0L
    private var used = 0
    private var verified = 0
    private var start = 0L
    val remaining get() = pcm.size - used
    val full get() = remaining == 0
    fun overlaps(deleted: (Long, Long) -> Boolean, until: Long) = run != null && deleted(start, until)

    fun append(block: ShortArray, count: Int, end: Long) {
        require(count in 1..remaining)
        if (run == null) {
            start = end - count * 1000L / SAMPLE_RATE
            run = UUID.randomUUID().toString().also(begin)
        }
        block.copyInto(pcm, used, 0, count)
        used += count
    }

    fun checkpoint() {
        if (used == verified) return
        verified = used
        protect(pcm, verified, start, checkNotNull(run), firstFrame)
        if (!full) return
        save(pcm, start, checkNotNull(run), firstFrame, false)
        firstFrame += used
        start += used * 1000L / SAMPLE_RATE
        reset()
    }

    fun interrupt() = close(verified)
    fun finish() = close(used)
    fun discard() = close(0)

    private fun close(count: Int) {
        val id = run ?: return
        try {
            // Even a very short tail may complete an utterance in the previous file.
            if (count > 0 && (count >= MIN_VOICE_SAMPLES || firstFrame > 0)) {
                val tail = pcm.copyOf(count)
                try { save(tail, start, id, firstFrame, true) } finally { tail.fill(0) }
            } else cancel()
        } finally {
            reset()
            run = null
            firstFrame = 0
            finished(id)
        }
    }

    private fun reset() {
        pcm.fill(0, 0, used)
        used = 0
        verified = 0
    }
}
