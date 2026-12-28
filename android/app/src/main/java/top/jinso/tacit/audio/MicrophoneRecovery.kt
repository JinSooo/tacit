package top.jinso.tacit.audio

import android.media.AudioRecord
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import top.jinso.tacit.data.MicrophoneFailure

internal class MicrophoneReadInterrupted : Exception()
internal class MicrophoneOpenFailed(cause: Exception) : Exception(cause)

/**
 * The foreground service stays alive while another recorder needs the input.
 * A silenced AudioRecord still occupies it. Only the end of the entire daily
 * attempt (including release and sealing its tail) can acknowledge the handoff.
 */
internal class MicrophoneHandoff(
    private val stopRead: () -> Unit = {},
    private val callerStillRecording: () -> Boolean = { false },
    private val yielded: AtomicBoolean = AtomicBoolean(),
) {
    private var daily: CountDownLatch? = null
    private var resume: CountDownLatch? = null
    // After the transport closes only the timed check can detect a hangup.
    private val waitForRecheck = CountDownLatch(1)
    val yieldDaily get() = yielded.get()

    @Synchronized fun beginDaily(): CountDownLatch? {
        resume?.let { return it }
        check(daily == null)
        // The transport can disappear or be stopped while the call continues.
        // Only a previously yielded input waits here. The service checks stop
        // and permission on every timed wake, even after the worker is gone.
        if (yieldDaily && callerStillRecording()) return waitForRecheck
        yielded.set(false)
        daily = CountDownLatch(1)
        return null
    }

    @Synchronized fun endDaily(): Boolean {
        checkNotNull(daily).countDown()
        daily = null
        return yieldDaily
    }

    /** Called by the single call receiver, never on the main or microphone thread. */
    fun takeForCall() {
        val stopped = synchronized(this) {
            if (resume == null) resume = CountDownLatch(1)
            yielded.set(true)
            daily
        }
        // Unblock the in-progress read without holding this lock. Stopping an
        // AudioRecord does not by itself acknowledge release or seal the tail.
        if (stopped != null) stopRead()
        // Stay within the pipe's three-second reply timeout. Never start a second input on timeout.
        check(stopped == null || stopped.await(1_500, TimeUnit.MILLISECONDS)) { "Daily microphone still active" }
    }

    @Synchronized fun resumeDaily() {
        resume?.countDown()
        resume = null
        // A cancelled handoff must still let the retiring daily attempt restart.
        // Only beginDaily() clears yieldDaily.
    }
}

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
    handoff: MicrophoneHandoff? = null,
    attempt: (onSamples: () -> Unit) -> Unit,
) {
    var backoff = 1_000L
    var recovering = false
    while (shouldCapture()) {
        val resume = handoff?.beginDaily()
        if (resume != null) {
            // Recheck stop and permission even if the call transport is stalled.
            resume.await(500, TimeUnit.MILLISECONDS)
            continue
        }
        var yielded = false
        try {
            try {
                attempt {
                    backoff = 1_000L
                    recovering = false
                }
            } finally {
                yielded = handoff?.endDaily() == true
            }
            if (!yielded) return
        } catch (_: MicrophoneReadInterrupted) {
            // Reopen after the input is released.
        } catch (error: MicrophoneOpenFailed) {
            if (!recovering) throw error
        }
        recovering = true
        if (!shouldCapture()) return
        onRetry()
        if (yielded) {
            backoff = 1_000L
            continue
        }
        waitForRetry(backoff)
        backoff = (backoff * 2).coerceAtMost(30_000L)
    }
}
