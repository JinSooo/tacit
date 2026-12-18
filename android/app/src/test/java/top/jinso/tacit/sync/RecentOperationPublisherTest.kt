package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.OperationBatch
import top.jinso.tacit.data.RecentOperation
import top.jinso.tacit.data.RecentOperationRecorder
import top.jinso.tacit.data.RecentOperationsSnapshot
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.SyncObservation
import java.io.IOException
import java.time.Instant

class RecentOperationPublisherTest {
    private var now = Instant.parse("2026-01-02T03:00:00Z").toEpochMilli()
    private val old = SyncDestination("fictional-hub", "fictional-pair-one")
    private val new = old.copy(device = "fictional-pair-two")

    @Test fun recordsTheResultOfTheRoundWithoutCountingEachWaitAsAnotherRound() {
        val results = mutableListOf<Pair<SyncDestination, SyncObservation>>()
        val observations = SyncObservations { observation, destination -> results += destination to observation }
        observations.result(old, syncObservation(RelayWaiting()))
        observations.result(old, syncObservation(RelayWaiting()))
        observations.result(old, SyncObservation.SKIPPED)
        observations.result(old, syncObservation(null))
        observations.result(old, syncObservation(DeviceStatus(500, "sync")))
        observations.result(old, syncObservation(DeviceRemoved()))
        observations.result(new, syncObservation(RelayWaiting()))
        assertEquals(listOf(old to SyncObservation.WAITING, old to SyncObservation.SUCCEEDED,
            old to SyncObservation.FAILED, old to SyncObservation.REVOKED, new to SyncObservation.WAITING), results)
    }

    @Test fun aComputerThatCannotBeReachedIsWaitingNotAFailure() {
        // A sleeping computer failed every 15-minute round all night, each logged as a sync failure with a report button.
        for (error in listOf(MacUnavailable(networkMismatch = false), IOException(), java.net.SocketTimeoutException(), RelayStatus(503)))
            assertEquals(error.javaClass.simpleName, SyncObservation.WAITING, syncObservation(error))
        for (error in listOf(DeviceStatus(500, "sync"), DeviceStatus(400, "sync"), RelayStatus(507), RelayStatus(429), RelayStatus(401), IllegalStateException()))
            assertEquals(error.javaClass.simpleName, SyncObservation.FAILED, syncObservation(error))
        val results = mutableListOf<SyncObservation>()
        val observations = SyncObservations { observation, _ -> results += observation }
        repeat(20) { observations.result(old, syncObservation(MacUnavailable(networkMismatch = false))) }
        observations.result(old, syncObservation(null))
        assertEquals(listOf(SyncObservation.WAITING, SyncObservation.SUCCEEDED), results)
    }

    @Test fun previewKeepsTheOriginalEventAfterReceiptAndAfterTheDestinationChanges() = runBlocking {
        val history = mutableListOf<Pair<RecentOperation, SyncDestination?>>()
        var destination: SyncDestination? = old
        val recorder = RecentOperationRecorder(destination = { destination }, write = { event, pairing, _ ->
            history += event to pairing
        }, read = { at, gap -> RecentOperationsSnapshot(at, history.map { it.first }, gap) }, now = { now })
        recorder.record(DiagnosticButton.RETRY)
        val original = withTimeout(5_000) { recorder.preview() }.events.single()
        val oldQueue = RecentTestOutbox(original)
        destination = new
        RecentOperationPublisher { now }.direct(old, oldQueue) { op, body ->
            if (op == OPERATION_CAPABILITIES) JSONObject().put("recent_events", 1)
            else {
                assertEquals(original.id, body.getJSONArray("events").getJSONObject(0).getString("trace_key"))
                JSONObject().put("accepted", 1).put("gaps", 0)
            }
        }
        assertNull(oldQueue.batch(64))
        now += 1
        recorder.record(DiagnosticButton.MODEL_TEST)
        destination = null
        val offline = withTimeout(5_000) { recorder.preview() }
        assertEquals(listOf(old, new), history.map { it.second })
        assertEquals(original, offline.events.first())
        assertEquals(2, offline.events.size)
    }

    @Test fun aCapabilityAppliesOnlyToItsPairingAndPartialReceiptsNeverAcknowledge() {
        val publisher = RecentOperationPublisher { now }
        val oldEvent = RecentOperation(now, DiagnosticButton.RETRY)
        val oldQueue = RecentTestOutbox(oldEvent)
        val newEvent = RecentOperation(now + 1, DiagnosticButton.MODEL_TEST)
        val newQueue = RecentTestOutbox(newEvent)
        val requests = mutableListOf<String>()
        publisher.direct(old, oldQueue) { op, _ ->
            requests += op
            JSONObject()
        }
        assertEquals(listOf(OPERATION_CAPABILITIES), requests)
        assertNotNull(oldQueue.batch(64))
        assertFalse(supportsRecentOperations(JSONObject().put("recent_events", 2)))
        assertFalse(supportsRecentOperations(JSONObject().put("recent_events", "1")))

        repeat(2) { attempt ->
            now += 4_000
            publisher.direct(new, newQueue) { op, body ->
                requests += op
                when (op) {
                    OPERATION_CAPABILITIES -> JSONObject().put("recent_events", 1)
                    PUBLISH_OPERATIONS -> {
                        val event = body.getJSONArray("events").getJSONObject(0)
                        assertEquals(newEvent.id, event.getString("trace_key"))
                        assertEquals(newEvent.at, event.getLong("at_ms"))
                        JSONObject().put("accepted", attempt).put("gaps", 0)
                    }
                    else -> error("Unexpected operation")
                }
            }
        }
        assertEquals(listOf(OPERATION_CAPABILITIES, OPERATION_CAPABILITIES, PUBLISH_OPERATIONS, PUBLISH_OPERATIONS), requests)
        assertNull(newQueue.batch(64))
        assertEquals(oldEvent.id, oldQueue.batch(64)!!.events.single().getString("trace_key"))
    }
}

internal class RecentTestOutbox(event: RecentOperation) : RecentOperationOutbox {
    private var batch: OperationBatch? = OperationBatch(listOf(event.wire()), emptyList())
    private var mail: JSONObject? = null
    override fun batch(limit: Int) = batch
    override fun mail() = mail?.let(RecentOperationMail::read)
    override fun save(mail: RecentOperationMail): Boolean {
        this.mail = JSONObject(mail.json().toString())
        return true
    }
    override fun receive(nonce: String?, batch: OperationBatch?): Boolean {
        if (nonce != null && this.mail?.getString("nonce") != nonce) return false
        if (nonce != null) mail = null
        if (batch != null) this.batch = null
        return true
    }
}
