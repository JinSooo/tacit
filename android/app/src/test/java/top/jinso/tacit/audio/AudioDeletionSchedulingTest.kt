package top.jinso.tacit.audio

import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.audio.UntranscribedConversationTest.FakeAudioStore
import java.io.IOException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException

class AudioDeletionSchedulingTest {
    private val writes = PendingAudioWrites()
    private val drains = AudioDrainQueue()
    private val work = ArrayDeque<Runnable>()
    private val worker = Executor { work.addLast(it) }
    private val session = CaptureSession()
    private val events = mutableListOf<String>()
    private var revision = 0L

    @Test fun anUnreadableClearRetainsBoundedPcmUntilTheWorkerCanDecide() {
        for (committed in listOf(false, true)) {
            val queue = PendingAudioWrites(2)
            var current = session
            var probes = 0
            val saved = mutableListOf<Short>()
            var finished = 0
            val source = shortArrayOf(9)
            repeat(2) { i ->
                source[0] = (i + 1).toShort()
                queue.enqueuePcm(worker, "run", i.toLong(), source, session, { current }, { finished++ },
                    checkNotNull(queue.reserve())) { saved += it.single() }
            }
            source.fill(0)
            queue.waitForClear { probes++ }
            queue.saveOne()
            work.removeFirst().run()
            work.removeFirst().run()
            queue.saveOne()
            assertTrue(saved.isEmpty())
            assertTrue(queue.hasPendingWrites)
            assertFalse(queue.hasCapacity)
            assertEquals(1, probes)
            assertEquals(0, finished)
            current = current.next(discard = committed)
            queue.clearResolved()
            queue.clearResolved()
            assertEquals(if (committed) emptyList<Short>() else listOf<Short>(1, 2), saved)
            assertEquals(2, finished)
            assertFalse(queue.hasPendingWrites)
            assertTrue(queue.hasCapacity)
        }
    }

    @Test fun theTailFinishesBeforeItsCallWarningAndPauseNoticeEvenAfterAnOfflineProbe() {
        var probes = 0
        writes.waitForClear { probes++ }
        writes.enqueue(worker, "call", 1, 0, {}) { events += "tail" }
        val call = writes.afterSaves(worker) {
            assertEquals(listOf("tail"), events)
            events += "call"
        }
        val failed = writes.afterSaves(worker) { throw IOException("unavailable") }
        val pause = writes.afterSaves(worker) { events += "pause" }
        while (work.isNotEmpty()) work.removeFirst().run()
        assertTrue(events.isEmpty())
        assertFalse(call.isDone || failed.isDone || pause.isDone)
        assertEquals(1, probes)
        writes.clearResolved()
        call.join()
        assertTrue(failed.isCompletedExceptionally)
        pause.join()
        assertEquals(listOf("tail", "call", "pause"), events)
    }

    private fun schedule(drain: () -> Unit) {
        if (!drains.request(session.generation)) return
        worker.execute {
            drains.runScheduled(session.generation, writes, { schedule(drain) }, drain) { restarted ->
                assertFalse(restarted)
                assertFalse(writes.hasQueuedDeletion)
            }
        }
    }

    @Test fun aQueuedDrainYieldsToDeletionBeforeSlowRecognitionFillsTheCaptureQueue() =
        slowRecognition(deleteDuringSetup = false)

    @Test fun theFirstDrainAfterRollbackCanSaveNewInputThroughoutALongBacklog() {
        // The index is readable again, but there was no old PCM to trigger a probe.
        var probes = 0
        writes.waitForClear {
            probes++
            writes.clearResolved()
        }
        var paused = 0
        schedule {
            repeat(13) { i ->
                writes.saveOne()
                val reservation = writes.reserve()
                if (reservation == null) paused++
                else writes.enqueuePcm(worker, "next", i * 30_000L, shortArrayOf(i.toShort()),
                    session, { session }, {}, reservation) { events += "saved-${it.single()}" }
            }
        }
        while (work.isNotEmpty()) work.removeFirst().run()
        assertEquals(0, paused)
        assertEquals(1, probes)
        assertEquals(List(13) { "saved-$it" }, events)
        assertFalse(drains.busy)
        assertFalse(writes.hasPendingWrites)
    }

    @Test fun theWorkerDoesNotStartAnotherDrainUntilTheIndexCanSettlePendingInput() {
        var probes = 0
        writes.waitForClear { probes++ }
        schedule { events += "asr" }
        work.removeFirst().run()
        assertTrue(events.isEmpty())
        assertTrue(drains.busy)
        writes.enqueue(worker, "run", 1, 0, {}) { events += "saved" }
        work.removeFirst().run()
        assertEquals(1, probes)
        assertTrue(events.isEmpty())
        writes.clearResolved()
        work.removeFirst().run()
        assertEquals(listOf("saved", "asr"), events)
        assertFalse(drains.busy)
    }

    @Test fun deletionDuringSetupStillWinsWhenTheProcessorReadsTheNewRevision() =
        slowRecognition(deleteDuringSetup = true)

    private fun slowRecognition(deleteDuringSetup: Boolean) {
        val disk = FakeAudioStore()
        val retained = List(13) { disk.addClip(it * 30_000L, FloatArray(2 * SAMPLE_RATE)) }
        val voice = Voiceprint(floatArrayOf(1f, 0f), .8)
        var paused = 0
        var next = 1_000_000L
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), voice.vector))
            override fun transcribe(samples: FloatArray): String {
                events += "asr"
                // One new microphone block arrives during each slow recognition.
                val start = next
                next += 30_000
                val reservation = writes.reserve()
                if (reservation == null) paused++ else {
                    writes.enqueuePcm(worker, "daily", start, shortArrayOf(42), session, { session },
                        {}, reservation) { events += "write" }
                }
                return "纸船靠岸了。"
            }
        }
        val published = mutableListOf<String>()
        val processor = AudioProcessor(disk, Any(), speech, voice, pendingWrites = writes)
        lateinit var wait: CompletableFuture<Unit>
        var kept: ShortArray? = null
        val crossing = ShortArray(32) { it.toShort() }
        fun deleteAndCapture() {
            wait = writes.queueDeletion {
                revision++
                CompletableFuture.supplyAsync({
                    events += "delete"
                    writes.forget(999_000, 1_000_000)
                }, worker)
            }
            writes.enqueuePcm(worker, "daily", 999_999, crossing, session, { session }, {},
                checkNotNull(writes.reserve())) { pcm ->
                events += "crossing"
                kept = pcm.copyOfRange(writes.samplesToSkip(999_999, pcm.size), pcm.size)
            }
        }
        var starts = 0
        schedule {
            if (deleteDuringSetup && starts == 0) deleteAndCapture()
            starts++
            val policy = revision
            processor.drain({ policy == revision }) { published += it.clipId; "record-" + it.clipId }
        }
        if (!deleteDuringSetup) deleteAndCapture()
        work.removeFirst().run()
        assertEquals("Before deletion: $events, capacity=${writes.hasCapacity}", 0, paused)
        assertEquals(if (deleteDuringSetup) 1 else 0, starts)
        assertTrue(events.isEmpty())
        assertTrue(writes.hasCapacity)
        assertEquals(2, work.size)
        work.removeFirst().run()
        assertTrue(wait.isDone)
        wait.join()
        work.removeFirst().run()
        assertEquals(listOf("delete", "crossing"), events)
        assertArrayEquals(crossing.copyOfRange(16, 32), kept)
        // No subsequent capture or timer wakes the drain. Its own deferred turn must do so.
        assertEquals(1, work.size)
        work.removeFirst().run()
        repeat(retained.size) { work.removeFirst().run() }
        assertTrue(work.isEmpty())
        assertEquals(retained, published)
        assertEquals(retained.size, events.count { it == "write" })
        assertEquals(0, paused)
        assertFalse(writes.hasPendingWrites)
    }

    @Test fun cancellationAndAnotherFailedDeletionDoNotWakeTheDrainUntilTheLastWorkerFinishes() {
        val first = CompletableFuture<Unit>()
        val last = CompletableFuture<Unit>()
        val waiting = writes.queueDeletion { first }
        val failed = writes.queueDeletion { last }
        fun wake() = schedule { events += "resumed" }
        wake()
        work.removeFirst().run()
        repeat(3) { wake() }
        assertTrue(drains.busy)
        assertTrue(events.isEmpty())
        assertTrue(work.isEmpty())
        assertTrue(waiting.cancel(false))
        assertTrue(first.complete(Unit))
        assertTrue(writes.hasQueuedDeletion)
        assertTrue(work.isEmpty())
        assertTrue(last.completeExceptionally(IOException("Failed preflight")))
        assertTrue(failed.isCompletedExceptionally)
        assertFalse(writes.hasQueuedDeletion)
        assertEquals(1, work.size)
        work.removeFirst().run()
        assertEquals(listOf("resumed"), events)
        assertFalse(drains.busy)
        writes.queueDeletion { CompletableFuture.completedFuture(Unit) }.join()
        assertTrue(work.isEmpty())
    }

    @Test fun cleanupOnlyResumesBlockedSpeechIfNoRetryAlreadyOwnsTheNextAttempt() {
        val delays = mutableListOf<Long>()
        val recovery = AudioDrainRecovery(delays::add)
        fun resume() = recovery.afterCleanup { schedule { events += "resumed" } }
        for (due in listOf(5_000L, 15_000L, 60_000L)) {
            recovery.failed(IOException("speech model offline"))
            repeat(2) { resume() }
            assertTrue(work.isEmpty())
            assertEquals(due, delays.single())
            delays.clear()
            recovery.started()
        }
        recovery.failed(IOException("last attempt"))
        assertTrue(delays.isEmpty())
        resume()
        work.removeFirst().run()
        assertEquals(listOf("resumed"), events)
    }

    @Test fun rejectedSubmissionReleasesTheDrainAndPreservesTheOriginalFailure() {
        val rejected = RejectedExecutionException()
        val thrown = assertThrows(RejectedExecutionException::class.java) {
            writes.queueDeletion<Unit> {
                assertTrue(writes.deferDrain { worker.execute { events += "resumed" } })
                throw rejected
            }
        }
        assertSame(rejected, thrown)
        assertFalse(writes.hasQueuedDeletion)
        assertFalse(writes.deferDrain { fail("No deletion pending") })
        work.removeFirst().run()
        assertEquals(listOf("resumed"), events)
        assertTrue(work.isEmpty())
    }

    @Test fun deletionDuringRecognitionInterruptsPublicationAndResumesWithoutAnotherCapture() =
        deleteDuringRecognition(unavailable = false)

    @Test fun anUnrelatedDeletionCannotLoseTheRetryWhenRecognitionFailsInFlight() =
        deleteDuringRecognition(unavailable = true)

    private fun deleteDuringRecognition(unavailable: Boolean) {
        val disk = FakeAudioStore()
        val retained = disk.addClip(0L, FloatArray(21 * SAMPLE_RATE))
        val removed = disk.addClip(30_000L, FloatArray(SAMPLE_RATE))
        val voice = Voiceprint(floatArrayOf(1f, 0f), .8)
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), voice.vector))
            override fun transcribe(samples: FloatArray): String {
                events += "asr"
                if (events.size == 1) {
                    val wait = writes.queueDeletion {
                        revision++
                        CompletableFuture.supplyAsync({
                            events += "delete"
                            disk.discard(removed)
                        }, worker)
                    }
                    assertTrue(wait.cancel(false))
                    if (unavailable) throw AudioProcessingUnavailable(IOException("Temporary recognition failure"))
                }
                return "虚构的句子。"
            }
        }
        val processor = AudioProcessor(disk, Any(), speech, voice, pendingWrites = writes)
        schedule {
            val policy = revision
            processor.drain({ policy == revision }) { events += it.clipId; "record" }
        }
        if (unavailable) assertThrows(AudioProcessingUnavailable::class.java) { work.removeFirst().run() }
        else work.removeFirst().run()
        assertEquals(listOf("asr"), events)
        assertEquals(1, work.size)
        work.removeFirst().run()
        assertEquals(listOf("asr", "delete"), events)
        work.removeFirst().run()
        assertEquals(listOf("asr", "delete", "asr", retained), events)
        assertTrue(work.isEmpty())
        assertFalse(drains.busy)
    }
}
