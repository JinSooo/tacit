package top.jinso.tacit.audio

import android.content.Context
import android.os.SystemClock
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp

/** Runs independently of PCM maintenance. The encrypted cache and model archive are
 * self-checkpointing. A failed model conversion must not block cache compaction. */
class OfflineStorageWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val app = applicationContext as TacitApp
        val audio = AudioRuntime.get(app)
        val until = SystemClock.elapsedRealtime() + 6 * 60_000L
        fun active() = isActive && SystemClock.elapsedRealtime() < until
        var failures = 0
        try {
            val dir = audio.models.current()
            if (dir != null && !audio.modelPreparation.value.busy && !audio.packing.legacy) {
                val saved = PackedSpeechModels.compact(app, dir) {
                    active() && !audio.packing.legacy && !audio.modelPreparation.value.busy
                }
                if (saved > 0) revision.update { it + 1 }
                Log.i(TAG, "Models savedBytes=$saved")
            }
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            failures++
            Log.w(TAG, "Model compression deferred: ${e.javaClass.simpleName}")
        }
        try {
            val before = app.sync.timelineCacheUsage().bytes
            val finished = app.sync.compactTimelineCache(::active)
            val after = app.sync.timelineCacheUsage().bytes
            if (after != before) revision.update { it + 1 }
            Log.i(TAG, "Cache finished=$finished before=$before after=$after")
            if (!finished) return@withContext Result.retry()
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            failures++
            Log.w(TAG, "Cache compression deferred: ${e.javaClass.simpleName}")
        }
        if (failures > 0 && runAttemptCount < 2) Result.retry() else Result.success()
    }

    internal companion object {
        private const val TAG = "TacitStorage"
        private val revision = MutableStateFlow(0L)
        val changes = revision.asStateFlow()
    }
}
