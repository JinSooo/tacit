package top.jinso.tacit.audio

import android.media.AudioRecord
import org.junit.Assert.assertEquals
import org.junit.Test
import top.jinso.tacit.data.MicrophoneFailure

class MicrophoneRecoveryTest {
    private class FakeAudioRecord(private val result: Int) : AutoCloseable {
        var released = false
            private set

        fun read(): Int {
            check(!released)
            return result
        }

        override fun close() { released = true }
    }

    @Test fun rebuildsFailedInputsWithCappedBackoffAndStopsDuringTheWait() {
        val errors = listOf(AudioRecord.ERROR_DEAD_OBJECT, AudioRecord.ERROR_INVALID_OPERATION, AudioRecord.ERROR,
            AudioRecord.ERROR_BAD_VALUE, AudioRecord.ERROR, AudioRecord.ERROR, AudioRecord.ERROR, AudioRecord.ERROR)
        val recorders = mutableListOf<FakeAudioRecord>()
        val waits = mutableListOf<Long>()
        val failures = mutableListOf<MicrophoneFailure>()
        var wanted = true
        var retries = 0
        try {
            captureWithMicrophoneRecovery(
                shouldCapture = { wanted },
                onRetry = {
                    check(recorders.last().released)
                    retries++
                },
                waitForRetry = { delay ->
                    waits += delay
                    if (waits.size == errors.size) wanted = false
                },
            ) { onSamples ->
                val input = FakeAudioRecord(errors[recorders.size]).also(recorders::add)
                input.use {
                    if (readMicrophone({ true }, failures::add, it::read) > 0) onSamples()
                }
            }
        } finally {
            println("Recorders opened: ${recorders.size}, released: ${recorders.count { it.released }}, retry delays: $waits")
        }
        assertEquals(errors.size, recorders.size)
        assertEquals(errors.size, retries)
        assertEquals(listOf(1000L, 2000L, 4000L, 8000L, 16000L, 30000L, 30000L, 30000L), waits)
        assertEquals(listOf(MicrophoneFailure.DEVICE_LOST) + List(7) { MicrophoneFailure.READ_FAILED }, failures)
    }
}
