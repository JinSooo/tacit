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
