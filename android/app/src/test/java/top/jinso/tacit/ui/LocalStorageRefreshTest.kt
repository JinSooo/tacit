package top.jinso.tacit.ui

import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.data.FileAllocation
import top.jinso.tacit.data.localStorageUsage

class LocalStorageRefreshTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun anOpenPageFollowsRecordingsTimelineAndModelCompaction() = runBlocking {
        val root = temp.newFolder()
        val model = root.resolve("speech-models").apply { mkdir() }.resolve("weights").apply { createNewFile() }
        val audio = MutableStateFlow(0L)
        val timeline = MutableStateFlow("empty")
        val maintenance = MutableStateFlow(0L)
        val totals = mutableListOf<Long>()
        withTimeout(5_000) {
            localStorageRefreshes(audio, timeline, maintenance, cooldownMillis = 10).take(4).collect {
                totals += localStorageUsage(root) { FileAllocation(1) }.bytes
                when (totals.size) {
                    1 -> {
                        root.resolve("audio").apply { mkdir() }.resolve("recording").createNewFile()
                        audio.value++
                    }
                    2 -> {
                        root.resolve("timeline").createNewFile()
                        timeline.value = "synced"
                    }
                    3 -> {
                        assertTrue(model.delete())
                        maintenance.value++
                    }
                }
            }
        }
        assertEquals(listOf(512L, 1024L, 1536L, 1024L), totals)
    }

    @Test fun aSlowReadFinishesAndAnotherStartsEvenWhileWritesContinue() = runBlocking {
        val audio = MutableStateFlow(0L)
        val reads = mutableListOf<Long>()
        val writer = launch { while (true) { delay(1); audio.value++ } }
        try {
            withTimeout(5_000) {
                localStorageRefreshes(audio, cooldownMillis = 20).take(3).collect {
                    val revision = audio.value
                    delay(30)
                    reads += revision
                }
            }
            assertEquals(3, reads.size)
            assertTrue(reads.zipWithNext().all { (first, second) -> second > first })
        } finally {
            writer.cancelAndJoin()
        }
        assertEquals(0, audio.subscriptionCount.value)
    }

    @Test fun aBurstDuringAScanQueuesOnlyOneFollowUpAndCancellationStopsTheRead() = runBlocking {
        val changes = MutableStateFlow(0)
        val scans = Channel<Int>(Channel.UNLIMITED)
        val release = CompletableDeferred<Unit>()
        val cooldownMillis = 20L
        val reader = launch {
            localStorageRefreshes(changes, cooldownMillis = cooldownMillis).collect {
                scans.send(changes.value)
                if (changes.value == 21) awaitCancellation()
                release.await()
            }
        }
        try {
            withTimeout(5_000) {
                assertEquals(0, scans.receive())
                repeat(20) {
                    changes.value++
                    yield()
                }
                assertTrue(scans.tryReceive().isFailure)
                val earliestFollowUp = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(cooldownMillis)
                release.complete(Unit)
                assertEquals(20, scans.receive())
                assertTrue("Back-to-back scans skipped the cooldown", System.nanoTime() >= earliestFollowUp)
                assertNull(withTimeoutOrNull(100) { scans.receive() })
                changes.value++
                assertEquals(21, scans.receive())
            }
        } finally {
            reader.cancelAndJoin()
        }
        assertEquals(0, changes.subscriptionCount.value)
    }

    @Test fun anUnsignalledChangeIsRecheckedAndLeavingStopsTheSubscription() = runBlocking {
        val events = MutableStateFlow(0L)
        val totals = mutableListOf<Long>()
        val refreshes = localStorageRefreshes(events, cooldownMillis = 5, recheckMillis = 40)
        val usage = temp.newFile()
        withTimeout(5_000) {
            refreshes.take(2).collect {
                totals += usage.length()
                if (totals.size == 1) usage.writeText("new")
            }
        }
        assertEquals(listOf(0L, 3L), totals)
        assertEquals(0, events.subscriptionCount.value)
    }
}
