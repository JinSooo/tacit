package top.jinso.tacit.data

import android.content.Context
import android.content.ContextWrapper
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import top.jinso.tacit.audio.*
import top.jinso.tacit.core.Draft
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.EncryptedTimelineDisk
import top.jinso.tacit.sync.ProjectionCursor
import top.jinso.tacit.sync.TimelineCache
import top.jinso.tacit.sync.TimelineSync
import top.jinso.tacit.sync.uploadBatch
import java.io.File
import java.time.LocalDate
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class FreeSpaceDeviceTest {
    private fun isolated(test: (Context) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "free-space-${UUID.randomUUID()}"
        val root = File(base.noBackupFilesDir, name)
        val prefs = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = root.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(prefs::add), mode)
        }
        try { test(context) } finally {
            root.deleteRecursively()
            prefs.forEach(base::deleteSharedPreferences)
        }
    }

    @Test fun audioReclaimsOnlyDurablyPublishedLocalFilesAndKeepsHistoryAfterReopen() = isolated { context ->
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        val vault = Vault(context, prefs)
        val dir = File(context.noBackupFilesDir, "audio")
        val store = EncryptedAudioStore(context)
        val ledger = AudioLedger(store)
        val now = System.currentTimeMillis()
        val old = now - 30L * 86_400_000
        fun clip(start: Long, conversation: String, size: Int = 1600, rows: Int = 2): JSONObject {
            val id = store.add(ShortArray(size) { 7 }, start)
            val clips = store.clips()
            val clip = clips.single { it.getString("id") == id }
            if (store.conversation(conversation) == null) {
                store.addConversation(JSONObject().put("id", conversation).put("labels", JSONObject().put("voice-a", 1)))
            }
            return clip.put("conversation", conversation).put("analyzed", true)
                .put("utterances", JSONArray(List(rows) { n ->
                    JSONObject().put("start", n * 100).put("length", 100).put("speaker", "voice-a").put("done", false)
                }))
        }
        fun publish(clip: JSONObject, sourceClip: String? = clip.getString("id"),
            text: String = "fictional museum opens Saturday", saveVault: Boolean = true): String {
            val rows = clip.getJSONArray("utterances").objects()
            rows.forEach { it.put("text", text) }
            val publication = requireNotNull(audioPublication(clip, rows, java.time.ZoneOffset.UTC) { "Visitor" })
            val record = if (saveVault) requireNotNull(vault.ingest(Draft(Sources.AUDIO, "Fixture", publication.body,
                start = publication.start, end = publication.end, sourceRef = sourceClip?.let { "audio:$it" }, method = "asr")))
                else "missing-history"
            ledger.persistTranscript(clip, record)
            rows.forEach { it.remove("text"); it.put("done", true).put("record", record) }
            store.save(clip)
            return record
        }
        fun JSONObject.clipId() = getString("id")
        fun files(id: String) = dir.listFiles().orEmpty().filter { it.isFile && it.name.startsWith("$id.") }
        fun size(id: String) = files(id).sumOf { it.length() }
        // The index database grows and shrinks with ordinary writes; reclaimed space is counted from the PCM files.
        fun footprint() = dir.listFiles().orEmpty().filter { it.isFile && !it.name.startsWith(AUDIO_INDEX_DB) }
            .associate { it.name to it.length() }
        try {
            vault.pairSyncConnection(JSONObject().put("hub", "fixture-hub").put("device", "fixture-phone"))
            val eligible = clip(old, "complete").clipId()
            val record = publish(store.clips().single { it.clipId() == eligible })
            val eligible2 = clip(old + 1_000, "complete-2", size = 2400)
            publish(eligible2, text = "another completed recording")
            val staleFile = clip(old + 2_000, "vanished")
            publish(staleFile, text = "record survives already absent audio")
            val retry = clip(old + 3_000, "retry")
            publish(retry)
            // Recovery files count toward physical deletion. A blocked PCM leaves its primary file for retry.
            val retryPcm = File(dir, "${retry.clipId()}.pcm.enc")
            File(retryPcm.path + ".bak").writeBytes(retryPcm.readBytes())
            val blocker = File(retryPcm.path + ".new").apply { mkdir() }
            val played = clip(old + 4_000, "playing").also { publish(it) }
            val protectedWorker = clip(old + 5_000, "worker").also { publish(it) }
            val active = clip(now - 2_000, "active").also { publish(it) }
            val waiting = clip(old + 6_000, "waiting").also { store.save(it) }
            val skipped = clip(old + 7_000, "skipped").also {
                it.getJSONArray("utterances").objects().forEach { it.put("done", true) }
                store.save(it)
            }
            val partial = clip(old + 8_000, "partial").also {
                val id = publish(it)
                // A legacy/piecemeal batch can have a record on one utterance yet still require the same PCM.
                it.getJSONArray("utterances").getJSONObject(1).put("done", false).put("text", "awaiting publish").remove("record")
                store.save(it)
                assertNotNull(vault.get(id))
            }
            val needsMyVoice = clip(old + 9_000, "partial").also { publish(it) }
            // Noise in a finished conversation does not keep its transcribed audio, and stays itself.
            val noise = clip(old + 9_100, "retry").also {
                it.getJSONArray("utterances").objects().forEach { row -> row.put("done", true) }
                store.save(it)
            }
            val unproven = clip(old + 10_000, "no-history").also { publish(it, saveVault = false) }
            val workerStaged = clip(old + 11_000, "asr-staged").also {
                it.put("textPrepared", true).getJSONArray("utterances").getJSONObject(0).put("text", "staged fixture")
                store.saveClip(it)
            }
            val wrongOwner = clip(old + 12_000, "wrong-owner").also { publish(it, sourceClip = "different-device-clip") }
            val foreign = clip(old + 13_000, "imported").put("origin", "import:fixture").also { publish(it) }
            val oldPending = clip(old + 14_000, "legacy-import").put("pendingImport", true).also { publish(it) }
            val lostAudioIndex = clip(old + 15_000, "no-ledger").also {
                val id = publish(it)
                store.erase(emptySet(), { false }) { row -> row.getString("recordId") == id }
            }
            val legacy = clip(old + 16_000, "legacy").also {
                val id = publish(it)
                val textless = JSONObject(checkNotNull(store.transcript(id)).toString())
                textless.getJSONArray("utterances").getJSONObject(0).remove("text")
                store.erase(emptySet(), { false }) { row -> row.getString("recordId") == id }
                store.addTranscript(textless)
                store.save()
            }
            val recentUnassigned = store.add(ShortArray(100) { 4 }, now - 1_000)
            val staleNewlyPublished = clip(old + 17_000, "just-published").also { store.save(it) }
            val protected = listOf(played, protectedWorker, active, waiting, skipped, partial, needsMyVoice, noise,
                unproven, workerStaged, wrongOwner, foreign, oldPending, lostAudioIndex, legacy).map { it.clipId() } + recentUnassigned
            val ownSummary = ConversationSummary("fixture-summary", listOf(record), old, old + 100,
                "Fixture title", "Fixture summary", listOf("Fixture point"))
            val ownRevisions = requireNotNull(vault.summaryInputRevisions(ownSummary.recordIds))
            vault.saveOwnSummary(ownSummary, ownRevisions)
            val beforeWire = vault.wire(record)
            val beforeHistory = File(context.noBackupFilesDir, "history.db").readBytes()
            val protectedBefore = protected.associateWith { id -> files(id).associate { it.name to it.readBytes().toList() } }
            val protection = AudioCleanupProtection(now - 60_000, played.clipId(), setOf("worker"))
            val beforePreview = footprint()
            // Use a cold store so a preview regression would trigger migration/sweeps and change the directory.
            val preview = EncryptedAudioStore(context).publishedAudioPreview(protection, vault::hasLocalAudioTranscript)
            assertEquals(beforePreview, footprint())
            assertEquals(setOf(eligible, eligible2.clipId(), staleFile.clipId(), retry.clipId()), preview.clipIds)
            assertEquals(preview.clipIds.sumOf(::size), preview.bytes)
            assertTrue(ledger.listConversations().single { it.id == "complete" }.audioAvailable)

            // The confirmation keeps its original selection. A vanished file is not counted as reclaimed,
            // a new publication is not added, and a newly active file is rechecked.
            files(staleFile.clipId()).forEach { assertTrue(it.delete()) }
            publish(staleNewlyPublished)
            val beforeDelete = footprint().values.sum()
            val current = protection.copy(busyConversations = setOf("worker", "complete-2"))
            val first = store.reclaimPublishedAudio(preview, current, vault::hasLocalAudioTranscript)
            assertTrue(first.incomplete)
            assertEquals(beforeDelete - footprint().values.sum(), first.bytes)
            assertFalse(store.exists(eligible))
            assertTrue(store.exists(retry.clipId()))
            assertTrue(store.exists(eligible2.clipId()))
            assertTrue(store.exists(staleNewlyPublished.clipId()))
            assertFalse(ledger.listConversations().single { it.id == "complete" }.audioAvailable)
            assertNull(pickConversationSample(store.clips(), "complete", store::exists))
            assertEquals(listOf(record), ledger.listConversations().single { it.id == "complete" }.recordIds)
            assertTrue(blocker.delete())
            val beforeRetry = footprint().values.sum()
            val second = store.reclaimPublishedAudio(preview, current, vault::hasLocalAudioTranscript)
            assertEquals(ReclaimedSpace(beforeRetry - footprint().values.sum()), second)
            assertTrue(second.bytes > 0)
            assertEquals(ReclaimedSpace(0), store.reclaimPublishedAudio(preview, current, vault::hasLocalAudioTranscript))
            assertEquals(protectedBefore, protected.associateWith { id -> files(id).associate { it.name to it.readBytes().toList() } })
            assertEquals(beforeWire, vault.wire(record))
            // Stored summaries remember the transcript versions they were written from.
            assertEquals(ownSummary.copy(recordRevisions = ownRevisions), vault.ownSummaries().single())
            assertTrue(vault.uploadBatch(SyncDestination("fixture-hub", "fixture-phone")).any { it.first == record })
            assertTrue(vault.list(query = "fictional museum").any { it.id == record })
            assertFalse(beforeHistory.toString(Charsets.ISO_8859_1).contains("fictional museum"))
            val reopened = EncryptedAudioStore(context)
            assertEquals(ledger.render(record, "missing"), AudioLedger(reopened).render(record, "missing"))
            assertTrue(AudioLedger(reopened).render(record, "missing").contains("fictional museum"))
            assertFalse(AudioLedger(reopened).listConversations().single { it.id == "complete" }.audioAvailable)
            assertTrue(protected.all(reopened::exists))
            Log.i("TacitFreeSpaceFixture", "audio preview=${preview.bytes}; first=$beforeDelete->${beforeDelete - first.bytes}, " +
                "retry=$beforeRetry->${beforeRetry - second.bytes}; reclaimed=${first.bytes + second.bytes}; " +
                "protected=${protected.size}, transcript/search/summary/upload preserved")
        } finally { vault.close() }
        val reopenedVault = Vault(context, prefs)
        try { assertTrue(reopenedVault.list(query = "fictional museum").isNotEmpty()) } finally { reopenedVault.close() }
    }

    @Test fun coldPreviewLeavesAnUnprovenLegacyIndexAndItsAudioUntouched() = isolated { context ->
        val store = EncryptedAudioStore(context)
        val dir = File(context.noBackupFilesDir, "audio")
        val id = UUID.randomUUID().toString()
        val pcmName = "$id.pcm.enc"
        store.writeVersion1(pcmName, ByteArray(3200))
        store.writeVersion1("index.enc", JSONObject().put("clips", JSONArray(listOf(JSONObject()
            .put("id", id).put("conversation", "legacy-fixture").put("start", 1L).put("samples", 1600)
            .put("analyzed", true).put("utterances", JSONArray(listOf(
                JSONObject().put("start", 0).put("length", 100).put("speaker", "v1").put("done", true).put("record", "old"),
                JSONObject().put("start", 100).put("length", 100).put("speaker", "v1").put("done", false),
            )))))).toString().toByteArray())
        val before = dir.listFiles()!!.associate { it.name to it.readBytes().toList() }
        val cold = EncryptedAudioStore(context)
        val preview = cold.publishedAudioPreview(AudioCleanupProtection()) { _, _ -> error("Unfinished clip") }
        assertEquals(PublishedAudioPreview(emptySet(), 0), preview)
        assertEquals(ReclaimedSpace(0), cold.reclaimPublishedAudio(preview, AudioCleanupProtection()) { _, _ -> true })
        assertEquals(before, dir.listFiles()!!.associate { it.name to it.readBytes().toList() })
        assertEquals(1, cold.versionOf("index.enc"))
        assertEquals(1, cold.versionOf(pcmName))
    }

    @Test fun timelineDiscardsDiskCursorAndMemoryAndColdPullRehydrates() = isolated { context -> runBlocking {
        val disk = EncryptedTimelineDisk(context)
        val day = LocalDate.parse("2026-11-24")
        val owner = "fixture-hub:fixture-phone"
        fun cache() = TimelineCache(EncryptedTimelineDisk(context)) { day }.apply { bind(owner) }
        fun page() = JSONObject().put("epoch", 1).put("cursor", 12).put("more", false).put("reset", false)
            .put("changes", JSONArray(listOf(JSONObject().put("kind", "day").put("seq", 12).put("op", "upsert")
                .put("id", day.toString()).put("data", JSONObject().put("brief", "Fictional timeline overview")))))
        val cache = cache()
        val sync = TimelineSync(cache)
        sync.applyPage(page(), cache.cursor)
        sync.confirmAck(cache.cursor, JSONObject().put("ok", true))
        val base = File(context.noBackupFilesDir, "timeline.cache")
        val before = base.length()
        assertTrue(before > 0)
        assertFalse(base.readBytes().toString(Charsets.ISO_8859_1).contains("Fictional timeline overview"))
        assertEquals(ProjectionCursor(1, 12), cache().cursor)
        val scratch = File(base.path + ".new").apply { writeBytes(ByteArray(23)) }
        assertEquals(before + 23, disk.storedBytes())
        assertEquals(ReclaimedSpace(before + 23), sync.discard())
        assertFalse(scratch.exists())
        assertEquals(0L, disk.storedBytes())
        assertEquals(top.jinso.tacit.sync.TimelineCacheUsage(0, canClear = false), cache.usage())
        assertTrue(cache.snapshots.value.days.isEmpty())
        assertEquals(ProjectionCursor(), cache.cursor)
        assertEquals(0L, cache.snapshots.value.lastSync)
        assertNull(disk.read(owner))
        assertEquals(ReclaimedSpace(0), sync.discard())
        val offline = cache()
        assertEquals(ProjectionCursor(), offline.cursor)
        assertTrue(offline.snapshots.value.days.isEmpty())

        val calls = mutableListOf<String>()
        sync.pull("view") { operation, request ->
            calls += operation
            if (operation == "projection.pull") {
                assertEquals(0L, request.getLong("cursor"))
                assertEquals(30, request.getInt("window_days"))
                page()
            } else {
                assertEquals(12L, disk.read(owner)?.getLong("cursor"))
                JSONObject().put("ok", true)
            }
        }
        assertEquals(listOf("projection.pull", "projection.ack"), calls)
        assertEquals("Fictional timeline overview", cache().snapshots.value.days.getValue(day).overview)
        Log.i("TacitFreeSpaceFixture", "timeline bytes=${before + 23}->0->${disk.storedBytes()}; cursor=12->0->12")
    } }
}
