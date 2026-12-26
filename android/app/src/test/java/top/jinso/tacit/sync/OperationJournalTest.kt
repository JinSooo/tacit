package top.jinso.tacit.sync

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.AudioOperationResult
import top.jinso.tacit.data.CaptureState
import top.jinso.tacit.data.OperationError
import top.jinso.tacit.data.OperationFailure
import top.jinso.tacit.data.OperationJournal
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.operationScope

class OperationJournalTest {
    private val now = 1_800_000_000_000L
    private val scope = operationScope(SyncDestination("synthetic hub", "paired device"))
    private fun reopen(journal: OperationJournal, at: Long = now) =
        OperationJournal(JSONObject(journal.snapshot().toString()), scope, at)

    @Test fun uploadTraceSurvivesRestartAndBatchChangesWithOneObservedResult() {
        val journal = OperationJournal(null, scope, now)
        val raw = "raw upload id"
        journal.uploadQueued(raw)
        val first = journal.uploadAttempts(listOf(raw)).getValue(raw)
        journal.uploadFailure(listOf(raw), OperationFailure(OperationError.NETWORK))
        val restarted = reopen(journal, now + 1)
        assertEquals(first.getString("trace_key"), restarted.uploadAttempts(listOf("different item", raw)).getValue(raw).getString("trace_key"))
        restarted.uploadReceipt(listOf("different item", raw), setOf(0), accepted = 0, duplicates = 1)
        restarted.uploadReceipt(listOf(raw), emptySet(), accepted = 0, duplicates = 1)

        val batch = restarted.batch()!!
        val trace = batch.events.filter { it.getString("trace_key") == first.getString("trace_key") }
        assertEquals(listOf("intent", "accepted", "attempt", "error", "attempt", "result"), trace.map { it.getString("phase") })
        assertEquals((1..6).toList(), trace.map { it.getInt("seq") })
        assertEquals(3, first.getInt("seq"))
        assertTrue(trace[3].getJSONObject("attrs").getBoolean("retryable"))
        assertEquals("succeeded", trace.last().getString("outcome"))
        assertEquals(1, trace.last().getJSONObject("attrs").getInt("duplicates"))
        assertFalse(restarted.snapshot().toString().contains(raw))
        assertFalse(batch.body().toString().contains(scope))
        assertTrue(first.getString("trace_key").matches(Regex("[0-9a-f]{32}")))
    }

    @Test fun receiptCountsAreNeverGuessedForMixedAcceptedAndDuplicateRecords() {
        val journal = OperationJournal(null, scope, now)
        val ids = listOf("record-a", "record-b", "record-c")
        journal.uploadAttempts(ids)
        journal.uploadReceipt(ids, setOf(2), accepted = 1, duplicates = 1)
        val results = journal.batch()!!.events.filter { it.getString("phase") == "result" }
        assertEquals(listOf("succeeded", "succeeded", "failed"), results.map { it.getString("outcome") })
        for (item in results.take(2)) {
            val attrs = item.getJSONObject("attrs")
            assertEquals("acknowledged", attrs.getString("status"))
            assertFalse(attrs.has("accepted"))
            assertFalse(attrs.has("duplicates"))
        }
    }

    @Test fun fullQueueAccountsForLossAndPreservesSnapshotAcrossReceiptReplay() {
        val journal = OperationJournal(null, scope, now, queueLimit = 2)
        val id = "retained recording"
        journal.audioCaptured(id, 2000, scope, now)
        val first = journal.batch()!!
        assertEquals(2, first.events.size)
        assertEquals(1, first.gaps.single().getInt("dropped"))
        journal.audioAttempt(id)
        journal.audioFailure(id, OperationFailure(OperationError.STORAGE))
        val restarted = reopen(journal)
        assertEquals(first.body().toString(), restarted.batch()!!.body().toString())
        restarted.acknowledge(first, accepted = 2, gaps = 0)
        assertEquals(2, restarted.batch()!!.events.size)
        restarted.acknowledge(first, accepted = 2, gaps = 1)
        val next = restarted.batch()!!
        assertTrue(next.events.isEmpty())
        assertNotEquals(first.gaps.single().getString("id"), next.gaps.single().getString("id"))
        assertEquals(2, next.gaps.single().getInt("dropped"))
        restarted.acknowledge(first, accepted = 2, gaps = 1)
        assertEquals(next.body().toString(), restarted.batch()!!.body().toString())
    }

    @Test fun retentionAndAChangedPairingDiscardOldEvidence() {
        val journal = OperationJournal(null, scope, now)
        journal.audioCaptured("old clip", 1000, scope, now)
        journal.audioFinished("old clip", AudioOperationResult.PUBLISHED)
        journal.uploadAttempts(listOf("record-a"))
        val newScope = operationScope(SyncDestination("different hub", "paired device"))
        val rePaired = OperationJournal(JSONObject(journal.snapshot().toString()), newScope, now)
        rePaired.audioCaptured("old clip", 1000, scope, now)
        rePaired.audioAttempt("old clip")
        assertNull(rePaired.batch())
        val oldTrace = journal.batch()!!.events.last().getString("trace_key")
        val newTrace = rePaired.uploadAttempts(listOf("record-a")).getValue("record-a").getString("trace_key")
        assertNotEquals(oldTrace, newTrace)

        val expired = reopen(journal, now + 30 * 86_400_000L)
        assertNull(expired.batch())
        expired.audioCaptured("old clip", 1000, scope, now)
        assertNull(expired.batch())
    }

    @Test fun expirationIncludesLateEventsAndRefreshedTracesAfterReopen() {
        val retention = 30 * 86_400_000L
        val journal = OperationJournal(null, scope, now)
        journal.audioCaptured("waiting", 300, scope, now)
        val restored = reopen(journal, now + 100)
        restored.markStored()
        restored.advance(now + 200)
        assertFalse(restored.changed)
        restored.audioAttempt("waiting")
        restored.audioCaptured("recovered", 300, scope, now + 201 - retention)
        restored.advance(now + 201)
        assertEquals(4, restored.batch()!!.events.size)
        assertEquals(3, restored.eventUpdates.values.count { it == null })
        restored.advance(now + retention)
        assertEquals("attempt", restored.batch()!!.events.single().getString("phase"))
        assertEquals(2, restored.snapshot().getJSONObject("traces").length())
        restored.advance(now + retention + 200)
        assertNull(restored.batch())
        assertEquals(0, restored.snapshot().getJSONObject("traces").length())
    }

    @Test fun rolloverEvictsOnlyTheOldestResultEvenAfterClockChangeAndReopen() {
        val original = OperationJournal(null, scope, now)
        original.audioCaptured("pending", 500, scope, now)
        original.audioCaptured("newer", 500, scope, now)
        original.audioFinished("newer", AudioOperationResult.SKIPPED)
        val journal = OperationJournal(JSONObject(original.snapshot().toString()), scope, now - 200, traceLimit = 3)
        journal.audioCaptured("older", 500, scope, now - 200)
        journal.audioFinished("older", AudioOperationResult.SKIPPED)
        journal.advance(now + 1)
        journal.uploadQueued("next")
        val count = journal.batch()!!.events.size
        journal.audioCaptured("newer", 500, scope, now, recovering = true)
        assertEquals(count, journal.batch()!!.events.size)
        journal.audioCaptured("older", 500, scope, now - 200, recovering = true)
        assertEquals(count + 3, journal.batch()!!.events.size)
        journal.audioAttempt("pending")
        assertEquals("attempt", journal.batch()!!.events.last().getString("phase"))
        journal.uploadQueued("overflow")
        assertEquals(2, journal.batch()!!.gaps.single().getInt("dropped"))
        assertEquals(3, journal.snapshot().getJSONObject("traces").length())
    }

    @Test fun aLateReceiptCannotConsumeNewEventsAfterPartOfItsBatchExpired() {
        val journal = OperationJournal(null, scope, now)
        journal.audioCaptured("later", 500, scope, now)
        journal.audioCaptured("early", 500, scope, now - 30 * 86_400_000L + 1)
        val batch = journal.batch()!!
        journal.advance(now + 1)
        journal.uploadQueued("new")
        val keep = journal.batch()!!.events.takeLast(2)
        repeat(2) { journal.acknowledge(batch, batch.events.size.toLong(), 0) }
        assertEquals(keep, journal.batch()!!.events)
        val current = journal.batch()!!
        journal.acknowledge(current, current.events.size.toLong(), 0)
        assertNull(journal.batch())
    }

    @Test fun publishesAtMost64EventsPerBatch() {
        val journal = OperationJournal(null, scope, now)
        repeat(30) { journal.uploadAttempts(listOf("fixture-$it")) }
        assertEquals(64, journal.batch()!!.events.size)
    }

    @Test fun captureStatePublishesOnlyAllowlistedObservationsAndKeepsTheirOfflineIdentity() {
        val journal = OperationJournal(null, scope, now)
        assertTrue(journal.captureState(CaptureState.DISABLED, now))
        assertTrue(journal.captureState(CaptureState.UNDETERMINED, now))
        assertFalse(journal.captureState(CaptureState.DISABLED, now + 1))
        assertTrue(journal.captureState(CaptureState.DENIED, now + 2))
        assertTrue(journal.captureState(CaptureState.GRANTED, now + 3))
        assertTrue(journal.captureState(CaptureState.ENABLED, now + 4))
        assertTrue(journal.captureState(CaptureState.DISABLED, now + 5))
        val batch = journal.batch()!!
        val restarted = reopen(journal, now + 10)
        assertEquals(batch.body().toString(), restarted.batch()!!.body().toString())
        assertEquals(listOf("disabled", "undetermined", "denied", "granted", "enabled", "disabled"),
            batch.events.map { it.getJSONObject("attrs").getString("value") })
        assertEquals(listOf(now, now, now + 2, now + 3, now + 4, now + 5),
            batch.events.map { it.getLong("at_ms") })
        assertEquals(batch.events.size, batch.events.map { it.getString("trace_key") }.toSet().size)
        for (event in batch.events) {
            assertEquals(setOf("operation", "trace_key", "seq", "at_ms", "phase", "outcome", "attrs"),
                event.keys().asSequence().toSet())
            assertEquals("capture.state", event.getString("operation"))
            assertEquals(1, event.getInt("seq"))
            assertEquals("result", event.getString("phase"))
            assertEquals("succeeded", event.getString("outcome"))
            assertTrue(event.getString("trace_key").matches(Regex("[0-9a-f]{32}")))
            val attrs = event.getJSONObject("attrs")
            assertEquals(setOf("control", "target", "value"), attrs.keys().asSequence().toSet())
            assertEquals("audio", attrs.getString("target"))
            assertEquals(if (attrs.getString("value") in setOf("disabled", "enabled")) "source" else "permission",
                attrs.getString("control"))
        }
        assertFalse(batch.body().toString().contains(scope))
        restarted.acknowledge(batch, accepted = 5, gaps = 0)
        assertEquals(batch.body().toString(), restarted.batch()!!.body().toString())
        restarted.acknowledge(batch, accepted = 6, gaps = 0)
        assertNull(restarted.batch())
        assertFalse(restarted.captureState(CaptureState.DISABLED, now + 86_400_000))
        val lastObservation = now + 86_400_005
        assertTrue(restarted.captureState(CaptureState.DISABLED, lastObservation))
        assertEquals(1, restarted.batch()!!.events.size)
        restarted.advance(lastObservation + 86_400_000)
        assertEquals(0, restarted.metadata().getJSONObject("captureStates").length())
        assertEquals(1, restarted.batch()!!.events.size)
        restarted.advance(lastObservation + 30 * 86_400_000L)
        assertNull(restarted.batch())
    }
}
