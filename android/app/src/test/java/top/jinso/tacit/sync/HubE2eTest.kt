package top.jinso.tacit.sync

import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.OperationJournal
import top.jinso.tacit.data.CaptureState
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeNotNull
import org.junit.Test
import top.jinso.tacit.core.Ids
import java.net.URI
import java.time.Instant

class HubE2eTest {
    @Test fun pairUploadReceiveEditsAndAcknowledge() {
        val invitation = System.getenv("TACIT_E2E_INVITE")
        assumeNotNull(invitation)
        val invite = Invitation.parse(requireNotNull(invitation))
        val origin = invite.addresses.single()
        val admin = requireNotNull(System.getenv("TACIT_E2E_ADMIN"))
        val token = requireNotNull(System.getenv("TACIT_E2E_TOKEN"))
        fun request(path: String, method: String, json: JSONObject? = null, status: Int = 200): JSONObject {
            val connection = URI(admin + path).toURL().openConnection() as java.net.HttpURLConnection
            try {
                connection.requestMethod = method
                connection.connectTimeout = 5_000
                connection.readTimeout = 5_000
                connection.setRequestProperty("Authorization", "Bearer $token")
                if (json != null) {
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.doOutput = true
                    connection.outputStream.use { it.write(json.toString().toByteArray()) }
                }
                assertEquals(path, status, connection.responseCode)
                return JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
            } finally { connection.disconnect() }
        }
        fun note(source: String = "manual.note", parent: String? = null) = JSONObject()
            .put("schema", 1).put("id", Ids.next()).put("device", "local-device")
            .put("source", source).put("kind", "event").put("t_start", Instant.now().toString())
            .put("sensitivity", "normal").put("capture", JSONObject().put("method", "manual"))
            .put("title", "合成记录").put("body", "用于离线互通验证").put("corrects", parent)

        assertTrue(matchesHub(origin, invite.hubId))
        val keys = DeviceEnvelope.generate()
        val post = { payload: ByteArray -> deviceHttp(origin, payload) }
        val device = DeviceClient(invite.publicKey, keys, post).pair(invite, "测试手机")
        val phone = DeviceClient(invite.publicKey, keys, post, device)
        val original = note()
        val deleted = note()
        val phoneDeleted = note()
        val badSource = note("mac.screen")
        val originals = listOf(original, deleted, phoneDeleted, badSource)
        val records = JSONArray(originals.map { sendingCopy(it.toString(), device) })
        val operations = OperationJournal(null, "fixture-pairing", System.currentTimeMillis())
        val ids = originals.map { it.getString("id") }
        val body = JSONObject().put("records", records)
        attachRecordContexts(body,ids,operations.uploadAttempts(ids))
        val first = phone.send("ingest", body)
        assertEquals(3, first.getInt("accepted"))
        assertEquals(setOf(3), uploadReceipt(first, records.length()).keys)
        attachRecordContexts(body,ids,operations.uploadAttempts(ids))
        val duplicate = phone.send("ingest", body)
        assertEquals(3, duplicate.getInt("duplicates"))
        assertEquals(setOf(3), uploadReceipt(duplicate, records.length()).keys)
        assertEquals("local-device", original.getString("device"))
        operations.uploadReceipt(ids,setOf(3),accepted = 0,duplicates = 3)
        val start = System.currentTimeMillis() - 60_000
        assertTrue(operations.captureState(CaptureState.DISABLED, start - 5_000))
        assertTrue(operations.captureState(CaptureState.ENABLED, start + 1_000))
        assertTrue(operations.captureState(CaptureState.DENIED, start + 2_000))
        val operationsBatch = operations.batch()!!
        assertTrue(operationsBatch.acknowledgedBy(phone.send(PUBLISH_OPERATIONS, operationsBatch.body())))
        val report = request("/v1/diagnostic-cases","POST",JSONObject().put("category","sync"),status = 201)
        val causes = report.getJSONObject("summary").getJSONArray("failures")
        assertEquals(1, causes.length())
        assertEquals("sync.upload", causes.getJSONObject(0).getString("operation"))
        assertEquals("ingest", causes.getJSONObject(0).getString("step"))
        val capture = request("/v1/diagnostic-cases", "POST", JSONObject().put("category", "capture")
            .put("from", Instant.ofEpochMilli(start).toString()).put("to", Instant.ofEpochMilli(start + 3_000).toString()), status = 201)
        val history = request("/v1/diagnostic-cases/" + capture.getString("id"), "GET").getJSONObject("capture_history")
        assertEquals("disabled", history.getJSONArray("before").getJSONObject(0).getString("value"))
        val during = history.getJSONArray("during")
        assertEquals(2, during.length())
        assertEquals("enabled", during.getJSONObject(0).getString("value"))
        assertEquals(device, during.getJSONObject(1).getString("device"))
        assertEquals("denied", during.getJSONObject(1).getString("value"))

        val correction = note("manual.correction", original.getString("id")).put("device", "mac")
        assertEquals(1, request("/v1/records", "POST", correction)
            .getInt("accepted"))
        request("/v1/records/${deleted.getString("id")}", "DELETE")
        assertEquals(1, phone.send("delete", JSONObject().put("ids", JSONArray(listOf(phoneDeleted.getString("id")))))
            .getInt("deleted"))

        val changes = mutableListOf<RecordChange>()
        pullChanges({ op, payload ->
            if (op == "sync.ack") assertEquals(3, changes.size)
            phone.send(op, payload)
        }) { page -> changes += page }
        assertEquals(correction.getString("id"), (changes.first() as RecordChange.Correction).record.getString("id"))
        assertEquals(listOf(deleted, phoneDeleted).map { it.getString("id") },
            changes.filterIsInstance<RecordChange.Delete>().map { it.id })
        assertEquals(0, phone.send("sync", JSONObject().put("cursor", 0)).getJSONArray("changes").length())
        request("/v1/audio/settings", "PUT", JSONObject().put("retention_days", 0))
        val purge = request("/v1/audio/purge", "POST").getString("purge_before")
        val audio = AudioSync.parse(phone.send("audio.sync"))
        assertEquals(0, audio.retention)
        assertEquals(purge, audio.purgeBefore)
        assertTrue(phone.send("audio.sync.ack", audio.ack()).getBoolean("acknowledged"))
        assertNull(AudioSync.parse(phone.send("audio.sync")).purgeBefore)

        // Keep the LAN listener active after removal so the authenticated client sees plain 401.
        request("/v1/settings/devices/pairing", "POST")
        request("/v1/settings/devices/$device", "DELETE")
        assertThrows(DeviceRemoved::class.java) { phone.send("sync", JSONObject().put("cursor", 0)) }

        // The advertised address now points to the relay, which cannot answer the hub's LAN hello.
        val relayUrl = requireNotNull(System.getenv("TACIT_E2E_RELAY"))
        val relayInviteUri = request("/v1/settings/devices/pairing", "POST").getString("uri")
        val invitationData = JSONObject(URI(relayInviteUri).rawQuery.removePrefix("d=").decode64().toString(Charsets.UTF_8))
            .put("addrs", JSONArray(listOf(relayUrl)))
        val relayInvite = Invitation.parse("tacit://pair?d=${invitationData.toString().toByteArray().base64url()}")
        val relayKeys = DeviceEnvelope.generate()
        runBlocking {
            lateinit var paired: PairedDevice
            pairWithAvailableTransport(relayInvite, relayKeys, "信箱测试手机", findMac = {
                relayInvite.addresses.firstOrNull { matchesHub(it, relayInvite.hubId) }
                    ?: throw MacUnavailable(false)
            }) { pairedDevice, directOrigin ->
                assertNull(directOrigin)
                paired = pairedDevice
            }
            val config = requireNotNull(paired.relay)
            assertNotEquals(relayInvite.relay, config)
            val protocol = DeviceMessages(relayInvite.publicKey, relayKeys, paired.id)
            val mailbox = RelayMailbox(config)
            val state = JSONObject().put("relay", config.json())
            val journal = RelayJournal(state, {})
            val record = note("android.audio").put("device", paired.id).put("source_ref", "fixture:relay-audio")
                .put("t_end", Instant.now().plusSeconds(1).toString())
                .put("body", "[10:00:00] 我：这是合成的测试录音。")
            val id = record.getString("id")
            val batch = listOf(id to record)
            val mobile = OperationJournal(null,"synthetic-relay",System.currentTimeMillis())
            val upload = requireNotNull(relayUpload(protocol,batch,mailbox.messageBytes) { selected, body ->
                val ids = selected.map { it.first }
                attachRecordContexts(body,ids,mobile.uploadAttempts(ids))
            })
            var confirmed = false
            val exchange = RelayExchange(protocol, journal, mailbox, { delivery, receipt ->
                assertEquals(listOf(id), delivery.ids)
                assertTrue(uploadReceipt(receipt, delivery.ids.size).isEmpty())
                confirmed = true
            })
            exchange.drain()
            val receipt = exchange.sendWrite("ingest", upload.request, listOf(id))
            assertEquals(1, receipt.getInt("accepted"))
            assertTrue(confirmed)
            mobile.uploadReceipt(listOf(id), emptySet(), accepted = 1, duplicates = 0)
            val publisher = OperationPublisher({ block -> mobile.block(); true })
            publisher.relay(protocol,mailbox)
            val submitted = requireNotNull(mobile.mail)
            requireNotNull(mailbox.await(submitted.nonce,System.currentTimeMillis()+10_000,System::currentTimeMillis))
            publisher.relay(protocol,mailbox)
            assertNull(mobile.mail)
            assertNull(mobile.batch())
            val sync = request("/v1/diagnostic-cases","POST",JSONObject().put("category","sync"),status = 201)
            val chains = request("/v1/diagnostic-cases/" + sync.getString("id"),"GET").getJSONArray("traces")
            val joined = (0 until chains.length()).map(chains::getJSONObject).single {
                it.getJSONObject("run").optString("device") == paired.id && it.getJSONObject("run").getString("operation") == "sync.upload"
            }
            assertFalse(joined.getBoolean("incomplete"))
            assertTrue(joined.getJSONArray("events").toString().contains("\"transport\":\"relay\""))
            assertTrue(journal.deliveries().isEmpty())
            assertNull(mailbox.get(upload.request.nonce))
            assertFalse(exchange.send("sync", JSONObject().put("cursor", 0)).getBoolean("more"))
            val policy = AudioSync.parse(exchange.send("audio.sync"))
            assertTrue(exchange.send("audio.sync.ack", policy.ack()).getBoolean("acknowledged"))
            assertEquals(0, exchange.send("conversations.put", JSONObject().put("summarizing", false).put("summaries", JSONArray()))
                .getJSONArray("saved").length())
        }
    }
}
