package top.jinso.tacit.data

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class RecentOperationTest {
    private val fixture = JSONObject(File("../../schema/fixtures/diagnostic-recent-events.json").readText())
    private val now = Instant.parse("2026-01-02T03:00:00Z").toEpochMilli()

    @Test fun sharedWireExamplesAcceptOnlyTypedObservations() {
        val registered = JSONObject(File("../../packages/diagnostics/button-ids.json").readText()).getJSONArray("oneOf")
        assertEquals((0 until registered.length()).map { registered.getJSONObject(it).getString("const") }.sorted(),
            DiagnosticButton.entries.map { it.wire }.sorted())

        val examples = fixture.getJSONArray("valid")
        for (index in 0 until examples.length()) {
            val sample = examples.getJSONObject(index).put("at_ms", now)
            val wire = sample.getString("operation")
            val kind = RecentOperationKind.entries.single { it.wire == wire }
            val value = sample.getJSONObject("attrs").getString(kind.attribute)
            val event = RecentOperation(now, RecentObservation.read(wire, value), sample.getString("trace_key"))
            val encoded = event.wire()
            val keys = sample.keys().asSequence().toSet()
            assertEquals(keys, encoded.keys().asSequence().toSet())
            for (key in keys - "attrs") assertEquals(sample.get(key), encoded.get(key))
            val attrs = encoded.getJSONObject("attrs")
            assertEquals(setOf(kind.attribute), attrs.keys().asSequence().toSet())
            assertEquals(value, attrs.getString(kind.attribute))
        }
        assertThrows(NoSuchElementException::class.java) {
            RecentObservation.read(RecentOperationKind.BUTTON.wire, "fixture-only query")
        }
    }

    @Test fun onlyActualRecordingTransitionsAndUnexpectedReadFailuresAreRecorded() {
        val cases = fixture.getJSONArray("recording_sequence")
        for (index in 0 until cases.length()) {
            val sequence = cases.getJSONObject(index)
            val seen = mutableListOf<String>()
            val recorder = RecordingObservations { seen += it.wire }
            val actions = sequence.getJSONArray("input")
            for (action in 0 until actions.length()) {
                when (val value = actions.getString(action)) {
                    "read_failed" -> recorder.readFailed(MicrophoneFailure.READ_FAILED, requested = true)
                    "stopped" -> {
                        recorder.readFailed(MicrophoneFailure.DEVICE_LOST, requested = false)
                        recorder.transition(RecordingObservation.STOPPED)
                    }
                    else -> recorder.transition(RecordingObservation.entries.single { it.wire == value })
                }
            }
            val expected = sequence.getJSONArray("accepted")
            assertEquals((0 until expected.length()).map(expected::getString), seen)
        }
    }

    @Test fun cutoffAndClippingUseObservationTimesAndExpireTheGap() {
        val cases = fixture.getJSONArray("time_cases")
        for (index in 0 until cases.length()) {
            val sample = cases.getJSONObject(index)
            val eventAt = now + sample.getLong("offset_ms")
            assertEquals(sample.getString("name"), sample.getBoolean("stored"), eventAt > recentOperationCutoff(now))
        }
        val rows = MutableList(RECENT_OPERATION_LIMIT) { now - it }
        fun bound() = boundRecentOperationRows(RECENT_OPERATION_LIMIT, rows::getOrNull) { offset ->
            rows.subList(offset, rows.size).clear()
        }
        assertNull(bound())
        rows.addAll(listOf(now - 5_000, now - 5_001))
        val clippedAt = bound()
        assertEquals(RECENT_OPERATION_LIMIT, rows.size)
        assertEquals(now - 5_000L, clippedAt)
        assertTrue(RecentOperationsSnapshot(now, emptyList(), clippedAt).incomplete)
        assertFalse(RecentOperationsSnapshot(now - 5_000L + RECENT_OPERATION_RETENTION, emptyList(), clippedAt).incomplete)
    }

    @Test fun keyFailureProducesAnOfflineGapAndOnlyTheEncryptedStoreIsRetried() = runBlocking {
        var keyAvailable = false
        val disk = mutableListOf<RecentOperation>()
        var storedGap: Long? = null
        val recorder = RecentOperationRecorder(destination = { null }, write = { event, _, gap ->
            check(keyAvailable)
            disk += event
            storedGap = gap
        }, read = { at, gap ->
            check(keyAvailable)
            RecentOperationsSnapshot(at, disk.toList(), gap ?: storedGap)
        }, now = { now })
        recorder.record(RecordingObservation.STARTED)
        val inaccessible = withTimeout(5_000) { recorder.preview() }
        assertTrue(inaccessible.incomplete)
        assertTrue(disk.isEmpty())
        keyAvailable = true
        recorder.record(RecordingObservation.STOPPED)
        val recovered = withTimeout(5_000) { recorder.preview() }
        assertTrue(recovered.incomplete)
        assertEquals(listOf(RecordingObservation.STOPPED), recovered.events.map { it.observation })
        assertEquals(now, storedGap)
    }

    @Test fun aFullWriteQueueDropsEventsAndAnOfflinePreviewReportsTheGap() = runBlocking {
        val writerStarted = CountDownLatch(1)
        val unblockWriter = CountDownLatch(1)
        val written = mutableListOf<RecentOperation>()
        var storedGap: Long? = null
        val recorder = RecentOperationRecorder(destination = { null }, write = { event, _, gap ->
            writerStarted.countDown()
            check(unblockWriter.await(5, TimeUnit.SECONDS))
            written += event
            storedGap = gap ?: storedGap
        }, read = { at, gap -> RecentOperationsSnapshot(at, written.toList(), gap ?: storedGap) },
            now = { now }, capacity = 1)
        try {
            recorder.record(RecordingObservation.STARTED)
            assertTrue(writerStarted.await(5, TimeUnit.SECONDS))
            recorder.record(RecordingObservation.SYSTEM_MUTED)
            recorder.record(RecordingObservation.RESUMED)
        } finally {
            unblockWriter.countDown()
        }
        val snapshot = withTimeout(5_000) { recorder.preview() }
        assertEquals(listOf(RecordingObservation.STARTED, RecordingObservation.SYSTEM_MUTED),
            snapshot.events.map { it.observation })
        assertTrue(snapshot.incomplete)
    }
}
