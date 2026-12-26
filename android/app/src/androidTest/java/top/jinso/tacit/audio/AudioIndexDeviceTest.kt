package top.jinso.tacit.audio

import android.os.Bundle
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/**
 * The SQLCipher audio index on a real device: the one-time migration with stops at each step, and timings at
 * 12k clips (a phone with 60 days kept, 2026-12-14). Fictional rows only.
 */
@RunWith(AndroidJUnit4::class)
class AudioIndexDeviceTest {
    private val runner = InstrumentationRegistry.getInstrumentation()
    private val base = runner.targetContext

    private fun isolated(run: (File) -> Unit) {
        val root = File(base.noBackupFilesDir, "audio-index-${UUID.randomUUID()}")
        val dir = File(root, "audio").apply { mkdirs() }
        try { run(dir) } finally { root.deleteRecursively() }
    }

    private fun store(dir: File, probe: (String) -> Unit = {}) =
        EncryptedAudioStore(dir, ::openAudioKeystoreKey, migrationProbe = probe)

    private fun report(message: String) {
        Log.i("TacitAudioIndex", message)
        runner.addResults(Bundle().apply { putString("audio-index", message) })
    }

    private fun clip(id: String, n: Int, vectors: Boolean): JSONObject {
        val rows = JSONArray()
        repeat(3) { k ->
            val row = JSONObject().put("start", k * 4_000).put("length", 3_600).put("speaker", "voice-${(n + k) % 7}")
                .put("done", true).put("record", "record-$n")
            if (vectors) row.putVector("vector", FloatArray(192) { (it + n + k) / 997f })
            rows.put(row)
        }
        return JSONObject().put("id", id).put("start", 1_800_000_000_000L + n * 30_000L).put("samples", SAMPLE_RATE)
            .put("analyzed", true).put("conversation", "scene-${n / 20}").put("captureRun", "run-${n / 200}")
            .put("cutFirst", n * 480_000L).put("utterances", rows)
            .put("timing", JSONObject().put("stage", "PUBLISHED").put("queuedMs", 812).put("analysisMs", 2_310))
    }

    private fun transcript(id: String, n: Int) = JSONObject().put("recordId", "record-$n").put("clipId", id)
        .put("conversationId", "scene-${n / 20}").put("start", 1_800_000_000_000L + n * 30_000L)
        .put("end", 1_800_000_000_000L + n * 30_000L + 11_000)
        .put("utterances", JSONArray(List(3) { k ->
            JSONObject().put("start", k * 4_000).put("length", 3_600).put("speaker", "voice-${(n + k) % 7}")
                .put("label", k + 1).put("text", "虚构的第 $n 段第 $k 句，讲的是周末去河边放风筝。")
        }))

    /** The legacy layout: one PCM and one metadata file per clip, voices, and index.enc. */
    private fun legacyLayout(dir: File, count: Int): List<String> {
        val writer = store(dir)
        val ids = List(count) { UUID.randomUUID().toString() }
        val transcripts = JSONArray()
        ids.forEachIndexed { n, id ->
            writer.writeLegacy("$id.pcm.enc", ByteArray(SAMPLE_RATE * 2) { (n % 50).toByte() })
            writer.writeLegacy("$id$META", clip(id, n, vectors = n % 2 == 0).toString().toByteArray())
            transcripts.put(transcript(id, n))
        }
        repeat(7) { v ->
            writer.writeLegacy("voice-$v.speaker.enc", JSONObject().put("id", "voice-$v").put("order", v).put("seconds", 40.0)
                .put("segments", 9).put("conversations", JSONArray()).putVector("vector", FloatArray(192) { v + 1f })
                .toString().toByteArray())
        }
        val conversations = JSONArray((0 until (count + 19) / 20).map { JSONObject().put("id", "scene-$it").put("labels", JSONObject()) })
        writer.writeLegacyIndex(JSONObject().put("transcripts", transcripts).put("conversations", conversations)
            .put(LOCAL_VOICE, JSONObject().put("seed", "settled")).toString().toByteArray())
        return ids
    }

    private fun legacyFiles(dir: File) =
        dir.list()!!.count { it.startsWith("index.enc") || it.contains(".meta.enc") || it.contains(".speaker.enc") }

    private fun assertMigrated(dir: File, ids: List<String>) {
        val store = store(dir)
        assertTrue(store.usesIndexDb())
        assertEquals(ids.sorted(), store.clips().map { it.audioClipId() }.sorted())
        assertEquals(ids.indices.map { "record-$it" }, store.transcripts().map { it.getString("recordId") })
        assertEquals(7, store.speakers().size)
        assertTrue(store.clips().all { c -> c.getJSONArray("utterances").objects().none { it.has("vector") } })
        assertEquals(mapOf("clips" to ids.size, "speakers" to 7, "transcripts" to ids.size,
            "conversations" to (ids.size + 19) / 20), checkNotNull(store.indexDbOrNull()).counts() - "state")
        assertEquals(0, legacyFiles(dir))
        assertFalse(File(dir, AUDIO_INDEX_MIGRATING).exists())
        assertEquals(ids.size, store.clips().count { store.exists(it.audioClipId()) })
    }

    @Test fun migrationSurvivesAStopAtEveryStep() {
        for (step in listOf("clips 2/3", "before rename", "after rename")) isolated { dir ->
            val ids = legacyLayout(dir, 1_200)
            val stopped = store(dir) { if (it == step) throw AudioIndexMigrationStopped(it) }
            assertThrows(AudioIndexMigrationStopped::class.java) { stopped.clips() }
            assertEquals(step == "after rename", File(dir, AUDIO_INDEX_DB).exists())
            assertEquals(1_200 + 7 + 1, legacyFiles(dir))
            assertMigrated(dir, ids)
            report("stop at '$step': migrated again, ${ids.size} clips once each")
        }
    }

    @Test fun rawKeyOpensWithoutPassphraseStretching() = isolated { dir ->
        val key = ByteArray(32) { it.toByte() }
        val file = File(dir, "probe.db")
        SqlCipherAudioIndex.open(file, key).use { it.write(AudioIndexChange().apply { state["probe"] = "1" }) }
        val started = System.nanoTime()
        SqlCipherAudioIndex.open(file, key).use {
            assertEquals("1", it.read().state["probe"])
            // Review 2026-12-14: FULL (2) must hold on every connection, read back rather than assumed.
            it.db.rawQuery("PRAGMA synchronous", emptyArray<String>()).use { c -> assertTrue(c.moveToFirst()); assertEquals(2, c.getInt(0)) }
        }
        val ms = (System.nanoTime() - started) / 1_000_000
        // A passphrase runs PBKDF2 with 256k rounds on every open (hundreds of ms); a raw key does not.
        report("raw-key open+read: ${ms} ms")
        assertTrue("open took $ms ms", ms < 150)
        assertThrows(Exception::class.java) { SqlCipherAudioIndex.open(file, ByteArray(32) { 1 }).read() }
    }

    @Test fun aFailedAnalysisCommitRollsBackTheVoiceAndClipAndCanRetryWithoutRestarting() = isolated { dir ->
        lateinit var live: SqlCipherAudioIndex
        val original = EncryptedAudioStore(dir, ::openAudioKeystoreKey, openIndex = { file, key, building ->
            SqlCipherAudioIndex.open(file, key, rollbackJournal = building).also { if (!building) live = it }
        })
        val id = original.add(ShortArray(SAMPLE_RATE) { 42 }, System.currentTimeMillis() - 30_000)
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = listOf(VoiceSegment(0, pcm.copyOf(), floatArrayOf(1f, 0f)))
            override fun transcribe(samples: FloatArray): String = error("No voice has been approved")
        }
        fun drain() = AudioProcessor(original, Any(), speech).drain({ true }) { error("Unexpected publication") }
        try {
            // Clip and speaker have both been written when SQLite reaches the new conversation.
            live.db.execSQL("""CREATE TRIGGER reject_analysis BEFORE INSERT ON conversations
                BEGIN SELECT RAISE(ABORT, 'synthetic analysis failure'); END""")
            val failure = assertThrows(Exception::class.java) { drain() }
            assertTrue(failure.toString(), failure.toString().contains("synthetic analysis failure"))
            live.db.execSQL("DROP TRIGGER reject_analysis")
            assertFalse(checkNotNull(original.clip(id)).getBoolean("analyzed"))
            assertTrue(original.speakers().isEmpty())
            assertTrue(original.conversations().isEmpty())
            assertTrue(original.exists(id))
            drain()
        } finally { live.close() }
        val reopened = store(dir)
        val clip = checkNotNull(reopened.clip(id))
        assertTrue(clip.getBoolean("analyzed"))
        val room = reopened.conversations().single().getString("id")
        assertEquals(room, clip.getString("conversation"))
        val speaker = reopened.speakers().single()
        assertEquals(1, speaker.getInt("segments"))
        assertEquals(room, speaker.getJSONArray("conversations").getString(0))
        assertFalse(AudioLedger(reopened).prepare())
    }

    @Test fun aFailedParticipantWriteRollsBackTheWholePublicationAndRetryUsesPreparedText() =
        retryAfterPublicationFailure(restart = true)

    @Test fun aFailedParticipantWriteCanRetryWithoutRelaunchingTheApp() =
        retryAfterPublicationFailure(restart = false)

    private fun retryAfterPublicationFailure(restart: Boolean) = isolated { dir ->
        lateinit var live: SqlCipherAudioIndex
        val original = EncryptedAudioStore(dir, ::openAudioKeystoreKey, openIndex = { file, key, building ->
            SqlCipherAudioIndex.open(file, key, rollbackJournal = building).also { if (!building) live = it }
        })
        val length = SAMPLE_RATE * 20
        val id = original.add(ShortArray(length) { 42 }, System.currentTimeMillis() - 30_000)
        val owner = checkNotNull(original.clip(id)).put("analyzed", true).put("conversation", "room")
            .put("utterances", JSONArray().put(JSONObject().put("start", 0).put("length", length).put("speaker", "v")))
        val voice = JSONObject().put("id", "v").put("me", true).put("seconds", 20.0)
            .putVector("vector", floatArrayOf(1f, 0f))
        original.addSpeaker(voice)
        original.addConversation(JSONObject().put("id", "room").put("labels", JSONObject()))
        original.commit(listOf(owner), listOf(voice))
        var decodes = 0
        val speech = object : SpeechEngine {
            override fun segments(pcm: FloatArray) = error("Already analyzed")
            override fun transcribe(samples: FloatArray): String {
                decodes++
                return "测试文字"
            }
        }
        val published = mutableSetOf<String>()
        fun drain(target: AudioStore) = AudioProcessor(target, Any(), speech).drain({ true }) {
            published.add(it.clipId)
            "record"
        }
        // The clip and transcript have already been written inside the transaction at this point.
        live.db.execSQL("""CREATE TRIGGER reject_labels BEFORE INSERT ON conversations
            WHEN NEW.id='room' BEGIN SELECT RAISE(ABORT, 'synthetic label failure'); END""")
        try {
            val failure = assertThrows(Exception::class.java) { drain(original) }
            assertTrue(failure.toString(), failure.toString().contains("synthetic label failure"))
        } finally {
            live.db.execSQL("DROP TRIGGER reject_labels")
        }
        val retry = if (restart) store(dir) else original
        try {
            assertTrue(checkNotNull(retry.clip(id)).getBoolean("textPrepared"))
            assertNull(retry.transcript("record"))
            assertFalse(checkNotNull(retry.conversation("room")).getJSONObject("labels").has("v"))
            drain(retry)
        } finally {
            live.close()
        }
        val reopened = store(dir)
        val row = reopened.transcripts().single().getJSONArray("utterances").getJSONObject(0)
        assertEquals("测试文字", row.getString("text"))
        assertEquals(1, row.getInt("label"))
        assertEquals(1, checkNotNull(reopened.conversation("room")).getJSONObject("labels").getInt("v"))
        assertTrue(checkNotNull(reopened.clip(id)).getJSONArray("utterances").getJSONObject(0).getBoolean("done"))
        assertEquals(setOf(id), published)
        assertEquals(1, decodes)
    }

    /** Timings for the home list and a segment-delete lookup at 12k clips; also the legacy load for comparison. */
    @Test fun twelveThousandClips() = isolated { dir ->
        val count = 12_000
        var started = System.nanoTime()
        val ids = legacyLayout(dir, count)
        fun ms() = ((System.nanoTime() - started) / 1_000_000).also { started = System.nanoTime() }
        report("fixture: $count legacy clips written in ${ms()} ms")
        val migrated = store(dir)
        migrated.preloadIndex()
        report("first load incl. legacy decrypt + migration: ${ms()} ms")
        assertMigrated(dir, ids)
        ms()
        // A new process: a fresh store over the same file.
        val cold = store(dir)
        val early = checkNotNull(cold.transcriptsBeforeIndex())
        val homeRows = transcriptConversations(early)
        report("home list before full load: ${homeRows.size} conversations from ${early.size} transcripts in ${ms()} ms")
        cold.preloadIndex()
        val full = cold.clips().size
        report("full index load: $full clips in ${ms()} ms")
        val conversations = AudioLedger(cold).listConversations()
        report("full conversation list: ${conversations.size} in ${ms()} ms")
        assertEquals(homeRows.map { it.id }, conversations.filter { it.recordIds.isNotEmpty() }.map { it.id })
        // A segment delete looks up one record's transcript, its scene's clips, and the cut digest by key.
        val db = checkNotNull(cold.indexDbOrNull())
        val target = "record-${count / 2}"
        repeat(3) {
            ms()
            val row = checkNotNull(db.transcripts(listOf(target))[target])
            val blocks = db.clips(listOf(row.clipId))
            val head = SegmentIndexRows(db).head(listOf(target))
            report("segment-delete lookup by key: ${blocks.size} clip, ${head.getJSONArray("transcripts").length()} transcript in ${ms()} ms")
        }
        ms()
        val clip = cold.clips()[count / 3].put("analyzed", true)
        cold.save(clip)
        report("one save after full load: ${ms()} ms")
        report("database: ${File(dir, AUDIO_INDEX_DB).length() / 1024} KiB")
    }
}
