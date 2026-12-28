package top.jinso.tacit.audio

import android.system.ErrnoException
import androidx.annotation.StringRes
import org.json.JSONObject
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.ProviderException
import java.util.concurrent.CancellationException
import java.util.concurrent.TimeoutException

private const val MAX_AUDIO_FAILURES = 3
internal const val AUDIO_FAILURES = "processingFailures"
internal const val AUDIO_LAST_ATTEMPT = "lastProcessingAttemptAt"
internal const val AUDIO_RETRY_REQUESTED = "processingRetryRequested"

internal fun JSONObject.audioRetryExhausted(): Boolean = optInt(AUDIO_FAILURES) >= MAX_AUDIO_FAILURES
internal fun JSONObject.canAttemptAudio(): Boolean = !audioRetryExhausted() || optBoolean(AUDIO_RETRY_REQUESTED)

internal fun clearAudioFailure(clip: JSONObject) {
    clip.remove(AUDIO_FAILURES)
    clip.remove(AUDIO_RETRY_REQUESTED)
}

/** Before speech analysis there is no conversation yet. Use the clip ID to reopen just that recording. */
internal fun JSONObject.transcriptionConversationId(): String = optString("conversation").ifEmpty {
    if (!optBoolean("analyzed") && audioRetryExhausted()) audioClipId() else ""
}

internal class AudioProcessingUnavailable(cause: Throwable) : IllegalStateException(cause.message, cause)

internal class AudioRetryRejected(@StringRes val messageId: Int) : IllegalArgumentException()

internal fun isAudioEnvironmentFailure(error: Exception): Boolean = when (error) {
    is AudioProcessingUnavailable, is SpeechModelProblem, is IOException, is ErrnoException,
    is GeneralSecurityException, is ProviderException, is SecurityException, is InterruptedException, is CancellationException,
    is TimeoutException -> true
    else -> false
}

/** Coalesce requests for one recording generation while the serial drain is active. */
internal class AudioDrainQueue {
    @Volatile var busy = false
        private set

    private var latestGeneration = 0L

    @Synchronized fun request(generation: Long): Boolean {
        latestGeneration = maxOf(latestGeneration, generation)
        if (busy) return false
        busy = true
        return true
    }

    // A new start invalidates the old drain, including already analyzed clips. Re-run only
    // when a newer generation actually requested work, never for a discard alone.
    @Synchronized fun finish(started: Long): Boolean {
        busy = false
        return latestGeneration > started
    }
}

/** A shared transient outage aborts the entire drain without using a clip's retry budget.
 * The final recording may have no further capture to wake the worker. Bound these extra
 * wakeups, and only re-enter the ordinary policy-checked drain. Worker thread only. */
internal class AudioDrainRecovery(private val wakeAfter: (Long) -> Unit) {
    private val delays = longArrayOf(5_000, 15_000, 60_000)
    private var failures = 0
    private var waiting = false

    /** A retry already owns the next attempt. Finishing an unrelated cleanup
     * must not consume it early or use up another delay while storage is offline. */
    fun afterCleanup(resume: () -> Unit) {
        if (!waiting) resume()
    }

    fun started() { waiting = false }

    fun failed(error: Throwable) {
        val cause = if (error is AudioProcessingUnavailable) error.cause else error
        if (cause is SecurityException || cause is CancellationException || cause is InterruptedException || cause is Error) return
        if (error !is AudioProcessingUnavailable && error !is IOException && error !is TimeoutException) return
        val delay = delays.getOrNull(failures) ?: return
        failures++
        wakeAfter(delay)
        waiting = true
    }

    fun succeeded() { failures = 0; waiting = false }
}
