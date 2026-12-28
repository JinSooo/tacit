package top.jinso.tacit.audio

import android.media.AudioRecord
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.MicrophoneFailure

class MicrophoneRecoveryTest {
    @Test fun replacementRecorderWaitsForTheSameCallerBeforeOpeningDailyAudio() {
        val yielded = java.util.concurrent.atomic.AtomicBoolean()
        val first = MicrophoneHandoff(yielded = yielded)
        first.takeForCall()
        first.resumeDaily()
        var active = true
        val replacement = MicrophoneHandoff(callerStillRecording = { active }, yielded = yielded)
        assertNotNull(replacement.beginDaily())
        assertTrue(replacement.yieldDaily)
        active = false
        assertNull(replacement.beginDaily())
        assertFalse(replacement.endDaily())
        assertFalse(yielded.get())
    }

    @Test fun endingTheTransportCannotStealTheMicFromACallerStillTalking() {
        var callerOpen = true
        val interrupted = CountDownLatch(1)
        val handoff = MicrophoneHandoff(stopRead = { interrupted.countDown() }, callerStillRecording = { callerOpen })
        // An unrelated pre-existing recording is not part of a Tacit handoff.
        assertNull(handoff.beginDaily())
        val grant = FutureTask { handoff.takeForCall() }
        thread { grant.run() }
        try {
            assertTrue(interrupted.await(1, TimeUnit.SECONDS))
            assertFalse(grant.isDone)
            assertTrue(handoff.endDaily())
            grant.get(1, TimeUnit.SECONDS)
            // Stop, a broken pipe or an audio error releases the reservation.
            // The application is still using the mic, so daily must stay out.
            handoff.resumeDaily()
            repeat(3) { assertNotNull(handoff.beginDaily()) }
            callerOpen = false
            assertNull(handoff.beginDaily())
            assertFalse(handoff.endDaily())
        } finally {
            grant.cancel(true)
        }
    }

    @Test fun microphoneHandoffWaitsForReleaseThenResumesEvenIfTheDeviceIsBrieflyBusy() {
        val handoff = MicrophoneHandoff()
        val opened = CountDownLatch(1)
        val reading = CountDownLatch(1)
        val release = CountDownLatch(1)
        val events = mutableListOf<String>()
        var attempts = 0
        val daily = FutureTask {
            captureWithMicrophoneRecovery({ true }, { }, { events += "retry $it" }, handoff) {
                when (++attempts) {
                    1 -> {
                        opened.countDown()
                        assertTrue(reading.await(2, TimeUnit.SECONDS))
                        assertTrue(handoff.yieldDaily)
                        assertTrue(release.await(2, TimeUnit.SECONDS))
                        events += "released"
                    }
                    2 -> throw MicrophoneOpenFailed(IllegalStateException("Route still changing"))
                    3 -> events += "reopened"
                    else -> fail("Unexpected extra open")
                }
            }
        }
        thread { daily.run() }
        val call = FutureTask {
            handoff.takeForCall()
            events += "call"
        }
        try {
            assertTrue(opened.await(2, TimeUnit.SECONDS))
            thread { call.run() }
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(1)
            while (!handoff.yieldDaily && System.nanoTime() < deadline) Thread.yield()
            assertTrue(handoff.yieldDaily)
            reading.countDown()
            assertFalse(call.isDone)
            release.countDown()
            call.get(2, TimeUnit.SECONDS)
            assertEquals(listOf("released", "call"), events)
            handoff.resumeDaily()
            daily.get(2, TimeUnit.SECONDS)
            assertEquals(listOf("released", "call", "retry 1000", "reopened"), events)
        } finally {
            reading.countDown()
            release.countDown()
            handoff.resumeDaily()
            daily.cancel(true)
            call.cancel(true)
        }
    }

    @Test fun aStalledMicrophoneBlocksCallCaptureAndCancellationDoesNotLoseTheDailyRestart() {
        val handoff = MicrophoneHandoff()
        var opens = 0
        captureWithMicrophoneRecovery({ true }, {}, { fail("Not a read failure") }, handoff) {
            if (++opens == 1) {
                assertThrows(IllegalStateException::class.java) { handoff.takeForCall() }
                handoff.resumeDaily()
            }
            assertTrue(opens <= 2)
        }
        assertEquals(2, opens)
    }

    @Test fun stoppingOrRevokingPermissionDuringHandoffNeverOpensTheMic() {
        val handoff = MicrophoneHandoff()
        handoff.takeForCall()
        var checks = 0
        captureWithMicrophoneRecovery({ ++checks == 1 }, {}, {}, handoff) { fail("Permission lost") }
        assertEquals(2, checks)
    }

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
