package top.jinso.tacit.audio

import android.media.AudioRecord
import top.jinso.tacit.data.MicrophoneFailure

internal class MicrophoneReadInterrupted : Exception()
internal class MicrophoneOpenFailed(cause: Exception) : Exception(cause)

internal inline fun readMicrophone(
    hasPermission: () -> Boolean,
    onFailure: (MicrophoneFailure) -> Unit,
    read: () -> Int,
): Int {
    val count = try {
        read()
    } catch (error: Exception) {
        onFailure(if (error is SecurityException) MicrophoneFailure.PERMISSION else MicrophoneFailure.UNKNOWN)
        throw MicrophoneReadInterrupted()
    }
    if (count < 0) {
        onFailure(when {
            !hasPermission() -> MicrophoneFailure.PERMISSION
            count == AudioRecord.ERROR_DEAD_OBJECT -> MicrophoneFailure.DEVICE_LOST
            else -> MicrophoneFailure.READ_FAILED
        })
        throw MicrophoneReadInterrupted()
    }
    return count
}

internal fun captureWithMicrophoneRecovery(
    shouldCapture: () -> Boolean,
    onRetry: () -> Unit,
    waitForRetry: (Long) -> Unit,
    attempt: (onSamples: () -> Unit) -> Unit,
) {
    var backoff = 1_000L
    var recovering = false
    while (shouldCapture()) {
        try {
            attempt {
                backoff = 1_000L
                recovering = false
            }
            return
        } catch (_: MicrophoneReadInterrupted) {
            recovering = true
        } catch (error: MicrophoneOpenFailed) {
            if (!recovering) throw error
        }
        if (!shouldCapture()) return
        onRetry()
        waitForRetry(backoff)
        backoff = (backoff * 2).coerceAtMost(30_000L)
    }
}
