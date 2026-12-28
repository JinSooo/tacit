package top.jinso.tacit.sync

import android.os.Build
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.TextSyncState
import top.jinso.tacit.audio.*
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.Ids
import top.jinso.tacit.data.Keys
import top.jinso.tacit.data.SegmentCursor
import top.jinso.tacit.data.Vault
import top.jinso.tacit.data.liveDestination
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.LoopbackServer
import top.jinso.tacit.ui.reply
import java.io.File
import java.io.IOException
import java.time.Instant
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

/** The real audio runtime owns the app Vault. Only run in the disposable emulator package. */
class PendingAudioSyncDeviceTest {
    private enum class Trigger { PHONE, COMPUTER, EXPLICIT_ONLY }

    @Test fun directDeliversTextWhileAnOldRecordingCannotBeErased() = exercise(false, Trigger.PHONE)
    @Test fun relayDeliversTextWhileAnOldRecordingCannotBeErased() = exercise(true, Trigger.PHONE)
    @Test fun directFirstSeesTheDeletionFromTheComputer() = exercise(false, Trigger.COMPUTER)
    @Test fun relayFirstSeesTheDeletionFromTheComputer() = exercise(true, Trigger.COMPUTER)
    @Test fun directContinuesAfterExplicitCleanupAloneFindsAnOrphan() = exercise(false, Trigger.EXPLICIT_ONLY)
    @Test fun relayContinuesAfterExplicitCleanupAloneFindsAnOrphan() = exercise(true, Trigger.EXPLICIT_ONLY)

    private fun exercise(relay: Boolean, trigger: Trigger) = runBlocking(Dispatchers.IO) {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as TacitApp
        assumeTrue(Build.HARDWARE == "ranchu" && app.packageName.startsWith("top.jinso.tacit.testclear."))
        check(!AudioRuntime.capturing() && !app.prefs.audioCaptureWanted && !PhoneTrial.paired(app))
        val vault = app.vault
        check(vault.syncConnection() == null && vault.localConversationRecords().isEmpty())
        check(vault.pendingActivityAudio().isEmpty())
        val runtime = AudioRuntime.get(app)
        runtime.requireInitialized()
        check(runtime.store.clips().isEmpty() && runtime.store.speakers().isEmpty())
        val enabled = app.prefs.enabled(Sources.AUDIO)
        val clip = UUID.randomUUID().toString()
        val file = File(app.noBackupFilesDir, "audio/$clip.pcm.enc")
        val created = mutableListOf<String>()
        fun record(ref: String, text: String, temporary: Boolean = false): String {
            val at = System.currentTimeMillis()
            return checkNotNull(vault.ingest(Draft(Sources.AUDIO, "展览", text, at, at + 1000,
                sourceRef = "audio:$ref", method = "asr"), ZoneOffset.UTC,
                freshMicrophone = temporary || trigger == Trigger.COMPUTER && ref == clip)).also(created::add)
        }
        val peer = Peer(relay)
        val previous = SegmentCursor("android-cccccccc", "recorder", 3, Ids.next())
        try {
            app.prefs.setEnabled(Sources.AUDIO, true)
            peer.connect(app, previous.device.takeIf { trigger == Trigger.COMPUTER })
            val destination = checkNotNull(vault.syncConnection().liveDestination())
            // Enroll a synthetic retry slot without enabling a second network service.
            if (trigger != Trigger.EXPLICIT_ONLY) vault.saveSyncConnection(checkNotNull(vault.syncConnection()).put("textSyncSince", 1L))
            val old = record(clip, "我：旧展板撤下了。")
            val outbox = vault.textSyncOutbox(destination)
            if (trigger == Trigger.COMPUTER) assertFalse(outbox.entries(all = true).single { it.root == old }.withdraw)
            val first = record(UUID.randomUUID().toString(), "[10:00:00] 对方 1：展柜星期一送到。")
            val second = record(UUID.randomUUID().toString(), "我：核对清单。")
            // A is locally pending. An independent recording B already has an attempted
            // temporary copy when its authenticated deletion arrives from the computer.
            val another = if (trigger != Trigger.PHONE) null else {
                val b = record(UUID.randomUUID().toString(), "我：收起第二块展板。", temporary = true)
                val entry = outbox.entries(all = true).single { it.root == b }
                val version = checkNotNull(outbox.record(entry))
                assertTrue(outbox.prepare(entry, TextSyncState("test", 1, version.version,
                    JSONObject().put("fixture", 1)), version))
                b
            }
            val confirmed = listOfNotNull(old, first, second, another)
            assertEquals(confirmed, vault.uploadBatch(destination).map { it.first })
            vault.applyReceipt(destination, confirmed, emptyMap())
            peer.ref = vault.audioSourceRef(clip)
            if (trigger != Trigger.EXPLICIT_ONLY) peer.changes(old, first, second, another)
            synchronized(runtime.lock) {
                runtime.store.writeLegacy(file.name, ByteArray(SAMPLE_RATE * 2) { 13 })
                runtime.store.sweep()
                if (trigger == Trigger.PHONE) {
                    vault.deleteLocalActivityRecords(setOf(old))
                    runtime.markActivityAudioPendingLocked()
                }
            }
            val encrypted = file.readBytes()
            val fresh = record(UUID.randomUUID().toString(), "我：新展板明天送到。")
            // Drive only the explicit rounds below. A delayed new-record worker can otherwise run
            // during a later test using the same disposable installation.
            SyncWorker.cancel(app)
            val phase = if (relay) SegmentPhase.ACKED else SegmentPhase.CLEANED
            if (trigger == Trigger.PHONE) {
                assertThrows(UnknownAudioRange::class.java) { runtime.requireInitialized() }
                assertEquals(listOf(old), vault.pendingDeletes(destination))
                // A cursor saved just before preparation has no receipt. It still blocks replay.
                vault.saveSegmentCursor(destination.hub, previous)
                val channel = SegmentChannel(destination, vault, runtime.segmentDelete,
                    SegmentRecordings(runtime.store, vault, runtime.lock) { null }, {}, {}) { _, _ -> throw AssertionError("Unexpected pull") }
                val blocked = runCatching { channel.poll(viewer = true, recorderReady = runtime.readyForAudioSync()) }
                assertTrue(blocked.exceptionOrNull() is IllegalStateException)
                assertTrue(previous in vault.segmentCursors(destination.hub))
                vault.saveSegmentCursor(destination.hub, previous.copy(pending = null))
            } else {
                assertTrue(vault.pendingActivityAudio().isEmpty())
                assertTrue(runtime.readyForAudioSync())
                if (trigger == Trigger.COMPUTER) {
                    completedCursor(vault, destination.hub, previous, phase)
                    peer.refusedRecorder = previous.device
                }
            }

            val outboundDeletes = if (trigger == Trigger.PHONE) listOf(old) else emptyList()
            repeat(2) { attempt ->
                peer.reads.clear()
                app.sync.run(retry = false)
                assertNull(vault.syncConnection()?.opt("error"))
                assertEquals(outboundDeletes, peer.deletes)
                assertEquals(listOf(fresh), peer.uploads)
                assertTrue(vault.pendingDeletes(destination).isEmpty())
                assertEquals(0, vault.pendingCount())
                assertTrue("viewer" in peer.roles)
                assertTrue(peer.operations.indexOf("audio.cut.pull") < peer.operations.indexOf("ingest"))
                assertFalse("sync.ack" in peer.operations || "audio.sync.ack" in peer.operations)
                if (trigger == Trigger.PHONE) {
                    assertEquals(List(attempt + 1) { "viewer" }, peer.roles)
                    assertTrue(peer.operations.indexOf("audio.cut.pull") < peer.operations.indexOf("delete"))
                    assertTrue(peer.operations.indexOf("delete") < peer.operations.indexOf("ingest"))
                    assertNull(vault.get(old))
                    assertEquals(old, vault.pendingActivityAudio().single().id)
                    val held = outbox.entries(all = true).single { it.root == another }
                    assertTrue("A different pending erasure must not leave B publishable", held.withdraw)
                    assertNull(held.state?.packet)
                    assertNull(outbox.record(held))
                    assertNotNull(vault.get(checkNotNull(another)))
                    assertThrows(UnknownAudioRange::class.java) { runtime.requireInitialized() }
                } else {
                    assertTrue("audio.sync" in peer.operations)
                    assertNotNull(vault.get(old))
                    assertTrue(vault.pendingActivityAudio().isEmpty())
                    if (trigger == Trigger.COMPUTER) {
                        assertTrue(outbox.entries(all = true).single { it.root == old }.withdraw)
                        assertEquals(attempt + 1, peer.refusals)
                        assertTrue("recorder" in peer.roles)
                        assertTrue(previous in vault.segmentCursors(destination.hub))
                        peer.checkFirstIdentity(vault)
                        assertEquals(phase, runtime.segmentDelete.status(checkNotNull(previous.pending))?.phase)
                    }
                }
                if (trigger != Trigger.EXPLICIT_ONLY) {
                    assertEquals(listOf(0, 4, 5), peer.reads)
                    peer.verifyChanges(vault, first, second)
                } else assertEquals(listOf(0), peer.reads)
                assertFalse(vault.erasedAudioRef(peer.ref))
                assertArrayEquals(encrypted, file.readBytes())
            }

            synchronized(runtime.lock) { runtime.store.removeAtomic(file) }
            app.sync.run(retry = false)
            assertNull(vault.syncConnection()?.opt("error"))
            assertTrue(vault.pendingActivityAudio().isEmpty())
            assertTrue("recorder" in peer.roles)
            assertTrue("audio.sync.ack" in peer.operations)
            if (trigger == Trigger.EXPLICIT_ONLY) {
                assertNotNull(vault.get(old))
                assertTrue(peer.acks.isEmpty())
            } else {
                assertTrue(vault.erasedAudioRef(peer.ref))
                assertNull(vault.get(old))
                assertEquals(listOf(4, 5, 8), peer.acks)
                if (another != null) assertTrue(vault.isRecordDeleted(another))
                peer.verifyChanges(vault, first, second)
            }
            assertEquals(outboundDeletes, peer.deletes)
            assertEquals(listOf(fresh), peer.uploads)
        } finally {
            vault.saveSyncConnection(null)
            SyncWorker.cancel(app)
            app.prefs.setEnabled(Sources.AUDIO, enabled)
            synchronized(runtime.lock) { runtime.store.removeAtomic(file) }
            runtime.requireInitialized()
            created.filter { vault.get(it) != null }.forEach { vault.delete(it) }
            peer.server.close()
        }
    }

    // Model a power loss after the journal finished but before saveSegmentCursor. No real cut or
    // key is needed to represent the locally completed operation, and the loopback hub denies it.
    private fun completedCursor(vault: Vault, hub: String, cursor: SegmentCursor, phase: SegmentPhase) {
        val clip = UUID.randomUUID().toString()
        val plan = SegmentDeletePlan(hub, checkNotNull(cursor.pending), Ids.next(), "fixture", 0, 1,
            0L..1L, listOf(SegmentDeleteBlock(clip, 0, SAMPLE_RATE, "fixture")),
            listOf(SegmentRoot(Ids.next(), clip, emptyList())))
        vault.segmentWrite {
            vault.segmentJournal.begin(plan)
            vault.segmentJournal.advance(plan.opId, SegmentPhase.CLEANED, cursor.seq + 1)
            if (phase == SegmentPhase.ACKED) vault.segmentJournal.advance(plan.opId, phase)
        }
        vault.saveSegmentCursor(hub, cursor)
    }

    /** Both routes use the production envelopes and receipts, entirely on loopback. */
    private class Peer(private val relay: Boolean) {
        private val hub = DeviceEnvelope.generate()
        private val phone = DeviceEnvelope.generate()
        private val phoneKey = DeviceEnvelope.public(phone).base64url()
        private val hubId = List(26) { ('a'..'z').random() }.joinToString("")
        private val device = "android-bbbbbbbb"
        private val up = ByteArray(16) { 2 }.base64url()
        private val down = ByteArray(16) { 3 }.base64url()
        private val replies = mutableMapOf<String, JSONObject>()
        val operations = CopyOnWriteArrayList<String>()
        val roles = CopyOnWriteArrayList<String>()
        val deletes = CopyOnWriteArrayList<String>()
        val uploads = CopyOnWriteArrayList<String>()
        val reads = CopyOnWriteArrayList<Int>()
        val acks = CopyOnWriteArrayList<Int>()
        private val firstEdit = Ids.next()
        private val laterEdit = Ids.next()
        private val retracted = Ids.next()
        private val alias = Ids.next()
        private val updated = "[10:00:00] 对方 1：展柜星期二送到。"
        @Volatile private var pages = emptyMap<Int, JSONObject>()
        @Volatile var refusedRecorder: String? = null
        @Volatile var refusals = 0
        @Volatile lateinit var ref: String

        fun changes(old: String, first: String, second: String, another: String?) {
            fun row(seq: Int, kind: String) = JSONObject().put("seq", seq).put("kind", kind)
            fun edit(seq: Int, id: String, root: String, text: String) = row(seq, "correction").put("record",
                JSONObject().put("source", Sources.CORRECTION).put("id", id).put("corrects", root)
                    .put("title", "展览").put("body", text).put("t_start", "2026-06-01T10:00:00Z")
                    .put("sensitivity", "normal"))
            fun page(cursor: Int, more: Boolean, vararg rows: JSONObject) = JSONObject().put("cursor", cursor)
                .put("more", more).put("participant_aliases", 1).put("changes", JSONArray(rows.toList()))
            pages = mapOf(
                0 to page(4, true,
                    row(1, "delete").put("id", old).apply {
                        // Also replay a legacy deletion without a source or ref after its text has gone.
                        if (!relay) put("source", Sources.AUDIO).put("source_ref", ref)
                    },
                    edit(2, firstEdit, first, updated),
                    edit(3, retracted, second, "我：过时的清单。"),
                    row(4, "summary_exclusion").put("id", first)),
                4 to if (another == null) page(5, true) else page(5, true,
                    row(5, "delete").put("id", another).apply { if (!relay) put("source", Sources.AUDIO) }),
                5 to page(8, false,
                    row(6, "delete").put("id", retracted).put("source", Sources.CORRECTION),
                    edit(7, laterEdit, second, "我：核对展位清单。"),
                    row(8, "participant_alias").put("record_id", first).put("line_index", 0)
                        .put("alias_revision", alias).put("participant", "1").put("name", "访客")),
            )
        }

        fun verifyChanges(vault: Vault, first: String, second: String) {
            assertEquals(firstEdit, vault.latestCorrection(first)?.id)
            assertEquals(laterEdit, vault.latestCorrection(second)?.id)
            assertEquals(setOf(first), vault.summaryExclusions(listOf(first, second)))
            assertEquals(alias, vault.participantAliases(first, updated)["1"]?.revision)
            assertTrue(vault.isRecordDeleted(retracted))
            assertNull(vault.get(retracted))
        }

        val server = LoopbackServer { path, body, output ->
            val nonce = path.substringAfterLast('/')
            val reply = when {
                !relay && path == "/v1/device/hello" -> JSONObject().put("v", 1).put("hub_id", hubId)
                !relay && path == "/v1/device" -> respond(body)
                !relay -> error("Unexpected direct route")
                path == "/v1/hello" -> JSONObject().put("tacit_relay", 1)
                    .put("limits", JSONObject().put("message_bytes", DEFAULT_MESSAGE_BYTES))
                path.contains("/messages?") -> JSONObject().put("messages", JSONArray())
                path.contains("/$up/messages/") -> JSONObject().also { replies[nonce] = respond(body) }
                path.contains("/$down/messages/") -> replies.remove(nonce) ?: JSONObject()
                else -> error("Unexpected route")
            }
            output.reply(reply.toString().toByteArray())
        }

        private val firstIdentity = "fixture-original" to "fixture-wrapped"

        fun checkFirstIdentity(vault: Vault) {
            assertEquals(firstIdentity, vault.pairingKey(hubId))
        }

        fun connect(app: TacitApp, previous: String?) {
            val secret = DeviceEnvelope.secret(phone)
            val wrapped = try { Keys(app).wrapDeviceKey(secret, phoneKey) } finally { secret.fill(0) }
            val config = RelayConfig(server.origin, ByteArray(16) { 1 }.base64url(), up, down, ByteArray(24).base64url())
            if (previous != null) {
                app.vault.pairSyncConnection(JSONObject().put("hub", hubId).put("device", previous)
                    .put("public", firstIdentity.first).put("private", firstIdentity.second))
                app.vault.saveSyncConnection(null)
                checkFirstIdentity(app.vault)
            }
            val invite = Invitation(hubId, "展馆", DeviceEnvelope.public(hub).base64url(), "fixture", emptyList(), Instant.MAX)
            val continuity = pairingContinuity(invite, phoneKey, app.vault.pairingKey(hubId)) { _, _ ->
                throw IOException("fixture: unavailable original proof")
            }
            assertNull(continuity.proof)
            app.vault.pairSyncConnection(JSONObject().put("hub", hubId).put("device", device).put("role", "view")
                .put("hubKey", DeviceEnvelope.public(hub).base64url()).put("public", phoneKey).put("private", wrapped.base64url())
                .put("addresses", JSONArray().apply { if (!relay) put(server.origin) })
                .put("relay", if (relay) config.json() else null), replaceContinuityKey = continuity.replaceStoredKey)
        }

        private fun respond(wire: String): JSONObject {
            val request = JSONObject(DeviceEnvelope.open(JSONObject(wire), DeviceEnvelope.REQUEST_INFO, device, hub, phoneKey))
            val op = request.getString("op").removePrefix("phone/1/")
            operations += op
            val body = request.getJSONObject("body")
            if (op == "audio.cut.pull" && body.getString("target") == refusedRecorder) {
                refusals++
                return DeviceEnvelope.sealResponse(JSONObject().put("status", 403).put("body", JSONObject()),
                    request.getString("nonce"), phoneKey, hub)
            }
            val result = when (op) {
                "relay" -> JSONObject().put("role", "view")
                "audio.cut.pull" -> JSONObject().put("head", body.getLong("after")).put("more", false)
                    .also { roles += body.getString("role") }
                "sync" -> body.getInt("cursor").let { cursor ->
                    reads += cursor
                    if (pages.isEmpty()) JSONObject().put("cursor", 0).put("more", false).put("changes", JSONArray())
                    else pages.getValue(cursor)
                }
                "sync.ack" -> JSONObject().put("ok", true).also { acks += body.getInt("cursor") }
                "audio.sync" -> JSONObject().put("delete_conversations", JSONArray().put(ref))
                "audio.sync.ack" -> JSONObject().put("acknowledged", true)
                "delete" -> body.getJSONArray("ids").strings().let { ids ->
                    deletes.addAll(ids)
                    // The hub reports the removed root plus a correction this phone hasn't received.
                    JSONObject().put("deleted", ids.size + 1)
                }
                "ingest" -> body.getJSONArray("records").objects().let { records ->
                    uploads.addAll(records.map { it.getString("id") })
                    JSONObject().put("accepted", records.size).put("duplicates", 0).put("rejected", JSONArray())
                }
                "conversations", OPERATION_CAPABILITIES -> JSONObject()
                "conversations.put" -> JSONObject().put("saved", JSONArray()).put("stale", JSONArray())
                PUBLISH_OPERATIONS -> JSONObject().put("accepted", body.getJSONArray("events").length())
                    .put("gaps", body.optJSONArray("gaps")?.length() ?: 0)
                else -> error("Unexpected operation $op")
            }
            return DeviceEnvelope.sealResponse(JSONObject().put("status", 200).put("body", result),
                request.getString("nonce"), phoneKey, hub)
        }
    }
}
