package top.jinso.tacit.sync

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.TextSyncEntry
import top.jinso.tacit.data.TextSyncOutbox
import top.jinso.tacit.data.TextSyncRecord
import top.jinso.tacit.data.TextSyncState
import java.io.File
import java.io.IOException

class TextSyncTest {
    private val fixture = JSONObject(File("../../schema/fixtures/sync-text.json").readText())
    private val phone = fixture.getJSONObject("phone")
    private val hub = fixture.getJSONObject("hub")
    private val mac = fixture.getJSONObject("mac")
    private val windows = fixture.getJSONObject("windows")
    private val phoneId = phone.getString("device")
    private val slot = fixture.getString("slot")
    private val generation = fixture.getString("generation")
    private val now = fixture.getLong("now")
    private val config = RelayConfig("https://relay.example.test", fixture.getString("space"),
        "BgYGBgYGBgYGBgYGBgYGBg", phone.getString("box"), "fixture_token_0123456789", sync = true)
    private val phoneKey = keys(phone)
    private val protocol = DeviceMessages(hub.getString("key"), phoneKey, phoneId)
    private val initial = record("create")
    private val root = initial.getString("id")
    private val grantReply get() = phone.getJSONObject("grant").getJSONObject("wire")

    private fun keys(peer: JSONObject) = DeviceEnvelope.restore(
        peer.getString("private_key_hex").chunked(2).map { it.toInt(16).toByte() }.toByteArray(),
        peer.getString("key").decode64(32))

    private fun grant(
        reply: JSONObject = grantReply, device: String = phoneId, epoch: Long = 0, previous: String? = null,
        time: Long = now, mailbox: RelayConfig = config,
    ) = TextSyncGrant.open(reply, mailbox, device, phoneKey, hub.getString("key"), time, epoch, previous)

    private fun assertJson(expected: JSONObject, actual: JSONObject) {
        assertEquals(expected.keys().asSequence().toSet(), actual.keys().asSequence().toSet())
        for (key in expected.keys()) {
            val value = expected.get(key)
            if (value is JSONObject) assertJson(value, actual.getJSONObject(key))
            else if (value is Number) assertEquals(value.toLong(), actual.getLong(key))
            else assertEquals(value, actual.get(key))
        }
    }

    private fun record(operation: String) = mac.getJSONObject(operation).getJSONObject("plain").getJSONObject("record")

    @Test fun explicitOptInAndAuthenticatedGenerationAreRequired() {
        for (case in fixture.getJSONArray("clockCases").objects()) {
            val at = case.getLong("at")
            assertEquals("grant at $at", case.getBoolean("valid"), runCatching { grant(time = at) }.isSuccess)
        }
        assertTrue(RelayConfig.parse(config.json()).sync)
        assertFalse(RelayConfig.parse(config.copy(sync = false).json()).sync)
        assertFalse(RelayConfig.parse(config.json().put("sync", "true")).sync)

        assertEquals(setOf(mac.getString("device"), windows.getString("device")), grant().peers.map { it.device }.toSet())
        assertEquals(generation, grant(epoch = 1, previous = generation).generation)
        assertTrue(runCatching { grant(epoch = 2, previous = generation) }.isFailure)
        assertTrue(runCatching { grant(epoch = 1, previous = slot) }.isFailure)
        assertTrue(runCatching { grant(time = fixture.getLong("expires")) }.isFailure)
        assertTrue(runCatching { grant(device = "android-aaaaaaaa") }.isFailure)
        assertTrue(runCatching { grant(mailbox = config.copy(down = slot)) }.isFailure)
        assertTrue(runCatching { grant(mailbox = config.copy(space = slot)) }.isFailure)
        val wrongAad = JSONObject(grantReply.toString()).put("generation", slot)
        assertTrue(runCatching { grant(reply = wrongAad) }.isFailure)
    }

    @Test fun fixtureCopiesAndAndroidCopiesDecryptToTheSameWireContext() {
        val auth = grant()
        for (operation in listOf("create", "correct", "withdraw")) {
            val example = mac.getJSONObject(operation).getJSONObject("plain")
            val rev = example.integer("rev")
            val deleted = example.getBoolean("deleted")
            val up = if (rev == 1L) protocol.request("ingest", JSONObject().put("records", JSONArray(listOf(initial)))) else null
            val packet = textSyncPacket(config, auth, slot, rev, deleted, record(operation), phoneKey, up)
            assertEquals(up?.nonce, packet.optJSONObject("up")?.getString("id"))
            assertEquals(2, packet.getJSONArray("copies").length())
            for (peer in listOf(mac, windows)) {
                val copy = packet.getJSONArray("copies").objects().single { it.getString("to") == peer.getString("box") }
                val fixture = peer.getJSONObject(operation)
                fun open(envelope: JSONObject) = JSONObject(DeviceEnvelope.open(envelope, DeviceEnvelope.RESPONSE_INFO,
                    slot, keys(peer), phone.getString("key")))
                val expected = fixture.getJSONObject("plain")
                val output = open(copy.getJSONObject("envelope"))
                assertJson(expected, output)
                assertJson(expected, open(fixture.getJSONObject("message").getJSONObject("envelope")))
            }
        }
    }

    @Test fun offlinePublicationWaitsForARealCaptureLockAndUsesOneAtomicIngest() {
        val lane = Lane()
        assertTrue(lane.run(unlocked = false))
        assertTrue(lane.methods.isEmpty())
        assertTrue(lane.run())
        assertEquals(listOf("GET", "PUT"), lane.methods)
        assertEquals(1L, lane.posts.single().integer("rev"))
        val up = lane.posts.single().getJSONObject("up")
        val nonce = up.getString("id")
        val ingest = JSONObject(DeviceEnvelope.open(up.getJSONObject("envelope"), DeviceEnvelope.REQUEST_INFO,
            phoneId, keys(hub), phone.getString("key")))
        assertEquals(nonce, ingest.getString("nonce"))
        assertEquals("phone/1/ingest", ingest.getString("op"))
        assertEquals(1, ingest.getJSONObject("body").getJSONArray("records").length())
        assertTrue(ingest.getJSONObject("body").has("contexts"))
        assertEquals(setOf(root), lane.journal.inFlight("ingest"))
        assertNull(lane.journal.unconfirmedPut(nonce))
        assertFalse(lane.journal.delivery(config.down, nonce)!!.atomicPending)
        assertTrue(lane.run())
        assertEquals(1, lane.posts.size)
    }

    @Test fun ambiguousInitialPutReusesItsSlotNonceAndCiphertextAcrossRestart() {
        val lane = Lane()
        lane.loseNextReply = true
        assertTrue(runCatching { lane.run() }.exceptionOrNull() is IOException)
        val first = lane.posts.single()
        assertEquals(emptySet<String>(), lane.journal.directUploadHolds { emptySet() })
        lane.restart()
        assertTrue(lane.run())
        assertEquals(first.toString(), lane.posts.last().toString())
        assertEquals(setOf(root), lane.journal.directUploadHolds { emptySet() })
    }

    @Test fun privacyWithdrawalOvertakesAmbiguousPutThroughOrdinaryCooldown() {
        val lane = Lane()
        lane.loseNextReply = true
        assertTrue(runCatching { lane.run() }.isFailure)
        lane.outbox.withdraw(root)
        lane.outbox.current = null
        lane.restart()
        lane.rate.afterResponse(config.space, null, 429, "60")
        assertTrue(lane.run(unlocked = false, writesDue = false))
        assertEquals(listOf("GET", "PUT", "DELETE"), lane.methods)
        val tombstone = lane.posts.last()
        assertEquals(slot, tombstone.getString("slot"))
        assertEquals(2, tombstone.getInt("rev"))
        assertTrue(tombstone.getBoolean("deleted"))
        assertFalse(tombstone.has("up"))
        val copy = tombstone.getJSONArray("copies").getJSONObject(0)
        val recipient = if (copy.getString("to") == mac.getString("box")) mac else windows
        val clear = JSONObject(DeviceEnvelope.open(copy.getJSONObject("envelope"), DeviceEnvelope.RESPONSE_INFO,
            slot, keys(recipient), phone.getString("key")))
        assertEquals(setOf("id"), clear.getJSONObject("record").keys().asSequence().toSet())
        assertNull(lane.outbox.entry)
        assertThrows(RelayStatus::class.java) { lane.rate.beforeRequest(config.space) }
    }

    @Test fun correctionDoesNotReplayAnAmbiguousEarlierVersion() {
        val lane = Lane()
        lane.loseNextReply = true
        assertTrue(runCatching { lane.run() }.isFailure)
        lane.outbox.current = TextSyncRecord(record("correct"), initial)
        assertTrue(lane.run())
        val replacement = lane.posts.last()
        assertEquals(2L, replacement.integer("rev"))
        assertFalse(replacement.has("up"))
        assertFalse(replacement.getBoolean("deleted"))
    }

    @Test fun definiteCapacityRefusalReturnsWorkToOrdinaryIngest() {
        val lane = Lane()
        lane.failWrite = 507
        assertEquals(507, (runCatching { lane.run() }.exceptionOrNull() as RelayStatus).status)
        assertNull(lane.outbox.entry)
        assertTrue(lane.journal.inFlight("ingest").isEmpty())
    }

    @Test fun revocationDropsLocalStateAndStopsRetryingTheOldVersion() {
        val lane = Lane()
        lane.loseNextReply = true
        assertTrue(runCatching { lane.run() }.isFailure)
        lane.getStatus = 403
        assertTrue(lane.run())
        assertNull(lane.outbox.entry)
        assertFalse(lane.data.has("textSyncGrant"))
        assertFalse(lane.data.has("textSyncSince"))
        assertEquals(generation, lane.data.getString("textSyncGeneration"))
        assertEquals(1, lane.posts.size)
    }

    @Test fun aFreshSevenDayGrantDoesNotErasePendingTextWhenThePhoneClockLags() {
        for (lag in listOf(1_000L, 600_000L)) {
            val fresh = Lane()
            fresh.clock = now - lag
            assertTrue(fresh.run())
            assertEquals(slot, fresh.posts.single().getString("slot"))

            val lane = Lane()
            val signed = JSONObject(phone.getJSONObject("grant").getJSONObject("plain").toString())
                .put("expires", now + 7 * 86_400_000L)
            lane.nextGrant = JSONObject(grantReply.toString()).put("grant",
                DeviceEnvelope.sealResponse(signed, generation, phone.getString("key"), keys(hub)))
            lane.clock = now - lag
            assertTrue(runCatching { lane.run() }.exceptionOrNull() is RelayWaiting)
            assertTrue(lane.posts.isEmpty())
            assertNotNull(lane.outbox.entry)
            assertTrue(lane.data.has("textSyncSince"))
            lane.restart()
            lane.clock = now
            assertTrue(lane.run())
            assertEquals(slot, lane.posts.single().getString("slot"))
        }
    }

    @Test fun expiredOrExcessivelyLongGrantsCannotPreserveTheQueue() {
        for (time in listOf(fixture.getLong("expires"), now - 1_200_001L)) {
            val lane = Lane()
            lane.clock = time
            assertTrue(runCatching { lane.run() }.exceptionOrNull() is IllegalArgumentException)
            assertTrue(lane.posts.isEmpty())
            assertNull(lane.outbox.entry)
            assertFalse(lane.data.has("textSyncSince"))
        }
    }

    @Test fun generationChangeDropsOldWorkAndCiphertext() {
        val lane = Lane()
        lane.loseNextReply = true
        assertTrue(runCatching { lane.run() }.isFailure)
        val signed = JSONObject(phone.getJSONObject("grant").getJSONObject("plain").toString())
            .put("epoch", 2).put("generation", config.up)
        lane.nextGrant = JSONObject().put("epoch", 2).put("generation", config.up).put("messages", JSONArray())
            .put("grant", DeviceEnvelope.sealResponse(signed, config.up, phone.getString("key"), keys(hub)))
        assertTrue(lane.run())
        assertNull(lane.outbox.entry)
        assertEquals(config.up, lane.data.getString("textSyncGeneration"))
        assertEquals(1, lane.posts.size)
    }

    @Test fun correctionConflictAfterAnAmbiguousFirstPutLeavesATerminalFence() {
        val lane = Lane()
        lane.loseNextReply = true
        assertTrue(runCatching { lane.run() }.isFailure)
        lane.outbox.current = TextSyncRecord(record("correct"), initial)
        lane.failWrite = 409
        assertEquals(409, (runCatching { lane.run() }.exceptionOrNull() as RelayStatus).status)
        lane.restart()
        lane.failWrite = null
        assertTrue(lane.run())
        assertEquals(listOf(1L, 2L, 3L), lane.posts.map { it.integer("rev") })
        assertTrue(lane.posts.last().getBoolean("deleted"))
        assertNull(lane.outbox.entry)
    }

    @Test fun optingOutOfSummariesDoesNotReplayAnUnguardedAmbiguousIngest() {
        val lane = Lane()
        lane.loseNextReply = true
        assertTrue(runCatching { lane.run() }.isFailure)
        lane.outbox.current = TextSyncRecord(initial, JSONObject(initial.toString()).put("distill_excluded", true))
        assertTrue(lane.run())
        assertEquals(listOf("GET", "PUT", "DELETE"), lane.methods)
        assertTrue(lane.posts.last().getBoolean("deleted"))
        assertFalse(lane.posts.last().has("up"))
    }

    private inner class MemoryOutbox : TextSyncOutbox {
        var entry: TextSyncEntry? = TextSyncEntry(root, slot, null, false)
        var current: TextSyncRecord? = TextSyncRecord(initial, initial)
        override fun entries(all: Boolean) = listOfNotNull(entry)
        override fun record(entry: TextSyncEntry) = current.takeIf { this.entry?.withdraw == false }
        override fun prepare(entry: TextSyncEntry, next: TextSyncState, expected: TextSyncRecord?): Boolean {
            if (this.entry == null || expected != null && record(entry) != expected) return false
            this.entry = this.entry?.copy(state = TextSyncState.read(JSONObject(next.json().toString())))
            return true
        }

        override fun finish(entry: TextSyncEntry, next: TextSyncState, expected: TextSyncRecord?): Boolean =
            prepare(entry, next, expected)

        override fun remove(root: String) { entry = null }
        override fun withdraw(root: String) { entry = entry?.let { it.copy(withdraw = true, state = it.state?.copy(packet = null)) } }
        override fun clear(attemptedOnly: Boolean) { if (!attemptedOnly || entry?.state != null) entry = null }
    }

    private inner class Lane {
        var clock = now
        val outbox = MemoryOutbox()
        val methods = mutableListOf<String>()
        val posts = mutableListOf<JSONObject>()
        val rate = RelayRateLimit(elapsed = { 0 })
        var data = JSONObject().put("textSyncSince", now).put("relay", config.json()).put("hubKey", hub.getString("key"))
        var journal = RelayJournal(data, {}, { now })
        var loseNextReply = false
        var getStatus = 200
        var nextGrant = grantReply
        var failWrite: Int? = null

        fun restart() {
            data = JSONObject(data.toString())
            journal = RelayJournal(data, {}, { now })
        }

        fun run(unlocked: Boolean = true, writesDue: Boolean = true): Boolean {
            val mailbox = RelayMailbox(config, rateLimit = rate, http = { method, url, token, payload, _, _ ->
                assertEquals(config.url + "/v1/spaces/" + config.space + "/sync", url)
                assertEquals(config.token, token)
                methods += method
                if (method == "GET") DeviceHttpReply(getStatus, nextGrant.toString().toByteArray())
                else {
                    posts += JSONObject(checkNotNull(payload).toString(Charsets.UTF_8))
                    if (loseNextReply) {
                        loseNextReply = false
                        throw IOException("synthetic lost response")
                    }
                    DeviceHttpReply(failWrite ?: 200, """{"ok":true}""".toByteArray())
                }
            })
            return TextSyncPublisher(data, SyncDestination("fixture-hub", phoneId), outbox, {}, phoneKey,
                protocol, mailbox, journal, { _, body -> body.put("contexts", JSONArray()) }, { clock })
                .run(offline = true, captureUnlocked = { unlocked }, writesDue = writesDue)
        }
    }
}
