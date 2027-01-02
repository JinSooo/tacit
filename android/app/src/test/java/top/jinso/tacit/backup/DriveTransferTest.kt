package top.jinso.tacit.backup

import top.jinso.tacit.data.DriveJoin
import top.jinso.tacit.data.DriveTarget
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.time.Instant
import java.time.ZoneOffset
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import top.jinso.tacit.data.PhoneArchiveChanged
import top.jinso.tacit.data.PhoneExportRow
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.writePhoneArchive
import top.jinso.tacit.sync.*

class DriveTransferTest {
    @get:Rule val cache = TemporaryFolder()
    private val fixture = JSONObject(File("../../schema/fixtures/drive-transfer.json").readText())
    private val join = checkNotNull(DriveJoin.read(fixture.getJSONObject("join"), System.currentTimeMillis()))
    private val target = DriveTarget(SyncDestination("fixture", "android-aebagbaf"), join.slot)
    private val plan = DrivePlan(target, newPhoneBackupKey(), last = 123, attempted = 456)
    private val chunk = fixture.getJSONObject("chunk")
    private val upload = fixture.getJSONObject("begin").getString("upload")
    private val chunkSize = fixture.getJSONObject("begin").getInt("chunk_bytes")

    private inner class Computer {
        val actions = mutableListOf<String>()
        val bytes = ByteArrayOutputStream()
        val sizes = mutableListOf<Int>()
        var reply: (String, JSONObject) -> JSONObject = { _, response -> response }

        fun send(op: String, body: JSONObject): JSONObject {
            assertEquals("backup.transfer", op)
            val action = body.getString("action")
            actions += action
            fun fields(vararg keys: String) {
                assertEquals(setOf("action") + keys, body.keys().asSequence().toSet())
                if ("slot" in keys) assertEquals(target.slot, body.getString("slot"))
                if ("upload" in keys) assertEquals(upload, body.getString("upload"))
            }
            val response = when (action) {
                "status" -> {
                    fields()
                    JSONObject(fixture.getJSONObject("status").toString())
                }
                "begin" -> {
                    fields("slot")
                    JSONObject(fixture.getJSONObject("begin").toString())
                }
                "chunk" -> {
                    fields("slot", "upload", "offset", "data")
                    assertEquals(bytes.size().toLong(), body.integer("offset"))
                    val data = body.getString("data").decode64()
                    assertTrue(data.size in 1..chunkSize)
                    sizes += data.size
                    bytes.write(data)
                    JSONObject().put("next", bytes.size())
                }
                "finish" -> {
                    fields("slot", "upload", "bytes", "sha256")
                    assertEquals(bytes.size().toLong(), body.integer("bytes"))
                    val digest = sha256(bytes.toByteArray()).hexText()
                    assertEquals(digest, body.getString("sha256"))
                    join.json().put("bytes", bytes.size()).put("sha256", digest)
                }
                "abort" -> {
                    fields("slot", "upload")
                    JSONObject().put("ok", true)
                }
                else -> error("Unexpected action")
            }
            return reply(action, response)
        }

        fun transfer(
            data: ByteArray = chunk.getString("data").decode64(), active: () -> Unit = {}, verify: () -> Unit = {},
        ): DrivePlan = runBlocking {
            plan.transfer(active, { assertEquals(target, it); DriveTransfer(it.slot, ::send) }) { _, target, check ->
                target.writeVerified(check, verify) { open -> open().use { it.write(data) } }
            }
        }
    }

    @Test fun queuedArchiveChecksAuthorizationAfterTheDailyUploadAndCanBeCancelled() = runBlocking {
        var enabled = true
        var writes = 0
        val queued = DriveUploads.daily {
            val cancelled = async(start = CoroutineStart.UNDISPATCHED) {
                DriveUploads.archive { writes++ }
            }
            cancelled.cancelAndJoin()
            val waiting = async(start = CoroutineStart.UNDISPATCHED) {
                DriveUploads.archive { if (enabled) writes++ }
            }
            assertFalse(waiting.isCompleted)
            enabled = false
            waiting
        }
        queued.await()
        assertEquals(0, writes)
        DriveUploads.archive { writes++ }
        assertEquals(1, writes)
    }

    @Test fun aPairedEnvelopeCarriesOneOfflineRecoverableFileIncludingPrivateTextAndAudio() {
        val receiver = Computer()
        val phone = DeviceEnvelope.generate()
        val computer = DeviceEnvelope.generate()
        val public = DeviceEnvelope.public(phone).base64url()
        val client = DeviceClient(DeviceEnvelope.public(computer).base64url(), phone, { bytes ->
            val wire = JSONObject(bytes.toString(Charsets.UTF_8))
            assertEquals(target.destination.device, wire.getString("device"))
            val message = JSONObject(DeviceEnvelope.open(wire, DeviceEnvelope.REQUEST_INFO,
                target.destination.device, computer, public))
            assertEquals("phone/1/backup.transfer", message.getString("op"))
            val reply = receiver.send("backup.transfer", message.getJSONObject("body"))
            val result = DeviceEnvelope.sealResponse(JSONObject().put("status", 200).put("body", reply),
                message.getString("nonce"), public, computer)
            DeviceHttpReply(200, result.toString().toByteArray())
        }, target.destination.device)
        val audio = Random(61).nextBytes(1_048_576)
        val record = JSONObject(File("../../schema/fixtures/phone-export/records.jsonl").useLines { it.first() })
            .put("sensitivity", "private").put("source_ref", "red-paper-kite")
        val doc = PhoneBackupDocument(cache.root, { "new-device.empty" })
        val result = runBlocking {
            plan.transfer({}, { DriveTransfer(it.slot, client::send) }) { key, sink, _ ->
                doc.save(key, sink, "original.epoch", { out ->
                    writePhoneArchive({ out }, {}, "android-fixture", true, ZoneOffset.UTC, Instant.EPOCH, {
                        sequenceOf(PhoneExportRow(record, false, false, true))
                    }, cloudSnapshot = true)
                }, { listOf(PhoneClip(2_000) { audio.copyOf() }) }, {}, {})
            }
        }
        assertEquals(DriveState.WRITTEN, result.state)
        assertEquals(join.last, result.last)
        assertEquals(listOf("status", "begin", "chunk", "chunk", "chunk", "finish"), receiver.actions)
        assertEquals(listOf(chunkSize, chunkSize), receiver.sizes.take(2))
        val file = receiver.bytes.toByteArray()
        val wire = file.toString(Charsets.ISO_8859_1)
        assertTrue(wire.startsWith("TACIT-PHONE-FILE-1\n"))
        for (raw in listOf("red-paper-kite", "original.epoch", plan.key, plan.key.substringAfter('='),
            audio.take(32).toByteArray().toString(Charsets.ISO_8859_1))) assertFalse(wire.contains(raw))
        fun inspect(key: String) = doc.read(key, { file.inputStream() }, DocumentPart.VERIFY, null) { backup, point ->
            backup.inspectRecovery(cache.root, point) { "new-device.empty" }
        }
        val checked = inspect(plan.key)
        assertEquals(PhoneScope.All, checked.point.scope)
        assertEquals(1, checked.records)
        assertEquals(1, checked.point.clips)
        assertThrows(CloudFailure::class.java) { inspect(newPhoneBackupKey()) }
        assertTrue(cache.root.list().orEmpty().isEmpty())
    }

    @Test fun exactChunksDoNotCreateTrailingEmptyWritesAndTheSharedSampleIsUnpadded() {
        val computer = Computer()
        assertEquals(DriveState.WRITTEN, computer.transfer().state)
        assertEquals(chunk.getString("data"), computer.bytes.toByteArray().base64url())
        assertEquals(chunk.getInt("next"), computer.bytes.size())
        val exact = Computer()
        val data = Random(301).nextBytes(chunkSize * 2)
        assertEquals(DriveState.WRITTEN, exact.transfer(data).state)
        assertEquals(listOf(chunkSize, chunkSize), exact.sizes)
        assertArrayEquals(data, exact.bytes.toByteArray())
    }

    @Test fun offlineOrUnverifiedWritesDoNotCreditTheComputerReportOrEraseAPriorSuccess() {
        for (interrupted in listOf("status", "begin", "chunk", "finish")) {
            val computer = Computer()
            computer.reply = { action, reply ->
                if (action == interrupted || action == "abort") throw IOException("untrusted-path")
                reply
            }
            val result = computer.transfer()
            assertEquals(DriveState.WAITING, result.state)
            assertEquals(plan.last, result.last)
            assertEquals(interrupted in listOf("chunk", "finish"), "abort" in computer.actions)
            assertFalse(result.localJson().toString().contains("untrusted-path"))
        }
        for ((field, value) in listOf("file" to "Phone-ffffffff.tacit-phone", "slot" to upload, "bytes" to 2L,
            "bytes" to "4", "sha256" to "0".repeat(64), "last" to "invalid", "last" to null)) {
            val computer = Computer()
            computer.reply = { action, reply -> if (action == "finish") reply.put(field, value) else reply }
            val result = computer.transfer()
            assertEquals(DriveState.UNCONFIRMED, result.state)
            assertEquals(plan.last, result.last)
            assertEquals("abort", computer.actions.last())
        }
    }

    @Test fun wrongOfferOrChunkAcknowledgementCannotAdvanceToTheNextPhase() {
        for ((field, value) in listOf("slot" to upload, "available" to false, "available" to "true", "file" to "../test")) {
            val computer = Computer()
            computer.reply = { _, reply -> reply.put(field, value) }
            assertEquals(DriveState.RECONFIRM, computer.transfer().state)
            assertEquals(listOf("status"), computer.actions)
        }
        for ((field, value) in listOf("chunk_bytes" to chunkSize + 1, "chunk_bytes" to chunkSize.toString(),
            "upload" to upload.uppercase(), "next" to 3, "next" to 5, "next" to "4")) {
            val computer = Computer()
            computer.reply = { _, reply -> if (reply.has(field)) reply.put(field, value) else reply }
            assertEquals(DriveState.UNCONFIRMED, computer.transfer().state)
            assertFalse("finish" in computer.actions)
            assertEquals(field != "upload", "abort" in computer.actions)
        }
    }

    @Test fun onlyAPairedDenialCanRetireTheEnrollment() {
        val phone = DeviceEnvelope.generate()
        val hub = DeviceEnvelope.generate()
        val phonePublic = DeviceEnvelope.public(phone).base64url()
        val hubPublic = DeviceEnvelope.public(hub).base64url()
        var status = 401
        val client = DeviceClient(hubPublic, phone, { bytes ->
            if (status != 200) DeviceHttpReply(status) else {
                val request = JSONObject(DeviceEnvelope.open(JSONObject(bytes.toString(Charsets.UTF_8)),
                    DeviceEnvelope.REQUEST_INFO, target.destination.device, hub, phonePublic))
                val refusal = DeviceEnvelope.sealResponse(JSONObject().put("status", 403),
                    request.getString("nonce"), phonePublic, hub)
                DeviceHttpReply(200, refusal.toString().toByteArray())
            }
        }, target.destination.device)
        fun attempt() = runBlocking {
            plan.transfer({}, { DriveTransfer(it.slot, client::send) }) { _, _, _ -> error("read a rejected snapshot") }
        }
        for (code in listOf(401, 403, 400, 503)) {
            status = code
            assertEquals(DriveState.WAITING, attempt().state)
        }
        status = 200
        assertEquals(DriveState.RECONFIRM, attempt().state)
    }

    @Test fun revokedOrCancelledMidFlightAbortsOnlyTheOriginalUploadAndNeverFinishes() {
        for (cancelled in listOf(false, true)) {
            val computer = Computer()
            val active = {
                if ("chunk" in computer.actions) {
                    if (cancelled) throw CancellationException()
                    throw DriveFailure(DriveState.RECONFIRM)
                }
            }
            if (cancelled) assertThrows(CancellationException::class.java) {
                computer.transfer(ByteArray(chunkSize + 1), active)
            } else assertEquals(DriveState.RECONFIRM, computer.transfer(ByteArray(chunkSize + 1), active).state)
            assertEquals(listOf("status", "begin", "chunk", "abort"), computer.actions)
        }
        val changed = Computer()
        assertEquals(DriveState.CHANGED, changed.transfer(verify = { throw PhoneArchiveChanged() }).state)
        assertEquals(listOf("status", "begin", "chunk", "abort"), changed.actions)
    }

    @Test fun theTransportChecksItsOwnGrantAfterBufferingAndALateReceiptCannotRestartAStoppedPlan() {
        val denied = Computer()
        val result = runBlocking {
            plan.transfer({
                if ("chunk" in denied.actions) throw DriveFailure(DriveState.RECONFIRM)
            }, { DriveTransfer(it.slot, denied::send) }) { _, sink, _ ->
                // Even an independent writer with no cancellation logic must
                // not supersede the transport's own enrollment checks.
                sink.writeVerified({}) { open -> open().write(ByteArray(chunkSize + 7)) }
            }
        }
        assertEquals(DriveState.RECONFIRM, result.state)
        assertEquals(listOf("status", "begin", "chunk", "abort"), denied.actions)
        assertEquals(result, runBlocking {
            result.requested().transfer({}, { error("contacted a revoked computer") }) { _, _, _ -> error("read audio") }
        })
        val stopped = Computer()
        val late = stopped.transfer(active = {
            if ("finish" in stopped.actions) throw DriveFailure(DriveState.RECONFIRM)
        })
        assertEquals("finish", stopped.actions.last())
        assertEquals(DriveState.RECONFIRM, late.state)
        assertEquals(plan.last, late.last)
    }

    @Test fun directErrorsAndRetryIntervalsStaySeparateFromTheIndependentAccount() {
        for ((code, expected) in listOf(400 to DriveState.RECONFIRM, 403 to DriveState.RECONFIRM,
            409 to DriveState.UNCONFIRMED, 503 to DriveState.FOLDER, 507 to DriveState.FULL)) {
            val computer = Computer()
            computer.reply = { action, reply -> if (action == "chunk") throw DeviceStatus(code, "backup.transfer") else reply }
            val result = computer.transfer()
            assertEquals(expected, result.state)
            assertEquals(plan.last, result.last)
            assertEquals("abort", computer.actions.last())
            assertFalse(result.due(result.attempted + 3_599_999))
            assertEquals(expected != DriveState.RECONFIRM, result.due(result.attempted + 3_600_000))
        }
        val offline = runBlocking {
            plan.transfer({}, { throw MacUnavailable(false) }) { _, _, _ -> error("started offline") }
        }
        assertEquals(DriveState.WAITING, offline.state)
        assertFalse(offline.due(offline.attempted + 299_999))
        assertTrue(offline.due(offline.attempted + 300_000))
        val saved = Computer().transfer()
        assertFalse(saved.due(saved.attempted + 86_399_999))
        assertTrue(saved.due(saved.attempted + 86_400_000))
        assertTrue(saved.requested().due(saved.attempted))
        assertEquals(saved, DrivePlan.read(saved.localJson()))
        assertFalse(saved.toString().contains(saved.key))
        val profile = PhoneProfile(CloudAccount(Provider.WEBDAV, "https://storage.example/", "sky", "cloud-only"),
            newPhoneBackupKey(), last = 2_000, clips = 1)
        assertNotEquals(profile.key, plan.key)
        val report = phoneBackupReport { profile.json() }
        assertEquals("audio", report.getString("mode"))
        assertFalse(report.has("join"))
        for (value in listOf(plan.key, profile.key, "cloud-only", target.slot)) assertFalse(report.toString().contains(value))
        assertEquals("off", phoneBackupReport { null }.getString("mode"))
    }
}
