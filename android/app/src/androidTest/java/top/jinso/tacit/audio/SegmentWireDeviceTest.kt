package top.jinso.tacit.audio

import android.content.Context
import android.content.ContextWrapper
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.IOException
import java.time.ZoneOffset
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import top.jinso.tacit.core.*
import top.jinso.tacit.data.*
import top.jinso.tacit.openPhoneLibrary
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.EncryptedTimelineDisk
import top.jinso.tacit.sync.RelayJournal
import top.jinso.tacit.sync.SegmentChannel
import top.jinso.tacit.sync.TimelineCache
import top.jinso.tacit.sync.uploadBatch

/** Real encrypted recordings, database, playback queue and cache. Only authenticated hub replies are simulated. */
class SegmentWireDeviceTest {
    private fun isolated(test: suspend (Context) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "wire-${UUID.randomUUID()}"
        val dir = File(base.noBackupFilesDir, name)
        val keys = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = dir.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(keys::add), mode)
        }
        try { runBlocking { test(context) } } finally {
            dir.deleteRecursively()
            keys.forEach(base::deleteSharedPreferences)
        }
    }

    @Test fun registerPrepareRestartSwitchAndAcknowledge() = isolated { context ->
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        var vault = Vault(context, prefs)
        val destination = SyncDestination("fixture-hub", "android-abcdefgh")
        val device = destination.device
        val connection = JSONObject().put("hub", destination.hub).put("device", device)
        val player = SamplePlayback()
        val lock = Any()
        var store = EncryptedAudioStore(context, player::stopClip)
        val start = 1800000000000L
        val scene = UUID.randomUUID().toString()
        val run = UUID.randomUUID().toString()
        try {
            vault.pairSyncConnection(connection)
            // Register the exact v2 files an existing installation would have recorded.
            store.formats.setLegacy(true)
            val source = varyingLevel(480000)
            val a = store.add(source, start, captureRun = run, firstFrame = 960000)
            val b = store.add(ShortArray(96000) { 37 }, start + 30000, captureRun = run, firstFrame = 1440000)
            store.formats.setLegacy(false)
            fun row(from: Int, length: Int, text: String) = JSONObject().put("speaker", "voice")
                .put("start", from).put("length", length).put("text", text)
            fun publish(id: String, rows: List<JSONObject>): String {
                val clip = store.clips().single { it.audioClipId() == id }.put("analyzed", true).put("conversation", scene)
                val publication = checkNotNull(audioPublication(clip, rows, ZoneOffset.UTC) { "我" })
                val root = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "合成", publication.body, publication.start,
                    publication.end, sourceRef = "audio:$id", method = "asr", conversationScene = scene)))
                val saved = JSONArray(rows.map { JSONObject(it.toString()).put("label", 1) })
                rows.forEach { it.remove("text"); it.put("record", root).put("done", true) }
                clip.put("utterances", JSONArray(rows))
                store.addTranscript(JSONObject().put("recordId", root).put("clipId", id).put("conversationId", scene)
                    .put("start", publication.start).put("end", publication.end).put("utterances", saved))
                store.save(clip)
                return root
            }
            store.clips().last().put("previousAudio", AudioContinuation(a, 16000).json())
            val first = publish(a, listOf(row(1, 16000, "竹篮"), row(464000, 16000, "纸船")
                .put("nextAudio", AudioContinuation(b, 16000).json())))
            val last = publish(b, listOf(row(24000, 24000, "木桥"), row(64000, 16000, "月亮")))
            val recordings = SegmentRecordings(store, vault, lock) { null }
            assertTrue(recordings.pending(destination).isEmpty())
            val ids = vault.uploadBatch(destination).map { it.first }
            assertEquals(setOf(first, last), ids.toSet())
            vault.applyReceipt(destination, ids, emptyMap())
            val second = store.clips().last()
            second.put("cutFirst", 1440001)
            assertTrue(recordings.pending(destination).isEmpty())
            second.put("cutFirst", 1440000)
            val recording = recordings.read(destination, first)
            val manifest = recording.manifest
            assertEquals(1L, SegmentTrack(recording.anchors).samples(recording.roots.first().lines.first()).first)
            val op = Ids.next()
            val tasks = listOf(first, last).mapIndexed { i, id ->
                JSONObject().put("root", id).put("owner", device).put("revision", id).put("manifest", manifest)
                    .put("generation", 0).put("origin", recording.origin).put("audio", "mapped").put("ticket", "ticket")
                    .put("cut", JSONArray("[29000000,33000000]")).put("keep", JSONArray("[[$i]]"))
                    .put("samples", JSONArray().put(JSONObject().put("id", recording.origin)
                        .put("range", JSONArray(if (i == 0) "[464000,496000]" else "[480000,528000]"))))
            }
            val decision = JSONObject().put("op", op).put("state", "preview").put("prepare", JSONArray(tasks))
            val fragments = listOf(Ids.next(), Ids.next())
            val roots = tasks.mapIndexed { i, task -> JSONObject(task.toString()).put("proof", manifest)
                .put("fragments", JSONArray().put(JSONObject().put("ordinal", 0).put("new_id", fragments[i]).put("new_ref", Ids.next()))) }
            val timeline = TimelineCache(EncryptedTimelineDisk(context))
            timeline.bind(device)
            timeline.apply(1, 1, JSONArray())
            assertTrue(timeline.usage().bytes > 0)
            var committed = false
            var interrupt = true
            var failRegistration = true
            val sent = mutableListOf<String>()
            val phases = mutableListOf<String>()
            var engine = SegmentDeleteAudio(store, vault, lock)
            fun channel() = SegmentChannel(destination, vault, engine, SegmentRecordings(store, vault, lock) { null },
                { withdrawn ->
                    timeline.clearForSegment()
                    if (withdrawn.isNotEmpty()) RelayJournal(connection, {}).withdrawSegmentVersions(withdrawn)
                }, {}) { method, body ->
                assertEquals("audio_cut_v1", body.getString("capability"))
                when (method) {
                    "audio.cut.register" -> {
                        sent.add(body.getString("root"))
                        assertFalse(body.toString().contains("纸船"))
                        assertEquals(2, body.getJSONArray("lines").length())
                        val anchors = body.getJSONArray("tracks").getJSONObject(0).getJSONArray("anchors")
                        val span = body.getJSONArray("span")
                        assertEquals(span.getLong(0), anchors.getJSONArray(0).getLong(0))
                        assertEquals(span.getLong(1), anchors.getJSONArray(anchors.length() - 1).getLong(0))
                        if (failRegistration) { failRegistration = false; throw IOException("lost") }
                        JSONObject().put("registered", true)
                    }
                    "audio.cut.pull" -> {
                        val page = JSONObject().put("head", if (committed) 1 else 0).put("more", false)
                        if (!committed) page.put("decision", decision)
                        else if (body.getLong("after") == 0L) {
                            val role = body.getString("role")
                            page.put("entry", JSONObject().put("role", role).put("target", device).put("seq", 1)
                                .put("op", op).put("receipt", "receipt").put("phase", "pending")
                                .put("roots", JSONArray(roots)).put("reset", role == "viewer"))
                        } else page
                    }
                    else -> {
                        assertEquals("audio.cut.progress", method)
                        if (body.getString("phase") == "prepared") assertEquals(2, body.getJSONArray("proofs").length())
                        phases.add(body.getString("role") + "/" + body.getString("phase"))
                        body
                    }
                }
            }
            try { channel().register(); fail() } catch (_: IOException) {}
            channel().register()
            channel().register()
            assertEquals(listOf(first, first, last), sent)
            // Migrate one block. The already registered manifest is stable, while preparation
            // and restart must check the new physical ciphertext and the still-raw neighbour.
            assertTrue(store.formats.rewrite(lock, a, 480000, false, cutCapable = true) > 0)
            assertEquals(PackedPcm.ARCHIVE, store.versionOf("$a.pcm.enc"))
            val migrated = recordings.read(destination, first)
            assertEquals(manifest, migrated.manifest)
            assertNotEquals(recording.blocks.first().ciphertext, migrated.blocks.first().ciphertext)
            assertEquals(recording.blocks.last(), migrated.blocks.last())
            // Simulate packing between the first read and journal creation. The next poll must
            // be free to use the new ciphertext, without waiting for cancellation from the hub.
            assertThrows(IllegalStateException::class.java) {
                SegmentDeleteSync(engine, destination.hub).prepare(decision, device, recording)
            }
            assertNull(engine.pending())
            assertTrue(vault.segmentFences.value.isEmpty())
            assertTrue(store.exists(a) && store.exists(b))
            val draft = vault.correctConversationLine(first, TranscriptLineCorrection(first, 1, "纸船"), "草稿")
            assertEquals(listOf(draft), vault.uploadBatch(destination).map { it.first })
            vault.applyReceipt(destination, listOf(draft), mapOf(0 to LINE_CORRECTION_CONFLICT))
            assertEquals("草稿", vault.conflictedConversationLines(first)[1]?.input)
            val playing = checkNotNull(player.toggle("sample"))
            player.selectClip(playing, b)
            var released = false
            player.play(playing, {}, { released = true })
            channel().poll(false)
            assertTrue(released)
            assertTrue(vault.segmentFences.value.containsAll(listOf(first, last)))
            assertEquals(SegmentPhase.PREPARED, engine.pending()?.phase)
            assertThrows(IllegalStateException::class.java) { vault.get(first) }
            vault.close()
            vault = Vault(context, prefs)
            store = EncryptedAudioStore(context, player::stopClip)
            engine = SegmentDeleteAudio(store, vault, lock) {
                if (interrupt && it == "manifestSwapped") { interrupt = false; throw IOException("interruption") }
            }
            assertEquals(SegmentPhase.PREPARED, engine.recover { null }?.phase)
            assertFalse(store.exists(a))
            val queued = checkNotNull(player.toggle("queued", Any(), TranscriptAudio(first, a, 1, 464000, 480000)))
            committed = true
            try { channel().poll(true); fail() } catch (_: IOException) {}
            assertFalse(player.isActive(queued))
            assertEquals(0L, timeline.usage().bytes)
            vault.saveBackupProfile(JSONObject())
            vault.close()
            store = EncryptedAudioStore(context, player::stopClip)
            var deletionQueued = false
            val recovered = openPhoneLibrary(context, prefs, store, lock, onBackupDeletion = { deletionQueued = true })
            vault = recovered.vault
            engine = recovered.segments
            assertEquals(SegmentPhase.CLEANED, engine.status(op)?.phase)
            assertTrue("Replaying a committed cut must schedule cloud revocation", deletionQueued)
            assertNull(vault.get(first))
            assertNull(vault.get(draft))
            assertTrue(vault.conflictedConversationLines(first).isEmpty())
            assertTrue(vault.list("纸船").isEmpty())
            assertTrue(vault.get(fragments[0])!!.body.contains("竹篮"))
            assertTrue(vault.get(fragments[1])!!.body.contains("月亮"))
            assertArrayEquals(FloatArray(source.size) { if (it < 464000) source[it] / 32768f else 0f }, store.pcm(a), 0f)
            assertTrue(store.pcm(b).withIndex().all { (n, v) -> (v == 0f) == (n < 48000) })
            timeline.apply(2, 2, JSONArray())
            channel().poll(true)
            assertEquals(0L, timeline.usage().bytes)
            assertEquals(SegmentPhase.ACKED, engine.status(op)?.phase)
            assertEquals(listOf("recorder/blocked", "recorder/switched", "recorder/cleaned",
                "viewer/blocked", "viewer/switched", "viewer/cleaned"), phases.takeLast(6))
            assertEquals(listOf(1L, 1L), vault.segmentCursors(destination.hub).map { it.seq })
        } finally { vault.close() }
    }
}
