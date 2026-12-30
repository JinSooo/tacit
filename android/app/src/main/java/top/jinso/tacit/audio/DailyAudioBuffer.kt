package top.jinso.tacit.audio

import java.util.UUID
import kotlin.math.sqrt

/** Shorter blocks would multiply the saved files and records while someone reads along in a lively talk. */
private const val MIN_WATCHED_SAMPLES = 10 * SAMPLE_RATE
private const val LEVEL_SAMPLES = SAMPLE_RATE / 10
private const val QUIET_LEVELS = 12
private const val MIN_SOUND_LEVEL = 100.0

/** Even a tiny tail can finish earlier speech. Only new daily blocks can be checked for quiet replies. */
internal fun keepDailyBlock(samples: Int, firstFrame: Long, reviewQuietReplies: Boolean): Boolean = when {
    samples <= 0 -> false
    firstFrame > 0 -> true
    reviewQuietReplies -> AudioPolicy.canTag(samples)
    else -> samples >= MIN_VOICE_SAMPLES
}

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
    private val levels = DoubleArray(pcm.size / LEVEL_SAMPLES)
    private var levelOffset = 0
    private var levelCount = 0
    private var run: String? = null
    private var firstFrame = 0L
    private var used = 0
    private var verified = 0
    private var start = 0L
    val remaining get() = pcm.size - used
    val full get() = remaining == 0

    fun append(block: ShortArray, count: Int, end: Long) {
        require(count in 1..remaining)
        if (run == null) {
            start = end - count * 1000L / SAMPLE_RATE
            run = UUID.randomUUID().toString().also(begin)
        }
        block.copyInto(pcm, used, 0, count)
        used += count
    }

    /** [watched]: Tacit is on screen, so a pause closes the block instead of leaving the words until it is full. */
    fun checkpoint(watched: Boolean = false) {
        if (used == verified) return
        verified = used
        protect(pcm, verified, start, checkNotNull(run), firstFrame)
        if (full) save(pcm, start, checkNotNull(run), firstFrame, false)
        else {
            if (!watched || !paused()) return
            val block = pcm.copyOf(used)
            try { save(block, start, checkNotNull(run), firstFrame, false) } finally { block.fill(0) }
        }
        firstFrame += used
        start += used * 1000L / SAMPLE_RATE
        reset()
    }

    /**
     * At least half a second of sound, then over a second at a third of its loudness or less. A wrong guess only
     * moves the boundary: speech that runs across it is joined the same way as across a full block.
     */
    private fun paused(): Boolean {
        // Deleting one sentence needs every block to start on a whole millisecond.
        if (used < MIN_WATCHED_SAMPLES || used % (SAMPLE_RATE / 1000) != 0) return false
        // Windows are anchored at the verified end. Reuse complete windows only
        // while short reads haven't shifted the grid within this block.
        val offset = used % LEVEL_SAMPLES
        if (levelOffset != offset) {
            levelOffset = offset
            levelCount = 0
        }
        while (levelCount < used / LEVEL_SAMPLES) {
            val from = offset + levelCount * LEVEL_SAMPLES
            var sum = 0.0
            for (i in from until from + LEVEL_SAMPLES) sum += pcm[i].toDouble() * pcm[i]
            levels[levelCount++] = sqrt(sum / LEVEL_SAMPLES)
        }
        var quiet = 0.0
        for (i in levelCount - QUIET_LEVELS until levelCount) quiet = maxOf(quiet, levels[i])
        val threshold = maxOf(MIN_SOUND_LEVEL, quiet * 3)
        // The fifth loudest window meets the threshold iff five windows do.
        var needed = MIN_VOICE_SAMPLES / LEVEL_SAMPLES
        for (i in 0 until levelCount) if (levels[i] >= threshold && --needed == 0) return true
        return false
    }

    fun interrupt() = close(verified)
    fun finish() = close(used)
    fun discard() = close(0)

    private fun close(count: Int) {
        val id = run ?: return
        try {
            if (keepDailyBlock(count, firstFrame, reviewQuietReplies = true)) {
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
        levels.fill(0.0)
        levelCount = 0
        used = 0
        verified = 0
    }
}
