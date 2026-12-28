package top.jinso.tacit.sync

import top.jinso.tacit.data.sharedGrant
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.OperationJournal
import top.jinso.tacit.data.CaptureState
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeNotNull
import org.junit.Test
import top.jinso.tacit.core.Ids
import top.jinso.tacit.summary.WrittenSummary
import top.jinso.tacit.summary.writePhoneSummary
import java.net.URI
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit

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

        fun recording(device: String, ref: String, at: Instant): JSONObject {
            val start = at.truncatedTo(ChronoUnit.SECONDS)
            val clock = start.atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ofPattern("HH:mm:ss"))
            return note("android.audio").put("device", device).put("source_ref", ref).put("kind", "span")
                .put("t_start", start.toString()).put("t_end", start.plusSeconds(1).toString())
                .put("capture", JSONObject().put("method", "asr"))
                .put("body", "[$clock] 我：这一轮确认苗圃标签明天由罗老师校对，然后更新出库清单。")
        }

        suspend fun excludeWhileWriting(record: JSONObject, send: suspend (String, JSONObject) -> JSONObject) {
            val id = record.getString("id")
            val day = Instant.parse(record.getString("t_start")).atZone(ZoneId.systemDefault()).toLocalDate()
            val summary = JSONObject().put("id", id).put("record_ids", JSONArray(listOf(id)))
                .put("title", "Nursery stock").put("summary", "Rowan will check the labels.").put("points", JSONArray())
            val upload = JSONObject().put("summarizing", true).put("summaries", JSONArray(listOf(summary)))
            val excluded = mutableSetOf<String>()
            val lock = Any()
            suspend fun sync() {
                pullChanges({ op, body -> send(op, body) }) { page ->
                    synchronized(lock) { excluded += page.filterIsInstance<RecordChange.SummaryExclusion>().map { it.id } }
                }
            }
            var calls = 0
            var writes = 0
            suspend fun write(id: String, request: suspend () -> Unit) = writePhoneSummary(lock, { id in excluded }, {
                calls++
                request()
                WrittenSummary("Nursery stock", "Rowan will check the labels.", emptyList())
            }) { writes++; true }
            assertFalse(write(id) {
                val drafts = request("/v1/days/$day", "GET").getJSONArray("drafts")
                val draft = (0 until drafts.length()).map(drafts::getJSONObject).single {
                    id in it.getJSONArray("record_ids").strings()
                }
                val member = JSONObject().put("t_start", draft.getString("t_start")).put("record_ids", draft.getJSONArray("record_ids"))
                assertTrue(request("/v1/days/$day/segments/${draft.getString("id")}/exclude", "POST", member).getInt("excluded") > 0)
                sync()
            })
            assertEquals(setOf(id), excluded)
            assertEquals(listOf(id), send("conversations.put", upload).getJSONArray("excluded_record_ids").strings())
            sync()
            assertFalse(write(id) { error("An excluded recording must never reach the model again") })
            assertTrue(write(Ids.next()) {})
            assertEquals(2, calls)
            assertEquals(1, writes)
            assertEquals(record.getString("body"), request("/v1/records/$id", "GET").getString("body"))
        }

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
        val audio = ExplicitCleanup.parse(phone.send("audio.sync", ExplicitCleanup.request()))
        assertEquals(purge, audio.purgeBefore)
        assertTrue(phone.send("audio.sync.ack", audio.ack()).getBoolean("acknowledged"))
        assertNull(ExplicitCleanup.parse(phone.send("audio.sync", ExplicitCleanup.request())).purgeBefore)
        val directExcluded = recording(device, "fixture:direct-exit", Instant.now().minusSeconds(10))
        runBlocking {
            assertEquals(1, phone.send("ingest", JSONObject().put("records", JSONArray(listOf(directExcluded)))).getInt("accepted"))
            excludeWhileWriting(directExcluded, phone::send)
        }

        // Use production HPKE and an isolated hub. The two local disk doubles survive a simulated restart.
        runBlocking {
            val sample = JSONObject(File("../../schema/fixtures/phone-shared-management.json").readText())
            val local = sample.getJSONObject("record")
            val old = note().put("title", local.getString("title")).put("body", local.getString("body"))
                .put("t_start", Instant.now().minus(530, ChronoUnit.DAYS).toString())
            val id = old.getString("id")
            val hidden = note().put("body", "密封的展品清单").put("sensitivity", "private")
            for (wire in listOf(old, hidden)) assertEquals(1, request("/v1/records", "POST", wire).getInt("accepted"))
            val path = "/v1/settings/devices/$device/role"
            request(path, "PUT", sample.getJSONObject("revoke"))
            val connection = JSONObject().put("role", "view").put("device", device).put("hub", invite.hubId)
            connection.applySharedAccess(phone.send("relay", JSONObject()))
            assertNull(connection.sharedGrant())
            request(path, "PUT", sample.getJSONObject("grant"))
            connection.applySharedAccess(phone.send("relay", JSONObject()))
            val grant = requireNotNull(connection.sharedGrant())
            val owner = invite.hubId + ":" + device
            val timelineDisk = TestTimelineDisk()
            val originals = TestOriginalDisk()
            fun open() = TimelineCache(timelineDisk, originals = originals).apply { bind(owner) }
            suspend fun pull(cache: TimelineCache) {
                val page = requireNotNull(TimelineSync(cache).pull("view", phone::send))
                assertEquals(1, page.getInt("shared_history"))
                assertEquals(grant.revision, page.getLong("shared_revision"))
                if (originals.scan(owner) == TextScan()) assertEquals(owner, cache.pendingHistory.value)
                val snapshot = requireNotNull(cache.originalSnapshot(owner, TimelineOriginalAccess.DETAIL))
                backfillSharedText(cache, snapshot, phone::send, Mutex(), device, { true })
                assertNull(cache.pendingHistory.value)
            }
            pull(open())
            val offline = open()
            val copy = offline.readOriginals(owner, setOf(id), TimelineOriginalAccess.DETAIL).single()
            assertEquals(old.getString("body"), copy.body)
            assertFalse(originals.records.containsKey(owner to hidden.getString("id")))
            val day = Instant.parse(old.getString("t_start")).atZone(ZoneId.systemDefault()).toLocalDate()
            val archived = requireNotNull(offline.snapshots.value.localDays(Instant.now(), ZoneId.systemDefault())[day])
            val segment = archived.entries.single { id in it.item.recordIds }
            val wrongDelete = SharedWrite.segment(grant, segment, mapOf(id to id), null)
            val description = "展柜编号已经复核。"
            val edit = SharedWrite.segment(grant, segment, mapOf(id to id), description)
            assertEquals(WriteOutcome.ACCEPTED, edit.send(grant, phone::send))
            assertEquals(WriteOutcome.CONFLICT, wrongDelete.send(grant, phone::send))
            pull(offline)
            val correctedDay = open().snapshots.value.localDays(Instant.now(), ZoneId.systemDefault()).getValue(day)
            assertEquals(description, correctedDay.entries.single { id in it.item.recordIds }.item.description)
            val mark = SharedWrite.mark(grant, copy, 0, 2, true)
            assertEquals(WriteOutcome.ACCEPTED, mark.send(grant, phone::send))
            val range = JSONObject().put("record_id", id).put("version_id", id).put("start", 0).put("end", 2)
            assertTrue(phone.send("quote-marks.selection", range).getBoolean("marked"))
            val saved = SharedWrite.correct(grant, copy, sample.getString("correction"))
            val stale = SharedWrite.delete(grant, copy)
            assertEquals(WriteOutcome.ACCEPTED, saved.send(grant, phone::send))
            assertEquals(WriteOutcome.ACCEPTED, SharedWrite.parse(saved.serialized()).send(grant, phone::send))
            assertEquals(WriteOutcome.CONFLICT, stale.send(grant, phone::send))
            val updates = request("/v1/records/$id", "GET").getJSONArray("corrections")
            assertEquals(1, updates.length())
            assertEquals(sample.getString("correction"), updates.getJSONObject(0).getString("body"))
            pull(offline)
            val updated = open().readOriginals(owner, setOf(id), TimelineOriginalAccess.DETAIL).single()
            assertEquals(sample.getString("correction"), updated.body)
            val pending = SharedWrite.delete(grant, updated)
            request(path, "PUT", sample.getJSONObject("revoke"))
            assertEquals(WriteOutcome.REVOKED, pending.send(grant, phone::send))
            request(path, "PUT", sample.getJSONObject("grant"))
            assertEquals(WriteOutcome.REVOKED, pending.send(grant, phone::send))
            connection.applySharedAccess(phone.send("relay", JSONObject()))
            val regranted = requireNotNull(connection.sharedGrant())
            assertEquals(WriteOutcome.ACCEPTED, SharedWrite.delete(regranted, updated).send(regranted, phone::send))
            TimelineSync(offline).pull("view", phone::send)
            assertTrue(open().readOriginals(owner, setOf(id), TimelineOriginalAccess.DETAIL).isEmpty())
            assertTrue(request("/v1/records/" + hidden.getString("id"), "GET").getString("body").isNotBlank())
        }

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
        val continuity = DeviceEnvelope.audioContinuity(relayInvite, keys, DeviceEnvelope.public(relayKeys).base64url())
        runBlocking {
            lateinit var paired: PairedDevice
            pairWithAvailableTransport(relayInvite, relayKeys, "信箱测试手机", findMac = {
                relayInvite.addresses.firstOrNull { matchesHub(it, relayInvite.hubId) }
                    ?: throw MacUnavailable(false)
            }, continuity = continuity) { pairedDevice, directOrigin ->
                assertNull(directOrigin)
                paired = pairedDevice
            }
            val config = requireNotNull(paired.relay)
            assertNotEquals(relayInvite.relay, config)
            val protocol = DeviceMessages(relayInvite.publicKey, relayKeys, paired.id)
            val mailbox = RelayMailbox(config)
            val state = JSONObject().put("relay", config.json())
            val journal = RelayJournal(state, {})
            val record = recording(paired.id, "fixture:relay-audio", Instant.now().minusSeconds(10))
            val id = record.getString("id")
            val batch = listOf(id to record)
            val mobile = OperationJournal(null,"synthetic-relay",System.currentTimeMillis())
            val upload = requireNotNull(relayUpload(protocol,batch,mailbox.messageBytes) { selected, body ->
                val ids = selected.map { it.first }
                attachRecordContexts(body,ids,mobile.uploadAttempts(ids))
            })
            val syncReceipts = mutableListOf<RecordChange>()
            val cleanupReceipts = mutableListOf<ExplicitCleanup>()
            var uploads = 0
            val expectedIds = mutableListOf(id)
            var expectedGuard = emptySet<String>()
            val exchange = RelayExchange(protocol, journal, mailbox, { delivery, receipt ->
                // A relay read is guarded before the mailbox response can disappear.
                // Neither that read nor an audio cleanup can confirm a pending upload.
                when (delivery.op) {
                    "sync" -> {
                        assertTrue(delivery.ids.isEmpty())
                        syncReceipts += readChangePage(receipt, checkNotNull(delivery.cursor)).changes
                    }
                    "audio.sync" -> {
                        assertTrue(delivery.ids.isEmpty())
                        cleanupReceipts += ExplicitCleanup.parse(receipt)
                    }
                    "ingest" -> {
                        assertEquals(expectedIds, delivery.ids)
                        assertEquals(expectedGuard, delivery.guarded)
                        assertTrue(uploadReceipt(receipt, delivery.ids.size).isEmpty())
                        uploads++
                    }
                    else -> fail("Unexpected relay receipt: ${delivery.op}")
                }
            })
            exchange.drain()
            val earlierNotices = mutableListOf<RecordChange>()
            pullChanges({ op, body -> exchange.send(op, body) }) { earlierNotices += it }
            assertEquals(listOf(RecordChange.SummaryExclusion(directExcluded.getString("id"))), earlierNotices)
            assertEquals(earlierNotices, syncReceipts)
            assertEquals(0, uploads)
            journal.finishRound()
            val receipt = exchange.sendWrite("ingest", upload.request, listOf(id))
            assertEquals(1, receipt.getInt("accepted"))
            assertEquals(1, uploads)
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
            val policy = ExplicitCleanup.parse(exchange.send("audio.sync", ExplicitCleanup.request()))
            assertEquals(listOf(policy), cleanupReceipts)
            assertEquals(1, uploads)
            assertTrue(exchange.send("audio.sync.ack", policy.ack()).getBoolean("acknowledged"))
            assertEquals(0, exchange.send("conversations.put", JSONObject().put("summarizing", false).put("summaries", JSONArray()))
                .getJSONArray("saved").length())
            journal.finishRound()
            excludeWhileWriting(record, exchange::send)

            val replay = recording(paired.id, "fixture:excluded-replay", Instant.now().minusSeconds(900))
                .put("distill_excluded", true)
            val replayId = replay.getString("id")
            val guardedBatch = listOf(replayId to replay)
            expectedIds.clear()
            expectedIds += replayId
            expectedGuard = guardedUploadIds(guardedBatch)
            val guarded = requireNotNull(relayUpload(protocol, guardedBatch, mailbox.messageBytes))
            val guardedReceipt = exchange.sendWrite("ingest", guarded.request, expectedIds, expectedGuard)
            assertTrue(acceptsGuardedUpload(guardedReceipt))
            assertEquals(1, guardedReceipt.getInt("accepted"))
            // A second encrypted upload uses a new nonce after a lost receipt.
            val retry = requireNotNull(relayUpload(protocol, guardedBatch, mailbox.messageBytes))
            val retried = exchange.sendWrite("ingest", retry.request, expectedIds, expectedGuard)
            assertTrue(acceptsGuardedUpload(retried))
            assertEquals(1, retried.getInt("duplicates"))
            assertEquals(3, uploads)
            assertEquals(replay.getString("body"), request("/v1/records/$replayId", "GET").getString("body"))
            journal.finishRound()
            val changes = mutableListOf<RecordChange>()
            pullChanges({ op, body -> exchange.send(op, body) }) { changes += it }
            assertEquals(listOf(RecordChange.SummaryExclusion(replayId)), changes)

            // An encrypted mailbox carries an explicit write, but cannot bulk-read the archive.
            val sample = JSONObject(File("../../schema/fixtures/phone-shared-management.json").readText())
            val target = note().put("body", "领展牌要带押金单")
            val targetId = target.getString("id")
            assertEquals(1, request("/v1/records", "POST", target).getInt("accepted"))
            val path = "/v1/settings/devices/${paired.id}/role"
            request(path, "PUT", sample.getJSONObject("grant"))
            val outstanding = mutableSetOf<String>()
            val mail: TimelineRequest = { op, body -> exchange.sendTransient(op, body, outstanding, replyWaitMillis = 10_000) }
            val access = mail("relay", JSONObject())
            val data = JSONObject().put("hub", relayInvite.hubId).put("device", paired.id).put("role", access.getString("role"))
            data.applySharedAccess(access)
            val grant = requireNotNull(data.sharedGrant())
            try {
                mail("history.shared", JSONObject().put("kind", "records").put("epoch", 1))
                fail("mailbox must not backfill history")
            } catch (error: DeviceStatus) { assertEquals(403, error.status) }
            val fetched = readTimelineOriginals(setOf(targetId), localDevice = paired.id, send = mail).single()
            val change = SharedWrite.correct(grant, fetched, "领展牌要带预约码")
            assertEquals(WriteOutcome.ACCEPTED, change.send(grant, mail))
            assertEquals(WriteOutcome.ACCEPTED, SharedWrite.parse(change.serialized()).send(grant, mail))
            val versions = request("/v1/records/$targetId", "GET").getJSONArray("corrections")
            assertEquals(1, versions.length())
            assertEquals(change.text, versions.getJSONObject(0).getString("body"))
            request(path, "PUT", sample.getJSONObject("revoke"))
            assertEquals(WriteOutcome.REVOKED, SharedWrite.delete(grant, fetched).send(grant, mail))
            assertTrue(outstanding.isEmpty())
        }
    }
}
