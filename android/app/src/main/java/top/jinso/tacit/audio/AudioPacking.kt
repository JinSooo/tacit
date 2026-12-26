package top.jinso.tacit.audio

import android.content.Context
import android.os.SystemClock
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.Collections
import java.util.WeakHashMap

/** WorkManager stops this worker on unplug. Leave time to finish the current atomic replacement.
 * On retry the files themselves are the checkpoint, including after a crash or upgrade. */
class AudioPackingWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val until = SystemClock.elapsedRealtime() + 6 * 60_000L
        try {
            val finished = AudioController(applicationContext).packing.compact {
                isActive && SystemClock.elapsedRealtime() < until
            }
            if (finished) Result.success() else Result.retry()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            if (runAttemptCount < 3) Result.retry() else Result.failure()
        }
    }
}

internal enum class RestorePhase { LOADING, NORMAL, RESTORING, INCOMPLETE, SPACE, READY }
internal data class AudioRestore(val phase: RestorePhase, val checked: Int = 0, val total: Int = 0)

/** A failed transcript still protects against deletion, but has no worker reading the samples. */
internal fun protectedConversations(statuses: Map<String, ManualTranscriptionStatus>, deleting: Set<String>,
                                    forPacking: Boolean): Set<String> =
    (if (forPacking) statuses.filterValues { it != ManualTranscriptionStatus.FAILED } else statuses).keys + deleting

internal class AudioPacking(
    private val store: EncryptedAudioStore,
    private val lock: Any,
    private val initialize: () -> Unit,
    private val changed: () -> Unit,
    private val queued: () -> Boolean,
    private val restoreModels: () -> Unit = {},
    private val protection: () -> AudioCleanupProtection,
) {
    private val files = store.formats
    val legacy get() = files.legacy
    // Keep no persistent list of clip identifiers. A live index row is enough
    // to remember that we already tried a block that doesn't shrink further.
    private val attempted = Collections.synchronizedMap(WeakHashMap<JSONObject, Boolean>())
    private val state = MutableStateFlow(AudioRestore(RestorePhase.LOADING))
    val status = state.asStateFlow()

    suspend fun load() = withContext(Dispatchers.IO) {
        if (state.value.phase == RestorePhase.LOADING) synchronized(lock) {
            if (state.value.phase == RestorePhase.LOADING)
                state.value = AudioRestore(if (files.legacy) RestorePhase.INCOMPLETE else RestorePhase.NORMAL)
        }
    }

    /** No timer on the recording thread. A small burst yields to foreground and capture I/O. */
    suspend fun compact(keepGoing: () -> Boolean): Boolean {
        if (files.legacy) return true
        initialize()
        val clips = synchronized(lock) { store.clips() }
        var converted = 0
        var savedBytes = 0L
        var failed = 0
        var finished = false
        var batch = 0
        try {
            for (clip in clips) {
                currentCoroutineContext().ensureActive()
                if (attempted.containsKey(clip)) continue
                if (files.legacy) break
                if (!keepGoing()) return false
                if (queued()) delay(500)
                if (queued()) return false
                try {
                    val id = clip.audioClipId()
                    val version = files.format(id)
                    if (version == 3 || version == PackedPcm.ARCHIVE) continue
                    val saved = files.rewrite(lock, id, clip.getInt("samples"), restore = false,
                        cutCapable = clip.has("cutFirst"), allowed = {
                            !queued() && !protection().blocks(clip) && keepGoing()
                        })
                    if (saved > 0) { converted++; savedBytes += saved }
                    if (saved == 0L || version != PackedPcm.FLAC && files.format(id) == PackedPcm.FLAC)
                        attempted[clip] = true
                } catch (_: AudioFileFormats.SpaceRequired) {
                    failed++
                    break
                } catch (_: AudioFileFormats.Deferred) {
                    if (!keepGoing()) return false
                    continue
                } catch (_: AudioProcessingUnavailable) {
                    // Key or native runtime unavailable. Retrying every clip would only burn power.
                    return false
                } catch (_: Exception) {
                    // An unreadable or concurrently expired clip must not block the remaining recordings.
                    failed++
                    continue
                }
                if (++batch == 12) { batch = 0; delay(500) }
            }
            finished = true
            return true
        } finally {
            if (converted > 0) changed()
            // One aggregate per charging slice. Never log clip IDs, times, paths or speech.
            android.util.Log.i("TacitAudio", "Lossless packing finished=$finished converted=$converted savedBytes=$savedBytes failed=$failed")
        }
    }

    /** A user explicitly starts this pass. Leaving the page or losing power is safe: the mode marker
     * persists and a retry resumes by checking all files. Never report success from a partial pass. */
    suspend fun restore() = withContext(Dispatchers.IO) {
        initialize()
        synchronized(lock) {
            if (state.value.phase == RestorePhase.RESTORING) return@withContext
            try { files.setLegacy(true) }
            catch (error: Exception) {
                state.value = AudioRestore(if (files.legacy) RestorePhase.INCOMPLETE else RestorePhase.NORMAL)
                throw error
            }
            state.value = AudioRestore(RestorePhase.RESTORING)
        }
        var outcome = RestorePhase.INCOMPLETE
        try {
            restoreModels()
            val clips = synchronized(lock) {
                check(!queued())
                store.discardUncommittedPcm()
                store.clips().associateBy { it.audioClipId() }
            }
            val ids = files.inventory()
            state.value = AudioRestore(RestorePhase.RESTORING, 0, ids.size)
            for ((i, id) in ids.withIndex()) {
                currentCoroutineContext().ensureActive()
                val clip = clips[id]
                // Authenticate v1/v2 too: a damaged format byte could otherwise look like
                // a completed rollback. Existing raw files are checked without rewriting them.
                files.rewrite(lock, id, clip?.getInt("samples"), restore = true,
                    cutCapable = clip?.has("cutFirst") == true, allowed = {
                        !queued() && (clip == null || !protection().blocks(clip))
                    })
                if ((i + 1) % 12 == 0) {
                    state.value = AudioRestore(RestorePhase.RESTORING, i + 1, ids.size)
                    delay(40)
                }
            }
            // Include any concurrent imports, expired clips and pending cut files in the final check.
            check(files.inventory().none(files::packed))
            outcome = RestorePhase.READY
        } catch (error: CancellationException) {
            throw error
        } catch (_: AudioFileFormats.SpaceRequired) {
            outcome = RestorePhase.SPACE
        } catch (_: Exception) {
            outcome = RestorePhase.INCOMPLETE
        } finally {
            state.value = AudioRestore(outcome)
            changed()
        }
    }

    suspend fun resumePacking() = withContext(Dispatchers.IO) {
        initialize()
        synchronized(lock) {
            check(state.value.phase != RestorePhase.RESTORING)
            attempted.clear()
            try { files.setLegacy(false) }
            finally { if (!files.legacy) state.value = AudioRestore(RestorePhase.NORMAL) }
        }
    }
}
