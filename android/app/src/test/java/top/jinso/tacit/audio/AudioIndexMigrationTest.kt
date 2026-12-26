package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import javax.crypto.spec.SecretKeySpec

/**
 * The one-time move from index.enc + <id>.meta.enc + <id>.speaker.enc into the index database (2026-12-14).
 * Until the rename the old files are the only truth; a stop at any step must end with every row exactly once.
 */
class AudioIndexMigrationTest {
    @get:Rule val temp = TemporaryFolder()
    private val key: (File) -> SecretKeySpec = { SecretKeySpec(ByteArray(32) { 9 }, "AES") }

    private class Legacy(val clips: List<String>, val transcripts: List<String>, val speakers: List<String>,
        val conversations: List<String>)

    private fun pcm(value: Short) = ByteBuffer.allocate(SAMPLE_RATE * 2).order(ByteOrder.LITTLE_ENDIAN)
        .apply { repeat(SAMPLE_RATE) { putShort(value) } }.array()

    /** Fictional recordings in the pre-2026-12-14 layout, half of them with the old per-line voiceprints. */
    private fun legacyLayout(dir: File, count: Int): Legacy {
        val writer = jvmAudioStore(dir, key)
        val start = 1_800_000_000_000L
        val clips = List(count) { UUID.randomUUID().toString() }
        val conversations = clips.indices.map { "scene-${it / 10}" }.distinct()
        val transcripts = mutableListOf<JSONObject>()
        clips.forEachIndexed { n, id ->
            writer.writeLegacy("$id.pcm.enc", pcm((n % 100 + 1).toShort()))
            val row = JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", "voice-${n % 3}")
                .put("done", true).put("record", "record-$n")
            if (n % 2 == 0) row.putVector("vector", FloatArray(192) { (it + n) / 1000f })
            val clip = JSONObject().put("id", id).put("start", start + n * 30_000L).put("samples", SAMPLE_RATE)
                .put("analyzed", true).put("conversation", "scene-${n / 10}").put("utterances", JSONArray().put(row))
            writer.writeLegacy("$id$META", clip.toString().toByteArray())
            transcripts += JSONObject().put("recordId", "record-$n").put("clipId", id).put("conversationId", "scene-${n / 10}")
                .put("start", start + n * 30_000L).put("end", start + n * 30_000L + 1_000)
                .put("utterances", JSONArray().put(JSONObject().put("start", 0).put("length", SAMPLE_RATE)
                    .put("speaker", "voice-${n % 3}").put("label", 1).put("text", "fictional line $n")))
        }
        val speakers = List(3) { "voice-$it" }
        speakers.forEachIndexed { n, id ->
            writer.writeLegacy("$id.speaker.enc", JSONObject().put("id", id).put("order", n).put("seconds", 30.0)
                .put("segments", 4).put("conversations", JSONArray()).putVector("vector", FloatArray(4) { n + 1f })
                .toString().toByteArray())
        }
        val head = JSONObject().put("transcripts", JSONArray(transcripts))
            .put("conversations", JSONArray(conversations.map { JSONObject().put("id", it).put("labels", JSONObject().put("voice-1", 1)) }))
            .put(LOCAL_VOICE, JSONObject().put("seed", "settled"))
        writer.writeLegacyIndex(head.toString().toByteArray())
        return Legacy(clips, transcripts.map { it.getString("recordId") }, speakers, conversations)
    }

    private fun legacyFiles(dir: File) = dir.list().orEmpty().filter {
        it.startsWith("index.enc") || it.contains(META) || it.contains(".speaker.enc")
    }

    private fun assertComplete(dir: File, legacy: Legacy) {
        val store = jvmAudioStore(dir, key)
        assertTrue(store.usesIndexDb())
        assertEquals(legacy.clips.sorted(), store.clips().map { it.audioClipId() }.sorted())
        assertEquals(legacy.transcripts, store.transcripts().map { it.getString("recordId") })
        assertEquals(legacy.speakers, store.speakers().map { it.getString("id") })
        assertEquals(legacy.conversations, store.conversations().map { it.getString("id") })
        assertTrue(store.localVoiceSettled())
        // The old per-line voiceprints are gone; voices keep theirs.
        assertTrue(store.clips().all { clip -> clip.getJSONArray("utterances").objects().none { it.has("vector") } })
        assertTrue(store.speakers().all { it.vectorOrNull("vector") != null })
        assertEquals(legacy.clips.size, store.clips().count { store.exists(it.audioClipId()) })
        assertEquals(7 / 32768f, store.pcm(legacy.clips[6])[0])
        val counts = JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB)).counts()
        assertEquals(mapOf("clips" to legacy.clips.size, "speakers" to 3, "transcripts" to legacy.transcripts.size,
            "conversations" to legacy.conversations.size, "state" to 1), counts)
        assertEquals(emptyList<String>(), legacyFiles(dir))
        assertFalse(File(dir, AUDIO_INDEX_MIGRATING).exists())
    }

    @Test fun movesEveryRowOnceAndDropsOldLineVoiceprints() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 1_200)
        assertEquals(1_200 + 3 + 1, legacyFiles(dir).size)
        assertComplete(dir, legacy)
    }

    private fun stopAt(step: String) {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 1_200)
        val steps = mutableListOf<String>()
        val stopped = jvmAudioStore(dir, key, migrationProbe = {
            steps += it
            if (it == step) throw AudioIndexMigrationStopped(it)
        })
        assertThrows(AudioIndexMigrationStopped::class.java) { stopped.clips() }
        assertEquals(step, steps.last())
        val renamed = step == "after rename"
        assertEquals(renamed, File(dir, AUDIO_INDEX_DB).exists())
        assertEquals(!renamed, File(dir, AUDIO_INDEX_MIGRATING).exists())
        // Nothing old is deleted before the rename, and not yet right after it either.
        assertEquals(1_200 + 3 + 1, legacyFiles(dir).size)
        assertComplete(dir, legacy)
    }

    @Test fun stopHalfwayThroughTheImportStartsOverFromTheOldFiles() = stopAt("clips 2/3")
    @Test fun stopBeforeTheRenameStartsOverFromTheOldFiles() = stopAt("before rename")
    @Test fun stopAfterTheRenameKeepsTheDatabaseAndDeletesTheOldFiles() = stopAt("after rename")

    @Test fun anUnfinishedSegmentCutKeepsTheOldFilesInUse() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 20)
        val waiting = jvmAudioStore(dir, key, segmentIdle = { false })
        assertFalse(waiting.usesIndexDb())
        // Writes still go to the old files while the cut is pending.
        val extra = waiting.add(ShortArray(SAMPLE_RATE) { 3 }, 1_900_000_000_000L)
        waiting.addConversation(JSONObject().put("id", "scene-late").put("labels", JSONObject()))
        waiting.save()
        assertFalse(File(dir, AUDIO_INDEX_DB).exists())
        assertTrue(File(dir, "$extra$META").exists())
        assertComplete(dir, Legacy(legacy.clips + extra, legacy.transcripts, legacy.speakers,
            legacy.conversations + "scene-late"))
    }

    @Test fun unreadableOldMetadataStaysAsAFileForTheOldRetentionRules() {
        val dir = temp.newFolder()
        legacyLayout(dir, 4)
        val damaged = "00000000-0000-0000-0000-000000000042"
        File(dir, "$damaged$META").apply { writeBytes(byteArrayOf(2, 1, 1)); assertTrue(setLastModified(1_000L)) }
        jvmAudioStore(dir, key).writeLegacy("$damaged.pcm.enc", pcm(5))
        val store = jvmAudioStore(dir, key)
        assertTrue(store.usesIndexDb())
        assertEquals(4, store.clips().size)
        assertTrue(File(dir, "$damaged$META").exists())
        // Deleting the period that contains its file time removes both files, as before the migration.
        store.deleteBetween(0, 2_000L)
        assertFalse(File(dir, "$damaged$META").exists())
        assertFalse(File(dir, "$damaged.pcm.enc").exists())
    }

    @Test fun analyzingABacklogDoesNotSerializeOldConversationsOrRescanAllTranscriptsPerBlock() {
        val dir = temp.newFolder()
        val disk = jvmAudioStore(dir, key)
        var serialized = 0
        repeat(64) { i ->
            disk.addConversation(object : JSONObject() {
                override fun toString(): String { serialized++; return super.toString() }
            }.put("id", "previous-$i").put("labels", JSONObject()))
        }
        disk.save()
        assertTrue(serialized >= 64)
        val ids = List(12) { i -> disk.add(ShortArray(SAMPLE_RATE) { 42 }, 1_000L + i * 2_000L) }
        var scans = 0
        val counted = object : AudioStore by disk {
            override fun transcripts() = disk.transcripts().also { scans++ }
        }
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), floatArrayOf(1f, 0f)))
            override fun transcribe(samples: FloatArray): String = error("No voice has been approved")
        }
        serialized = 0
        AudioProcessor(counted, Any(), speech).drain({ true }) { error("No transcription expected") }
        assertEquals("Transcript scans, unrelated conversation serializations", 1 to 0, scans to serialized)
        val reopened = jvmAudioStore(dir, key)
        assertEquals(65, reopened.conversations().size)
        val room = reopened.conversations().last()
        val speaker = reopened.speakers().single()
        assertTrue(room.getJSONObject("labels").has(speaker.getString("id")))
        assertEquals(12, speaker.getInt("segments"))
        assertEquals(1, speaker.getJSONArray("conversations").length())
        assertEquals(room.getString("id"), speaker.getJSONArray("conversations").getString(0))
        assertTrue(ids.all { reopened.clip(it)?.getString("conversation") == room.getString("id") })
        assertFalse(AudioLedger(reopened).prepare())
    }

    /** Regression (2026-12-14): every commit rewrote the whole head, every transcript included. */
    @Test fun aCommitWritesOnlyWhatChanged() {
        val dir = temp.newFolder()
        legacyLayout(dir, 50)
        val changes = mutableListOf<AudioIndexChange>()
        val store = EncryptedAudioStore(dir, key, openIndex = { file, _, _ ->
            object : AudioIndexDb by JsonFileAudioIndex(file) {
                override fun write(change: AudioIndexChange) { changes += change; JsonFileAudioIndex(file).write(change) }
            }
        }, syncDirectory = {})
        store.clips()
        changes.clear()
        val clip = store.clips().first()
        clip.put("analyzed", true)
        store.conversation("scene-2")!!.getJSONObject("labels").put("voice-2", 2)
        store.addTranscript(JSONObject().put("recordId", "record-new").put("clipId", clip.audioClipId())
            .put("conversationId", "scene-0").put("start", 1L).put("end", 2L).put("utterances", JSONArray()))
        store.save(clip)
        val change = changes.single()
        assertEquals(listOf(clip.audioClipId()), change.clips.keys.toList())
        assertEquals(listOf("scene-2"), change.conversations.keys.toList())
        assertEquals(listOf("record-new"), change.transcripts.keys.toList())
        assertTrue(change.state.isEmpty() && change.removedTranscripts.isEmpty() && change.speakers.isEmpty())
        // Nothing changed: nothing written.
        store.save()
        assertEquals(1, changes.size)
        val reopened = jvmAudioStore(dir, key)
        assertEquals(2, reopened.conversation("scene-2")!!.getJSONObject("labels").getInt("voice-2"))
        assertEquals("record-new", reopened.transcripts().last().getString("recordId"))
    }

    /** The first screen's path never checks each clip's PCM; the background pass forgets clips without one. */
    @Test fun missingPcmWaitsForTheBackgroundPass() {
        val dir = temp.newFolder()
        val store = jvmAudioStore(dir, key)
        val kept = store.add(ShortArray(SAMPLE_RATE) { 1 }, 1_000)
        val lost = store.add(ShortArray(SAMPLE_RATE) { 2 }, 31_000)
        assertTrue(File(dir, "$lost.pcm.enc").delete())
        val reopened = jvmAudioStore(dir, key)
        assertEquals(setOf(kept, lost), reopened.clips().map { it.audioClipId() }.toSet())
        reopened.reconcileFiles()
        assertEquals(listOf(kept), reopened.clips().map { it.audioClipId() })
        assertEquals(listOf(kept), jvmAudioStore(dir, key).clips().map { it.audioClipId() })
    }

    /** Review 2026-12-14: a failure after the rename fell back to the old files, so later writes went there. */
    @Test fun aFailureAfterTheRenameNeverFallsBackToTheOldFiles() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 20)
        var fail = true
        val store = jvmAudioStore(dir, key, migrationProbe = {
            if (it == "after rename" && fail) { fail = false; throw IllegalStateException("disk error") }
        })
        assertThrows(IllegalStateException::class.java) { store.clips() }
        // The same store now reads the database, and its writes go there.
        assertTrue(store.usesIndexDb())
        val extra = store.add(ShortArray(SAMPLE_RATE) { 3 }, 1_900_000_000_000L)
        assertFalse(File(dir, "$extra$META").exists())
        assertComplete(dir, Legacy(legacy.clips + extra, legacy.transcripts, legacy.speakers, legacy.conversations))
    }

    @Test fun anUnsyncedRenameKeepsTheDatabaseAndPostponesTheOldFilesCleanup() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 20)
        val store = EncryptedAudioStore(dir, key, openIndex = { file, _, _ -> JsonFileAudioIndex(file) },
            syncDirectory = { throw java.io.IOException("fsync failed") })
        assertTrue(store.usesIndexDb())
        assertEquals(20, store.clips().size)
        // Nothing old is deleted while the rename may not be durable.
        assertEquals(20 + 3 + 1, legacyFiles(dir).size)
        assertComplete(dir, legacy)
    }

    /** Review 2026-12-14: an unreadable directory looked empty, so every clip was forgotten. */
    @Test fun anUnreadableDirectorySkipsTheReconcile() {
        val dir = temp.newFolder()
        val store = jvmAudioStore(dir, key)
        val ids = List(3) { store.add(ShortArray(SAMPLE_RATE) { 1 }, 1_000L + it * 31_000) }
        store.clips()
        assertTrue(dir.setReadable(false))
        try {
            assertNull(dir.list())
            store.reconcileFiles()
        } finally { assertTrue(dir.setReadable(true)) }
        assertEquals(ids.toSet(), store.clips().map { it.audioClipId() }.toSet())
        assertEquals(ids.toSet(), jvmAudioStore(dir, key).clips().map { it.audioClipId() }.toSet())
        assertTrue(ids.all { File(dir, "$it.pcm.enc").exists() })
    }

    @Test fun aPcmBackupCountsAsThePcm() {
        val dir = temp.newFolder()
        val store = jvmAudioStore(dir, key)
        val id = store.add(ShortArray(SAMPLE_RATE) { 1 }, 1_000L)
        assertTrue(File(dir, "$id.pcm.enc").renameTo(File(dir, "$id.pcm.enc.bak")))
        val reopened = jvmAudioStore(dir, key)
        reopened.reconcileFiles()
        assertEquals(listOf(id), reopened.clips().map { it.audioClipId() })
        assertTrue(File(dir, "$id.pcm.enc.bak").exists())
    }

    /**
     * Review 2026-12-14 (decision): PCM no index refers to is never deleted for that alone. A lost database starts
     * empty with no bookkeeping; the PCM left beside it, like a crash's orphan, waits for retention or a cleanup.
     */
    @Test fun aLostDatabaseStartsEmptyAndKeepsEveryRecording() {
        val dir = temp.newFolder()
        val store = jvmAudioStore(dir, key)
        val old = List(3) { store.add(ShortArray(SAMPLE_RATE) { 1 }, 1_000L + it * 31_000) }
        dir.listFiles()!!.filter { it.name.startsWith(AUDIO_INDEX_DB) }.forEach { assertTrue(it.delete()) }
        val reopened = jvmAudioStore(dir, key)
        assertTrue(reopened.usesIndexDb())
        assertEquals(emptyList<JSONObject>(), reopened.clips())
        reopened.reconcileFiles()
        reopened.sweep()
        val fresh = reopened.add(ShortArray(SAMPLE_RATE) { 2 }, 200_000L)
        val later = jvmAudioStore(dir, key)
        later.reconcileFiles()
        later.sweep()
        assertEquals(listOf(fresh), later.clips().map { it.audioClipId() })
        assertTrue((old + fresh).all { File(dir, "$it.pcm.enc").exists() })
        assertEquals(emptySet<String>(), JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB)).read().state.keys)
        later.clear()
        assertTrue((old + fresh).none { File(dir, "$it.pcm.enc").exists() })
    }

    /** Review 2026-12-14: voice files were all deleted, even those the migration skipped as unreadable. */
    @Test fun aVoiceFileTheMigrationSkippedStays() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 4)
        val writer = jvmAudioStore(dir, key)
        writer.writeLegacy("voice-x.speaker.enc", JSONObject().put("id", "voice-y").put("order", 9)
            .putVector("vector", FloatArray(4) { 1f }).toString().toByteArray())
        val store = jvmAudioStore(dir, key)
        assertTrue(store.usesIndexDb())
        assertEquals(legacy.speakers, store.speakers().map { it.getString("id") })
        assertEquals(listOf("voice-x.speaker.enc"), legacyFiles(dir))
    }

    // Review round 2 (2026-12-14).

    private fun store(dir: File, sync: () -> Unit = {}, building: (AudioIndexDb) -> AudioIndexDb = { it }) =
        EncryptedAudioStore(dir, key, openIndex = { file, _, build ->
            JsonFileAudioIndex(file).let { if (build) building(it) else it }
        }, syncDirectory = { sync() })

    private fun <T> unreadable(dir: File, action: () -> T): T {
        assertTrue(dir.setReadable(false))
        try { return action() } finally { assertTrue(dir.setReadable(true)) }
    }

    @Test fun anUnreadableDirectoryNeverStartsAnEmptyIndexOverTheOldFiles() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 5)
        assertTrue(File(dir, "index.enc").delete())
        unreadable(dir) { assertThrows(IllegalStateException::class.java) { jvmAudioStore(dir, key).clips() } }
        assertFalse(File(dir, AUDIO_INDEX_DB).exists())
        assertEquals(legacy.clips.sorted(), jvmAudioStore(dir, key).clips().map { it.audioClipId() }.sorted())
    }

    @Test fun anUnreadableDirectoryFailsTheDatabaseLoad() {
        val dir = temp.newFolder()
        val id = jvmAudioStore(dir, key).add(ShortArray(SAMPLE_RATE) { 1 }, 1_000L)
        unreadable(dir) { assertThrows(IllegalStateException::class.java) { jvmAudioStore(dir, key).clips() } }
        assertEquals(listOf(id), jvmAudioStore(dir, key).clips().map { it.audioClipId() })
    }

    @Test fun anUnreadableDirectoryKeepsTheLegacyCleanupMarker() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 8)
        val stopped = jvmAudioStore(dir, key, migrationProbe = { if (it == "after rename") assertTrue(dir.setReadable(false)) })
        try { assertThrows(IllegalStateException::class.java) { stopped.clips() } } finally { assertTrue(dir.setReadable(true)) }
        assertNotNull(JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB)).state("_legacyFiles"))
        assertEquals(8 + 3 + 1, legacyFiles(dir).size)
        assertComplete(dir, legacy)
    }

    /** Pending legacy cleanup: the migration renamed, then could not sync the directory before deleting. */
    private class Pending(val dir: File, val legacy: Legacy, var syncFails: Boolean)

    private fun pendingCleanup(count: Int = 5): Pending {
        val dir = temp.newFolder()
        val pending = Pending(dir, legacyLayout(dir, count), true)
        assertTrue(store(dir, { if (pending.syncFails) throw java.io.IOException("fsync failed") }).usesIndexDb())
        assertNotNull(JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB)).state("_legacyFiles"))
        return pending
    }

    @Test fun aSegmentCutWaitsForTheLegacyCleanup() {
        val p = pendingCleanup()
        val store = store(p.dir, { if (p.syncFails) throw java.io.IOException("fsync failed") })
        store.clips()
        assertThrows(java.io.IOException::class.java) { store.indexDbOrNull() }
        p.syncFails = false
        assertNotNull(store.indexDbOrNull())
        assertEquals(emptyList<String>(), legacyFiles(p.dir))
        assertNull(JsonFileAudioIndex(File(p.dir, AUDIO_INDEX_DB)).state("_legacyFiles"))
    }

    @Test fun aDeletionFinishesTheLegacyCleanupBeforeRemovingAnyRow() {
        val p = pendingCleanup()
        val store = store(p.dir, { if (p.syncFails) throw java.io.IOException("fsync failed") })
        assertThrows(java.io.IOException::class.java) { store.deleteRecord("record-2") }
        // Nothing was touched while the old files still held the text.
        assertTrue(JsonFileAudioIndex(File(p.dir, AUDIO_INDEX_DB)).read().transcripts.any { it.recordId == "record-2" })
        assertTrue(File(p.dir, "${p.legacy.clips[2]}.pcm.enc").exists())
        p.syncFails = false
        store.deleteRecord("record-2")
        assertEquals(emptyList<String>(), legacyFiles(p.dir))
        assertFalse(store.transcripts().any { it.getString("recordId") == "record-2" })
        assertFalse(File(p.dir, "${p.legacy.clips[2]}.pcm.enc").exists())
    }

    @Test fun freeingSpaceFinishesTheLegacyCleanupFirst() {
        val p = pendingCleanup()
        val store = store(p.dir, { if (p.syncFails) throw java.io.IOException("fsync failed") })
        val protection = AudioCleanupProtection()
        assertThrows(java.io.IOException::class.java) { store.publishedAudioPreview(protection) { _, _ -> true } }
        p.syncFails = false
        val preview = store.publishedAudioPreview(protection) { _, _ -> true }
        assertTrue(preview.clipIds.isNotEmpty())
        store.reclaimPublishedAudio(preview, protection) { _, _ -> true }
        // No old metadata file is left to pass for unreadable metadata and block the voice sweep.
        assertEquals(emptyList<String>(), legacyFiles(p.dir))
        assertTrue(preview.clipIds.none { File(p.dir, "$it$META").exists() })
    }

    /** Rewriting a clip row (a sentence cut out of a clip) leaves the old row in the log just like a removal. */
    @Test fun everyRequestedDeletionEmptiesTheLogOrFails() {
        val dir = temp.newFolder()
        legacyLayout(dir, 20)
        jvmAudioStore(dir, key).clips()
        val db = JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB))
        val store = EncryptedAudioStore(dir, key, openIndex = { _, _, _ -> db }, syncDirectory = {})
        store.clips()
        db.checkpoints = false
        assertThrows(IllegalStateException::class.java) { store.deleteRecord("record-1") }
        assertThrows(IllegalStateException::class.java) { store.deleteBetween(1_800_000_060_000L, 1_800_000_061_000L) }
        assertThrows(IllegalStateException::class.java) { store.applyExplicitCleanup(1_800_000_100_000L, emptySet()) { it } }
        assertThrows(IllegalStateException::class.java) { store.deleteConversationAudio("scene-1") }
        assertThrows(IllegalStateException::class.java) { store.clear() }
        // The retry finds the rows gone and still has to empty the log.
        assertThrows(IllegalStateException::class.java) { store.deleteRecord("record-1") }
        db.checkpoints = true
        store.deleteRecord("record-1")
        store.deleteBetween(1_800_000_060_000L, 1_800_000_061_000L)
        store.clear()
    }

    @Test fun aRowChangedOnTheWayFailsTheMigration() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 20)
        // Same counts, one clip's JSON altered: only the content digest can tell.
        val altered = store(dir, building = { db -> object : AudioIndexDb by db {
            override fun write(change: AudioIndexChange) {
                change.clips.values.firstOrNull()?.let { change.clips[it.id] = it.copy(json = it.json.replace("true", "false")) }
                db.write(change)
            }
        } })
        assertFalse(altered.usesIndexDb())
        assertFalse(File(dir, AUDIO_INDEX_DB).exists())
        // A lost head entry is caught too.
        val noState = store(dir, building = { db -> object : AudioIndexDb by db {
            override fun write(change: AudioIndexChange) { change.state.remove(LOCAL_VOICE); db.write(change) }
        } })
        assertFalse(noState.usesIndexDb())
        assertComplete(dir, legacy)
    }

    @Test fun repeatedIdsInTheOldHeadKeepTheLastEntry() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 6)
        val writer = jvmAudioStore(dir, key)
        val head = JSONObject(writer.legacyHeadText())
        val transcripts = head.getJSONArray("transcripts")
        transcripts.put(JSONObject(transcripts.getJSONObject(1).toString()).put("end", 42L))
        head.getJSONArray("conversations").put(JSONObject().put("id", legacy.conversations[0]).put("labels", JSONObject().put("voice-2", 2)))
        writer.writeLegacyIndex(head.toString().toByteArray())
        val store = jvmAudioStore(dir, key)
        assertTrue(store.usesIndexDb())
        assertEquals(6, store.transcripts().size)
        assertEquals(42L, store.transcript("record-1")!!.getLong("end"))
        assertEquals(2, store.conversation(legacy.conversations[0])!!.getJSONObject("labels").getInt("voice-2"))
    }

    @Test fun aMigrationThatKeepsFailingWaitsForTheNextDay() {
        val dir = temp.newFolder()
        legacyLayout(dir, 5)
        var attempts = 0
        fun failing() = store(dir, building = { db -> object : AudioIndexDb by db {
            override fun counts(): Map<String, Int> { attempts++; return emptyMap() }
        } })
        repeat(3) { assertFalse(failing().usesIndexDb()) }
        assertEquals(3, attempts)
        // The fourth start the same day reads the old files without trying.
        assertFalse(failing().usesIndexDb())
        assertEquals(3, attempts)
        val record = File(dir, "audio-index-migration.json")
        record.writeText(JSONObject(record.readText()).put("day", java.time.LocalDate.now().toEpochDay() - 1).toString())
        assertTrue(jvmAudioStore(dir, key).usesIndexDb())
        assertFalse(record.exists())
    }

    /** Decision 2026-12-14: unindexed PCM follows the retention period by its file time, in both layouts. */
    private fun unindexedPcmFollowsRetention(dir: File, open: () -> EncryptedAudioStore) {
        val writer = open()
        val indexed = writer.add(ShortArray(SAMPLE_RATE) { 1 }, 200 * 86_400_000L)
        val old = UUID.randomUUID().toString()
        val recent = UUID.randomUUID().toString()
        writer.writeLegacy("$old.pcm.enc", pcm(4))
        writer.writeLegacy("$recent.pcm.enc.bak", pcm(5))
        val day = 86_400_000L
        val now = 100 * day
        assertTrue(File(dir, "$old.pcm.enc").setLastModified(now - 10 * day))
        assertTrue(File(dir, "$recent.pcm.enc.bak").setLastModified(now - day))
        val store = open()
        store.sweep()
        assertTrue(File(dir, "$old.pcm.enc").exists())
        // The settings confirmation counts what a shorter period would delete.
        assertEquals(1, AudioPolicy.shorteningDeletionCount(0, 7, now, store.retentionTimes().asSequence()))
        store.prune(0, now)
        assertTrue(File(dir, "$old.pcm.enc").exists())
        store.prune(7, now)
        assertFalse(File(dir, "$old.pcm.enc").exists())
        assertTrue(File(dir, "$recent.pcm.enc.bak").exists())
        // A period cleanup lists the directory itself, even before any background pass.
        open().deleteBetween(now - 2 * day, now)
        assertFalse(File(dir, "$recent.pcm.enc.bak").exists())
        assertTrue(File(dir, "$indexed.pcm.enc").exists())
    }

    @Test fun unindexedPcmFollowsTheRetentionPeriodWithTheDatabase() {
        val dir = temp.newFolder()
        unindexedPcmFollowsRetention(dir) { jvmAudioStore(dir, key) }
    }

    @Test fun unindexedPcmFollowsTheRetentionPeriodWithTheOldFiles() {
        val dir = temp.newFolder()
        legacyLayout(dir, 2)
        unindexedPcmFollowsRetention(dir) { jvmAudioStore(dir, key, segmentIdle = { false }).also { assertFalse(it.usesIndexDb()) } }
    }

    /** Review 2026-12-14: a voice file the migration skipped made a lost database look like the old layout. */
    @Test fun aLeftoverVoiceFileIsNotTheOldLayout() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 3)
        jvmAudioStore(dir, key).writeLegacy("voice-x.speaker.enc", JSONObject().put("id", "voice-y").toString().toByteArray())
        assertTrue(jvmAudioStore(dir, key).usesIndexDb())
        assertEquals(listOf("voice-x.speaker.enc"), legacyFiles(dir))
        dir.listFiles()!!.filter { it.name.startsWith(AUDIO_INDEX_DB) }.forEach { assertTrue(it.delete()) }
        val reopened = jvmAudioStore(dir, key)
        assertTrue(reopened.usesIndexDb())
        reopened.sweep()
        // Taken for the old layout, the load used to delete every PCM it could not find in the (empty) old index.
        assertTrue(legacy.clips.all { File(dir, "$it.pcm.enc").exists() })
    }

    /** Review 2026-12-14: the first recording after a start failed when the voice sweep could not clean up. */
    @Test fun theFirstRecordingNeverWaitsOnOptionalMaintenance() {
        val p = pendingCleanup()
        JsonFileAudioIndex(File(p.dir, AUDIO_INDEX_DB)).write(AudioIndexChange().apply {
            speaker(SpeakerRow(JSONObject().put("id", "voice-unused").put("order", 9).putVector("vector", FloatArray(4) { 1f })))
        })
        val store = store(p.dir, { if (p.syncFails) throw java.io.IOException("fsync failed") })
        val id = store.add(ShortArray(SAMPLE_RATE) { 3 }, 1_900_000_000_000L)
        assertTrue(File(p.dir, "$id.pcm.enc").exists())
        assertTrue(JsonFileAudioIndex(File(p.dir, AUDIO_INDEX_DB)).clips(listOf(id)).containsKey(id))
        // The sweep runs again once the cleanup can.
        p.syncFails = false
        store.sweep()
        assertFalse(store.speakers().any { it.getString("id") == "voice-unused" })
    }

    /** Review 2026-12-14: a deletion that started the migration deleted PCM before the cleanup failed. */
    @Test fun aDeletionThatStartsTheMigrationTouchesNothingUntilTheCleanupRan() {
        val dir = temp.newFolder()
        val legacy = legacyLayout(dir, 5)
        var syncFails = true
        val store = store(dir, { if (syncFails) throw java.io.IOException("fsync failed") })
        assertThrows(java.io.IOException::class.java) { store.deleteRecord("record-2") }
        assertTrue(File(dir, "${legacy.clips[2]}.pcm.enc").exists())
        assertTrue(JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB)).read().transcripts.any { it.recordId == "record-2" })
        syncFails = false
        store.deleteRecord("record-2")
        assertFalse(File(dir, "${legacy.clips[2]}.pcm.enc").exists())
        assertEquals(emptyList<String>(), legacyFiles(dir))
    }

    /** Review 2026-12-14: a failed log flush left reclaimed recordings in the in-memory list. */
    @Test fun freeingSpaceUpdatesTheListEvenWhenTheLogFlushWaits() {
        val dir = temp.newFolder()
        legacyLayout(dir, 5)
        jvmAudioStore(dir, key).clips()
        val db = JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB))
        val store = EncryptedAudioStore(dir, key, openIndex = { _, _, _ -> db }, syncDirectory = {})
        val protection = AudioCleanupProtection()
        store.clips()
        val preview = store.publishedAudioPreview(protection) { _, _ -> true }
        assertTrue(preview.clipIds.isNotEmpty())
        db.checkpoints = false
        assertThrows(IllegalStateException::class.java) { store.reclaimPublishedAudio(preview, protection) { _, _ -> true } }
        assertTrue(store.clips().none { it.audioClipId() in preview.clipIds })
        assertThrows(IllegalStateException::class.java) { store.reclaimPublishedAudio(preview, protection) { _, _ -> true } }
        db.checkpoints = true
        store.reclaimPublishedAudio(preview, protection) { _, _ -> true }
        assertTrue(store.clips().none { it.audioClipId() in preview.clipIds })
    }

    /** Review 2026-12-14: a local activity deletion only logged a failed log flush and then counted as done. */
    @Test fun anActivityDeletionFailsUntilTheLogIsEmptied() {
        val dir = temp.newFolder()
        legacyLayout(dir, 5)
        jvmAudioStore(dir, key).clips()
        val db = JsonFileAudioIndex(File(dir, AUDIO_INDEX_DB))
        val store = EncryptedAudioStore(dir, key, openIndex = { _, _, _ -> db }, syncDirectory = {})
        db.checkpoints = false
        assertThrows(IllegalStateException::class.java) { store.deleteRecords(setOf("record-1", "record-3")) { false } }
        assertThrows(IllegalStateException::class.java) { store.deleteRecords(setOf("record-1", "record-3")) { false } }
        db.checkpoints = true
        store.deleteRecords(setOf("record-1", "record-3")) { false }
        assertTrue(store.transcripts().none { it.getString("recordId") in setOf("record-1", "record-3") })
    }

    /** Review 2026-12-14: a failed final rename did not count toward the daily retry limit. */
    @Test fun aFailedRenameCountsAsAFailedMigration() {
        val dir = temp.newFolder()
        legacyLayout(dir, 3)
        // The built file vanishing right before the rename makes renameTo fail.
        var attempts = 0
        fun failing() = jvmAudioStore(dir, key, migrationProbe = {
            if (it == "before rename") { attempts++; assertTrue(File(dir, AUDIO_INDEX_MIGRATING).delete()) }
        })
        repeat(3) { assertFalse(failing().usesIndexDb()) }
        assertEquals(3, JSONObject(File(dir, "audio-index-migration.json").readText()).getInt("failures"))
        assertFalse(failing().usesIndexDb())
        assertEquals(3, attempts)
    }
}
