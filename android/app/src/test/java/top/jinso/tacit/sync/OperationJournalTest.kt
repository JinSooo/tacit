package top.jinso.tacit.sync

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.AudioOperationResult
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

    @Test fun publishesAtMost64EventsPerBatch() {
        val journal = OperationJournal(null, scope, now)
        repeat(30) { journal.uploadAttempts(listOf("fixture-$it")) }
        assertEquals(64, journal.batch()!!.events.size)
    }
}
