package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.spec.SecretKeySpec

/**
 * Regression (2026-12-14): after a cold start the home page waited ~6 s for every clip file to be decrypted,
 * because another reader held the index load. Its first rows only need index.enc's transcript list.
 */
class TranscriptsBeforeIndexTest {
    @get:Rule val temp = TemporaryFolder()
    private val key: (java.io.File) -> SecretKeySpec = { SecretKeySpec(ByteArray(32) { 7 }, "AES") }

    private fun transcript(record: String, clip: String, conversation: String, start: Long) = JSONObject()
        .put("recordId", record).put("clipId", clip).put("conversationId", conversation)
        .put("start", start).put("end", start + 30_000).put("utterances", JSONArray())

    @Test fun theFirstScreenGroupsRecordsWithoutWaitingForTheClipFiles() {
        val dir = temp.newFolder()
        EncryptedAudioStore(dir, key).apply {
            val clip = add(ShortArray(SAMPLE_RATE) { 1 }, 1_000)
            index.put("transcripts", JSONArray()
                .put(transcript("kite-a", clip, "scene-1", 1_000))
                .put(transcript("kite-b", clip, "scene-1", 40_000))
                .put(transcript("lantern", clip, "scene-2", 900_000)))
            save()
        }
        // A new instance is a new process: nothing is in memory yet.
        val store = EncryptedAudioStore(dir, key)
        val loading = CountDownLatch(1)
        val release = CountDownLatch(1)
        val loader = Executors.newSingleThreadExecutor()
        try {
            // Stands in for the background reader that decrypts every clip file under the index load lock.
            loader.submit { store.segmentExclusive { loading.countDown(); release.await(10, TimeUnit.SECONDS) } }
            assertTrue(loading.await(5, TimeUnit.SECONDS))
            val early = Executors.newSingleThreadExecutor()
            val rows = try {
                early.submit<List<JSONObject>?> { store.transcriptsBeforeIndex() }.get(2, TimeUnit.SECONDS)
            } finally { early.shutdownNow() }
            val scenes = transcriptConversations(requireNotNull(rows)).associateBy { it.id }
            assertEquals(listOf("kite-a", "kite-b"), scenes.getValue("scene-1").recordIds)
            assertEquals(listOf("lantern"), scenes.getValue("scene-2").recordIds)
        } finally {
            release.countDown()
            loader.shutdown()
        }
        // Once the full index is in memory the complete listing is just as quick, so the shortcut steps aside.
        assertEquals(3, store.transcripts().size)
        assertNull(store.transcriptsBeforeIndex())
    }
}
