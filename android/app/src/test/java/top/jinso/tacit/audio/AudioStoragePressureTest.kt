package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException

class AudioStoragePressureTest {
    @Test fun aStalledWriterCannotConsumeAnActiveBlocksSpaceOrQueueMoreCopies() {
        val writes = PendingAudioWrites(maxClips = 2)
        val work = ArrayDeque<Runnable>()
        val worker = Executor { work.addLast(it) }
        val session = CaptureSession()
        val blockSize = SAMPLE_RATE * AUDIO_CLIP_SECONDS
        val saved = mutableListOf<Pair<Int, Short>>()
        val active = checkNotNull(writes.reserve())
        val earlier = checkNotNull(writes.reserve())
        val source = ShortArray(blockSize) { 41 }
        fun write(run: String, start: Long, samples: ShortArray, reservation: PendingAudioWrites.Reservation) {
            writes.enqueuePcm(worker, run, start, samples, session, { session }, {}, reservation) { pcm ->
                assertNull("The in-progress save still owns its block", writes.reserve())
                saved += pcm.size to pcm.last()
            }
        }
        write("daily", 0, source, earlier)
        source.fill(0)
        repeat(240) { assertNull(writes.reserve()) }
        assertEquals(1, work.size)

        writes.saveOne()
        val next = checkNotNull(writes.reserve())
        write("call", 30_000, ShortArray(2) { 42 }, active)
        work.removeFirst().run() // The original turn of saveOne() must not save or release again.
        assertNull(writes.reserve())
        work.removeFirst().run()
        assertEquals(listOf(blockSize to 41.toShort(), 2 to 42.toShort()), saved)
        next.close()
        next.close()
        assertNotNull(writes.reserve())
        assertNotNull(writes.reserve())
        assertNull(writes.reserve())
    }

    @Test fun rejectedFailedAndRevokedWritesReturnTheirSpace() {
        val writes = PendingAudioWrites(maxClips = 1)
        val session = CaptureSession()
        val samples = shortArrayOf(42)
        val rejected = Executor { throw RejectedExecutionException() }
        val inline = Executor(Runnable::run)
        assertThrows(RejectedExecutionException::class.java) {
            writes.enqueuePcm(rejected, "rejected", 0, samples, session, { session }, {}, checkNotNull(writes.reserve())) { fail() }
        }
        val failed = checkNotNull(writes.reserve())
        writes.enqueuePcm(inline, "failed", 30_000, samples, session, { session }, {}, failed) {
            throw IOException("Fictional full volume")
        }
        val revoked = checkNotNull(writes.reserve())
        writes.enqueuePcm(inline, "revoked", 60_000, samples, session, { session.next(discard = true) }, {}, revoked) {
            fail("Discarding the session must discard the queued samples")
        }
        val unused = checkNotNull(writes.reserve())
        assertNull(writes.reserve())
        unused.close()
        assertTrue(writes.hasCapacity)
    }

    @Test fun storageRecoveryDoesNotResumeAfterStopRevocationOrGenerationChange() {
        for (cancel in listOf("stop", "permission", "generation", null)) {
            var requested = true
            var granted = true
            var generation = 1
            var ready = false
            var waits = 0
            val resume = awaitRecordingStorage({ requested && granted && generation == 1 }, { ready }) {
                waits++
                when (cancel) {
                    "stop" -> requested = false
                    "permission" -> granted = false
                    "generation" -> generation++
                }
                ready = true
            }
            assertEquals(cancel == null, resume)
            assertEquals(1, waits)
        }
        var wanted = true
        assertFalse(awaitRecordingStorage({ wanted }, { wanted = false; true }) {
            fail("Stop concurrent with available capacity must still win")
        })
    }
}
