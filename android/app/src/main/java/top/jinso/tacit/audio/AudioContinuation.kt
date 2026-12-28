package top.jinso.tacit.audio

import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executor
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException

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

/** A cached response must reuse its pinned receipt. Only LIVE retires the upgrade guard. */
internal enum class AudioPoll { LIVE, LEGACY, CACHED }

/** Whole clips are selected by their start. A live clip restarts at first receipt on the phone. */
internal class AudioPurge(requested: Long, val receivedAt: Long, uncertain: Boolean = false) {
    val verifyBefore = minOf(requested, receivedAt)
    // An old direct delivery can precede even the send time of a cached mailbox request.
    // Its first receipt is unknowable. Hold export and ACK, without granting erasure.
    val before: Long? = verifyBefore.takeUnless { uncertain }
}

/** First sample at or after the exclusive end of a deletion. */
internal fun samplesThrough(start: Long, until: Long, count: Int): Int = when {
    until <= start -> 0
    until >= start + AUDIO_CLIP_SECONDS * 1000L -> count
    else -> minOf(count, ((until - start) * SAMPLE_RATE / 1000L).toInt())
}

/** Capture announces the successor before submitting its save to the processing worker. */
internal class PendingAudioWrites(private val maxClips: Int = 12) {
    private data class Capture(val run: String, val start: Long, val generation: Long)
    private val writes = HashMap<Capture, Long?>()

    private val saves = ConcurrentLinkedQueue<FutureTask<Unit>>()
    // Each reservation covers one active or queued block of up to 30 seconds (960,000 PCM bytes).
    private val reservations = HashMap<Reservation, Long>()
    private data class Deletion(val from: Long, val before: Long, val resumeAt: Long)
    @Volatile private var deleted = emptyList<Deletion>()
    private var queuedDeletions = 0
    private var deferredDrain: (() -> Unit)? = null

    // Serial worker only. Do not copy or release a pending block while the result of
    // clear-all is unknown. The existing reservations bound this queue as well.
    private var checkClear: (() -> Unit)? = null
    private val waitingForClear = ArrayDeque<() -> Unit>()

    fun waitForClear(check: () -> Unit) { checkClear = check }

    fun clearResolved() {
        checkClear = null
        while (waitingForClear.isNotEmpty()) waitingForClear.removeFirst().invoke()
    }

    /** Called on the serial worker. A synchronous probe may already have run [resume] on return. */
    fun deferForClear(resume: () -> Unit): Boolean {
        val check = checkClear ?: return false
        waitingForClear.addLast(resume)
        if (waitingForClear.size == 1) check()
        return true
    }

    /** Call outcomes and pause notices depend on the same decision as their preceding PCM.
     * Keep failures inside their own future so one bad notice cannot strand later recordings. */
    fun afterSaves(worker: Executor, action: () -> Unit): CompletableFuture<Unit> =
        CompletableFuture.supplyAsync(action) { task ->
            worker.execute { if (!deferForClear(task::run)) task.run() }
        }

    val hasPendingWrites get() = synchronized(this) { writes.isNotEmpty() }
    val hasCapacity get() = synchronized(reservations) { reservations.size < maxClips }
    val hasQueuedDeletion get() = synchronized(this) { queuedDeletions > 0 }

    inner class Reservation : AutoCloseable {
        override fun close() {
            synchronized(reservations) { reservations.remove(this) }
        }
    }

    fun reserve(start: Long = Long.MIN_VALUE): Reservation? = synchronized(reservations) {
        if (reservations.size >= maxClips) null else Reservation().also { reservations[it] = start }
    }

    /** A microphone or call may still own a block that is not in the file index yet. */
    fun hasCaptureBefore(until: Long): Boolean =
        synchronized(reservations) { reservations.values.any { it < until } } ||
            synchronized(this) { writes.keys.any { it.start < until } }

    fun forget(from: Long, until: Long) = remember(Deletion(from, until, until))

    fun forgetBefore(purge: AudioPurge) {
        purge.before?.let { remember(Deletion(Long.MIN_VALUE, it, purge.receivedAt)) }
    }

    @Synchronized private fun remember(cut: Deletion) {
        // A replay must not move the recording boundary forward. Keep disjoint requests separate.
        if (cut.from >= cut.before || deleted.any { it.from <= cut.from && it.before >= cut.before }) return
        deleted = deleted.filterNot { it.from >= cut.from && it.resumeAt <= cut.before } + cut
    }

    private fun retainedStart(start: Long, end: Long): Long {
        var kept = start
        // A later request sees the same start as the journal after an earlier cut.
        for (cut in deleted) if (kept < cut.before && end > cut.from) kept = cut.resumeAt
        return kept
    }

    fun isForgotten(start: Long, end: Long) = retainedStart(start, end) > start

    fun samplesToSkip(start: Long, count: Int): Int {
        val end = start + (count * 1000L + SAMPLE_RATE - 1) / SAMPLE_RATE
        return samplesThrough(start, retainedStart(start, end), count)
    }

    // A drain cannot save a crossing block early or hold the worker while these saves are fenced.
    @Synchronized fun <T> queueDeletion(submit: (Long) -> CompletableFuture<T>): CompletableFuture<T> {
        queuedDeletions++
        return runAudioDeletion(onFinished = ::deletionFinished) {
            submit(System.currentTimeMillis())
        }
    }

    @Synchronized fun deferDrain(resume: () -> Unit): Boolean {
        if (queuedDeletions == 0) return false
        deferredDrain = resume
        return true
    }

    private fun deletionFinished() {
        val resume = synchronized(this) {
            if (--queuedDeletions != 0) return
            deferredDrain.also { deferredDrain = null }
        }
        // Enqueue behind captured blocks, even if the deletion failed or its caller stopped waiting.
        resume?.invoke()
    }

    // Both entry points run on the same serial worker. During a long drain we can save the PCM
    // early, but must retain the successor marker until its original turn: the in-flight drain
    // cannot see a new file in its snapshot. FutureTask drops the capture closure once run.
    fun saveOne() {
        if (checkClear != null) return
        val next = synchronized(this) { if (queuedDeletions == 0) saves.poll() else null }
        next?.run()
    }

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
            afterSaves(worker) {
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
