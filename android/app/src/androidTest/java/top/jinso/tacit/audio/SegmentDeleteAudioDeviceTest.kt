package top.jinso.tacit.audio

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.Ids
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import java.io.IOException
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID

/** H owns replay, conflict and quota. S owns delivery. Mac decodes a different physical format. */
@RunWith(AndroidJUnit4::class)
class SegmentDeleteAudioDeviceTest {
    private val fixture = InstrumentationRegistry.getInstrumentation().context.assets
        .open("fixtures/segment-delete.json").bufferedReader().use { JSONObject(it.readText()) }
    private val audio = fixture.getJSONObject("audio")
    private val android = audio.getJSONObject("android")
    private val cut = audio.getJSONArray("cutFrames").let { it.getLong(0) until it.getLong(1) }

    private fun isolated(run: (Context) -> Unit) {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "cut-${UUID.randomUUID()}"
        val dir = File(base.noBackupFilesDir, name)
        val keys = mutableSetOf<String>()
        val context = object : ContextWrapper(base) {
            override fun getNoBackupFilesDir() = dir.apply { mkdirs() }
            override fun getSharedPreferences(key: String, mode: Int) =
                base.getSharedPreferences("$name-$key".also(keys::add), mode)
        }
        try { run(context) } finally {
            dir.deleteRecursively()
            keys.forEach(base::deleteSharedPreferences)
        }
    }

    private fun signal(frame: Int) = (1 + frame % 20000).toShort()
    private fun block(store: EncryptedAudioStore, span: IntRange): SegmentDeleteBlock {
        val id = store.add(ShortArray(span.count()) { signal(span.first + it) }, 100000L + span.first * 1000L / SAMPLE_RATE)
        val hash = store.segmentFiles().original("$id.pcm.enc").cutDigest()
        return SegmentDeleteBlock(id, span.first.toLong(), span.count(), hash)
    }

    @Test fun A02_overlapAndThreeBlocks() = isolated { context ->
        val store = EncryptedAudioStore(context)
        val files = store.segmentFiles()
        assertTrue(files.stage.mkdir())
        var zero = 0
        var same = 0
        fun verify(span: IntRange) {
            val b = block(store, span)
            files.stagePcm(b, listOf(cut, 40000L until 45000L))
            assertEquals(b.ciphertext, files.original(b.name).cutDigest())
            EncryptedAudioStore(context).segmentFiles().read(File(files.stage, b.name)) { bytes ->
                val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
                assertEquals(span.count() * 2, bytes.size)
                for (frame in span) {
                    val expected = if (frame.toLong() in cut) { zero++; 0.toShort() } else { same++; signal(frame) }
                    assertEquals(expected, buffer.short)
                }
            }
        }
        android.getJSONArray("blocks").objects().forEach { item ->
            val span = item.getJSONArray("global")
            verify(span.getInt(0) until span.getInt(1))
        }
        assertEquals(android.getInt("zeroStored"), zero)
        assertEquals(android.getInt("sameStored"), same)
        verify(0 until 41000)
        verify(40000 until 51000)
        verify(51000 until 96000)
    }

    @Test fun A02_badIndexOnlyAllowsProvenPrefix() = isolated { context ->
        val store = EncryptedAudioStore(context)
        val first = block(store, 0 until 46000)
        val second = block(store, 46000 until 96000)
        val fixture = android.getJSONObject("nextBlockWithMissingIndex")
        val count = fixture.getJSONArray("knownPrefix").getInt(1)
        val owner = store.clips().first()
        owner.getJSONArray("utterances").put(JSONObject().put("start", 38400).put("length", 7600)
            .put("speaker", "fixture").put("nextAudio", AudioContinuation(second.id, count).json()))
        store.saveClip(owner)
        // The next block's metadata is gone; only the owner's committed row proves the prefix.
        val index = checkNotNull(store.indexDbOrNull())
        index.write(AudioIndexChange().apply { removedClips += second.id })
        val files = EncryptedAudioStore(context).segmentFiles()
        assertTrue(files.stage.mkdir())
        files.stageKnownPrefix(first, 0, second, SegmentIndexRows(index).clip(first.id))
        files.read(File(files.stage, second.name)) {
            val buffer = ByteBuffer.wrap(it).order(ByteOrder.LITTLE_ENDIAN)
            repeat(second.count) { i ->
                assertEquals(if (i < fixture.getInt("keepFrom")) 0.toShort() else signal(46000 + i), buffer.short)
            }
        }
        assertEquals(second.ciphertext, files.original(second.name).cutDigest())
    }

    @Test fun A02_filenameAuthenticationAndVersion() = isolated { context ->
        val store = EncryptedAudioStore(context)
        val files = store.segmentFiles()
        val b = block(store, 0 until 50000)
        val other = block(store, 0 until 50000)
        assertTrue(files.stage.mkdir())
        val original = files.original(b.name)
        val bytes = original.readBytes()
        files.original(other.name).copyTo(original, overwrite = true)
        assertThrows(IllegalStateException::class.java) { files.stagePcm(b, listOf(cut)) }
        assertThrows(CorruptAudioFile::class.java) { files.stagePcm(b.copy(ciphertext = original.cutDigest()), listOf(cut)) }
        bytes[bytes.lastIndex] = (bytes.last() + 1).toByte()
        original.writeBytes(bytes)
        assertThrows(CorruptAudioFile::class.java) { files.stagePcm(b.copy(ciphertext = original.cutDigest()), listOf(cut)) }
        assertTrue(files.stage.listFiles()!!.isEmpty())
    }

    private val recovery = fixture.getJSONObject("recovery")
    private val expected = recovery.getJSONObject("expectedAfterResume")
    private class Interruption : RuntimeException()

    private inner class Lab(val context: Context) : AutoCloseable {
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        var vault = Vault(context, prefs)
        val stopped = mutableListOf<String>()
        var store = EncryptedAudioStore(context, beforeRemoveClip = { stopped.add(it) })
        val lock = Any()
        val blocks = List(2) { block(store, 0 until audio.getInt("validFrames")) }
        val roots = blocks.mapIndexed { number, block ->
            val lines = listOf("竹篮装好。", "薄荷蜜罐", "领取纸箱。")
            val body = lines.joinToString("\n") { "对方：$it" }
            val id = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "合成", body, 100000, 106000,
                sourceRef = "audio:${block.id}", method = "asr", private = number == 0)))
            val clip = store.clips().single { it.audioClipId() == block.id }
            clip.put("analyzed", true).put("conversation", "lab")
            val saved = JSONArray()
            val endpoints = listOf(0, cut.first.toInt(), (cut.last + 1).toInt(), block.count)
            for ((i, line) in lines.withIndex()) {
                val row = JSONObject().put("start", endpoints[i]).put("length", endpoints[i + 1] - endpoints[i])
                    .put("speaker", "lab")
                saved.put(JSONObject(row.toString()).put("text", line).put("label", 1))
                clip.getJSONArray("utterances").put(row.put("record", id).put("done", true))
            }
            store.addTranscript(JSONObject().put("recordId", id).put("clipId", block.id).put("conversationId", "lab")
                .put("start", 100000).put("end", 106000).put("utterances", saved))
            store.save(clip)
            SegmentRoot(id, block.id, listOf(0, 2).map { SegmentFragment(Ids.next(), Ids.next(), listOf(it)) })
        }
        val plan = SegmentDeletePlan("lab", Ids.next(), "phone-1", "manifest-1", 2, 3, cut, blocks, roots)
        init { vault.excludeFromSummaries(listOf(roots.last().id)) }
        fun engine(probe: (String) -> Unit = {}) = SegmentDeleteAudio(store, vault, lock, probe)
        fun reopen() {
            vault.close()
            vault = Vault(context, prefs)
            store = EncryptedAudioStore(context, beforeRemoveClip = { stopped.add(it) })
        }
        override fun close() = vault.close()

        fun blocked() {
            assertThrows(IllegalStateException::class.java) { store.pcm(blocks.first().id) }
            assertFalse(store.exists(blocks.first().id))
            assertTrue(vault.list("薄荷蜜罐").isEmpty())
            assertThrows(IllegalStateException::class.java) { vault.get(roots.first().id) }
            assertThrows(IllegalStateException::class.java) { vault.uploadableWire(roots.last().id) }
            assertThrows(IllegalStateException::class.java) { vault.phoneExportSnapshot() }
        }
        fun original() {
            assertFalse(store.segmentFiles().stage.exists())
            for (b in blocks) {
                assertEquals(b.ciphertext, store.segmentFiles().original(b.name).cutDigest())
                assertArrayEquals(FloatArray(b.count) { signal(it) / 32768f }, store.pcm(b.id), 0f)
            }
            for (r in roots) assertTrue(vault.get(r.id)!!.body.contains("薄荷蜜罐"))
            assertEquals(roots.size, store.transcripts().size)
        }
        fun cleaned() {
            val files = store.segmentFiles()
            assertFalse(files.stage.exists())
            assertEquals(expected.getInt("newRoots").toLong(), vault.count())
            assertEquals(expected.getInt("newRoots"), store.transcripts().size)
            assertFalse(store.indexText().contains("薄荷蜜罐"))
            assertEquals(expected.getInt("oldReadable"), vault.list("薄荷蜜罐").size)
            assertEquals(expected.getInt("oldFiles"), files.dir.listFiles()!!.count { f ->
                f.isFile && blocks.any { it.ciphertext == f.cutDigest() }
            })
            for (b in blocks) {
                assertArrayEquals(FloatArray(b.count) { if (it.toLong() in cut) 0f else signal(it) / 32768f }, store.pcm(b.id), 0f)
            }
            for ((i, root) in roots.withIndex()) {
                assertTrue(vault.isRecordDeleted(root.id))
                assertNull(vault.wire(root.id))
                for ((j, f) in root.fragments.withIndex()) {
                    val record = checkNotNull(vault.get(f.id))
                    assertEquals(if (i == 0) "private" else "normal", record.sensitivity)
                    assertEquals(i == 1, f.id in vault.summaryExclusions(listOf(f.id)))
                    assertEquals(if (j == 0) "对方：竹篮装好。" else "对方：领取纸箱。", record.body)
                    val detail = AudioLedger(store).renderDetails(mapOf(f.id to record.body),
                        hasPlayableRecord = vault::hasPlayableAudioTranscript).getValue(f.id)
                    assertEquals(1, detail.audio.size)
                }
            }
            assertTrue(vault.pendingActivityAudio().isEmpty())
        }
    }

    private fun lab(test: Lab.() -> Unit) = isolated { context -> Lab(context).use { it.test() } }

    @Test fun SegmentDeleteSync_captureWhilePrepared() = lab {
        val earlier = store.add(shortArrayOf(42), 90000)
        val prepared = engine().prepare(plan)
        reopen()
        val next = store.add(shortArrayOf(33, 55), 200000)
        val id = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "合成", "新场", 200000, 200001,
            sourceRef = "audio:$next", method = "asr")))
        store.addTranscript(JSONObject().put("recordId", id).put("clipId", next).put("conversationId", "other")
            .put("start", 200000).put("end", 200001).put("utterances", JSONArray()))
        store.save()
        fun verifyOther() {
            assertEquals("新场", vault.get(id)?.body)
            assertArrayEquals(floatArrayOf(42 / 32768f), store.pcm(earlier), 0f)
            assertArrayEquals(floatArrayOf(33 / 32768f, 55 / 32768f), store.pcm(next), 0f)
            assertTrue(store.transcripts().any { it.getString("recordId") == id })
        }
        reopen()
        assertTrue(vault.list("薄荷蜜罐").isEmpty())
        assertThrows(IllegalStateException::class.java) { store.pcm(blocks.first().id) }
        verifyOther()
        engine().decide(prepared, SegmentDecision.Commit(1))
        reopen()
        verifyOther()
        assertEquals(5, store.transcripts().size)
    }

    @Test fun A03_prepareAndAbort() {
        val names = recovery.getJSONArray("abortAt")
        repeat(names.length()) { index -> lab {
            val stop = names.getString(index)
            val crash = engine { if (it == stop) throw Interruption() }
            if (stop == "beforeHubCommit") {
                val prepared = crash.prepare(plan)
                store.prune(1, Long.MAX_VALUE)
                store.sweep()
                assertTrue(store.transcripts().isEmpty())
                assertEquals(prepared, engine().prepare(plan))
                assertTrue(stopped.containsAll(blocks.map { it.id }))
                blocked()
            } else assertThrows(Interruption::class.java) { crash.prepare(plan) }
            reopen()
            val state = engine().recover { null }
            assertNotNull(state)
            if (stop == "beforeHubCommit") blocked()
            assertEquals(SegmentPhase.ABORTED, engine().recover { SegmentDecision.Abort }?.phase)
            reopen()
            original()
        } }
    }

    @Test fun A03_resumeEveryPhase() {
        val names = recovery.getJSONArray("resumeAt")
        repeat(names.length()) { index -> lab {
            val stop = names.getString(index)
            val prepared = engine().prepare(plan)
            val commit = SegmentDecision.Commit(17)
            val crash = engine { if (it == stop) throw Interruption() }
            when (stop) {
                "hubCommitted" -> Unit // First local knowledge of the commit arrives after restart.
                "beforeAck", "ackLost" -> crash.decide(prepared, commit)
                else -> assertThrows(Interruption::class.java) { crash.decide(prepared, commit) }
            }
            reopen()
            if (engine().pending() != null) blocked()
            engine().recover { check(stop == "hubCommitted"); commit }
            val cleaned = engine().unacknowledged().single()
            assertEquals(expected.getString("final"), cleaned.phase.name.lowercase())
            assertEquals(17L, cleaned.seq)
            assertEquals(cleaned, engine().decide(prepared, commit))
            assertThrows(IllegalStateException::class.java) { engine().decide(prepared, SegmentDecision.Abort) }
            engine().acknowledge(cleaned)
            engine().acknowledge(cleaned)
            reopen()
            assertTrue(engine().unacknowledged().isEmpty())
            cleaned()
        } }
    }

    @Test fun A03_everyFlushAndRename() {
        // Enumerate occurrences, not just unique labels: a failure on the second block has a different recovery path.
        val points = mutableListOf<String>()
        val commit = SegmentDecision.Commit(1)
        fun io(label: String) = label.endsWith("Sync") || label.endsWith("Rename")
        lab {
            val cut = engine { if (io(it)) points += it }
            cut.decide(cut.prepare(plan), commit)
        }
        assertTrue(points.containsAll(listOf("beforeDirSync", "afterDirSync", "beforeFileSync", "afterFileSync",
            "beforeRename", "afterRename")))
        for (point in points.indices) lab {
            var occurrence = 0
            val crash = engine { if (io(it) && occurrence++ == point) throw Interruption() }
            assertThrows(Interruption::class.java) { crash.decide(crash.prepare(plan), commit) }
            reopen()
            val progress = checkNotNull(engine().pending())
            if (progress.seq == 0L) {
                engine().recover { SegmentDecision.Abort }
                original()
            } else {
                engine().recover { error("Commit already durable") }
                cleaned()
            }
        }
    }

    @Test fun SegmentDeleteSync_interruptReceiptRebinding() {
        // At the hub commit the local plan still has provisional IDs. Once the final IDs arrive,
        // even interruptions before the journal transaction must resume from the same receipt.
        val points = mutableListOf<String>()
        fun exercise(stop: Int?) = lab {
            val staged = plan.copy(roots = roots.map { root ->
                root.copy(fragments = root.fragments.map { it.copy(id = Ids.next(), ref = Ids.next()) })
            })
            val prepared = engine().prepare(staged)
            val ids = roots.associate { root -> root.id to root.fragments.map { it.id to it.ref } }
            var occurrence = 0
            val crash = engine { name ->
                if (name.endsWith("Sync") || name.endsWith("Rename")) {
                    if (stop == null) points += name
                    else if (occurrence++ == stop) throw Interruption()
                }
            }
            if (stop == null) crash.installReceipt(prepared, 1, ids)
            else {
                assertThrows(Interruption::class.java) { crash.installReceipt(prepared, 1, ids) }
                reopen()
                blocked()
                val pending = checkNotNull(engine().pending())
                if (pending.seq == 0L) engine().installReceipt(pending, 1, ids)
                else engine().recover { error("Do not replace committed IDs again") }
            }
            val done = engine().unacknowledged().single()
            assertEquals(1L, done.seq)
            engine().acknowledge(done)
            reopen()
            cleaned()
            for (part in staged.roots.flatMap { it.fragments }) assertNull(vault.get(part.id))
        }
        exercise(null)
        // With the index database nothing is restaged here: the interruptible I/O is publishing the PCM files.
        assertTrue(points.containsAll(listOf("beforeDirSync", "afterDirSync", "beforeRename", "afterRename")))
        for (stop in points.indices) exercise(stop)
    }

    @Test fun A03_diskFullAndUnavailableKey() {
        lab {
            val full = engine { if (it == "beforeFileSync") throw IOException("ENOSPC") }
            assertThrows(IOException::class.java) { full.prepare(plan) }
            reopen()
            engine().recover { SegmentDecision.Abort }
            original()
        }
        lab {
            val prepared = engine().prepare(plan)
            val noKey = EncryptedAudioStore(store.segmentFiles().dir, { error("unavailable") })
            assertThrows(IllegalStateException::class.java) {
                SegmentDeleteAudio(noKey, vault, lock).decide(prepared, SegmentDecision.Commit(1))
            }
            blocked()
            reopen()
            engine().recover { error("Commit already durable") }
            cleaned()
        }
    }

    @Test fun A03_damagedManifestAndStalePlans() {
        lab {
            val prepared = engine().prepare(plan)
            val files = store.segmentFiles()
            File(files.stage, blocks.first().name).writeBytes(byteArrayOf(1))
            assertThrows(IllegalStateException::class.java) { engine().prepare(plan) }
            assertThrows(IllegalStateException::class.java) { engine().prepare(plan.copy(origin = "other")) }
            assertThrows(IllegalStateException::class.java) {
                engine().decide(prepared.copy(hub = "other"), SegmentDecision.Commit(1))
            }
            blocked()
            engine().decide(prepared, SegmentDecision.Commit(1))
            cleaned()
            assertThrows(IllegalStateException::class.java) { engine().prepare(plan.copy(opId = Ids.next())) }
        }
        lab {
            val prepared = engine().prepare(plan)
            // Damage one committed index row the cut is bound to.
            val index = checkNotNull(store.indexDbOrNull())
            val synthetic = checkNotNull(index.clips(listOf(blocks.first().id))[blocks.first().id])
            index.write(AudioIndexChange().apply { clip(synthetic.copy(json = JSONObject(synthetic.json).put("damaged", true).toString())) })
            assertThrows(IllegalStateException::class.java) { engine().decide(prepared, SegmentDecision.Commit(1)) }
            reopen()
            blocked()
            // Restore only the test's damaged input under the fence. A committed cut can never be cancelled.
            index.write(AudioIndexChange().apply { clip(synthetic) })
            engine().recover { error("Commit already durable") }
            cleaned()
        }
    }

    @Test fun A03_upgradeKeepsExistingHistoryAndAudio() = lab {
        vault.close()
        val key = top.jinso.tacit.data.Keys(context).databaseKey(true)
        try {
            val db = net.zetetic.database.sqlcipher.SQLiteDatabase.openOrCreateDatabase(
                File(context.noBackupFilesDir, "history.db"), key, null,
                net.zetetic.database.DatabaseErrorHandler { _, error -> throw error })
            try {
                db.execSQL("DROP TRIGGER remove_segment_cut_ref")
                db.execSQL("DROP TABLE segment_cut_refs")
                db.execSQL("DROP TABLE segment_cut_ops")
            } finally { db.close() }
        } finally { key.fill(0) }
        vault = Vault(context, prefs)
        original()
        assertNull(engine().pending())
        val prepared = engine().prepare(plan)
        engine().decide(prepared, SegmentDecision.Commit(1))
        reopen()
        cleaned()
    }
}
