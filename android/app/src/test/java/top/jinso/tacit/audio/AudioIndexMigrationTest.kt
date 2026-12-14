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
                    .put("speaker", "voice-${n % 3}").put("label", 1)))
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
            "conversations" to legacy.conversations.size), counts)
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

    /** The first screen's path never checks each clip's PCM; the background pass reconciles both directions. */
    @Test fun missingAndOrphanPcmWaitForTheBackgroundPass() {
        val dir = temp.newFolder()
        val store = jvmAudioStore(dir, key)
        val kept = store.add(ShortArray(SAMPLE_RATE) { 1 }, 1_000)
        val lost = store.add(ShortArray(SAMPLE_RATE) { 2 }, 31_000)
        assertTrue(File(dir, "$lost.pcm.enc").delete())
        val orphan = UUID.randomUUID().toString()
        store.writeLegacy("$orphan.pcm.enc", pcm(4))
        val reopened = jvmAudioStore(dir, key)
        assertEquals(setOf(kept, lost), reopened.clips().map { it.audioClipId() }.toSet())
        assertTrue(File(dir, "$orphan.pcm.enc").exists())
        reopened.reconcileFiles()
        assertEquals(listOf(kept), reopened.clips().map { it.audioClipId() })
        assertFalse(File(dir, "$orphan.pcm.enc").exists())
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

    /** Review 2026-12-14: with the database lost after migration, an empty index swept every PCM as an orphan. */
    @Test fun aLostDatabaseKeepsEveryRecordingInsteadOfSweepingIt() {
        val dir = temp.newFolder()
        val store = jvmAudioStore(dir, key)
        val old = List(3) { store.add(ShortArray(SAMPLE_RATE) { 1 }, 1_000L + it * 31_000) }
        dir.listFiles()!!.filter { it.name.startsWith(AUDIO_INDEX_DB) }.forEach { assertTrue(it.delete()) }
        val reopened = jvmAudioStore(dir, key)
        assertEquals(emptyList<JSONObject>(), reopened.clips())
        reopened.reconcileFiles()
        reopened.sweep()
        // New recordings work as before, and a later orphan is still swept.
        val fresh = reopened.add(ShortArray(SAMPLE_RATE) { 2 }, 200_000L)
        val orphan = UUID.randomUUID().toString()
        reopened.writeLegacy("$orphan.pcm.enc", pcm(4))
        val later = jvmAudioStore(dir, key)
        later.reconcileFiles()
        assertEquals(listOf(fresh), later.clips().map { it.audioClipId() })
        assertTrue((old + fresh).all { File(dir, "$it.pcm.enc").exists() })
        assertFalse(File(dir, "$orphan.pcm.enc").exists())
        // Only an explicit clear removes them.
        later.clear()
        assertTrue(old.none { File(dir, "$it.pcm.enc").exists() })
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
}
