package top.jinso.tacit.ui

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull

/** The home retry button can wake the read immediately while automatic retries are backing off. */
internal class AudioPageReadRetry {
    private val requests = Channel<Unit>(Channel.CONFLATED)

    fun request() {
        requests.trySend(Unit)
    }

    suspend fun await(backoffMillis: Long) {
        withTimeoutOrNull(backoffMillis) { requests.receive() }
    }
}

/** Only the active home page retries. A new change notification starts a fresh attempt via collectLatest. */
internal suspend fun <T> retryAudioPageRead(
    onFailure: () -> Unit,
    wait: suspend (Long) -> Unit,
    read: suspend () -> T,
): T {
    var backoff = 1_000L
    while (true) {
        try {
            return read()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            onFailure()
            wait(backoff)
            backoff = (backoff * 2).coerceAtMost(30_000L)
        }
    }
}
