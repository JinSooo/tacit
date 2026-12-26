package top.jinso.tacit.audio

import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executor
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.Semaphore
import java.util.concurrent.atomic.AtomicBoolean

/** The rest of an utterance lives at the start of the next encrypted PCM file. */
internal data class AudioContinuation(val clipId: String, val samples: Int) {
    fun json() = JSONObject().put("clipId", clipId).put("samples", samples)
}

internal fun JSONObject.audioContinuation(key: String = "nextAudio"): AudioContinuation? =
    optJSONObject(key)?.let { AudioContinuation(it.getString("clipId"), it.getInt("samples")) }

internal fun continuousAudio(first: JSONObject, second: JSONObject): Boolean =
    first.optString("captureRun").let { it.isNotEmpty() && it == second.optString("captureRun") } &&
        first.optString("dailySession") == second.optString("dailySession") &&
        first.optString("meeting") == second.optString("meeting") &&
        first.automaticCall() == second.automaticCall() &&
        first.audioEnd() == second.getLong("start")

internal fun JSONObject.spokenSamples(): Int = getInt("length") + (audioContinuation()?.samples ?: 0)

internal fun JSONObject.audioClipId(): String = getString("id")

internal fun validContinuation(owner: JSONObject, row: JSONObject, next: JSONObject): Boolean {
    val tail = row.audioContinuation() ?: return false
    return next.audioClipId() == tail.clipId && continuousAudio(owner, next) &&
        row.getInt("start") + row.getInt("length") == owner.getInt("samples") &&
        tail.samples in 1..next.getInt("samples") &&
        next.audioContinuation("previousAudio") == AudioContinuation(owner.audioClipId(), tail.samples)
}

internal fun retainedContinuation(owner: JSONObject, row: JSONObject, clips: Map<String, JSONObject>,
    exists: (String) -> Boolean): AudioContinuation? {
    val tail = row.audioContinuation() ?: return null
    val next = clips[tail.clipId] ?: return null
    return tail.takeIf { exists(tail.clipId) && validContinuation(owner, row, next) }
}

/** The user's own sentence, recognized while its conversation waits to be transcribed ([AudioProcessor.draftOwnWords]). */
private const val OWN_TEXT = "ownText"
private const val OWN_TEXT_TAIL = "ownTextTail"

internal fun JSONObject.ownText(): String? = if (has(OWN_TEXT)) getString(OWN_TEXT) else null

/** The next file, when the draft holds words spoken in it. */
internal fun JSONObject.ownTextTail(): String? = audioContinuation()?.clipId.takeIf { optBoolean(OWN_TEXT_TAIL) }

internal fun JSONObject.putOwnText(text: String, withTail: Boolean) {
    put(OWN_TEXT, text)
    if (withTail) put(OWN_TEXT_TAIL, true) else remove(OWN_TEXT_TAIL)
}

internal fun JSONObject.dropOwnText() {
    remove(OWN_TEXT)
    remove(OWN_TEXT_TAIL)
}

/** A staged prefix remains consumed after its owner is lost, but never replaces missing PCM. */
internal fun JSONObject.continuationOwner(clips: Map<String, JSONObject>): JSONObject? {
    val previous = audioContinuation("previousAudio") ?: return null
    val owner = clips[previous.clipId] ?: return null
    return owner.takeIf {
        it.getJSONArray("utterances").objects().any { row -> validContinuation(it, row, this) }
    }
}

/** Caller holds the audio lock and has verified every range is still retained. */
internal fun AudioStore.joinAudio(primary: FloatArray, from: Int, until: Int, tail: AudioContinuation?): FloatArray {
    require(from in 0 until primary.size && until in (from + 1)..primary.size)
    if (tail == null) return primary.copyOfRange(from, until)
    val next = pcm(tail.clipId)
    return try {
        require(tail.samples in 1..next.size)
        FloatArray(until - from + tail.samples).also {
            primary.copyInto(it, 0, from, until)
            next.copyInto(it, until - from, 0, tail.samples)
        }
    } finally { next.fill(0f) }
}

internal fun audioTailDeadline(clip: JSONObject, activeRun: String?, elapsed: Long): Long? {
    if (activeRun == null || clip.optString("captureRun") != activeRun || !clip.has("captureElapsed")) return null
    // One file's capture time plus a small allowance for the native read and encrypted write.
    val deadline = clip.getLong("captureElapsed") + AUDIO_TAIL_WAIT_MS
    return deadline.takeIf { elapsed < it }
}

private const val AUDIO_TAIL_WAIT_MS = (AUDIO_CLIP_SECONDS + 1) * 1000L

/**
 * A restart retires the old recorder, not its queued writes. Clearing audio invalidates both.
 * The conversation boundary survives a transient input loss but never spans a confirmed call.
 */
internal data class CaptureSession(
    val generation: Long = 0,
    val discardEpoch: Long = 0,
    val dailyId: String = UUID.randomUUID().toString(),
) {
    fun next(discard: Boolean = false) = CaptureSession(generation + 1, if (discard) discardEpoch + 1 else discardEpoch)
    fun separateCall() = copy(dailyId = UUID.randomUUID().toString())
}

/** Capture announces the successor before submitting its save to the processing worker. */
internal class PendingAudioWrites(maxClips: Int = 12) {
    private data class Capture(val run: String, val start: Long, val generation: Long)
    private val writes = HashMap<Capture, Long?>()

    private val saves = ConcurrentLinkedQueue<FutureTask<Unit>>()
    // Each reservation covers one active or queued block of up to 30 seconds (960,000 PCM bytes).
    private val capacity = Semaphore(maxClips)
    @Volatile private var deleted = emptyList<LongRange>()

    val hasPendingWrites get() = synchronized(this) { writes.isNotEmpty() }
    val hasCapacity get() = capacity.availablePermits() > 0

    inner class Reservation : AutoCloseable {
        private val released = AtomicBoolean()
        override fun close() {
            if (released.compareAndSet(false, true)) capacity.release()
        }
    }

    fun reserve(): Reservation? = if (capacity.tryAcquire()) Reservation() else null

    /** Keep disjoint requests separate. A delayed save can still belong to an earlier deletion. */
    @Synchronized fun forget(from: Long, until: Long) {
        if (from >= until) return
        val (overlap, others) = deleted.partition { it.first <= until && it.last >= from }
        val start = minOf(from, overlap.minOfOrNull { it.first } ?: from)
        val end = maxOf(until, overlap.maxOfOrNull { it.last } ?: until)
        deleted = others + listOf(start..end)
    }

    fun isForgotten(start: Long, end: Long) = deleted.any { start < it.last && end > it.first }

    // Both entry points run on the same serial worker. During a long drain we can save the PCM
    // early, but must retain the successor marker until its original turn: the in-flight drain
    // cannot see a new file in its snapshot. FutureTask drops the capture closure once run.
    fun saveOne() { saves.poll()?.run() }

    /** The worker must own its copy until the save finishes, even across a normal stop/start. */
    fun enqueuePcm(worker: Executor, run: String, start: Long, pcm: ShortArray,
        captured: CaptureSession, current: () -> CaptureSession, afterWrite: () -> Unit,
        reservation: Reservation, save: (ShortArray) -> Unit) {
        val copy = try {
            require(pcm.size in 1..SAMPLE_RATE * AUDIO_CLIP_SECONDS)
            pcm.copyOf()
        } catch (error: Throwable) {
            reservation.close()
            throw error
        }
        fun release() {
            copy.fill(0)
            reservation.close()
        }
        enqueue(worker, run, start, captured.discardEpoch, afterWrite, onRejected = ::release) {
            try {
                if (captured.discardEpoch == current().discardEpoch) save(copy)
            } finally {
                release()
            }
        }
    }

    fun enqueue(worker: Executor, run: String, start: Long, generation: Long, afterWrite: () -> Unit,
        onRejected: () -> Unit = {}, save: () -> Unit) {
        queued(run, start, generation)
        val task = FutureTask(save)
        saves.add(task)
        try {
            worker.execute {
                if (saves.remove(task)) task.run()
                completed(run, start, generation)
                afterWrite()
            }
        } catch (error: RejectedExecutionException) {
            // The drain may already own this task through saveOne().
            if (saves.remove(task)) onRejected()
            completed(run, start, generation)
            throw error
        }
    }

    @Synchronized fun queued(run: String, start: Long, generation: Long) {
        writes[Capture(run, start, generation)] = null
    }

    @Synchronized fun completed(run: String, start: Long, generation: Long) {
        writes.remove(Capture(run, start, generation))
    }

    @Synchronized fun deadline(clip: JSONObject, activeRun: String?, generation: Long, elapsed: Long): Long? {
        val captureDeadline = audioTailDeadline(clip, activeRun, elapsed)
        if (captureDeadline != null) return captureDeadline
        val run = clip.optString("captureRun")
        if (run.isEmpty()) return null
        val successor = Capture(run, clip.audioEnd(), generation)
        if (successor !in writes) return null
        // A busy drain may first notice the queued write well past the capture deadline. Give the
        // writer one bounded window from that observation, even if this run has since stopped.
        val writeDeadline = writes[successor] ?: (elapsed + AUDIO_TAIL_WAIT_MS).also { writes[successor] = it }
        return writeDeadline.takeIf { elapsed < it }
    }
}
