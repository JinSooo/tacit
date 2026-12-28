package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException

class AudioStoragePressureTest {
    @Test fun unknownReceiptProtectsReservedAndQueuedAudioWithoutSilencingFutureInput() {
        val writes = PendingAudioWrites(maxClips = 2)
        val earlier = checkNotNull(writes.reserve(1000))
        val next = checkNotNull(writes.reserve(3000))
        val purge = AudioPurge(3000, 5000, uncertain = true)
        writes.forgetBefore(purge)
        assertEquals(0, writes.samplesToSkip(1000, SAMPLE_RATE))
        assertTrue(writes.hasCaptureBefore(purge.verifyBefore))
        writes.queued("tail", 1000, 1)
        earlier.close()
        earlier.close()
        assertTrue(writes.hasCaptureBefore(purge.verifyBefore))
        writes.completed("tail", 1000, 1)
        assertFalse(writes.hasCaptureBefore(purge.verifyBefore))
        checkNotNull(writes.reserve(4000)).use { assertFalse(writes.hasCapacity) }
        next.close()
    }

    @Test fun aDrainCannotTakeACrossingBlockAheadOfTheDeletion() {
        for (success in listOf(true, false)) {
            val writes = PendingAudioWrites(maxClips = 1)
            val queue = ArrayDeque<Runnable>()
            val worker = Executor { queue.addLast(it) }
            val session = CaptureSession()
            val work = java.util.concurrent.CompletableFuture<Unit>()
            val wait = writes.queueDeletion { work }
            val data = ShortArray(2 * SAMPLE_RATE) { it.toShort() }
            var saved: ShortArray? = null
            writes.enqueuePcm(worker, "cut", 5000, data, session, { session }, {},
                checkNotNull(writes.reserve())) { pcm ->
                saved = pcm.copyOfRange(writes.samplesToSkip(5000, pcm.size), pcm.size)
            }
            assertTrue(wait.cancel(false))
            writes.saveOne()
            assertNull(saved)
            assertFalse(writes.hasCapacity)
            if (success) {
                writes.forget(1000, 6205)
                work.complete(Unit)
            } else work.completeExceptionally(IOException("preflight"))
            writes.saveOne()
            val skip = if (success) 1205 * SAMPLE_RATE / 1000 else 0
            assertArrayEquals(data.copyOfRange(skip, data.size), saved)
            queue.removeFirst().run()
            assertTrue(writes.hasCapacity)
            assertFalse(writes.hasPendingWrites)
        }
    }

    @Test fun aComputerPurgeMustNotMuteSpeechRecordedAfterTheRequest() {
        val queue = PendingAudioWrites()
        val start = 10_000L
        val arrival = start + 5000
        val count = 30 * SAMPLE_RATE
        queue.forgetBefore(AudioPurge(arrival - 1000, arrival))
        assertEquals(5 * SAMPLE_RATE, queue.samplesToSkip(start, count))
        assertEquals(0, queue.samplesToSkip(arrival - 1000, count))
        queue.forgetBefore(AudioPurge(arrival - 1000, arrival + 4000)) // same cleanup, delayed receipt
        assertEquals(5 * SAMPLE_RATE, queue.samplesToSkip(start, count))
        queue.forgetBefore(AudioPurge(arrival + 10_000, arrival + 5000)) // a computer with a fast clock
        assertEquals(10 * SAMPLE_RATE, queue.samplesToSkip(start, count))
        assertEquals(0, queue.samplesToSkip(arrival + 5000, count))
    }

    @Test fun aComputerPurgeMatchesTheNewStartOfALocallyShortenedBlock() {
        val queue = PendingAudioWrites()
        queue.forget(1, 3000)
        queue.forgetBefore(AudioPurge(2500, 4000))
        assertEquals(2 * SAMPLE_RATE, queue.samplesToSkip(1000, 5 * SAMPLE_RATE))
    }

    @Test fun aTimeRangeKeepsItsExactExclusiveEndAndComputerCleanupStillUsesWholeClips() {
        val queue = PendingAudioWrites()
        queue.forget(1000, 2500)
        queue.forget(5000, 9200)
        assertEquals(0, queue.samplesToSkip(2500, 10))
        assertEquals(16, queue.samplesToSkip(2499, 17))
        assertEquals(15, queue.samplesToSkip(2499, 15))
        assertEquals(0, queue.samplesToSkip(3000, SAMPLE_RATE))
        assertEquals(200 * SAMPLE_RATE / 1000, queue.samplesToSkip(9000, SAMPLE_RATE))
        queue.forgetBefore(AudioPurge(9300, 12_000))
        queue.forgetBefore(AudioPurge(4000, 14_000))
        assertEquals(SAMPLE_RATE, queue.samplesToSkip(9000, SAMPLE_RATE))
        assertEquals(0, queue.samplesToSkip(9300, SAMPLE_RATE))
    }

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
