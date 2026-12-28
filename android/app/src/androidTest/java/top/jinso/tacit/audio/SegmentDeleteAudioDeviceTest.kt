package top.jinso.tacit.audio

import android.content.Context
import android.content.ContextWrapper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import top.jinso.tacit.core.Draft
import top.jinso.tacit.core.Ids
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.RecordChange
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.Vault
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.sync.SegmentChannel
import top.jinso.tacit.sync.pullRecordingChanges
import top.jinso.tacit.sync.syncExplicitCleanup
import top.jinso.tacit.sync.uploadBatch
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

    private inner class Lab(val context: Context, val scene: String? = null) : AutoCloseable {
        val prefs = Preferences(context).apply { setEnabled(Sources.AUDIO, true) }
        var vault = Vault(context, prefs)
        val stopped = mutableListOf<String>()
        private fun recordings() = EncryptedAudioStore(context, beforeRemoveClip = { stopped.add(it) },
            readFragmentClips = { vault.audioFragmentClips() })
        var store = recordings()
        val lock = Any()
        val blocks = List(2) { block(store, 0 until audio.getInt("validFrames")) }
        val roots = blocks.mapIndexed { number, block ->
            val lines = listOf("竹篮装好。", "薄荷蜜罐", "领取纸箱。")
            val body = lines.joinToString("\n") { "对方：$it" }
            val id = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "合成", body, 100000, 106000,
                sourceRef = "audio:${block.id}", method = "asr", private = number == 0, conversationScene = scene)))
            val clip = store.clips().single { it.audioClipId() == block.id }
            clip.put("analyzed", true).put("conversation", scene ?: "lab")
            val saved = JSONArray()
            val endpoints = listOf(0, cut.first.toInt(), (cut.last + 1).toInt(), block.count)
            for ((i, line) in lines.withIndex()) {
                val row = JSONObject().put("start", endpoints[i]).put("length", endpoints[i + 1] - endpoints[i])
                    .put("speaker", "lab")
                saved.put(JSONObject(row.toString()).put("text", line).put("label", 1))
                clip.getJSONArray("utterances").put(row.put("record", id).put("done", true))
            }
            store.addTranscript(JSONObject().put("recordId", id).put("clipId", block.id).put("conversationId", scene ?: "lab")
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
            store = recordings()
        }

        fun loseIndex(): () -> Unit {
            val index = File(context.noBackupFilesDir, "audio/$AUDIO_INDEX_DB")
            val saved = File(context.noBackupFilesDir, "saved-index")
            fun closeIndex() = checkNotNull(store.indexDbOrNull()).use { check(it.checkpoint()) }
            closeIndex()
            check(index.renameTo(saved))
            reopen()
            assertTrue(store.clips().isEmpty() && store.transcripts().isEmpty())
            assertTrue(blocks.all { store.hasStoredPcm(it.id) })
            return {
                closeIndex()
                check(saved.renameTo(index))
                reopen()
            }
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

    private fun lab(scene: String? = null, test: Lab.() -> Unit) =
        isolated { context -> Lab(context, scene).use { it.test() } }

    private fun Lab.pair(with: SyncDestination) {
        vault.pairSyncConnection(JSONObject().put("hub", with.hub).put("device", with.device))
    }

    private fun Lab.assignments() = roots.associate { root ->
        root.id to root.fragments.map { Ids.next() to "cut-${Ids.next()}" }
    }

    private fun Lab.editHistory(edit: (net.zetetic.database.sqlcipher.SQLiteDatabase) -> Unit) {
        vault.close()
        val key = top.jinso.tacit.data.Keys(context).databaseKey(true)
        try {
            net.zetetic.database.sqlcipher.SQLiteDatabase.openOrCreateDatabase(
                File(context.noBackupFilesDir, "history.db"), key, null,
                net.zetetic.database.DatabaseErrorHandler { _, error -> throw error }
            ).use(edit)
        } finally { key.fill(0) }
        vault = Vault(context, prefs)
    }

    // 0.32.0 persisted the cut and the local clip link, but no per-fragment delivery receipt.
    private fun upgradedCut(test: Lab.(SyncDestination, List<String>) -> Unit) =
        lab(UUID.randomUUID().toString()) {
            val computer = SyncDestination(plan.hub, "android-aaaaaaaa")
            pair(computer)
            val assigned = assignments()
            val registered = plan.copy(origin = segmentOrigin(checkNotNull(scene)), oldGeneration = 0, newGeneration = 1)
            val engine = engine()
            engine.acknowledge(engine.installReceipt(engine.prepare(registered), 1, assigned))
            editHistory { db ->
                db.execSQL("UPDATE sync_records SET reason=NULL WHERE reason='cut_receipt'")
                assertEquals(0L, db.compileStatement("SELECT count(*) FROM record_deliveries").use { it.simpleQueryForLong() })
            }
            assertTrue(vault.uploadBatch(computer).isEmpty())
            test(computer, assigned.getValue(roots.last().id).map { it.first })
        }

    @Test fun recentDeletionOfAnUpgradedCutReachesTheAssigningComputerOnly() = upgradedCut { computer, publicIds ->
        assertTrue(publicIds.all { vault.get(it) != null })
        val removed = vault.deleteRecordings(99000, 107000) { ids, matches ->
            assertTrue(ids.containsAll(publicIds))
            assertTrue(store.deleteBetween(99000, 107000, ids, matches) {})
        }
        reopen()
        assertTrue(removed.containsAll(publicIds))
        assertTrue(publicIds.none { vault.get(it) != null })
        assertEquals(publicIds.toSet(), vault.pendingDeletes(computer).toSet())
        assertTrue(vault.uploadBatch(computer).isEmpty())
    }

    @Test fun aStalePairingWrittenByOldRecoveryCannotAuthorizeDeletion() = upgradedCut { computer, ids ->
        val other = SyncDestination("other", "android-bbbbbbbb")
        vault.saveSyncConnection(null)
        pair(other)
        editHistory { db -> db.execSQL("UPDATE records SET sync_hub=?", arrayOf(other.hub)) }
        assertEquals(1, vault.delete(ids.first()))
        assertTrue(vault.pendingDeletes(other).isEmpty())
        vault.saveSyncConnection(null)
        val pairedAgain = computer.copy(device = "android-cccccccc")
        pair(pairedAgain)
        vault.deleteLocalActivityRecords(setOf(ids.last()))
        assertEquals(listOf(ids.last()), vault.pendingDeletes(pairedAgain))
    }

    @Test fun aClipLinkAndAnOldPairingAloneDoNotAuthorizeDeletion() = upgradedCut { computer, ids ->
        editHistory { db -> db.execSQL("UPDATE segment_cut_ops SET origin=?", arrayOf(Ids.next())) }
        assertEquals(1, vault.delete(ids.first()))
        assertTrue(vault.pendingDeletes(computer).isEmpty())
        assertNotNull(vault.get(ids.last()))
    }

    @Test fun anUpgradedCutCanProveItsOwnerBeforeAckWithoutAnOldPairingHint() = upgradedCut { computer, ids ->
        editHistory { db ->
            db.execSQL("UPDATE records SET sync_hub=NULL")
            db.execSQL("UPDATE segment_cut_ops SET phase='CLEANED'")
        }
        assertEquals(1, vault.delete(ids.first()))
        reopen()
        assertEquals(listOf(ids.first()), vault.pendingDeletes(computer))
        assertNotNull(vault.get(ids.last()))
    }

    @Test fun legacyFragmentsNeedBothTheInstallationLinkAndAnUnambiguousReceipt() = upgradedCut { computer, ids ->
        editHistory { db -> db.execSQL("DELETE FROM segment_cut_refs WHERE root=?", arrayOf(ids.first())) }
        assertEquals(1, vault.delete(ids.first()))
        editHistory { db ->
            db.execSQL("""INSERT INTO segment_cut_ops
                SELECT ?,'other',origin,generation,version,phase,seq,NULL,NULL FROM segment_cut_ops""", arrayOf(Ids.next()))
        }
        assertEquals(1, vault.delete(ids.last()))
        assertTrue(vault.pendingDeletes(computer).isEmpty())
    }

    @Test fun lostIndexHoldsBothAcksAndLocalDeletesUntilTheSharedBlockCanBeRead() = lab {
        val hub = SyncDestination(plan.hub, "android-aaaaaaaa")
        pair(hub)
        val assigned = assignments()
        engine().installReceipt(engine().prepare(plan), 1, assigned)
        val (left, right) = assigned.getValue(roots.last().id)
        val clip = roots.last().clip
        val file = store.segmentFiles().original("$clip.pcm.enc")
        val pcm = file.readBytes()
        val modified = file.lastModified()
        val restore = loseIndex()
        val acks = mutableListOf<String>()
        fun ordinary() = pullRecordingChanges({ op, _ ->
            when (op) {
                "sync" -> JSONObject().put("cursor", 1).put("more", false).put("changes", JSONArray().put(
                    JSONObject().put("seq", 1).put("kind", "delete").put("id", left.first)
                        .put("source", Sources.AUDIO).put("source_ref", left.second)))
                "sync.ack" -> JSONObject().put("ok", true).also { acks += op }
                else -> error(op)
            }
        }, defer = { vault.awaitingAudioCut(hub, it) }, withdraw = {}) { page ->
            for (request in vault.audioDeletionsFor(page)) store.deleteRecord(request, vault::audioSourceRef)
            vault.applyChanges(hub, page)
        }
        fun cleanup() = runBlocking {
            syncExplicitCleanup({ op, _ ->
                when (op) {
                    "audio.sync" -> JSONObject().put("delete_conversations", JSONArray().put(left.second))
                    "audio.sync.ack" -> JSONObject().put("acknowledged", true).also { acks += op }
                    else -> error(op)
                }
            }, erased = vault::erasedAudioRef, receive = { time, _ -> assertNull(time); null }) { _, refs -> assertTrue(refs.isEmpty()) }
        }
        fun period(from: Long) = vault.deleteRecordings(from, from + 1) { ids, matches ->
            check(store.deleteBetween(from, from + 1, ids, matches))
        }
        assertThrows(IllegalStateException::class.java) { ordinary() }
        cleanup()
        assertTrue(acks.isEmpty())
        assertThrows(IllegalStateException::class.java) {
            store.deleteRecord(vault.localAudioDeletion(right.first), vault::audioSourceRef)
            vault.delete(right.first)
        }
        assertThrows(IllegalStateException::class.java) { period(100_000) }
        assertThrows(IllegalStateException::class.java) { period(modified) }
        reopen()
        assertArrayEquals(pcm, file.readBytes())
        for ((root, ref) in listOf(left, right)) {
            assertTrue(vault.hasLocalAudioTranscript(clip, root))
            assertFalse(vault.erasedAudioRef(ref))
            assertFalse(vault.isRecordDeleted(root))
        }
        assertTrue(vault.pendingDeletes(hub).isEmpty())
        restore()
        ordinary()
        cleanup()
        reopen()
        assertEquals(listOf("sync.ack", "audio.sync.ack"), acks)
        assertTrue(vault.erasedAudioRef(left.second))
        assertTrue(vault.hasLocalAudioTranscript(clip, right.first))
        assertNotNull(store.transcript(right.first))
        assertArrayEquals(FloatArray(blocks.last().count) { if (it <= cut.last) 0f else signal(it) / 32768f },
            store.pcm(clip), 0f)
    }

    @Test fun upgradedPendingFragmentWithoutPhysicalLinkCannotAcknowledgeALostIndex() = lab {
        val hub = SyncDestination(plan.hub, "android-aaaaaaaa")
        pair(hub)
        val assigned = assignments()
        engine().installReceipt(engine().prepare(plan), 1, assigned)
        val (left, right) = assigned.getValue(roots.last().id)
        val clip = roots.last().clip
        val before = store.pcm(clip)
        vault.deleteLocalActivityRecords(setOf(right.first))
        // The old records trigger retired the link as soon as the deletion entered the queue.
        editHistory { db -> assertEquals(1, db.delete("segment_cut_refs", "root=?", arrayOf(right.first))) }
        val restore = loseIndex()
        fun retry() {
            val pending = vault.pendingActivityAudio()
            assertEquals(listOf(AudioRecordDeletion(right.first, right.second)), pending)
            val ids = pending.mapTo(HashSet()) { it.id }
            store.deleteRecords(ids) { vault.audioSourceRef(it) == right.second }
            vault.finishActivityAudioDeletion(ids)
        }
        repeat(2) {
            assertThrows(IllegalStateException::class.java) { retry() }
            reopen()
            assertFalse(vault.erasedAudioRef(right.second))
            assertArrayEquals(before, store.pcm(clip), 0f)
        }
        restore()
        retry()
        reopen()
        assertTrue(vault.pendingActivityAudio().isEmpty())
        assertTrue(vault.erasedAudioRef(right.second))
        assertEquals(clip, vault.audioFragmentClips()[left.first])
        assertNotNull(store.transcript(left.first))
        assertArrayEquals(FloatArray(before.size) { if (it < cut.first) signal(it) / 32768f else 0f }, store.pcm(clip), 0f)
    }

    @Test fun queuedActivityKeepsItsPhysicalLinkAcrossIndexLossAndReleasesItAfterErasure() = lab {
        val hub = SyncDestination(plan.hub, "android-aaaaaaaa")
        pair(hub)
        val assigned = assignments()
        engine().installReceipt(engine().prepare(plan), 1, assigned)
        val (left, right) = assigned.getValue(roots.last().id)
        val clip = roots.last().clip
        val before = store.pcm(clip)
        vault.deleteLocalActivityRecords(setOf(right.first))
        val restore = loseIndex()
        fun finish() {
            val pending = vault.pendingActivityAudio()
            assertEquals(listOf(AudioRecordDeletion(right.first, right.second)), pending)
            val ids = pending.mapTo(HashSet()) { it.id }
            store.deleteRecords(ids) { vault.audioSourceRef(it) == right.second }
            vault.finishActivityAudioDeletion(ids)
        }
        assertThrows(IllegalStateException::class.java) { finish() }
        reopen()
        assertEquals(clip, vault.audioFragmentClips()[right.first])
        assertFalse(vault.erasedAudioRef(right.second))
        assertArrayEquals(before, store.pcm(clip), 0f)
        restore()
        finish()
        reopen()
        assertTrue(vault.pendingActivityAudio().isEmpty())
        assertTrue(vault.erasedAudioRef(right.second))
        assertNull(vault.audioFragmentClips()[right.first])
        assertEquals(clip, vault.audioFragmentClips()[left.first])
        assertArrayEquals(FloatArray(before.size) { if (it < cut.first) signal(it) / 32768f else 0f }, store.pcm(clip), 0f)
    }

    @Test fun aRecoveredReceiptOnlyQueuesFragmentDeletesForTheAssigningComputer() = lab {
        val original = SyncDestination(plan.hub, "android-aaaaaaaa")
        val other = SyncDestination("other", "android-bbbbbbbb")
        pair(original)
        val prepared = engine().prepare(plan)
        val assigned = assignments()
        val (left, right) = assigned.getValue(roots.last().id)
        val interrupted = engine { if (it == "manifestSwapped") throw Interruption() }
        assertThrows(Interruption::class.java) { interrupted.installReceipt(prepared, 1, assigned) }
        reopen()
        vault.saveSyncConnection(null)
        pair(other)
        engine().recover { error("The original receipt was already committed") }
        reopen()
        assertTrue(vault.uploadBatch(other).isEmpty())
        store.deleteRecord(left.first)
        assertEquals(1, vault.delete(left.first))
        assertTrue(vault.pendingDeletes(other).isEmpty())
        assertNotNull(store.transcript(right.first))

        vault.saveSyncConnection(null)
        val again = original.copy(device = "android-cccccccc")
        pair(again)
        assertTrue(vault.uploadBatch(again).isEmpty())
        assertFalse(vault.erasedAudioRef(right.second))
        val removed = vault.deleteLocalActivityRecords(setOf(right.first))
        reopen()
        assertEquals(listOf(right.first), vault.pendingDeletes(again))
        assertFalse(vault.erasedAudioRef(right.second))
        store.deleteRecords(removed) { false }
        vault.finishActivityAudioDeletion(removed)
        reopen()
        assertTrue(vault.erasedAudioRef(right.second))
        assertFalse(store.hasStoredPcm(roots.last().clip))
        assertTrue(store.hasStoredPcm(roots.first().clip))
        assertEquals(listOf(right.first), vault.pendingDeletes(again))
    }

    @Test fun anEarlyFragmentDeletionWaitsWithoutTombstoningTheCommittedIds() = lab {
        val hub = SyncDestination(plan.hub, "android-aaaaaaaa")
        pair(hub)
        val prepared = engine().prepare(plan)
        val assigned = assignments()
        val (left, right) = assigned.getValue(roots.last().id)
        val deletion = RecordChange.Delete(left.first, Sources.AUDIO, left.second)
        reopen()
        assertTrue(vault.awaitingAudioCut(hub, deletion))
        assertThrows(IllegalStateException::class.java) { vault.applyChanges(hub, listOf(deletion)) }
        assertFalse(vault.isRecordDeleted(left.first))
        assertFalse(vault.erasedAudioRef(left.second))
        assertEquals(SegmentPhase.CLEANED, engine().installReceipt(prepared, 1, assigned).phase)
        reopen()
        assertFalse(vault.awaitingAudioCut(hub, deletion))
        assertNotNull(vault.get(left.first))
        val clip = roots.last().clip
        repeat(2) {
            val retired = RecordChange.Delete(roots.last().id, Sources.AUDIO, vault.audioSourceRef(clip))
            val changes = listOf(retired, deletion)
            val deletes = vault.audioDeletionsFor(changes)
            assertNull(deletes.first().sourceRef)
            assertEquals(left.second, deletes.last().sourceRef)
            for (item in deletes) store.deleteRecord(item.id) { vault.audioSourceRef(it) == item.sourceRef }
            vault.applyChanges(hub, changes)
            reopen()
            assertTrue(vault.isRecordDeleted(left.first))
            assertTrue(vault.erasedAudioRef(left.second))
            assertNull(store.transcript(left.first))
            assertNotNull(store.transcript(right.first))
            val pcm = store.pcm(clip)
            assertArrayEquals(FloatArray(pcm.size) { if (it <= cut.last) 0f else signal(it) / 32768f }, pcm, 0f)
        }
    }

    @Test fun recentDeletionRejectsHiddenAudioAndRetriesAfterTheCutIsReleased() = lab {
        val prepared = engine().prepare(plan)
        reopen()
        var attempts = 0
        fun remove(from: Long, until: Long) = vault.deleteRecordings(from, until) { ids, matchRef ->
            attempts++
            check(store.deleteBetween(from, until, ids, matchRef))
        }
        assertThrows(IllegalStateException::class.java) { remove(105_999, 108_000) }
        assertEquals(0, attempts)
        assertTrue(remove(106_000, 108_000).isEmpty())
        assertEquals(1, attempts)
        engine().decide(prepared, SegmentDecision.Abort)
        original()
        assertEquals(roots.map { it.id }.toSet(), remove(105_999, 108_000))
        reopen()
        assertTrue(store.transcripts().isEmpty())
        assertTrue(blocks.none { store.hasStoredPcm(it.id) })
    }

    @Test fun aNewPairingCanStillSyncWhileAnotherHubOwnsThePreparation() = lab {
        pair(SyncDestination(plan.hub, "android-aaaaaaaa"))
        val prepared = engine().prepare(plan)
        vault.saveSyncConnection(null)
        val other = SyncDestination("other", "android-bbbbbbbb")
        pair(other)
        val calls = mutableListOf<String>()
        val channel = SegmentChannel(other, vault, engine(), SegmentRecordings(store, vault, lock) { null },
            { error("No withdrawals") }, { error("No replacement") }) { op, _ ->
            calls += op
            val task = JSONObject().put("ticket", "ticket").put("owner", other.device).put("root", Ids.next())
            JSONObject().put("head", 0).put("more", false).put("decision", JSONObject().put("state", "preview")
                .put("op", Ids.next()).put("prepare", JSONArray().put(task)))
        }
        runBlocking { channel.poll(false) }
        assertEquals(listOf("audio.cut.pull"), calls)
        assertTrue(vault.segmentCursors(other.hub).isEmpty())
        assertEquals(prepared, engine().pending())
        val id = checkNotNull(vault.ingest(Draft(Sources.AUDIO, "合成", "另一段", 200000, 201000,
            sourceRef = "audio:other", method = "asr")))
        vault.applyChanges(other, listOf(RecordChange.Delete(id, Sources.AUDIO, vault.audioSourceRef("other"))))
        assertTrue(vault.isRecordDeleted(id))
        engine().decide(prepared, SegmentDecision.Abort)
        original()
    }

    @Test fun withdrawingARevisionIncludesItsRootAndSubsequentCorrections() = lab {
        val hub = SyncDestination(plan.hub, "android-aaaaaaaa")
        pair(hub)
        fun correct(id: String, body: String) = checkNotNull(vault.ingest(
            Draft(Sources.CORRECTION, "合成", body, method = "manual", corrects = id)))
        val root = roots.last().id
        val first = correct(root, "第一条修正")
        val second = correct(first, "第二条修正")
        val affected = setOf(root, first, second)
        assertEquals(affected, vault.timelineIdsForDeletion(setOf(first)))
        vault.applyChanges(hub, listOf(RecordChange.Delete(first, Sources.CORRECTION, null)))
        assertNotNull(vault.get(root))
        assertTrue(vault.isRecordDeleted(first))
        assertTrue(vault.isRecordDeleted(second))
    }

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

    @Test fun retiredOriginalRefCannotWithdrawFragmentsAfterTheirPcmExpires() = lab {
        val committed = engine().decide(engine().prepare(plan), SegmentDecision.Commit(1))
        engine().acknowledge(committed)
        reopen()
        cleaned()
        val ids = store.transcripts().map { it.getString("recordId") }.toSet()
        val physicalRef = vault.audioSourceRef(blocks.first().id)
        store.prune(1, 200_000_000L)
        reopen()
        assertTrue(store.clips().isEmpty())
        assertEquals(ids, store.transcripts().map { it.getString("recordId") }.toSet())
        repeat(2) {
            val current = vault.currentAudioCleanupRefs(setOf(physicalRef, "other-conversation"))
            assertEquals(setOf("other-conversation"), current)
            store.applyExplicitCleanup(null, current, wireRef = vault::audioSourceRef)
            reopen()
            assertEquals(ids, store.transcripts().map { it.getString("recordId") }.toSet())
        }
        assertEquals(setOf("lab"), vault.currentAudioCleanupRefs(setOf(physicalRef, "lab")))
    }

    @Test fun A03_upgradeKeepsExistingHistoryAndAudio() = lab {
        editHistory { db ->
            db.execSQL("DROP TRIGGER remove_segment_cut_ref")
            db.execSQL("DROP TABLE segment_cut_refs")
            db.execSQL("DROP TABLE segment_cut_ops")
        }
        original()
        assertNull(engine().pending())
        val prepared = engine().prepare(plan)
        engine().decide(prepared, SegmentDecision.Commit(1))
        reopen()
        cleaned()
    }
}
