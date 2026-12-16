package top.jinso.tacit.sync

import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.sharedGrant
import top.jinso.tacit.data.SharedGrant
import top.jinso.tacit.data.SyncDestination
import java.io.File
import java.io.IOException
import java.time.Instant
import java.time.LocalDate

class SharedWriteTest {
    private val contract = JSONObject(File("../../schema/fixtures/phone-shared-management.json").readText())
    private val destination = SyncDestination("sample-hub", "android-abcd2345")
    private val connection = JSONObject().put("hub", destination.hub).put("device", destination.device).put("role", "view")
    private val record = contract.getJSONObject("record")
    private val id = record.getString("id")
    private val item = TimelineOriginal(id, record.getString("source"), record.getString("title"), record.getString("body"),
        Instant.parse("2025-12-02T07:00:00Z"), cacheable = true, versionId = id)

    @Test fun oldPairingMissingRoleDemotionAndReplacementNeverInheritWriteAccess() {
        assertNull(connection.sharedGrant())
        assertTrue(connection.applySharedAccess(contract.getJSONObject("enabled")))
        assertEquals(SharedGrant(destination, 3), connection.sharedGrant())
        for (reply in contract.getJSONArray("disabled").objects()) {
            connection.applySharedAccess(contract.getJSONObject("enabled"))
            assertTrue(connection.applySharedAccess(reply))
            assertNull(connection.sharedGrant())
        }
        connection.applySharedAccess(contract.getJSONObject("enabled"))
        connection.put("removed", true)
        assertNull(connection.sharedGrant())
    }

    @Test fun theLastViewPageCanRevokeAStillPairedPhone() {
        connection.applySharedAccess(contract.getJSONObject("enabled"))
        assertFalse(connection.applySharedPage(JSONObject().put("reset", true)))
        assertNotNull(connection.sharedGrant())
        assertTrue(connection.applySharedPage(JSONObject().put("changes", JSONArray())))
        assertNull(connection.sharedGrant())
        assertEquals("view", connection.getString("role"))
    }

    @Test fun offlineWriteRetainsIdentityOnRetryAndStopsAtConflictOrRevocation() = runBlocking {
        val grant = SharedGrant(destination, 3)
        val saved = SharedWrite.correct(grant, item, contract.getString("correction"))
        val restored = SharedWrite.parse(saved.serialized())
        val attempts = mutableListOf<String>()
        val offline: TimelineRequest = { _, body -> attempts.add(body.getString("mutation_id")); throw IOException("offline") }
        try { restored.send(grant, offline); fail() } catch (_: IOException) { }
        val outcome = restored.send(grant) { op, body ->
            assertEquals("shared.write", op)
            attempts += body.getString("mutation_id")
            assertEquals(3L, body.getLong("shared_revision"))
            assertEquals(id, body.getString("version_id"))
            assertEquals(contract.getString("correction"), body.getString("text"))
            assertFalse(body.has("device"))
            throw DeviceStatus(409, op)
        }
        assertEquals(WriteOutcome.CONFLICT, outcome)
        assertEquals(listOf(saved.id, saved.id), attempts)
        for (other in listOf(null, SharedGrant(destination, 5), SharedGrant(destination.copy(hub = "elsewhere"), 3))) {
            assertEquals(WriteOutcome.REVOKED, restored.send(other, offline))
        }
        assertEquals(2, attempts.size)
        assertEquals(WriteOutcome.GONE, restored.send(grant) { op, _ -> throw DeviceStatus(404, op) })
        assertEquals(WriteOutcome.ACCEPTED, restored.send(grant) { _, _ -> JSONObject().put("accepted", true) })
    }

    @Test fun aPlainHttpErrorCannotRevokeTheGrantOrDiscardAnOfflineEdit() = runBlocking {
        val grant = SharedGrant(destination, 3)
        val pending = SharedWrite.correct(grant, item, contract.getString("correction"))
        val hub = DeviceEnvelope.public(DeviceEnvelope.generate()).base64url()
        val phone = DeviceEnvelope.generate()
        for (status in listOf(403, 404, 409)) {
            val client = DeviceClient(hub, phone, { DeviceHttpReply(status) }, destination.device)
            try {
                val result = pending.send(grant, client::send)
                fail("A network HTTP $status changed a pending edit to $result")
            } catch (_: IOException) { /* keep this exact submission for the next connection */ }
        }
        for ((op, status) in listOf("relay" to 404, "projection.pull" to 403, "projection.ack" to 403,
            "history.shared" to 403, "records.get" to 403)) {
            val client = DeviceClient(hub, phone, { DeviceHttpReply(status) }, destination.device)
            val error = assertThrows(IOException::class.java) { client.send(op) }
            assertFalse("A network HTTP $status on $op cannot revoke a grant", error is DeviceStatus)
        }
        val limited = DeviceClient(hub, phone, { DeviceHttpReply(429) }, destination.device)
        assertEquals(WriteOutcome.LIMITED, SharedWrite.delete(grant, item).send(grant, limited::send))
        assertEquals(WriteOutcome.REVOKED, pending.send(grant) { op, _ -> throw DeviceStatus(403, op) })
    }

    @Test fun aRefusedDeletionDoesNotSilentlyRetryAfterTheSafetyWindow() = runBlocking {
        val grant = SharedGrant(destination, 3)
        val delete = SharedWrite.delete(grant, item)
        val outcome = delete.send(grant) { op, _ -> throw DeviceStatus(429, op) }
        assertEquals(WriteOutcome.LIMITED, outcome)
        val edit = SharedWrite.correct(grant, item, contract.getString("correction"))
        assertEquals(WriteOutcome.ACCEPTED, edit.send(grant) { _, _ -> JSONObject().put("accepted", true) })
        try { delete.send(grant) { op, _ -> throw DeviceStatus(503, op) }; fail() } catch (_: IOException) { }
    }

    @Test fun markUsesExactUtf16RangeAndSegmentDeletionRequiresEveryVersion() = runBlocking {
        val grant = SharedGrant(destination, 3)
        val mark = SharedWrite.mark(grant, item.copy(body = "🎠走廊"), 2, 4, true)
        mark.send(grant) { _, body ->
            assertEquals("quote-marks.set", body.getString("action"))
            assertEquals(2, body.getInt("start"))
            assertEquals(4, body.getInt("end"))
            JSONObject().put("accepted", true)
        }
        for (unsafe in listOf(item.copy(versionId = null), item.copy(bodyTruncated = true), item.copy(bodyExpired = true),
            item.copy(cacheable = false), item.copy(source = "mac.browser"))) {
            assertTrue(runCatching { SharedWrite.correct(grant, unsafe, "更新") }.isFailure)
        }
        val ids = linkedSetOf(id, "01JV0000000000000000000009")
        val segment = LocalTimelineItem(LocalDate.of(2025, 12, 2),
            TimelineItem("draft", item.start, item.title, item.body, listOf(item.source), setOf("mac"), ids))
        assertTrue(runCatching { SharedWrite.segment(grant, segment, mapOf(id to id), null) }.isFailure)
        val deletion = SharedWrite.segment(grant, segment, ids.associateWith { it }, null)
        deletion.send(grant) { _, body ->
            assertEquals("segment.delete", body.getString("action"))
            assertEquals(item.body, body.getString("expected_description"))
            assertEquals(ids.toList(), body.getJSONArray("version_ids").strings())
            assertFalse(body.has("description"))
            JSONObject().put("accepted", true)
        }
        Unit
    }
}
