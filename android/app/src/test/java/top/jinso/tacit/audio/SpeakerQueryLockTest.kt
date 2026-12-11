package top.jinso.tacit.audio

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class SpeakerQueryLockTest {
    @Test fun speakerSampleFileChecksRunOutsideTheRecordingLock() {
        val lock = Any()
        val backing = UntranscribedConversationTest.FakeAudioStore()
        val count = 2_000
        val ids = (0 until count).map { "fictional-voice-$it" }
        val clips = ids.mapIndexed { i, id ->
            val utterance = JSONObject().put("start", 0).put("length", SAMPLE_RATE).put("speaker", id)
            JSONObject().put("id", "fictional-clip-$i").put("conversation", "fixture-conversation")
                .put("start", i * 30_000L).put("analyzed", true).put("utterances", JSONArray(listOf(utterance)))
        }
        ids.forEach {
            backing.index.getJSONArray("speakers").put(JSONObject().put("id", it).put("me", true)
                .put("seconds", 1).put("segments", 1).put("conversations", JSONArray(listOf("fixture-conversation"))))
        }
        var reads = 0
        var lockedReads = 0
        val store = object : AudioStore by backing {
            override fun clips() = clips
            override fun exists(id: String): Boolean {
                reads++
                if (Thread.holdsLock(lock)) lockedReads++
                return id != "fictional-clip-731"
            }
        }
        val queries = AudioQueries(store, AudioLedger(store), { 0 })
        val voices = queries.listSpeakers(lock = lock)
        assertEquals(ids, voices.map { it.id })
        assertEquals(count - 1, voices.count { it.sampleAvailable })
        assertEquals(count, reads)
        println("Sample file checks: $reads total, $lockedReads under the recording lock")
        assertEquals(0, lockedReads)
    }
}
